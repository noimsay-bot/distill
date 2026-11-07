// 노이즈 v2 블록 정합 빠르게(D-113): 결과는 바뀌지 않는다.
//  - 정합 계산 정리(한 배열형, 한계 넘은 후보 줄 단위로 멈춤, 1/4 후보 한 번 만들기, 2차 반복 사이 같은 후보 값 기억): 바꾸기 전 코드(D-112 커밋 b8bc938)와 mv·sad 바이트 같음
//  - 정지 프레임 미리보기의 이웃 정합을 작업자 여러 개로: 차례로 계산한 것과 그림·통계 같음
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { blockMotion, denoiseMotionNeighbors } from '../engine/denoise.mjs';
import { pixelFormat } from '../engine/exposure.mjs';
import { createFramePreview } from '../engine/frame_preview.mjs';
import { inspect } from '../engine/media_io.mjs';
import { createMotionPool } from '../engine/motion_pool.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';

function synth(W, H, shift, deep, seed0) {
  let seed = seed0;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const a = new Uint16Array(W * H);
  for (let i = 0; i < a.length; i++) {
    const x = i % W, y = Math.floor(i / W);
    a[i] = Math.max(0, Math.min(deep ? 1023 : 255, Math.round((deep ? 512 : 128) + (deep ? 160 : 40) * Math.sin((x + shift) / 9) * Math.cos((y + shift / 2) / 13) + (rnd() - 0.5) * (deep ? 60 : 15))));
  }
  return a;
}
const hashOf = (m) => crypto.createHash('sha256').update(Buffer.from(m.mv.buffer)).update(Buffer.from(m.sad.buffer)).digest('hex').slice(0, 16);
// [W, H, 10bit, 옵션, 바꾸기 전 코드의 해시]
const CASES = [
  [320, 180, false, { evenY: true }, '965ba6b94b1bd01c'], // 인터레이스(짝수 세로 이동)
  [256, 144, true, {}, '36ef7e0e1cdf78c3'],
  [320, 176, true, { dc: true }, '5fc676f329c605fb'], // 자동 제안의 잡음 추정(블록 평균 차 뺌)
  [2560, 160, false, {}, '23aa3a5c8e8aee78'], // 32 블록(폭 2048 넘음)
];

test('MV-113-1 정합 결과 = 바꾸기 전 코드(mv·sad 해시 고정)', () => {
  for (const [W, H, deep, opts, want] of CASES) {
    const m = blockMotion(synth(W, H, 0, deep, 7), synth(W, H, 5, deep, 11), W, H, opts);
    assert.equal(hashOf(m), want, `${W}x${H} ${JSON.stringify(opts)}`);
  }
});

test('MV-113-2 작업자로 나눠 찾은 정합 = 이 스레드에서 찾은 정합', async () => {
  const pool = createMotionPool({ size: 3 });
  try {
    const jobs = CASES.map(([W, H, deep, opts]) => [synth(W, H, 0, deep, 7), synth(W, H, 5, deep, 11), W, H, opts]);
    const par = await Promise.all(jobs.map(([a, b, W, H, o]) => pool.run(a, b, W, H, o)));
    jobs.forEach(([a, b, W, H, o], i) => {
      const loc = blockMotion(a, b, W, H, o);
      assert.ok(Buffer.from(par[i].mv.buffer).equals(Buffer.from(loc.mv.buffer)), `mv ${i}`);
      assert.ok(Buffer.from(par[i].sad.buffer).equals(Buffer.from(loc.sad.buffer)), `sad ${i}`);
      assert.deepEqual([par[i].B, par[i].bw, par[i].bh], [loc.B, loc.bw, loc.bh]);
    });
    // 넘긴 입력은 복사본 — 원래 배열은 그대로 쓸 수 있다
    assert.equal(jobs[0][0].length, 320 * 180);
  } finally { pool.close(); }
});

test('MV-113-3 이웃 목록 = v2가 정합할 이웃(강도·색 0이면 없음)', () => {
  const f = pixelFormat('yuv420p', 64, 32, 'tv');
  const frame = (v) => { const b = Buffer.alloc(64 * 32 * 1.5, 128); b.fill(v, 0, 64 * 32); return b; };
  const frames = [frame(100), frame(101), frame(102), frame(103), frame(104)];
  const p = { algorithm: 'nrs-temporal-spatial-2', strength: 40, chroma: 0, spatial: 0, temporal_radius: 2, mix: 100 };
  assert.deepEqual(denoiseMotionNeighbors(frames, 2, f, p), [1, 0, 3, 4]);
  assert.deepEqual(denoiseMotionNeighbors(frames, 2, f, { ...p, temporal_radius: 1 }), [1, 3]);
  assert.deepEqual(denoiseMotionNeighbors(frames, 2, f, { ...p, strength: 0 }), []);
  // 장면 전환(밝기 급변)에서 끊는다
  frames[3] = frame(240);
  assert.deepEqual(denoiseMotionNeighbors(frames, 2, f, p), [1, 0]);
});

let ctx;
before(async () => { ctx = await makeContext(); });
after(() => { if (ctx) cleanupContext(ctx); });

test('MV-113-4 정지 프레임 미리보기: 작업자로 나눈 정합 = 차례로 계산(그림·통계 같음)', async () => {
  const file = ctx.files.video422; // 10bit 4:2:2 인터레이스
  const info = await inspect(file);
  const p = createProject('dn');
  await addSource(p, file);
  const d = p.clips[0].filters.find((x) => x.id === 'video_denoise');
  Object.assign(d, { enabled: true, params: { ...d.params, algorithm: 'nrs-temporal-spatial-2', strength: 40, chroma: 40, spatial: 20, temporal_radius: 2, mix: 100 } });
  const par = createFramePreview(), seq = createFramePreview({ motionWorkers: 0 });
  try {
    for (const n of [4, 6]) {
      const a = await par.render(p, n, { info, maxWidth: 200 });
      const b = await seq.render(p, n, { info, maxWidth: 200 });
      assert.ok(a.images.processed.equals(b.images.processed), `처리 PNG ${n}`);
      assert.deepEqual(a.stats, b.stats, `통계 ${n}`);
      assert.equal(a.cache.motion_computes, b.cache.motion_computes, '새로 찾은 정합 수 같음');
      assert.ok(a.timings_ms.motion >= 0, '작업자 정합 단계가 있다');
    }
    // 값만 바꾸면 정합 재사용(작업자도 다시 안 돌림)
    d.params = { ...d.params, strength: 70 };
    const again = await par.render(p, 4, { info, maxWidth: 200 });
    assert.equal(again.cache.motion_computes, 0);
    assert.equal(again.cache.motion_hits, 4);
    assert.equal(again.timings_ms.motion, undefined);
  } finally { par.close(); seq.close(); }
});
