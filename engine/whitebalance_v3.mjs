// 화이트밸런스 v3(D-078) — 현장 색감 보존형 보수적 복구 + 영상 속 기준 영역 측정 + 선택형 인물 우선. params.algorithm = 'nrs-white-balance-3'일 때만.
// 색 변환 자체는 v2와 같다(원본 색 행렬·전송 특성의 정확한 곡선으로 선형광 채널 이득, 밝기 유지 정규화 — whitebalance.mjs wbGains).
// 바뀌는 것:
//  ① 값의 의미: 전역 temperature·tint(상대값, 켈빈 아님)를 직접 정하거나, 기준 영역 측정이 있으면
//       적용 보정 = 강도 × (중립에 필요한 보정 + 현장 색감)          (모두 같은 로그 이득 단위 — 더하기가 곧 이득 곱)
//     - 중립에 필요한 보정(needed): 기준 영역을 무채색으로 만드는 값(측정)
//     - 현장 색감(look): 최종 화면의 기준 영역에 남길 따뜻함(+)·차가움(−)·틴트. 기본 = 원래 색 기운의 30%(−0.3 × needed) — 노란 조명을 다 지우지 않는다
//     - 강도(strength 0~100): 원본에서 그 목표까지 얼마나 옮길지
//     → 강도만 낮추면 카메라의 잘못된 편차도 같이 남는다. 현장 색감은 '목표'를, 강도는 '얼마나 갈지'를 정한다.
//  ② 영역·인물 값은 **원본 대비 그 영역의 전체 보정**(전역 포함)이다. 적용은 픽셀마다 한 번:
//       픽셀 보정 = 전역 + Σ wᵢ·(영역ᵢ 전체 − 전역),  wᵢ = 영역 alpha × mix, Σw > 1이면 w를 Σw로 나눔(겹친 곳은 섞일 뿐 더해지지 않음)
//     → 같은 편차를 두 번 보정하지 않고(v2는 영역에 원본 기준 값을 넣고 전역 뒤에 또 적용했다), 같은 기준을 다시 재도 값이 누적되지 않는다.
//     한 번의 색 변환·양자화(v2는 단계마다 Y′CbCr로 되돌려 반올림).
//  ③ 색상 키·인물 마스크는 원본 프레임(노이즈·WB 앞)에서 판정한다 — 처리 단계와 무관하게 같은 선택.
// 측정 신뢰도(통계)는 그 물체가 실제로 흰색·회색이라는 증명이 아니다. 유색 물체를 기준으로 고르면 그 색이 지워진다(자동으로 완전히 가릴 수 없음).
import { applyKey } from './colorkey.mjs';
import { faceCore, maskShapeAt, planesOf, rasterizeMask, refineSkinMask, lostFade } from './exposure.mjs';
import { EngineError } from './tools.mjs';
import { curveOf, neutralFromRgb, toLinear, wbChannelLut, wbGains, LUT_MAX, LUT_N, WB_ALGORITHM_V3 } from './whitebalance.mjs';

export { WB_ALGORITHM_V3 };

export const isWbV3 = (p) => p?.algorithm === WB_ALGORITHM_V3;
export const LOOK_KEEP_DEFAULT = 0.3;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r1 = (v) => Math.round(v * 10) / 10;

// ---------------------------------------------------------------- 값
const numIn = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
export function validateWbV3Block(b, name) {
  const bad = (m) => { throw new EngineError('BAD_PARAM', `${name}: ${m}`, 2); };
  if (b.reference != null) {
    const r = b.reference;
    if (typeof r !== 'object' || !r.needed || !numIn(r.needed.temperature, -400, 400) || !numIn(r.needed.tint, -400, 400)) bad('reference.needed(temperature, tint)가 필요합니다.');
    if (r.box != null && !(Array.isArray(r.box) && r.box.length === 4 && r.box.every((v) => numIn(v, 0, 1)))) bad('reference.box는 [x, y, w, h](0~1)여야 합니다.');
  }
  if (b.look != null && !(numIn(b.look.temperature ?? 0, -100, 100) && numIn(b.look.tint ?? 0, -100, 100))) bad('look(현장 색감)은 −100~100이어야 합니다.');
  if (b.strength != null && !numIn(b.strength, 0, 100)) bad('strength(보정 강도)는 0~100이어야 합니다.');
}
// 이 블록(전역·영역·인물)이 원본 대비 적용할 전체 보정. 기준 측정이 있으면 강도 × (필요 + 현장 색감), 없으면 직접 정한 값
export function blockTotal(b) {
  if (b?.reference?.needed) {
    const s = (b.strength ?? 100) / 100, L = b.look || { temperature: 0, tint: 0 };
    return { temperature: clamp(s * (b.reference.needed.temperature + (L.temperature || 0)), -100, 100) + 0, tint: clamp(s * (b.reference.needed.tint + (L.tint || 0)), -100, 100) + 0 }; // + 0: −0 없앰
  }
  return { temperature: b?.temperature || 0, tint: b?.tint || 0 };
}
export const defaultLook = (needed, keep = LOOK_KEEP_DEFAULT) => ({ temperature: r1(-keep * needed.temperature), tint: r1(-keep * needed.tint) });

// ---------------------------------------------------------------- 기준 영역 측정
// box: [x, y, w, h] 프레임 정규화(0~1). 출력·오버레이와 무관하게 원본 프레임 픽셀만 읽는다.
// 제외: 채널 잘림(R′G′B′ ≥ 0.98), 너무 어두움(Y′ < 0.06), 밝기 위 2%(반사광), 색 기운이 중앙값에서 크게 벗어난 픽셀(3.5 × MAD — 모서리·다른 물체).
// 신뢰도: 유효 픽셀 수·비율, 남은 픽셀의 색 흩어짐(로그 비 MAD)으로만 판단(통계) — 물체가 실제 중립색이라는 뜻은 아니다.
// neighbors: [{ buf }] 같은 장면으로 확인된 이웃 프레임(같은 상자 안 평균 밝기 차 < 3%, 색 비 차 < 0.03)만 더한다
export function boxPixels(box, f) {
  const x0 = clamp(Math.floor(box[0] * f.width), 0, f.width - 1), y0 = clamp(Math.floor(box[1] * f.height), 0, f.height - 1);
  const x1 = clamp(Math.ceil((box[0] + box[2]) * f.width), x0 + 1, f.width), y1 = clamp(Math.ceil((box[1] + box[3]) * f.height), y0 + 1, f.height);
  return { x0, y0, x1, y1 };
}
function linPixels(buf, f, color, b) {
  const p = planesOf(buf, f), { kr, kb } = color, kg = 1 - kr - kb, out = [];
  const step = Math.max(1, Math.round(Math.sqrt(((b.x1 - b.x0) * (b.y1 - b.y0)) / 20000)));
  for (let y = b.y0; y < b.y1; y += step) for (let x = b.x0; x < b.x1; x += step) {
    const Y = (p.y[y * f.width + x] - f.yBlack) / f.yScale, ci = Math.floor(y / f.sy) * f.cw + Math.floor(x / f.sx);
    const cb = (p.u[ci] - f.cZero) / f.cScale, cr = (p.v[ci] - f.cZero) / f.cScale;
    const Rp = Y + 2 * (1 - kr) * cr, Bp = Y + 2 * (1 - kb) * cb, Gp = (Y - kr * Rp - kb * Bp) / kg;
    out.push([Y, Rp, Gp, Bp]);
  }
  return out;
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };
export function measureReference(buf, f, color, box, { neighbors = [] } = {}) {
  if (!Array.isArray(box) || box.length !== 4 || !(box[2] > 0 && box[3] > 0)) throw new EngineError('BAD_PARAM', '기준 영역 상자가 올바르지 않습니다.', 2);
  const b = boxPixels(box, f);
  const base = linPixels(buf, f, color, b);
  // 같은 장면 이웃 프레임만(상자 안 평균이 거의 같을 때)
  const mean = (px) => { let Y = 0, R = 0, B = 0; for (const q of px) { Y += q[0]; R += q[1]; B += q[3]; } return [Y / px.length, R / px.length, B / px.length]; };
  const m0 = mean(base);
  let all = base, used = 1;
  for (const nb of neighbors) {
    const px = linPixels(nb.buf, f, color, b), m = mean(px);
    if (Math.abs(m[0] - m0[0]) < 0.03 && Math.abs(m[1] - m0[1]) < 0.03 && Math.abs(m[2] - m0[2]) < 0.03) { all = all.concat(px); used++; }
  }
  const total = all.length;
  const ex = { clipped: 0, dark: 0, specular: 0, outlier: 0 };
  let ok = all.filter(([Y, R, G, B]) => {
    if (R >= 0.98 || G >= 0.98 || B >= 0.98) { ex.clipped++; return false; }
    if (Y < 0.06) { ex.dark++; return false; }
    return true;
  });
  if (ok.length >= 20) {
    const ys = ok.map((q) => q[0]).sort((x, y) => x - y), cut = ys[Math.floor(0.98 * (ys.length - 1))];
    const before = ok.length;
    ok = ok.filter((q) => q[0] <= cut);
    ex.specular = before - ok.length;
  }
  const lin = ok.map(([, R, G, B]) => [toLinear(R, color), toLinear(G, color), toLinear(B, color)]).filter(([r, g, bb]) => r > 1e-5 && g > 1e-5 && bb > 1e-5);
  const lrg = lin.map(([r, g]) => Math.log2(r / g)), lbg = lin.map(([, g, bb]) => Math.log2(bb / g));
  const mr = med(lrg), mb = med(lbg);
  const mad = (a, m) => med(a.map((v) => Math.abs(v - m)));
  const sr = mad(lrg, mr), sb = mad(lbg, mb);
  const lim = (s) => Math.max(0.02, 3.5 * 1.4826 * s);
  const keep = lin.filter((_, i) => Math.abs(lrg[i] - mr) <= lim(sr) && Math.abs(lbg[i] - mb) <= lim(sb));
  ex.outlier = lin.length - keep.length;
  const n = keep.length;
  const res = { box, pixels: { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 }, n_total: total, n_valid: n, excluded: ex, frames_used: used };
  if (n < 30 || n < total * 0.2) {
    return { ...res, ok: false, confidence: 'none', reason: n < 30 ? `쓸 수 있는 픽셀이 ${n}개뿐입니다(잘림 ${ex.clipped} · 너무 어두움 ${ex.dark}). 주 조명을 받는 흰색·회색 물체 위로 상자를 옮기거나 키우세요.` : `상자 안 대부분(${Math.round((100 * (total - n)) / total)}%)을 쓸 수 없습니다(잘림·어두움·반사·다른 색). 다른 기준 영역을 지정하세요.` };
  }
  let R = 0, G = 0, B = 0;
  for (const [r, g, bb] of keep) { R += r; G += g; B += bb; }
  const linMean = { r: R / n, g: G / n, b: B / n };
  const spread = Math.max(1.4826 * mad(keep.map(([r, g]) => Math.log2(r / g)), mr), 1.4826 * mad(keep.map(([, g, bb]) => Math.log2(bb / g)), mb));
  const frac = n / total;
  const confidence = n >= 400 && frac >= 0.6 && spread < 0.05 ? 'high' : n >= 100 && frac >= 0.4 && spread < 0.12 ? 'medium' : 'low';
  const s = neutralFromRgb(linMean);
  const warnings = [];
  if (confidence === 'low') warnings.push({ code: 'WB_REF_LOW_CONFIDENCE', message: '측정 근거가 약합니다(픽셀 수가 적거나 색이 고르지 않음). 이전 설정을 그대로 두고 다른 기준 영역을 지정하세요.' });
  if (s.clamped) warnings.push({ code: 'WB_REF_OUT_OF_RANGE', message: '필요한 보정이 조절 범위를 넘습니다. 유색 물체를 고른 것은 아닌지 확인하세요.' });
  const mag = Math.hypot(s.temperature, s.tint);
  if (mag > 60) warnings.push({ code: 'WB_REF_STRONG_CAST', message: `기준 영역 색 기운이 강합니다(보정 크기 ${r1(mag)}). 노란 벽처럼 원래 색이 있는 물체이면 그 색이 지워집니다 — 실제로 흰색·회색인 물체인지 확인하세요.` });
  if (ex.clipped / total > 0.2) warnings.push({ code: 'WB_REF_CLIPPED', message: `상자 안 ${Math.round((100 * ex.clipped) / total)}%가 잘린 픽셀이라 뺐습니다.` });
  return { ...res, ok: confidence !== 'low', confidence, spread: Math.round(spread * 1000) / 1000, valid_ratio: Math.round(frac * 100) / 100, linear: linMean, needed: { temperature: s.temperature, tint: s.tint }, warnings };
}

// 측정한 기준색(선형광)에 보정(t, m)을 적용했을 때의 표시용 R′G′B′(0~1) — 화면 견본(출력에는 들어가지 않음)
export function swatch(linear, t, m, color) {
  const g = wbGains(t, m, color).linear, c = curveOf(color);
  const enc = (v) => clamp(c ? c.oetf(Math.max(0, v)) : Math.max(0, v) ** 0.45, 0, 1);
  return [enc(linear.r * g.r), enc(linear.g * g.g), enc(linear.b * g.b)].map((v) => Math.round(v * 1000) / 1000);
}

// ---------------------------------------------------------------- 적용(한 번에)
// layers: { global: {temperature, tint}, parts: [{ raster: {x0,y0,w,h,a}, total: {temperature, tint}, mix }] }
// 픽셀 보정 = 전역 + Σ wᵢ·(전체ᵢ − 전역) (Σw ≤ 1로 정규화). 마스크 밖은 전역 값 그대로(표 조회), 마스크 안은 픽셀마다 정확한 곡선
export function applyWbV3(src, dst, f, color, layers, stats) {
  const { kr, kb } = color, kg = 1 - kr - kb, curve = curveOf(color);
  const G0 = layers.global;
  const g0 = wbGains(G0.temperature, G0.tint, color);
  const lut = curve && ['r', 'g', 'b'].map((k) => wbChannelLut(curve, g0.linear[k]));
  const LS = LUT_N / LUT_MAX, LF = LUT_N + 2;
  const parts = (layers.parts || []).filter((q) => q.raster && q.raster.w && q.raster.h && (q.mix ?? 100) > 0);
  const W = f.width;
  // 영역 가중 지도(희소): 영역 bbox 합집합 안 픽셀만
  const wmap = new Map(); // idx → [Σw, Σw·dt, Σw·dm]
  for (const q of parts) {
    const dt = q.total.temperature - G0.temperature, dm = q.total.tint - G0.tint, mix = (q.mix ?? 100) / 100, { x0, y0, w, h, a } = q.raster;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const al = a[j * w + i] * mix;
      if (al <= 0) continue;
      const idx = (y0 + j) * W + x0 + i, e = wmap.get(idx) || [0, 0, 0];
      e[0] += al; e[1] += al * dt; e[2] += al * dm;
      wmap.set(idx, e);
    }
  }
  const gainCache = new Map();
  const gainsAt = (t, m) => { const k = `${Math.round(t * 100)},${Math.round(m * 100)}`; let g = gainCache.get(k); if (!g) { g = wbGains(t, m, color); gainCache.set(k, g); } return g; };
  const ch = (V, gl, gamma, lt) => {
    if (!curve) return V * gamma;
    if (V <= 0) return V * gamma;
    if (lt) { const p = V * LS, i = p | 0; if (V < LUT_MAX && !lt[LF + i]) return lt[i] + (lt[i + 1] - lt[i]) * (p - i); }
    return curve.oetf(gl * curve.inv(V));
  };
  const yQ = (n) => Math.min(f.max, Math.max(0, Math.round(n * f.yScale + f.yBlack)));
  const cQ = (n) => Math.min(f.max, Math.max(0, Math.round(n * f.cScale + f.cZero)));
  for (let cj = 0; cj < f.ch; cj++) for (let ci = 0; ci < f.cw; ci++) {
    const cidx = cj * f.cw + ci;
    const cb = (src.u[cidx] - f.cZero) / f.cScale, cr = (src.v[cidx] - f.cZero) / f.cScale;
    let scb = 0, scr = 0, n = 0;
    for (let dy = 0; dy < f.sy; dy++) for (let dx = 0; dx < f.sx; dx++) {
      const X = ci * f.sx + dx, Y = cj * f.sy + dy;
      if (X >= f.width || Y >= f.height) continue;
      const idx = Y * W + X, Yv = (src.y[idx] - f.yBlack) / f.yScale;
      const Rp = Yv + 2 * (1 - kr) * cr, Bp = Yv + 2 * (1 - kb) * cb, Gp = (Yv - kr * Rp - kb * Bp) / kg;
      const e = wmap.get(idx);
      let R2, G2, B2;
      if (!e) { R2 = ch(Rp, g0.linear.r, g0.r, lut?.[0]); G2 = ch(Gp, g0.linear.g, g0.g, lut?.[1]); B2 = ch(Bp, g0.linear.b, g0.b, lut?.[2]); }
      else {
        const s = Math.max(1, e[0]), g = gainsAt(G0.temperature + e[1] / s, G0.tint + e[2] / s);
        R2 = ch(Rp, g.linear.r, g.r, null); G2 = ch(Gp, g.linear.g, g.g, null); B2 = ch(Bp, g.linear.b, g.b, null);
      }
      stats.px++;
      const srcClip = Rp >= 0.995 || Gp >= 0.995 || Bp >= 0.995;
      if (srcClip) stats.src_clipped_px++;
      else if (R2 >= 0.995 || G2 >= 0.995 || B2 >= 0.995) stats.new_clipped_px++;
      const Y2 = kr * R2 + kg * G2 + kb * B2, cb2 = (B2 - Y2) / (2 * (1 - kb)), cr2 = (R2 - Y2) / (2 * (1 - kr));
      if (Math.hypot(cb2, cr2) > 0.1 && Math.hypot(cb2, cr2) > 1.5 * Math.hypot(cb, cr)) stats.sat_boost_px = (stats.sat_boost_px || 0) + 1;
      dst.y[idx] = yQ(Y2);
      scb += cb2; scr += cr2; n++;
    }
    dst.u[cidx] = cQ(scb / n); dst.v[cidx] = cQ(scr / n);
  }
}

// 전역·영역·인물 단계를 엔진 준비 형식으로: { global, regions: [{ mask_id, total, mix, feather, expand, key }], person }
export function wbV3Plan(p) {
  const global = blockTotal(p);
  const regions = (p.regions || []).filter((r) => (r.mix ?? 100) > 0).map((r) => ({ mask_id: r.mask_id, total: blockTotal(r), mix: r.mix ?? 100, feather: r.feather || 0, expand: r.expand || 0, key: r.key || null }));
  // tracking 'shared'(D-079): 인물 노출과 같은 인물 기준(0.5초 기준 프레임의 사람·배경 색 모델)을 쓴다. 값이 없는 예전 설정은 프레임마다 따로(그대로 재현)
  const person = p.person?.enabled ? { total: blockTotal(p.person), mix: p.person.mix ?? 100, feather: p.person.feather ?? 30, expand: p.person.expand ?? 20, shared: p.person.tracking === 'shared' } : null;
  const same = (a, b) => Math.abs(a.temperature - b.temperature) < 1e-9 && Math.abs(a.tint - b.tint) < 1e-9;
  const active = !!(global.temperature || global.tint) || regions.some((r) => !same(r.total, global)) || (person && !same(person.total, global));
  return { global, regions, person, active };
}

// 프레임 하나의 영역 래스터(원본 프레임 orig로 색상 키·인물 피부 판정): 인물 = 얼굴 마스크(face1) + 인물 모양(피부) + 얼굴 중심 사전, 추적 유실 구간은 줄임
// personParts: 공유 인물 기준(anchorAt 결과의 parts) — plan.person.shared일 때만 쓴다
export function wbV3Parts(plan, { orig, f, n, masks, personParts = null }) {
  const parts = [];
  for (const r of plan.regions) {
    const m = masks[r.mask_id];
    if (!m) continue;
    parts.push({ raster: applyKey(rasterizeMask(m.type, maskShapeAt(m, n), f.width, f.height, { feather: r.feather, expand: r.expand }), orig, f, r.key), total: r.total, mix: r.mix });
  }
  if (plan.person) {
    const fm = masks.face1;
    if (!fm) throw new EngineError('WB_PERSON_NO_MASK', '인물 우선 모드: 얼굴 마스크가 없습니다. 인물 노출 탭의 "얼굴 찾기" 또는 플레이어의 "인물" 마스크로 대상 인물을 지정하세요.', 2);
    const fade = lostFade(fm, n);
    if (fade > 0) {
      const shape = maskShapeAt(fm, n), raw = rasterizeMask(fm.type, shape, f.width, f.height, { feather: plan.person.feather, expand: plan.person.expand });
      // 얼굴·목·귀는 피부 연결로(인물 모양 마스크), 머리카락·배경은 빼고 경계는 원본 밝기로 다듬는다(노출 v3와 같은 선택 규칙)
      const ras = refineSkinMask(raw, orig, f, 100, plan.person.shared && personParts?.length ? personParts : null, { core: faceCore(fm.type, shape, f.width, f.height) });
      parts.push({ raster: ras, total: plan.person.total, mix: plan.person.mix * fade, kind: 'person' });
    }
  }
  return parts;
}
