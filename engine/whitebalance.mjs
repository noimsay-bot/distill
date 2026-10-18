// M3 화이트밸런스 (DEVELOPMENT_SPEC F-05) — 전역 WB + 마스크 영역별 WB(각 영역 독립 색온도/틴트)
//
// 원리: Y'CbCr → R'G'B'(원본 색 행렬) → 선형광에서 채널 이득(거듭제곱 근사: 감마 영역 이득 = 이득^0.45) → Y'CbCr.
//  - 색 행렬·전송 특성이 기록되지 않았으면 사용자가 "BT.709로 간주"를 고르기 전에는 계산하지 않는다(임의 Rec.709 금지).
//  - 이득은 밝기(선형 휘도)가 유지되도록 정규화한다. 픽셀마다 곱셈만 하므로 새 디테일이 생기지 않는다.
//  - 마스크 밖(alpha=0)은 원본 그대로. 크로마는 블록 평균 alpha로 섞는다.
//
// 매핑(문서화된 내부 파라미터):
//   색온도 t(−100~100): log2(R 이득) = +t/100, log2(B 이득) = −t/100   (+ = 따뜻하게, ±100에서 R/B 비 최대 4배 — 텅스텐↔주광 약 3배를 덮음)
//   틴트 m(−100~100):   log2(G 이득) = −0.5·m/100                              (+ = 마젠타)
//   이후 kr·r + kg·g + kb·b = 1이 되도록 세 이득을 같은 비율로 나눈다.
import { validateKey } from './colorkey.mjs';
import { resolveTransfer } from './exposure.mjs';
import { EngineError } from './tools.mjs';

export const WB_ALGORITHM = 'nrs-white-balance-1';
const OETF_EXP = 0.45;
const A_TEMP = 1.0, C_TINT = 0.5;
export const WB_MATRICES = {
  bt709: { kr: 0.2126, kb: 0.0722 },
  smpte170m: { kr: 0.299, kb: 0.114 },
  bt470bg: { kr: 0.299, kb: 0.114 },
  bt2020nc: { kr: 0.2627, kb: 0.0593 },
};
export const WB_MAX_REGIONS = 2;

const num = (v, lo, hi, name) => {
  if (v == null) return;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new EngineError('BAD_PARAM', `${name}는 ${lo}~${hi} 사이 숫자여야 합니다.`, 2);
};
export function validateWbParams(p) {
  num(p.temperature, -100, 100, 'temperature');
  num(p.tint, -100, 100, 'tint');
  if (p.assume_color != null && p.assume_color !== 'bt709') throw new EngineError('BAD_PARAM', 'assume_color는 null 또는 "bt709"만 쓸 수 있습니다.', 2);
  if (p.regions != null && !Array.isArray(p.regions)) throw new EngineError('BAD_PARAM', 'regions는 배열이어야 합니다.', 2);
  if ((p.regions || []).length > WB_MAX_REGIONS) throw new EngineError('BAD_PARAM', `영역은 ${WB_MAX_REGIONS}개까지입니다.`, 2);
  for (const r of p.regions || []) {
    if (typeof r.mask_id !== 'string' || !r.mask_id) throw new EngineError('BAD_PARAM', '영역에 mask_id가 필요합니다.', 2);
    num(r.temperature, -100, 100, 'region.temperature');
    num(r.tint, -100, 100, 'region.tint');
    num(r.feather, 0, 500, 'region.feather');
    num(r.expand, -200, 200, 'region.expand');
    num(r.mix, 0, 100, 'region.mix');
    validateKey(r.key);
  }
}

const neutral = (t, m) => !(t || 0) && !(m || 0);
// 실제로 처리할 단계: 전역(값이 0이 아니면) + 영역(값이 0이 아니고 mix>0)
export function wbSteps(filter) {
  if (!filter?.enabled) return [];
  const p = filter.params || {};
  const steps = [];
  if (!neutral(p.temperature, p.tint)) steps.push({ kind: 'global', temperature: p.temperature || 0, tint: p.tint || 0, mix: 100 });
  for (const r of p.regions || []) if (!neutral(r.temperature, r.tint) && (r.mix ?? 100) > 0) steps.push({ kind: 'region', mask_id: r.mask_id, temperature: r.temperature || 0, tint: r.tint || 0, feather: r.feather || 0, expand: r.expand || 0, mix: r.mix ?? 100, key: r.key || null });
  return steps;
}
export const isWbActive = (filter) => wbSteps(filter).length > 0;

// 색 행렬 + 전송 특성
export function resolveColor(v, params) {
  const assume = params.assume_color === 'bt709';
  const transfer = resolveTransfer(v, { assume_transfer: assume ? 'bt709' : null });
  const cs = v.color_space;
  if (cs && WB_MATRICES[cs]) return { matrix: cs, ...WB_MATRICES[cs], transfer, assumed: transfer.assumed };
  if ((!cs || cs === 'unknown') && assume) return { matrix: 'bt709', ...WB_MATRICES.bt709, transfer, assumed: true };
  if (cs && cs !== 'unknown') throw new EngineError('MATRIX_UNSUPPORTED', `색 행렬 ${cs}은(는) 화이트밸런스에서 지원하지 않습니다.`, 3);
  throw new EngineError('COLOR_ASSUMPTION_REQUIRED', '원본에 색 행렬 정보가 없습니다. 화이트밸런스 설정에서 "BT.709로 간주"를 직접 선택해야 계산·렌더할 수 있습니다.', 3);
}

// 감마 영역 R'G'B' 이득
export function wbGains(t, m, { kr, kb }) {
  const kg = 1 - kr - kb;
  let r = 2 ** ((A_TEMP * t) / 100), b = 2 ** ((-A_TEMP * t) / 100), g = 2 ** ((-C_TINT * m) / 100);
  const n = kr * r + kg * g + kb * b;
  r /= n; g /= n; b /= n;
  return { r: r ** OETF_EXP, g: g ** OETF_EXP, b: b ** OETF_EXP, linear: { r, g, b } };
}

// 중립(회색) 지점의 선형 RGB 평균에서 색온도/틴트 계산 (그 지점이 무채색이 되도록)
export function neutralFromRgb(lin) {
  const L = (x) => Math.log2(Math.max(1e-6, x));
  let t = ((L(lin.b) - L(lin.r)) / (2 * A_TEMP)) * 100;
  let m = ((2 * L(lin.g) - L(lin.r) - L(lin.b)) / (2 * C_TINT)) * 100;
  const clamped = Math.abs(t) > 100 || Math.abs(m) > 100;
  t = Math.max(-100, Math.min(100, t));
  m = Math.max(-100, Math.min(100, m));
  return { temperature: Math.round(t * 10) / 10, tint: Math.round(m * 10) / 10, clamped };
}

// 정규화 값 변환
const yN = (f, v) => (v - f.yBlack) / f.yScale;
const cN = (f, v) => (v - f.cZero) / f.cScale;

// 픽셀 (x,y) 주변 (2r+1)² 평균의 선형 RGB
export function sampleLinearRgb(planes, f, color, x, y, r = 3) {
  const { kr, kb } = color, kg = 1 - kr - kb;
  let R = 0, G = 0, B = 0, n = 0, clipped = 0;
  for (let j = Math.max(0, y - r); j <= Math.min(f.height - 1, y + r); j++) {
    for (let i = Math.max(0, x - r); i <= Math.min(f.width - 1, x + r); i++) {
      const Y = yN(f, planes.y[j * f.width + i]);
      const ci = Math.floor(j / f.sy) * f.cw + Math.floor(i / f.sx);
      const cb = cN(f, planes.u[ci]), cr = cN(f, planes.v[ci]);
      const Rp = Y + 2 * (1 - kr) * cr, Bp = Y + 2 * (1 - kb) * cb, Gp = (Y - kr * Rp - kb * Bp) / kg;
      if (Rp >= 0.995 || Gp >= 0.995 || Bp >= 0.995) clipped++;
      R += Math.max(0, Rp) ** (1 / OETF_EXP); G += Math.max(0, Gp) ** (1 / OETF_EXP); B += Math.max(0, Bp) ** (1 / OETF_EXP);
      n++;
    }
  }
  return { r: R / n, g: G / n, b: B / n, clipped };
}

export const newWbStats = () => ({ px: 0, src_clipped_px: 0, new_clipped_px: 0 });

// 한 단계 적용. src/dst는 planesOf 결과(같은 형식), mask: {x0,y0,w,h,a} 또는 null(전역 = 화면 전체 alpha 1)
// src 값을 읽어 dst에 쓴다(dst는 src 복사본으로 시작).
export function applyWbStep(src, dst, f, color, step, mask, stats) {
  const { kr, kb } = color, kg = 1 - kr - kb;
  const gn = wbGains(step.temperature, step.tint, color);
  const mix = (step.mix ?? 100) / 100;
  const x0 = mask ? mask.x0 : 0, y0 = mask ? mask.y0 : 0, w = mask ? mask.w : f.width, h = mask ? mask.h : f.height;
  const alphaAt = (X, Y) => {
    if (!mask) return mix;
    const li = X - x0, lj = Y - y0;
    return li >= 0 && lj >= 0 && li < w && lj < h ? mask.a[lj * w + li] * mix : 0;
  };
  const yQ = (n) => Math.min(f.max, Math.max(0, Math.round(n * f.yScale + f.yBlack)));
  const cQ = (n) => Math.min(f.max, Math.max(0, Math.round(n * f.cScale + f.cZero)));
  const cx0 = Math.floor(x0 / f.sx), cy0 = Math.floor(y0 / f.sy);
  const cx1 = Math.min(f.cw, Math.ceil((x0 + w) / f.sx)), cy1 = Math.min(f.ch, Math.ceil((y0 + h) / f.sy));
  for (let cj = cy0; cj < cy1; cj++) {
    for (let ci = cx0; ci < cx1; ci++) {
      const cidx = cj * f.cw + ci;
      const cb = cN(f, src.u[cidx]), cr = cN(f, src.v[cidx]);
      let dcb = 0, dcr = 0, n = 0;
      for (let dy = 0; dy < f.sy; dy++) {
        for (let dx = 0; dx < f.sx; dx++) {
          const X = ci * f.sx + dx, Y = cj * f.sy + dy;
          if (X >= f.width || Y >= f.height) continue;
          n++;
          const al = alphaAt(X, Y);
          if (al <= 0) continue;
          const idx = Y * f.width + X;
          const Yv = yN(f, src.y[idx]);
          const Rp = Yv + 2 * (1 - kr) * cr, Bp = Yv + 2 * (1 - kb) * cb, Gp = (Yv - kr * Rp - kb * Bp) / kg;
          const R2 = Rp * gn.r, G2 = Gp * gn.g, B2 = Bp * gn.b;
          if (al >= 0.5) {
            stats.px++;
            if (Rp >= 0.995 || Gp >= 0.995 || Bp >= 0.995) stats.src_clipped_px++;
            else if (R2 >= 0.995 || G2 >= 0.995 || B2 >= 0.995) stats.new_clipped_px++;
          }
          const Y2 = kr * R2 + kg * G2 + kb * B2;
          const cb2 = (B2 - Y2) / (2 * (1 - kb)), cr2 = (R2 - Y2) / (2 * (1 - kr));
          dst.y[idx] = yQ(Yv + al * (Y2 - Yv));
          dcb += al * (cb2 - cb);
          dcr += al * (cr2 - cr);
        }
      }
      if (dcb || dcr) {
        dst.u[cidx] = cQ(cb + dcb / n);
        dst.v[cidx] = cQ(cr + dcr / n);
      }
    }
  }
}

export function wbWarnings(stats, label) {
  const w = [];
  if (!stats.px) return w;
  const pct = (n) => ((100 * n) / stats.px).toFixed(1);
  if (stats.src_clipped_px / stats.px > 0.005) w.push({ code: 'WB_SOURCE_CLIPPED', message: `${label}: ${pct(stats.src_clipped_px)}%는 원본에서 이미 색 채널이 잘렸습니다. 잘린 색 정보는 복구할 수 없습니다.` });
  if (stats.new_clipped_px / stats.px > 0.005) w.push({ code: 'WB_OUTPUT_CLIPPING', message: `${label}: 보정 때문에 ${pct(stats.new_clipped_px)}%의 색 채널이 잘립니다. 값을 줄이세요.` });
  return w;
}
