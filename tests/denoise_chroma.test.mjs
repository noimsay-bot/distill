// D-081 노이즈 v2 색 잔상 회귀 시험: 휘도는 같고 색만 다른 작은 물체가 움직일 때 휘도 정합만 믿고 색을 섞던 결함.
// 재현(사용자 보고): 128×64 yuv420p, Y 60 · U/V 128, U 평면 y 4~27 · 폭 2표본 막대 U 132, 세 프레임 막대 시작 x 16/20/24,
// 강도 60 · 색 60 · 공간 0 · 반경 1 · 혼합 100 → 수정 전 막대 색차 4→2, 이전·다음 자리 색차 1.
// 측정값은 그대로 기록하고(log) 통과 기준은 목표(대비 보존·잔상 없음·잡음 감소)에서 정한 값 — 결과에 맞춰 넓히지 않는다.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { denoiseFrame, newDenoiseStats } from '../engine/denoise.mjs';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';

const log = (k, v) => console.log(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const P = { algorithm: 'nrs-temporal-spatial-2', strength: 60, chroma: 60, spatial: 0, temporal_radius: 1, mix: 100 };
let seed = 11;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-9, rnd()))) * Math.cos(2 * Math.PI * rnd());
// 표본 단위 그림 함수 draw(plane, x, y) → 코드(8bit 기준, 비트 깊이만큼 곱함)
function frame(f, bits, { y = () => 60, u = () => 128, v = () => 128 } = {}) {
  const k = 1 << (bits - 8), b = Buffer.alloc(f.frameSize), p = planesOf(b, f);
  for (let j = 0; j < f.height; j++) for (let i = 0; i < f.width; i++) p.y[j * f.width + i] = Math.round(y(i, j) * k);
  for (let j = 0; j < f.ch; j++) for (let i = 0; i < f.cw; i++) { p.u[j * f.cw + i] = Math.round(u(i, j) * k); p.v[j * f.cw + i] = Math.round(v(i, j) * k); }
  return b;
}
const addNoise = (b, f, s, bits) => { const k = 1 << (bits - 8), o = Buffer.from(b), p = planesOf(o, f); for (const key of ['y', 'u', 'v']) for (let i = 0; i < p[key].length; i++) p[key][i] = Math.max(0, Math.min(f.max, Math.round(p[key][i] + s * k * gauss()))); return o; };
// 막대(색차 amp, 폭 2표본, 색 평면 세로 1/8~7/8) — 시작 x
const barU = (x0, amp, f) => (i, j) => (i >= x0 && i < x0 + 2 && j >= f.ch / 8 && j < (7 * f.ch) / 8 ? 128 + amp : 128);
// 색 평면 구역 평균(8bit 코드, 128 기준) — 막대 위아래 끝 1표본은 빼고
const region = (b, f, bits, x0, w = 2, key = 'u') => { const k = 1 << (bits - 8), a = planesOf(b, f)[key]; let s = 0, n = 0; for (let j = f.ch / 8 + 1; j < (7 * f.ch) / 8 - 1; j++) for (let i = x0; i < x0 + w; i++) { s += a[j * f.cw + i] / k - 128; n++; } return s / n; };
const flatRmse = (a, c, f, bits, x0 = 40) => { const k = 1 << (bits - 8), A = planesOf(a, f).u, C = planesOf(c, f).u; let s = 0, n = 0; for (let j = 0; j < f.ch; j++) for (let i = x0; i < f.cw; i++) { s += ((A[j * f.cw + i] - C[j * f.cw + i]) / k) ** 2; n++; } return Math.sqrt(s / n); };

test('D081 색 잔상 재현(잡음 없음): 4:2:0 보고 조건 — 막대 색차 4 그대로, 이전·다음 자리 0 / 홀수 이동·4:2:2·10bit·인터레이스도', () => {
  const rows = [];
  for (const [fmt, bits, step, interlaced] of [['yuv420p', 8, 4, false], ['yuv420p', 8, 3, false], ['yuv422p', 8, 4, false], ['yuv422p10le', 10, 3, false], ['yuv420p', 8, 4, true], ['yuv422p', 8, 4, true]]) {
    const f = pixelFormat(fmt, 128, 64, 'tv'), fr = [0, 1, 2].map((n) => frame(f, bits, { u: barU(16 + n * step, 4, f) }));
    const st = newDenoiseStats(), o = denoiseFrame(fr, 1, f, P, { interlaced }, st);
    const r = { fmt, bits, step, interlaced, obj: region(o, f, bits, 16 + step), prev: region(o, f, bits, 16), next: region(o, f, bits, 16 + 2 * step), incoherent: st.chroma_px_incoherent };
    rows.push(r);
    assert.equal(r.obj, 4, `${fmt} 이동 ${step}: 막대 색차 ${r.obj}`);
    assert.equal(r.prev, 0, `${fmt} 이동 ${step}: 이전 자리 잔상 ${r.prev}`);
    assert.equal(r.next, 0, `${fmt} 이동 ${step}: 다음 자리 잔상 ${r.next}`);
    assert.ok(planesOf(o, f).v.every((x) => x === 128 << (bits - 8)), 'V 평면이 바뀜');
  }
  log('잡음 없음', rows);
});

test('D081 실제 잡음(σ1·σ2, 시드 8개 평균): 평평한 곳 색 잡음은 줄고(≥ 20%), 움직이는 막대 대비 ≥ 85%·잔상 ≤ 0.35코드', () => {
  const rows = [];
  for (const [fmt, bits] of [['yuv420p', 8], ['yuv422p10le', 10]]) for (const s of [1, 2]) for (const step of [4, 3]) {
    const f = pixelFormat(fmt, 128, 64, 'tv'), a = { obj: 0, prev: 0, next: 0, out: 0, in: 0 }, N = 8;
    for (let k = 0; k < N; k++) {
      const clean = [0, 1, 2].map((n) => frame(f, bits, { u: barU(16 + n * step, 4, f) })), noisy = clean.map((b) => addNoise(b, f, s, bits));
      const o = denoiseFrame(noisy, 1, f, P);
      a.obj += region(o, f, bits, 16 + step) / N; a.prev += region(o, f, bits, 16) / N; a.next += region(o, f, bits, 16 + 2 * step) / N;
      a.out += flatRmse(o, clean[1], f, bits) / N; a.in += flatRmse(noisy[1], clean[1], f, bits) / N;
    }
    const r = { fmt, sigma: s, step, ...Object.fromEntries(Object.entries(a).map(([k, v]) => [k, Math.round(v * 1000) / 1000])) };
    rows.push(r);
    assert.ok(r.out <= 0.8 * r.in, `${fmt} σ${s}: 색 잡음 ${r.in} → ${r.out}`);
    assert.ok(r.obj >= 0.85 * 4, `${fmt} σ${s} 이동 ${step}: 막대 대비 ${r.obj}`);
    assert.ok(Math.abs(r.prev) <= 0.35 && Math.abs(r.next) <= 0.35, `${fmt} σ${s} 이동 ${step}: 잔상 ${r.prev} / ${r.next}`);
  }
  log('잡음 있음', rows);
});

test('D081 정지 색 경계·세밀한 색 무늬(공간 필터 포함)는 보존, 휘도와 색이 다르게 움직임·가림/새로 드러난 곳은 현재 프레임', () => {
  const f = pixelFormat('yuv420p', 128, 64, 'tv'), out = {};
  // 정지 색 경계(U 124 | 134, 휘도 평평) + 잡음 σ1: 경계 높이 유지, 잡음 감소
  const edge = frame(f, 8, { u: (i) => (i < 32 ? 124 : 134) }), en = [0, 1, 2].map(() => addNoise(edge, f, 1, 8));
  for (const spatial of [0, 40]) {
    const o = denoiseFrame(en, 1, f, { ...P, spatial }), u = planesOf(o, f).u;
    let h = 0, n = 0; for (let j = 2; j < f.ch - 2; j++) { for (let i = 26; i < 31; i++) h -= u[j * f.cw + i]; for (let i = 33; i < 38; i++) h += u[j * f.cw + i]; n += 5; }
    out[`edge_s${spatial}`] = { height: h / n, rmse_in: flatRmse(en[1], edge, f, 8, 0), rmse_out: flatRmse(o, edge, f, 8, 0) };
    assert.ok(Math.abs(h / n - 10) <= 0.3, `정지 색 경계 높이 ${h / n}`);
    assert.ok(out[`edge_s${spatial}`].rmse_out < 0.85 * out[`edge_s${spatial}`].rmse_in);
  }
  // 세밀한 색 무늬(2표본 주기 체크, 진폭 ±3) 정지 + 잡음 σ1, 공간 40: 무늬 진폭 ≥ 90%
  const chk = frame(f, 8, { u: (i, j) => 128 + ((i + j) & 1 ? 3 : -3) }), cn = [0, 1, 2].map(() => addNoise(chk, f, 1, 8));
  const co = planesOf(denoiseFrame(cn, 1, f, { ...P, spatial: 40 }), f).u;
  let amp = 0; for (let j = 0; j < f.ch; j++) for (let i = 0; i < f.cw; i++) amp += ((i + j) & 1 ? 1 : -1) * (co[j * f.cw + i] - 128);
  out.checker_amp = amp / (f.cw * f.ch);
  assert.ok(out.checker_amp >= 0.9 * 3, `색 무늬 진폭 ${out.checker_amp}/3`);
  // 휘도 질감은 오른쪽으로 4px씩, 색 막대는 왼쪽으로 4표본씩(휘도 정합이 맞게 나와도 색은 다르게 움직임)
  const tex = (n) => (i, j) => 80 + 20 * Math.sin((i - 4 * n) * 0.9) * Math.sin(j * 0.7);
  const dm = [0, 1, 2].map((n) => frame(f, 8, { y: tex(n), u: barU(40 - 4 * n, 4, f) }));
  const st = newDenoiseStats(), d = denoiseFrame(dm, 1, f, P, {}, st);
  out.diff_motion = { obj: region(d, f, 8, 36), prev: region(d, f, 8, 40), next: region(d, f, 8, 32), luma_aligned: `${st.blocks_aligned}/${st.blocks}` };
  assert.ok(st.blocks_aligned > 0, '휘도 질감 정렬이 안 됨(시험 조건)');
  assert.deepEqual([out.diff_motion.obj, out.diff_motion.prev, out.diff_motion.next], [4, 0, 0]);
  // 가림/새로 드러난 곳: 가운데 프레임에만 색 조각(이전·다음엔 없음) → 조각 그대로, 다음 프레임 처리 때 그 자리에 잔상 없음
  const ap = [0, 1, 2].map((n) => frame(f, 8, { u: n === 1 ? barU(50, 5, f) : () => 128 }));
  const a1 = denoiseFrame(ap, 1, f, P), a2 = denoiseFrame([ap[1], ap[2], ap[2]], 1, f, P);
  out.appear = { center: region(a1, f, 8, 50), after: region(a2, f, 8, 50) };
  assert.deepEqual([out.appear.center, out.appear.after], [5, 0]);
  log('경계·무늬·다른 움직임·가림', out);
});
