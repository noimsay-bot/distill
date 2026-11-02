// 미리듣기 구간 밖 잡음 샘플(채널별) 회귀 시험: 디코드 끝을 잡음 샘플 끝에 딱 맞추면 AAC 디코드가 표본 1개 적게 나올 때
// "잡음 샘플 구간이 클립 범위를 벗어났습니다"로 미리듣기가 거부됐다(실제 영상: CH1 잡음 88.3~89.3초, 미리듣기 0~10초).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { processAudio } from '../engine/audio.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { previewAudio } from '../engine/preview.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-npe-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('구간 밖 채널별 잡음 샘플: 끝 시각이 여러 값이어도 미리듣기가 거부되지 않고 처리된다(AAC 44.1kHz 스테레오)', async () => {
  const file = path.join(dir, 'a.m4a');
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=r=44100:a=0.02:seed=3', '-f', 'lavfi', '-i', 'sine=f=300:r=44100', '-filter_complex', '[0][1]amix=2,aformat=channel_layouts=stereo', '-t', '12', '-c:a', 'aac', '-b:a', '128k', file]);
  assert.equal(r.code, 0, r.stderr);
  const p = createProject('npe');
  await addSource(p, file);
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  const fails = [];
  for (const end of [4.3, 6.37, 7.1, 8.3, 9.3, 10.9, 11.3]) {
    Object.assign(f, { enabled: true, params: { ...f.params, channels: [0, 1], channel_params: [{ strength: 35, noise_profile: { start_sec: end - 1, end_sec: end } }, { strength: 30, noise_profile: { start_sec: 2.6, end_sec: 3.6 } }] } });
    try {
      // 0.5초부터: 이 시험 파일은 0초에서 자르면 AAC 앞부분 표본 수가 따로 어긋난다(이 시험의 대상 아님)
      const pv = await previewAudio(p, { start: 0.5, duration: 2, outDir: path.join(dir, `pv_${end}`) });
      assert.ok(pv.active && pv.samples > 0);
    } catch (e) { fails.push(`${end}: ${e.code} ${e.message}`); }
  }
  assert.deepEqual(fails, []);
});

// 먼 잡음 샘플: 예전에는 "미리듣기 구간에서 너무 멉니다"로 거부돼 클립 뒤쪽에서는 복구음을 들을 수 없었다(화면은 원본 소리만 재생).
// 이제 잡음 샘플 조각만 따로 읽어 붙여 처리한다 — 클립 전체를 한 번에 처리한 결과(렌더 방식)와 같은 시각끼리 비교한다
test('잡음 샘플이 120초보다 멀어도 미리듣기가 처리되고, 클립 전체 처리 결과와 거의 같다', async () => {
  const sr = 16000, seconds = 200, n = sr * seconds, x = new Float32Array(n);
  let s = 11;
  for (let i = 0; i < n; i++) { s = (s * 16807) % 2147483647; x[i] = 0.03 * (s / 2147483647 - 0.5); }
  for (let t = 10; t < seconds; t += 7) for (let i = t * sr; i < (t + 2) * sr; i++) x[i] += 0.2 * Math.sin((2 * Math.PI * 440 * i) / sr);
  const raw = path.join(dir, 'far.f32'), file = path.join(dir, 'far.wav');
  fs.writeFileSync(raw, Buffer.from(x.buffer));
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(sr), '-ac', '1', '-i', raw, '-c:a', 'pcm_f32le', file]);
  assert.equal(r.code, 0, r.stderr);
  const p = createProject('far');
  await addSource(p, file);
  const f = p.clips[0].filters.find((q) => q.id === 'audio_restore');
  Object.assign(f, { enabled: true, params: { ...f.params, strength: 60, noise_profile: { start_sec: 5, end_sec: 6 } } });
  const pv = await previewAudio(p, { start: 180, duration: 4, outDir: path.join(dir, 'pv_far') });
  assert.ok(pv.warnings.some((w) => w.code === 'PREVIEW_NOISE_SPLICED'));
  assert.ok(Math.abs(pv.start - 180) < 1 / sr && Math.abs(pv.end - 184) < 1 / sr, `${pv.start}~${pv.end}`);
  const got = (await decodePcm(pv.files.processed)).channels[0];
  const ref = processAudio([x], sr, f.params, { clipStartSec: 0 }).channels[0].subarray(180 * sr, 184 * sr);
  let e = 0, rem = 0;
  for (let i = 0; i < ref.length; i++) { e += (got[i] - ref[i]) ** 2; rem += (x[180 * sr + i] - ref[i]) ** 2; }
  const db = 10 * Math.log10(e / rem);
  console.log(`  전체 처리와 차이: 제거 성분 대비 ${db.toFixed(1)}dB`);
  assert.ok(rem > 0 && db < -30, `차이 ${db.toFixed(1)}dB`);
});
