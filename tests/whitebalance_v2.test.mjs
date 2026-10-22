// 화이트밸런스 v2(D-050): 원본 전송 특성의 정확한 곡선으로 선형광에서 이득. v1(거듭제곱 근사)은 예전 프로젝트 재현용으로 그대로.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pixelFormat, planesOf, TRANSFER_CURVES } from '../engine/exposure.mjs';
import { defaultFilters } from '../engine/project_store.mjs';
import { applyWbStep, LUT_MAX, neutralFromRgb, newWbStats, resolveColor, sampleLinearRgb, validateWbParams, WB_ALGORITHM, WB_ALGORITHM_V2, wbChannelLut, wbLutAt } from '../engine/whitebalance.mjs';

// 색 조명 아래 회색 패치(선형광 L × 조명색)를 전송 곡선으로 기록한 4:2:2 10bit 프레임. 패치마다 8px 폭
const LEVELS = [0.004, 0.01, 0.03, 0.08, 0.18, 0.4, 0.7];
function scene(transfer, light) {
  const curve = TRANSFER_CURVES[transfer], kr = 0.2126, kb = 0.0722, kg = 1 - kr - kb;
  const W = 8 * LEVELS.length, H = 16, f = pixelFormat('yuv422p10le', W, H, 'tv');
  const buf = Buffer.alloc(f.frameSize), p = planesOf(buf, f);
  LEVELS.forEach((L, k) => {
    const [R, G, B] = light.map((c) => curve.oetf(L * c));
    const Y = kr * R + kg * G + kb * B;
    const y = Math.round(Y * f.yScale + f.yBlack), u = Math.round(((B - Y) / (2 * (1 - kb))) * f.cScale + f.cZero), v = Math.round(((R - Y) / (2 * (1 - kr))) * f.cScale + f.cZero);
    for (let j = 0; j < H; j++) for (let i = 0; i < 8; i++) p.y[j * W + k * 8 + i] = y;
    for (let j = 0; j < H; j++) for (let i = 0; i < 4; i++) { p.u[j * f.cw + k * 4 + i] = u; p.v[j * f.cw + k * 4 + i] = v; }
  });
  return { f, buf };
}
// 회색 지점(L = 0.18 패치)으로 값을 정하고 화면 전체에 적용 → 패치마다 남은 크로마(10bit 코드)
function residual(transfer, algorithm, light) {
  const { f, buf } = scene(transfer, light);
  const color = resolveColor({ color_space: 'bt709', color_transfer: transfer }, { algorithm });
  const s = neutralFromRgb(sampleLinearRgb(planesOf(buf, f), f, color, 4 * 8 + 4, 8, 2));
  const out = Buffer.from(buf);
  applyWbStep(planesOf(buf, f), planesOf(out, f), f, color, { temperature: s.temperature, tint: s.tint, mix: 100 }, null, newWbStats());
  const po = planesOf(out, f);
  return LEVELS.map((_, k) => Math.max(Math.abs(po.u[8 * f.cw + k * 4 + 1] - f.cZero), Math.abs(po.v[8 * f.cw + k * 4 + 1] - f.cZero)));
}

test('WB2 색 조명 아래 회색: 회색 지점 하나로 어두운 곳까지 무채색(BT.709·sRGB·감마 2.2), v1보다 정확', (t) => {
  const light = [1.3, 1, 0.75]; // 텅스텐 쪽 조명(R 많고 B 적음)
  for (const transfer of ['bt709', 'iec61966-2-1', 'gamma22']) {
    const v2 = residual(transfer, WB_ALGORITHM_V2, light), v1 = residual(transfer, WB_ALGORITHM, light);
    t.diagnostic(`${transfer} 남은 크로마(코드) v1 ${v1.join(',')} / v2 ${v2.join(',')}`);
    assert.ok(Math.max(...v2) <= 2, `${transfer} v2가 무채색이 안 됨: ${v2}`);
    if (transfer !== 'gamma22') assert.ok(Math.max(...v1) > Math.max(...v2) + 2, `${transfer}에서 v1이 v2만큼 정확함(근사 오차가 드러나지 않음): v1 ${v1} v2 ${v2}`);
  }
});

test('WB2 변환표(직선 보간) = 정확한 곡선, 차이는 10비트 한 단계보다 훨씬 작다', () => {
  const step10 = 1 / 876;
  for (const [name, curve] of Object.entries(TRANSFER_CURVES)) {
    for (const gain of [0.25, 0.6, 1, 1.7, 4]) {
      const lut = wbChannelLut(curve, gain);
      let worst = 0;
      for (let i = 1; i < 20000; i++) {
        const V = (i / 20000) * (LUT_MAX + 0.3);
        const exact = curve.oetf(gain * curve.inv(V));
        worst = Math.max(worst, Math.abs(wbLutAt(lut, curve, gain, V) - exact));
      }
      assert.ok(worst < 1e-7 && worst < step10 / 1000, `${name} 이득 ${gain}: 표 오차 ${worst}`);
    }
  }
});

test('WB2 예전 프로젝트(algorithm 없음) = v1, v2 값 그대로, 새 프로젝트 = v3, 값 검사', () => {
  const v = { color_space: 'bt709', color_transfer: 'bt709' };
  const old = resolveColor(v, { temperature: 10 });
  assert.equal(old.algorithm, WB_ALGORITHM);
  assert.equal(old.curve, null, 'v1에 곡선이 붙음');
  const neu = resolveColor({ ...v, color_transfer: 'iec61966-2-1' }, { algorithm: WB_ALGORITHM_V2 });
  assert.equal(neu.curve, 'iec61966-2-1');
  assert.doesNotThrow(() => structuredClone(neu), '작업자 스레드로 넘길 수 없음');
  assert.equal(defaultFilters().find((x) => x.id === 'white_balance').params.algorithm, 'nrs-white-balance-3'); // 새 프로젝트 기본은 v3(D-078). v2로 저장된 프로젝트는 v2 그대로
  assert.throws(() => validateWbParams({ algorithm: 'nrs-white-balance-9' }), (e) => e.code === 'BAD_PARAM');
  validateWbParams({ algorithm: WB_ALGORITHM });
  // v1 결과는 예전 식 그대로(감마 영역 이득 = 선형 이득^0.45)
  const { f, buf } = scene('bt709', [1.2, 1, 0.8]);
  const out = Buffer.from(buf);
  applyWbStep(planesOf(buf, f), planesOf(out, f), f, old, { temperature: 30, tint: 0, mix: 100 }, null, newWbStats());
  const p = planesOf(buf, f), o = planesOf(out, f), kr = 0.2126, kb = 0.0722, kg = 1 - kr - kb;
  const r = 2 ** 0.3, b = 2 ** -0.3, n = kr * r + kg + kb * b, gr = (r / n) ** 0.45, gg = (1 / n) ** 0.45, gb = (b / n) ** 0.45;
  const Y = (p.y[8 * f.width + 44] - f.yBlack) / f.yScale, cb = (p.u[8 * f.cw + 22] - f.cZero) / f.cScale, cr = (p.v[8 * f.cw + 22] - f.cZero) / f.cScale;
  const Rp = Y + 2 * (1 - kr) * cr, Bp = Y + 2 * (1 - kb) * cb, Gp = (Y - kr * Rp - kb * Bp) / kg;
  const Y2 = kr * Rp * gr + kg * Gp * gg + kb * Bp * gb;
  assert.equal(o.y[8 * f.width + 44], Math.round(Y2 * f.yScale + f.yBlack));
});

test('WB2 검정·기록 범위 아래는 그대로, 증폭으로 새 값이 생기지 않는 방향(무채색 입력 → 무채색 이득 0이면 그대로)', () => {
  const { f, buf } = scene('bt709', [1, 1, 1]);
  const color = resolveColor({ color_space: 'bt709', color_transfer: 'bt709' }, { algorithm: WB_ALGORITHM_V2 });
  const out = Buffer.from(buf);
  applyWbStep(planesOf(buf, f), planesOf(out, f), f, color, { temperature: 0, tint: 0, mix: 100 }, null, newWbStats());
  assert.ok(out.equals(buf), '중립 값(0, 0)에서 바뀜');
  const black = Buffer.alloc(f.frameSize), pb = planesOf(black, f);
  pb.y.fill(f.yBlack); pb.u.fill(f.cZero); pb.v.fill(f.cZero);
  const ob = Buffer.from(black);
  applyWbStep(planesOf(black, f), planesOf(ob, f), f, color, { temperature: 90, tint: -60, mix: 100 }, null, newWbStats());
  assert.ok(ob.equals(black), '검정이 바뀜');
});
