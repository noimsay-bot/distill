// 긴 파일 렌더(D-049): 디코드 결과를 작업 파일로, 채널을 하나씩 읽고 처리하고 쓴 뒤 인터리브한다(메모리 = 채널 하나 분량).
// 메모리에 한꺼번에 올려 처리하는 경로(processAudio·measureLoudness·writeRawF32)와 바이트·샘플·보고서가 같아야 한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { processAudio, removedComponent } from '../engine/audio.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { loudnessMeter, measureLoudness } from '../engine/loudness.mjs';
import { decodePcm, decodePcmToChannelFiles, decodePcmToFile, interleaveF32Files, readChannelF32, readMonoF32, writeMonoF32, writeRawF32 } from '../engine/pcm.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';

let ctx, quad;
before(async () => {
  ctx = await makeContext();
  // 4채널(P2처럼 채널마다 다른 소리) 24비트
  quad = path.join(ctx.dir, 'quad.wav');
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', ctx.files.stereo, '-i', ctx.files.noisy, '-filter_complex', '[0:a][1:a][0:a]amerge=inputs=3,pan=4c|c0=c0|c1=c1|c2=c2|c3=c3[a]', '-map', '[a]', '-c:a', 'pcm_s24le', quad]);
  assert.equal(r.code, 0, r.stderr);
});
after(() => ctx && cleanupContext(ctx));
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

test('CHUNK 파일 디코드·채널 읽기·인터리브 = 메모리 방식(바이트 동일)', async () => {
  const mem = await decodePcm(quad);
  const dec = path.join(ctx.dir, 'dec.f32');
  const info = await decodePcmToFile(quad, dec);
  assert.deepEqual([info.sampleRate, info.channels, info.frames], [mem.sampleRate, 4, mem.channels[0].length]);
  const chans = [0, 1, 2, 3].map((c) => readChannelF32(dec, c, 4, info.frames));
  chans.forEach((x, c) => assert.ok(same(x, mem.channels[c]), `CH${c + 1} 다름`));
  // 부분 구간도
  const part = await decodePcm(quad, { start: 1.25, end: 3.5 }), dp = path.join(ctx.dir, 'part.f32');
  const pi = await decodePcmToFile(quad, dp, { start: 1.25, end: 3.5 });
  assert.ok(same(readChannelF32(dp, 2, 4, pi.frames), part.channels[2]));
  // 채널 파일 → 인터리브 = writeRawF32
  const files = chans.map((x, c) => { const f = path.join(ctx.dir, `m${c}.f32`); writeMonoF32(f, x); return f; });
  const a = path.join(ctx.dir, 'a.f32'), b = path.join(ctx.dir, 'b.f32');
  interleaveF32Files(files, a, info.frames);
  writeRawF32(b, chans);
  assert.equal(await sha256File(a), await sha256File(b));
  // 채널별 파일로 한 번에 디코드(D-088, 렌더가 쓰는 길) = 메모리 디코드와 표본이 같다 — 전체·부분 구간, 시작 시각까지
  const cf = await decodePcmToChannelFiles(quad, path.join(ctx.dir, 'cf'));
  assert.deepEqual([cf.sampleRate, cf.channels, cf.frames], [mem.sampleRate, 4, mem.channels[0].length]);
  cf.files.forEach((f, c) => assert.ok(same(readMonoF32(f, cf.frames), mem.channels[c]), `채널 파일 CH${c + 1} 다름`));
  const cp = await decodePcmToChannelFiles(quad, path.join(ctx.dir, 'cp'), { start: 1.25, end: 3.5 });
  assert.equal(cp.startSec, part.startSec);
  cp.files.forEach((f, c) => assert.ok(same(readMonoF32(f, cp.frames), part.channels[c]), `부분 구간 채널 파일 CH${c + 1} 다름`));
});

test('CHUNK 채널별 라우드니스 측정기 = 한꺼번에 측정(1·2·4·6채널)', async () => {
  const { channels, sampleRate } = await decodePcm(quad);
  for (const xs of [channels.slice(0, 1), channels.slice(0, 2), channels, [...channels, channels[0], channels[1]]]) {
    const m = loudnessMeter(xs.length, sampleRate);
    xs.forEach((x, c) => m.add(c, x));
    assert.deepEqual(m.result(), measureLoudness(xs, sampleRate));
  }
  assert.deepEqual(loudnessMeter(0, 48000).result(), measureLoudness([], 48000));
});

test('CHUNK 4채널 렌더(채널별 값·키프레임·제거 성분) = 메모리에서 한꺼번에 처리한 결과, 작업 파일 안 남음', async () => {
  const params = { algorithm: 'nrs-spectral-attenuation-2', strength: 0, highpass_hz: 80, channels: [0, 2, 3], channel_params: [{ strength: 40 }, null, { strength_keyframes: [{ time_sec: 1, strength: 10 }, { time_sec: 5, strength: 90 }] }, { strength: 80, notch_hz: 60 }] };
  const before = await sha256File(quad);
  const p = createProject('chunk');
  await addSource(p, quad);
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  f.enabled = true;
  f.params = { ...f.params, ...params };
  const outDir = path.join(ctx.dir, 'out');
  fs.mkdirSync(outDir);
  const out = path.join(outDir, 'quad_restored.wav'), rem = path.join(outDir, 'quad.removed.wav');
  const report = await renderProject(p, out, { reportPath: path.join(outDir, 'quad.json'), removedOutput: rem });
  // 기준: 메모리 경로(미리듣기와 같은 processAudio)
  const src = await decodePcm(quad);
  const ref = processAudio(src.channels, src.sampleRate, f.params);
  const got = await decodePcm(out), gotRem = await decodePcm(rem);
  ref.channels.forEach((x, c) => assert.ok(same(got.channels[c], x), `CH${c + 1} 결과가 메모리 처리와 다름`));
  removedComponent(src.channels, ref.channels).forEach((x, c) => assert.ok(same(gotRem.channels[c], x), `CH${c + 1} 제거 성분이 다름`));
  assert.ok(same(got.channels[1], src.channels[1]), '끈 채널(CH2)이 바뀜');
  assert.deepEqual(report.pipeline.filter((s) => !s.startsWith('video')), ref.pipeline);
  assert.deepEqual(report.loudness, { source: measureLoudness(src.channels, src.sampleRate), output: measureLoudness(ref.channels, src.sampleRate) });
  assert.deepEqual(fs.readdirSync(outDir).filter((x) => x.startsWith('.')), [], '작업 파일이 남음');
  assert.equal(await sha256File(quad), before, '원본이 바뀜');
});
