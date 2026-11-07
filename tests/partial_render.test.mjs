// 부분 구간 복구 렌더(D-107): 클립 in/out 프레임만 처리 — 같은 프레임은 전체 렌더 결과와 바이트 같고(시간축 이웃 포함),
// 음성은 같은 구간을 표본 그대로 잘라 0초에 둔다. 구간 시작·끝 가장자리(이웃이 원본 끝에서 잘림)·앞 키프레임 찾아가기 경로를 모두 본다.
// 고정 간격이 아닌 영상·범위 밖 구간은 거부한다. 합성 시험 자료만 쓴다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { sha256File } from '../engine/hash.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool } from '../engine/tools.mjs';

let dir, ffmpeg, mxf, vfr, srcSha, full;
const SR = 48000, FPS = 30000 / 1001;
const ff = (args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true, maxBuffer: 1 << 30 });
const fx = (p, id) => p.clips[0].filters.find((x) => x.id === id);
const videoFx = (p) => {
  Object.assign(fx(p, 'video_denoise'), { enabled: true, params: { algorithm: 'nrs-temporal-spatial-2', strength: 40, chroma: 40, spatial: 20, temporal_radius: 2, mix: 100 } });
  Object.assign(fx(p, 'white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-3', temperature: -10, tint: 0, assume_color: 'bt709', regions: [] } });
};
// 프레임마다 내용 해시(디코드한 화소)
const frameHashes = (file) => String(ff(['-i', file, '-map', '0:v', '-f', 'framemd5', '-'])).split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').at(-1).trim());
const pcm16 = (file) => { const b = ff(['-i', file, '-map', '0:a:0', '-f', 's16le', '-acodec', 'pcm_s16le', '-']); return new Int16Array(b.buffer, b.byteOffset, b.length / 2); };
async function project(name, file, range) {
  const p = createProject(name);
  await addSource(p, file);
  videoFx(p);
  if (range) { p.clips[0].in_frame = range[0]; p.clips[0].out_frame_exclusive = range[1]; }
  return p;
}

before(async () => {
  ffmpeg = requireTool('ffmpeg');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-partial-'));
  mxf = path.join(dir, 'src.mxf'); vfr = path.join(dir, 'vfr.mkv');
  // 방송형 MPEG-2 4:2:2 인터레이스(긴 GOP, B프레임) + 분홍 잡음 음성 10초 = 300프레임
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001', '-f', 'lavfi', '-i', `anoisesrc=color=pink:seed=3:sample_rate=${SR}:amplitude=0.3`, '-t', '10',
    '-vf', 'format=yuv422p,setfield=tff', '-flags', '+ildct+ilme', '-c:v', 'mpeg2video', '-b:v', '6M', '-g', '15', '-bf', '2', '-c:a', 'pcm_s16le', '-ac', '1', '-f', 'mxf', mxf]);
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30', '-t', '3', '-vf', "setpts='if(lt(N,30),N/30,1+(N-30)/15)/TB',format=yuv422p", '-fps_mode', 'passthrough', '-c:v', 'ffv1', vfr]);
  srcSha = await sha256File(mxf);
  const out = path.join(dir, 'full.mkv');
  await renderProject(await project('full', mxf), out);
  full = { video: frameHashes(out), audio: pcm16(mxf) };
  assert.equal(full.video.length, 300);
});
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

for (const [a, b, what] of [[5, 60, '시작 가장자리(이웃이 원본 처음에서 잘림)'], [200, 290, '앞 키프레임으로 찾아가기(3초 넘게 뒤)'], [250, 300, '끝 가장자리(원본 마지막 프레임까지)']]) {
  test(`PR-${a}: ${what} — 구간 프레임 = 전체 렌더 같은 프레임(바이트 같음), 음성 = 원본 같은 구간 표본, 원본 불변`, async () => {
    const out = path.join(dir, `part_${a}.mkv`);
    const rep = await renderProject(await project(`p${a}`, mxf, [a, b]), out);
    const got = frameHashes(out);
    assert.equal(got.length, b - a);
    const diff = got.findIndex((h, i) => h !== full.video[a + i]);
    assert.equal(diff, -1, `프레임 ${a + diff}이 전체 렌더와 다름`);
    assert.equal(rep.frame_check.output, b - a);
    assert.deepEqual(rep.range_frames, { in: a, out_exclusive: b, full: false });
    assert.ok(rep.pipeline.some((x) => x.startsWith(`range:source frames ${a}~${b - 1}`)), rep.pipeline.join(' | '));
    assert.ok(rep.pipeline.some((x) => x.startsWith('audio:source-pcm range-trim')));
    // 음성: 구간 시작 표본부터 그대로(값을 바꾸지 않음), 길이 = 구간(원본 끝에서는 원본 음성 끝까지)
    const pa = pcm16(out), s0 = Math.round((a / FPS) * SR), s1 = Math.min(full.audio.length, Math.round((b / FPS) * SR));
    assert.equal(pa.length, s1 - s0);
    let bad = -1;
    for (let i = 0; i < pa.length; i++) if (pa[i] !== full.audio[s0 + i]) { bad = i; break; }
    assert.equal(bad, -1, `음성 표본 ${bad}이 원본과 다름`);
    assert.ok(Math.abs(rep.frame_check.audio.output_start_seconds) < 0.0006);
    assert.equal(await sha256File(mxf), srcSha);
    assert.ok(rep.sources.every((s) => s.unchanged));
  });
}

test('PR-audio: 음성 효과를 켠 부분 구간 — 처리 음성이 구간 길이·0초 시작, 영상 프레임은 전체 렌더와 같음', async () => {
  const p = await project('pa', mxf, [120, 180]);
  Object.assign(fx(p, 'audio_restore'), { enabled: true });
  fx(p, 'audio_restore').params.highpass_hz = 80;
  const out = path.join(dir, 'part_audio.mkv');
  const rep = await renderProject(p, out);
  const got = frameHashes(out);
  assert.deepEqual(got, full.video.slice(120, 180));
  const n = Math.round((180 / FPS) * SR) - Math.round((120 / FPS) * SR);
  assert.equal(rep.frame_check.audio.samples_output, n);
  assert.ok(Math.abs(rep.frame_check.audio.output_start_seconds) < 0.0006);
  assert.ok(rep.pipeline.some((x) => /highpass/i.test(x)) || rep.audio_stats, '음성 처리 기록');
});

// 실제 P2 카드(D-115)에서 찾음: 자동 제안의 잡음 샘플이 작업 구간 밖이면 구간 렌더가 BAD_PARAM으로 거부됐다.
// 이제 원본 음성 전체를 전체 렌더와 같게 처리하고 구간만 잘라 낸다 → 전체 렌더 결과의 그 구간과 표본까지 같다
test('PR-noise: 잡음 샘플이 구간 밖 — 구간 음성 = 전체 렌더 같은 구간(표본 같음), 영상 프레임도 같음', async () => {
  const ap = { algorithm: 'nrs-spectral-attenuation-2', strength: 60, noise_profile: { start_sec: 0.5, end_sec: 1.5 }, tonal_suppress: 40 };
  const withAudio = async (name, range) => { const p = await project(name, mxf, range); Object.assign(fx(p, 'audio_restore'), { enabled: true, params: { ...fx(p, 'audio_restore').params, ...ap } }); return p; };
  const f32 = (file) => { const b = ff(['-i', file, '-map', '0:a:0', '-f', 'f32le', '-acodec', 'pcm_f32le', '-']); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
  const fullOut = path.join(dir, 'full_noise.mkv'), partOut = path.join(dir, 'part_noise.mkv');
  await renderProject(await withAudio('fn', null), fullOut);
  // 원래 클립(원본 전체 300프레임)이 문맥 — 복구 화면 구간 렌더가 넘기는 것과 같게
  const rep = await renderProject(await withAudio('pn', [200, 260]), partOut, { contextClip: { in_frame: 0, out_frame_exclusive: 300 } });
  assert.equal(rep.audio_time.context?.reason, 'noise_profile');
  const fa = f32(fullOut), pa = f32(partOut), s0 = Math.round((200 / FPS) * SR);
  assert.equal(pa.length, Math.round((260 / FPS) * SR) - s0);
  let bad = -1;
  for (let i = 0; i < pa.length; i++) if (pa[i] !== fa[s0 + i]) { bad = i; break; }
  assert.equal(bad, -1, `음성 표본 ${bad}이 전체 렌더와 다름`);
  assert.deepEqual(frameHashes(partOut), full.video.slice(200, 260));
  assert.ok(Math.abs(rep.frame_check.audio.output_start_seconds) < 0.0006);
  // 구간 안의 잡음 샘플이면 예전처럼 구간만 처리(문맥 없음)
  const inside = await withAudio('pi', [10, 70]);
  fx(inside, 'audio_restore').params.noise_profile = { start_sec: 0.5, end_sec: 1.5 };
  const r2 = await renderProject(inside, path.join(dir, 'part_inside.mkv'), { contextClip: { in_frame: 0, out_frame_exclusive: 300 } });
  // 원래 클립을 모르면(contextClip 없음) 클립 밖 잡음 샘플은 예전처럼 거부
  await assert.rejects(renderProject(await withAudio('pq', [200, 260]), path.join(dir, 'part_nocontext.mkv')), { code: 'BAD_PARAM' });
  assert.equal(r2.audio_time.context, undefined);
  assert.equal(await sha256File(mxf), srcSha);
  assert.ok(fs.readdirSync(dir).every((n) => !n.includes('.audio') && !n.endsWith('.ctx')), '임시 파일 없음');
});

test('PR-reject: 고정 간격이 아닌 영상·원본 밖 구간은 부분 렌더를 거부하고 임시 파일을 남기지 않는다', async () => {
  await assert.rejects(renderProject(await project('vfr', vfr, [10, 40]), path.join(dir, 'vfr_part.mkv')), { code: 'TIMESTAMP_UNSUPPORTED' });
  await assert.rejects(renderProject(await project('oob', mxf, [250, 301]), path.join(dir, 'oob.mkv')), { code: 'BAD_RANGE' });
  assert.ok(!fs.readdirSync(dir).some((x) => x.startsWith('.vfr_part') || x.startsWith('.oob')));
});
