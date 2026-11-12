// 흔들림 v2(D-077) — 알려진 카메라 움직임(합성 경로)으로 헤드룸·의도 동작·걷기·실패 처리 확인. 실제 영상의 부드러움 판정이 아님
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { analyzeShake, planStabilization } from '../engine/stabilize.mjs';
import { detectIntent, headroomDeficit, headroomPair, headTops, maskTopFn, planStabilizationV2 } from '../engine/stabilize_v2.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrames, frameInterlace, newChainStats, processChainFrame, videoChainSetup } from '../engine/video_render.mjs';

const W = 1920, H = 1080, FPS = 30;
// 단위마다 [tx, ty, rot, lscale, cut] (원본 px, 프레임 사이 이동)
function walk(n, { bob = 9, stepHz = 1.9, shock = 14, side = 2, tilt = 0.0015, seed = 3 } = {}) {
  let s = seed;
  const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
  const pos = Array.from({ length: n }, (_, i) => {
    const t = i / FPS, ph = 2 * Math.PI * stepHz * t;
    const y = bob * Math.sin(ph) + (Math.sin(ph) > 0.98 ? shock : 0); // 걸음마다 오르내림 + 착지 충격
    return [1.2 * i + side * Math.sin(2 * Math.PI * 0.9 * t) + r(), y + r(), tilt * Math.sin(2 * Math.PI * 0.95 * t)];
  });
  return pos.map((p, i) => (i ? [p[0] - pos[i - 1][0], p[1] - pos[i - 1][1], p[2] - pos[i - 1][2], 0, 0] : [0, 0, 0, 0, 1]));
}
const analysis = (motion, extra = {}) => ({ version: 2, units: 'frame', interlaced: false, width: W, height: H, fps_num: FPS, fps_den: 1, motion, ...extra });
const cum = (motion, d) => { let a = 0; return motion.map((m, i) => (i && !m[4] ? (a += m[d]) : (a = 0))); };
// 출력 화면의 남는 움직임 = 원래 누적 경로 − 보정. 빠른 떨림(±0.25초 평균 뺀 것) RMS
function residual(motion, plan, d, half = 7) {
  const c = cum(motion, d), out = c.map((v, i) => v - plan.corr[i][d]);
  let e = 0, k = 0;
  for (let i = half; i < out.length - half; i++) { let m = 0; for (let j = i - half; j <= i + half; j++) m += out[j]; e += (out[i] - m / (2 * half + 1)) ** 2; k++; }
  return Math.sqrt(e / k);
}
const headsAt = (n, box) => ({ detector: 'test', step: 5, samples: Array.from({ length: Math.ceil(n / 5) }, (_, k) => ({ n: k * 5, boxes: box ? (Array.isArray(box[0]) ? box : [box]) : [] })) });

test('STAB2 걷기: 같은 크롭 상한에서 세로 떨림이 줄고(인물 없음 확인), v1 경로와 같은 평활 강도', () => {
  const m = walk(300);
  const p = { mode: 'smooth', smoothing: 1.5, max_crop: 8, vertical: 80 };
  const v1 = planStabilization(analysis(m), p), v2 = planStabilizationV2(analysis(m), { ...p, heads_absent: true });
  const raw = residual(m, { corr: m.map(() => [0, 0, 0, 0]) }, 1), r1 = residual(m, v1, 1), r2 = residual(m, v2, 1);
  console.log(`세로 빠른 떨림 RMS: 원본 ${raw.toFixed(2)} → v1 ${r1.toFixed(2)} · v2 ${r2.toFixed(2)} px (크롭 v1 ${v1.crop_pct}% v2 ${v2.crop_pct}%)`);
  assert.ok(r2 < raw * 0.5, `v2 ${r2}`);
  assert.ok(v2.zoom <= 1 / (1 - 0.08) + 1e-9);
  assert.deepEqual(v2.excluded.auto, [], '걷기 오르내림을 의도한 동작으로 오인');
});

test('STAB2 헤드룸: 머리가 위쪽에 있으면 최종 출력 좌표에서 머리 위 여백 ≥ 원본(위반 0), 보호를 끄면 위반이 생기는 경우', () => {
  const m = walk(240, { bob: 14 });
  const box = [0.42, 0.12, 0.16, 0.25]; // 얼굴 상자: 머리 위 = 0.12 − 0.6·0.25 = −0.03 → 원본부터 머리카락이 잘림
  const box2 = [[0.2, 0.2, 0.12, 0.2], [0.6, 0.18, 0.12, 0.2]]; // 두 사람
  for (const [name, b] of [['잘린 머리', box], ['두 사람', box2]]) {
    const a = analysis(m, { heads: headsAt(240, b) });
    const on = planStabilizationV2(a, { max_crop: 12, vertical: 80 });
    let worst = Infinity;
    on.corr.forEach((c, i) => { const hp = headroomPair(c, on.zoom, on.heads[i], W, H); if (hp) worst = Math.min(worst, hp.out - hp.orig); assert.ok(headroomDeficit(c, on.zoom, on.heads[i], W, H) <= 1e-6, `${name} 단위 ${i}`); });
    assert.equal(on.headroom.violations, 0);
    const off = planStabilizationV2(a, { max_crop: 12, vertical: 80, headroom_protect: false });
    const heads = headTops(240, (u) => u, { W, H, fps: FPS, heads: a.heads });
    const bad = off.corr.filter((c, i) => headroomDeficit(c, off.zoom, heads[i], W, H) > 0).length;
    console.log(`${name}: 보호 켬 위반 0, 최소 (출력−원본) 헤드룸 ${(100 * worst).toFixed(2)}%p, 제한 ${on.headroom.limited}단위 · 보호 끔 위반 ${bad}/240단위 · 세로 떨림 켬 ${residual(m, on, 1).toFixed(2)} / 끔 ${residual(m, off, 1).toFixed(2)}px`);
    assert.ok(bad > 0, '시험 장면이 보호 조건을 건드리지 않음');
  }
});

test('STAB2 확인할 수 없는 구간은 위 가장자리를 자르지 않는다(검출 실패 ≠ 인물 없음), 신뢰 낮은 검출은 여유를 더', () => {
  const m = walk(120, { bob: 12 });
  const plan = planStabilizationV2(analysis(m), { max_crop: 10, vertical: 80 }); // heads 없음
  assert.equal(plan.headroom.unknown, 120);
  plan.corr.forEach((c, i) => { const hp = headroomPair(c, plan.zoom, plan.heads[i], W, H); assert.ok(hp.out >= -0.0021, `단위 ${i} 위가 잘림 ${hp.out}`); });
  const dense = headTops(30, (u) => u, { W, H, fps: FPS, heads: headsAt(30, [0.4, 0.3, 0.1, 0.2]) });
  const sparse = headTops(30, (u) => u, { W, H, fps: FPS, heads: { samples: [{ n: 0, boxes: [[0.4, 0.3, 0.1, 0.2]] }, { n: 5, boxes: [] }] } });
  assert.ok(sparse[2].top < dense[2].top, '한쪽에서만 잡힌 얼굴에 여유를 더 두지 않음');
});

test('STAB2 의도한 동작: 급한 팬·줌은 자동으로 그 성분만 보정 제외(팬 → 가로·회전 0, 줌 → 크기 0 — 크기·방향·타이밍 그대로), 걷기·충격은 제외 안 함, 전환은 완만', () => {
  const n = 300, m = walk(n, { bob: 6 });
  for (let i = 90; i < 135; i++) m[i][0] += 40; // 1.5초 오른쪽 팬(40px/프레임)
  for (let i = 200; i < 230; i++) m[i][3] += 0.006; // 1초 줌인
  const a = analysis(m, { heads: headsAt(n, [0.45, 0.35, 0.1, 0.18]) });
  const plan = planStabilizationV2(a, { max_crop: 10, vertical: 80 });
  const auto = plan.excluded.auto;
  console.log('자동 보정 제외:', JSON.stringify(auto));
  const covers = (a0, b0, k) => auto.some(([a, b, kind]) => kind === k && a <= a0 && b >= b0);
  assert.ok(covers(92, 133, 'pan'), '팬 누락');
  assert.ok(covers(202, 228, 'zoom'), '줌 누락');
  const falsePos = auto.filter(([a, b]) => b < 85 || (a > 140 && b < 195) || a > 240);
  assert.deepEqual(falsePos, [], '걷기 구간 오탐');
  // 팬 안: 가로·회전 보정 0(팬의 크기·속도·시작·정지 그대로), 세로 떨림은 계속 보정. 줌 안: 크기 보정 0
  for (let i = 92; i < 134; i++) { assert.equal(plan.corr[i][0], 0, `팬 가로 ${i}`); assert.equal(plan.corr[i][2], 0, `팬 회전 ${i}`); }
  for (let i = 202; i < 229; i++) assert.equal(plan.corr[i][3], 0, `줌 크기 ${i}`);
  // 경계 화면 튐: 보정량 변화가 이웃 걷기 구간의 최대 변화보다 크지 않음
  const jump = (i) => Math.hypot(plan.corr[i][0] - plan.corr[i - 1][0], plan.corr[i][1] - plan.corr[i - 1][1]);
  let walkMax = 0; for (let i = 20; i < 70; i++) walkMax = Math.max(walkMax, jump(i));
  let edgeMax = 0; for (const [a0, b0] of auto) for (const i of [a0 - 15, a0 - 1, a0, b0 + 1, b0 + 15].flatMap((c) => [c, c + 1])) if (i > 0 && i < n) edgeMax = Math.max(edgeMax, jump(i));
  console.log(`경계 보정량 변화 최대 ${edgeMax.toFixed(2)}px · 걷기 구간 ${walkMax.toFixed(2)}px · 확대 ${plan.zoom}`);
  assert.ok(edgeMax <= walkMax * 1.5 + 0.5, `경계 튐 ${edgeMax} > ${walkMax}`);
});

test('STAB2 수동 보정 제외: 구간 안은 원본 변환 그대로(보정 0), 경로 드리프트가 넘어가지 않음, 확대는 클립 하나', () => {
  const m = walk(200);
  const plan = planStabilizationV2(analysis(m), { max_crop: 8, heads_absent: true, exclude_ranges: [[60, 99]], auto_intent: false });
  for (let i = 60; i <= 99; i++) assert.deepEqual(plan.corr[i], [0, 0, 0, 0]); // 인물 없음 확인 → 헤드룸 오프셋도 없음
  assert.deepEqual(plan.excluded.manual, [[60, 99]]);
  assert.ok(Math.abs(plan.corr[59][1]) < 3 && Math.abs(plan.corr[100][1]) < 3, '경계 바로 밖 보정이 큼');
  assert.equal(typeof plan.zoom, 'number');
});

test('STAB2 분석 실패: 0.2초 이하 실패는 앞뒤 움직임으로 이어 경로를 끊지 않고, 긴 실패는 보정 해제, 장면 전환은 끊음', () => {
  const m = walk(200);
  for (const i of [50, 51, 52]) m[i] = [0, 0, 0, 0, 1];
  for (let i = 120; i < 140; i++) m[i] = [0, 0, 0, 0, 1];
  m[170] = [0, 0, 0, 0, 1];
  const kind = { 50: 'fail', 51: 'fail', 52: 'fail', 170: 'scene' };
  for (let i = 120; i < 140; i++) kind[i] = 'fail';
  const plan = planStabilizationV2(analysis(m, { cut_kind: kind }), { max_crop: 8, heads_absent: true, auto_intent: false });
  assert.deepEqual(plan.excluded.bridged_fail, [[50, 52]]);
  assert.deepEqual(plan.excluded.long_fail, [[120, 139]]);
  for (let i = 120; i < 140; i++) assert.deepEqual(plan.corr[i], [0, 0, 0, 0]);
  const old = planStabilizationV2(analysis(m), { max_crop: 8, heads_absent: true, auto_intent: false }); // 기록 없음 = 예전처럼 모두 끊음
  assert.ok(plan.segments < old.segments, `${plan.segments} ≥ ${old.segments}`);
});

test('STAB2 이동·회전·확대 누적: 값 더하기와 변환 행렬 합성의 차이(기록)', () => {
  // 닮음 변환을 프레임마다 합성한 정확한 경로와, 성분별로 더한 경로의 위치 차이(화면 모서리) — 작은 회전에서 얼마나 되는지
  const m = walk(300, { tilt: 0.004 });
  for (const x of m) x[3] += 0.0005;
  let A = 1, B = 0, tx = 0, ty = 0, worst = 0;
  const add = [0, 0, 0, 0];
  for (let i = 1; i < m.length; i++) {
    const [dx, dy, dr, dl] = m[i], s = Math.exp(dl), a = Math.cos(dr) * s, b = Math.sin(dr) * s;
    [A, B, tx, ty] = [a * A - b * B, b * A + a * B, a * tx - b * ty + dx, b * tx + a * ty + dy];
    for (let d = 0; d < 4; d++) add[d] += m[i][d];
    const sa = Math.exp(add[3]), aa = Math.cos(add[2]) * sa, ba = Math.sin(add[2]) * sa;
    for (const [x, y] of [[-W / 2, -H / 2], [W / 2, H / 2]]) worst = Math.max(worst, Math.hypot(A * x - B * y + tx - (aa * x - ba * y + add[0]), B * x + A * y + ty - (ba * x + aa * y + add[1])));
  }
  console.log(`10초 누적 뒤 모서리 위치 차이 최대 ${worst.toFixed(1)}px(값 더하기 vs 행렬 합성)`);
  assert.ok(Number.isFinite(worst));
});

test('STAB2 사용자 머리 보호 마스크(head1): 타원 위쪽 끝을 머리 위로', () => {
  const fn = maskTopFn({ type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.3, rx: 0.05, ry: 0.1, angle: 0 }] }, W, H);
  const t = fn(10);
  assert.ok(Math.abs(t.top - (0.3 - 0.1) * H) < 1e-6);
  const a = analysis(walk(60, { bob: 14 }));
  const plan = planStabilizationV2(a, { max_crop: 10, vertical: 80 }, { manualTop: fn });
  assert.equal(plan.headroom.manual, 60);
  plan.corr.forEach((c, i) => assert.ok(headroomDeficit(c, plan.zoom, plan.heads[i], W, H) <= 1e-6));
});

// ---------------------------------------------------------------- 실제 렌더 경로
let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-stab2-')); });
after(() => fs.rmSync(dir, { recursive: true, force: true }));
test('STAB2 렌더: 수동 제외 구간 프레임은 원본과 같은 위치(확대만), 미리보기 = 렌더, 병렬 = 단일, 프레임 수·원본 SHA-256, 저장·재열기', async () => {
  const w = 320, h = 180, N = 30, f = pixelFormat('yuv420p', w, h, 'tv');
  const off = Array.from({ length: N }, (_, i) => [Math.round(3 * Math.sin(i * 1.3)), Math.round(3 * Math.sin(i * 1.7))]);
  const hash = (x, y) => { let v = Math.imul(x + 100, 73856093) ^ Math.imul(y + 100, 19349663); v ^= v >>> 13; return v & 255; };
  const raw = path.join(dir, 's.yuv'), input = path.join(dir, 's.mkv');
  fs.writeFileSync(raw, Buffer.concat(off.map(([ox, oy]) => { const b = Buffer.alloc(f.frameSize), p = planesOf(b, f); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.y[y * w + x] = 16 + (hash(x + ox, y + oy) % 200); p.u.fill(128); p.v.fill(128); return b; })));
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${w}x${h}`, '-framerate', '30', '-i', raw, '-c:v', 'ffv1', input]);
  assert.equal(r.code, 0, r.stderr);
  const p = createProject('stab2');
  const src = await addSource(p, input);
  const info = await inspect(input), v = info.video[0], il = await frameInterlace(input);
  const a = await analyzeShake(input, v, { totalFrames: N, interlaced: il.interlaced, tff: il.top_field_first });
  a.source_sha256 = src.sha256;
  const st = p.clips[0].filters.find((x) => x.id === 'stabilize');
  // v2 렌더 재현 시험 — 새 프로젝트 기본은 v3(D-080)이라 v2를 명시한다
  assert.equal(st.params.algorithm, 'nrs-stabilize-4');
  Object.assign(st, { enabled: true, params: { ...st.params, algorithm: 'nrs-stabilize-2', max_crop: 8, heads_absent: true, exclude_ranges: [[10, 17]], analysis: a } });
  const pf = path.join(dir, 'p.json');
  saveProject(p, pf);
  const q = loadProject(pf);
  assert.deepEqual(q.clips[0].filters.find((x) => x.id === 'stabilize').params.exclude_ranges, [[10, 17]]);
  const before = await sha256File(input);
  const out = path.join(dir, 'o.mkv');
  const rep = await renderProject(q, out, {});
  assert.equal(await sha256File(input), before);
  assert.equal(rep.frame_check.output, N);
  assert.ok(rep.pipeline.some((s) => s.includes('nrs-stabilize-2') && s.includes('excluded(manual 1')), rep.pipeline.join(' | '));
  const chain = await videoChainSetup(q, q.clips[0], info, { strict: true });
  const outFrames = (await decodeFrames(out, (await inspect(out)).video[0], 0, N)).frames;
  for (const n of [5, 12, 25]) {
    const { frames } = await decodeFrames(input, v, n, 1);
    assert.ok(processChainFrame(chain, frames, 0, n, newChainStats(chain)).equals(outFrames[n]), `프레임 ${n}`);
    if (n === 12) assert.deepEqual(chain.steps.stabilize.plan.corr[12], [0, 0, 0, 0]);
  }
  const prev = process.env.NRS_THREADS;
  process.env.NRS_THREADS = '1';
  try {
    const o1 = path.join(dir, 'o1.mkv');
    await renderProject(q, o1, {});
    const single = (await decodeFrames(o1, (await inspect(o1)).video[0], 0, N)).frames;
    single.forEach((b, i) => assert.ok(b.equals(outFrames[i]), `프레임 ${i} 병렬 ≠ 단일`));
  } finally { if (prev === undefined) delete process.env.NRS_THREADS; else process.env.NRS_THREADS = prev; }
});
