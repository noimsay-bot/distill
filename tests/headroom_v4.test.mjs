// D-096 흔들림 v4: 헤드룸 보호 = "보정 때문에 머리끝이 화면 밖으로 잘리지 않음"(머리 위 여백은 줄어도 됨), 새 프로젝트 기본 꺼짐.
// v3의 "출력 여백 ≥ 원본 여백"은 확대(크롭)하면 창을 맨 위에 붙여야 해서 머리가 위쪽에 있으면 세로 보정이 사실상 꺼졌다
// (실제 P2 0155D5: 세로 떨림 16.0 → 14.5px). 같은 경로에서 v4는 세로 떨림을 잡고, 머리 위는 변환 식과 실제 워프 픽셀 모두에서 화면 안이어야 한다.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { defaultFilters } from '../engine/project_store.mjs';
import { warpFrame } from '../engine/stabilize.mjs';
import { STAB_ALGORITHM_V4, headroomPair, planStabilizationV2 } from '../engine/stabilize_v2.mjs';

const FPS = 30, N = 300, EPS = 1e-6;
// 어깨에 메고 걷기: 세로 떨림이 크고 가로·회전·크기도 조금
function motion(W, H) {
  const k = H / 1080, m = [[0, 0, 0, 0, 1]];
  for (let n = 1; n < N; n++) m.push([3 * k * Math.sin(n * 0.9), 10 * k * Math.cos(n * 0.6) + 4 * k * Math.sin(n * 1.7), 0.002 * Math.sin(n * 0.5), 0.0015 * Math.sin(n * 0.7), 0]);
  return { version: 2, units: 'frame', interlaced: false, width: W, height: H, fps_num: FPS, fps_den: 1, motion: m };
}
const CASES = {
  near: { manual: () => ({ top: 60, xs: [-240, 240] }) }, // 머리가 위쪽(여백 60px) — v3면 세로 보정이 막히던 경우
  tiny: { manual: () => ({ top: 3, xs: [-240, 240] }) },
  touch: { manual: () => ({ top: 0, xs: [-240, 240] }) },
  moving: { manual: (n) => ({ top: Math.max(0, 120 + 110 * Math.sin(n * 0.05)), xs: [-300 + n, 100 + n] }) },
  two: { heads: () => [[0.15, 0.2, 0.1, 0.18], [0.62, 0.12, 0.12, 0.2]] },
  lost: { heads: (n) => (n >= 100 && n < 200 ? [] : [[0.42, 0.18, 0.14, 0.24]]) },
};
const autoHeads = (fn) => ({ detector: 'test', step: 5, samples: Array.from({ length: N / 5 }, (_, k) => ({ n: k * 5, boxes: fn(k * 5) })) });
function plan(W, H, name, algorithm, extra = {}) {
  const c = CASES[name], a = motion(W, H);
  if (c.heads) a.heads = autoHeads(c.heads);
  return planStabilizationV2(a, { algorithm, max_crop: 12, smoothing: 3, vertical: 100, headroom_protect: true, ...extra }, { manualTop: c.manual ? (fr) => { const h = c.manual(fr); return { ...h, top: (h.top * H) / 1080, xs: h.xs.map((x) => (x * W) / 1920) }; } : null });
}
// 빠른 세로 떨림(0.5초 평균 뺀 RMS, px): 원래 경로 − 보정
function residualY(pl, W, H) {
  const m = motion(W, H).motion;
  let c = 0;
  const y = m.map((x, i) => (i ? (c += x[1]) : 0) - pl.corr[i][1]), r = Math.round(0.5 * FPS);
  const hp = y.map((v, i) => { let s = 0, n = 0; for (let k = Math.max(0, i - r); k <= Math.min(y.length - 1, i + r); k++) { s += y[k]; n++; } return v - s / n; });
  return Math.sqrt(hp.reduce((p, v) => p + v * v, 0) / hp.length);
}
// 실제 워프 결과에서 머리 위 줄(원본 t0)이 출력 어디에 오는지: 원본 = 위 40 · t0 아래 200(걸친 줄은 면적 비율)
function pixelTop(pl, i, W, H) {
  const f = pixelFormat('yuv420p', W, H, 'tv'), b = Buffer.alloc(f.frameSize), p = planesOf(b, f), h = pl.heads[i], t0 = Math.max(0, h.top);
  for (let y = 0; y < H; y++) { const cov = Math.max(0, Math.min(1, y + 1 - t0)); p.y.fill(Math.round(40 + 160 * cov), y * W, (y + 1) * W); }
  p.u.fill(128); p.v.fill(128);
  const o = planesOf(warpFrame(b, f, { zoom: pl.zoom, corr: [pl.corr[i]] }, 0), f).y;
  return h.xs.map((x) => {
    const q = Math.max(1, Math.min(W - 2, Math.round(Math.max(-W / 2, Math.min(W / 2, x)) + W / 2)));
    return o[q]; // 출력 첫 줄 값: 머리가 잘렸다면 200(머리 안), 아니면 머리 위 하늘 쪽(< 200)
  });
}

test('HEADROOM-V4 머리가 위쪽인 걷기 촬영: v3는 세로 보정이 막히고 v4는 잡는다, 머리끝은 화면 밖으로 나가지 않는다', () => {
  const W = 1920, H = 1080;
  const v3 = plan(W, H, 'near', 'nrs-stabilize-3'), v4 = plan(W, H, 'near', STAB_ALGORITHM_V4);
  const r3 = residualY(v3, W, H), r4 = residualY(v4, W, H), r0 = residualY({ corr: v3.corr.map(() => [0, 0, 0, 0]) }, W, H);
  console.log(JSON.stringify({ original_y: +r0.toFixed(2), v3_y: +r3.toFixed(2), v4_y: +r4.toFixed(2), v3_limited: v3.headroom.limited, v4: { rule: v4.headroom.rule, min_top_px: v4.headroom.min_top_px, cut_units: v4.headroom.cut_units } }));
  assert.ok(r3 > 0.5 * r0, `v3 세로 남은 떨림 ${r3.toFixed(2)} (원본 ${r0.toFixed(2)}) — 막히던 결함 재현`);
  assert.ok(r4 < 0.25 * r0, `v4 세로 남은 떨림 ${r4.toFixed(2)} (원본 ${r0.toFixed(2)})`);
  assert.equal(v4.headroom.rule, 'head_inside');
  assert.equal(v4.headroom.cut_units, 0);
  assert.ok(v4.headroom.min_top_px >= -EPS);
});

test('HEADROOM-V4 여러 머리 경우 × 1080p·4K: 모든 단위 머리끝 출력 y ≥ 0(식), 실제 워프 첫 줄에 머리 없음', () => {
  for (const [W, H] of [[1920, 1080], [3840, 2160]]) for (const name of Object.keys(CASES)) {
    const pl = plan(W, H, name, STAB_ALGORITHM_V4);
    assert.equal(pl.headroom.violations, 0, `${name} ${W}`);
    let worst = Infinity, at = -1;
    pl.corr.forEach((c, i) => { const hp = headroomPair(c, pl.zoom, pl.heads[i], W, H); if (hp && hp.out * H < worst) { worst = hp.out * H; at = i; } });
    assert.ok(worst >= -EPS, `${name} ${W}: 머리 위 출력 y ${worst} (단위 ${at})`);
    // 가장 위로 간 단위의 실제 워프: 머리끝이 맨 위 0줄보다 위로 나가지 않았다면 첫 줄은 머리(200)가 아니다(가장자리 반 화소 보간 허용)
    if (at >= 0 && Math.max(0, pl.heads[at].top) > 1) for (const v of pixelTop(pl, at, W, H)) assert.ok(v < 200 - 1, `${name} ${W}: 출력 첫 줄이 머리(${v})`);
  }
});

test('HEADROOM-V4 새 프로젝트 기본: v4 · 헤드룸 보호 꺼짐, 끄면 머리 정보와 상관없이 같은 계획', () => {
  const st = defaultFilters().find((f) => f.id === 'stabilize');
  assert.equal(st.params.algorithm, STAB_ALGORITHM_V4);
  assert.equal(st.params.headroom_protect, false);
  assert.equal(st.enabled, false, '효과 기본 꺼짐');
  const W = 1920, H = 1080;
  const off = plan(W, H, 'near', STAB_ALGORITHM_V4, { headroom_protect: false });
  const offNoHead = planStabilizationV2(motion(W, H), { algorithm: STAB_ALGORITHM_V4, max_crop: 12, smoothing: 3, vertical: 100, headroom_protect: false });
  assert.deepEqual(off.corr, offNoHead.corr);
  assert.equal(off.headroom.protect, false);
});
