// 인터레이스 4:2:0 흔들림 보정(D-059): 크로마 줄도 필드별로 번갈아 있다 — 필드끼리 섞이지 않고, 정수 이동은 같은 필드 줄을 정확히 옮긴다.
// 실제 P2 카드(1440×1080i H.264 4:2:0) 클립을 쓰기 위해 열었다. 렌더 끝까지는 P2 원본처럼 영상·음성이 다른 파일인 원본으로 확인한다
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspectSource } from '../engine/media_io.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { analyzeShake, warpFrame } from '../engine/stabilize.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { frameInterlace } from '../engine/video_render.mjs';

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-il420-')); });
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const W = 64, H = 64;
function frame(fill) {
  const f = pixelFormat('yuv420p', W, H, 'tv');
  const buf = Buffer.alloc(f.frameSize);
  const p = planesOf(buf, f);
  for (const [key, pw, ph] of [['y', W, H], ['u', f.cw, f.ch], ['v', f.cw, f.ch]]) for (let r = 0; r < ph; r++) for (let q = 0; q < pw; q++) p[key][r * pw + q] = fill(key, r, q);
  return { f, buf };
}
const plan = (c) => ({ zoom: 1, corr: [c, c] }); // 프레임 0의 두 필드에 같은 보정

test('IL420 아래 필드가 한 값이면 어떤 이동·회전·확대에도 그 값 그대로 — 위 필드 값이 섞이지 않는다', () => {
  // 위 필드(짝수 줄) = 무늬, 아래 필드(홀수 줄) = 77 — 휘도·크로마 모두
  const { f, buf } = frame((k, r, q) => (r % 2 ? 77 : 16 + ((r * 7 + q * 13 + (k === 'y' ? 0 : 50)) % 200)));
  for (const c of [[3.3, 5.2, 0, 0], [-2.7, 1.1, 0.02, 0], [1.5, -3.9, -0.015, 0.03]]) {
    const out = planesOf(warpFrame(buf, f, { zoom: 1.04, corr: [c, c] }, 0, { interlaced: true, tff: true }), f);
    const src = planesOf(buf, f);
    for (const [key, pw, ph] of [['y', W, H], ['u', f.cw, f.ch], ['v', f.cw, f.ch]]) {
      let lo = 255, hi = 0;
      for (let r = 0; r < ph; r += 2) for (let q = 0; q < pw; q++) { lo = Math.min(lo, src[key][r * pw + q]); hi = Math.max(hi, src[key][r * pw + q]); }
      for (let r = 0; r < ph; r++) for (let q = 0; q < pw; q++) {
        const v = out[key][r * pw + q];
        if (r % 2) assert.equal(v, 77, `${key} 아래 필드 ${r},${q} (보정 ${c})`);
        else assert.ok(v >= lo && v <= hi, `${key} 위 필드 ${r},${q} = ${v} (범위 ${lo}~${hi})`);
      }
    }
  }
});

test('IL420 정수 이동: 프레임 4줄·2픽셀 = 필드 휘도 2줄, 필드 크로마 1줄·1픽셀을 정확히 옮긴다', () => {
  const { f, buf } = frame((k, r, q) => (r * 31 + q * 7 + (k === 'u' ? 11 : k === 'v' ? 23 : 0)) % 251);
  const out = planesOf(warpFrame(buf, f, plan([2, 4, 0, 0]), 0, { interlaced: true, tff: true }), f);
  const src = planesOf(buf, f);
  // 출력 (r, q) = 원본 (r + 4, q + 2) — 휘도, 경계 2칸 안쪽
  for (let r = 4; r < H - 8; r++) for (let q = 2; q < W - 4; q++) assert.equal(out.y[r * W + q], src.y[(r + 4) * W + q + 2], `y ${r},${q}`);
  // 크로마: 같은 필드에서 1줄 아래(프레임 크로마 줄 +2), 1픽셀 오른쪽
  for (const k of ['u', 'v']) for (let r = 2; r < f.ch - 6; r++) for (let q = 1; q < f.cw - 3; q++) assert.equal(out[k][r * f.cw + q], src[k][(r + 2) * f.cw + q + 1], `${k} ${r},${q}`);
});

test('IL420 P2처럼 영상·음성이 다른 파일인 인터레이스 4:2:0 원본: 분석 → 흔들림 보정 렌더(영상 효과만) → 필드·프레임 수·음성 그대로', async () => {
  const ff = requireTool('ffmpeg');
  const video = path.join(dir, 'il420.mov'), audio = path.join(dir, 'il420.audio.wav');
  // 흔들리는 무늬(가로로 오가는 테스트 패턴)를 1080i처럼 위 필드 먼저 인터레이스 H.264 4:2:0으로
  let r = await run(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=60000/1001:duration=2', '-vf', "crop=288:224:16+12*sin(t*9):8+6*cos(t*7),tinterlace=interleave_top,setfield=tff,format=yuv420p", '-c:v', 'libx264', '-flags', '+ildct+ilme', '-x264opts', 'tff=1', video]);
  assert.equal(r.code, 0, r.stderr);
  r = await run(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2', '-c:a', 'pcm_s24le', audio]);
  assert.equal(r.code, 0, r.stderr);
  const il = await frameInterlace(video);
  assert.deepEqual(il, { interlaced: true, top_field_first: true });
  const before = [await sha256File(video), await sha256File(audio)];
  const p = createProject('il420');
  const src = await addSource(p, video, { info: await inspectSource({ path: video, audio: { path: audio } }), audio: { path: audio, sha256: await sha256File(audio) } });
  assert.equal(src.metadata.pix_fmt, 'yuv420p');
  const info = await inspectSource(src);
  const a = await analyzeShake(video, info.video[0], { interlaced: true, tff: true });
  a.source_sha256 = src.sha256;
  assert.equal(a.units, 'field');
  const st = p.clips[0].filters.find((x) => x.id === 'stabilize');
  Object.assign(st, { enabled: true, params: { ...st.params, mode: 'smooth', smoothing: 1, max_crop: 8, analysis: a } });
  const out = path.join(dir, 'il420_out.mkv');
  const rep = await renderProject(p, out);
  assert.deepEqual(rep.frame_check.interlace_output, { interlaced: true, top_field_first: true });
  assert.equal(rep.frame_check.output, rep.frame_check.decoded);
  // 영상 효과만 켰으므로 음성은 작업용 WAV 스트림 복사 — 패킷 내용·시각 검사가 그 WAV와 비교해 통과해야 한다
  assert.ok(rep.pipeline.includes('audio:stream-copy'), rep.pipeline.join(' | '));
  assert.ok(rep.frame_check.timestamps ? rep.frame_check.timestamps.audio_packets_verified > 0 : true);
  assert.deepEqual([await sha256File(video), await sha256File(audio)], before, '원본이 바뀜');
});
