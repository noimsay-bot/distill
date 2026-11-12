// M2 인물 노출 복구 (DEVELOPMENT_SPEC F-03) — 수동 마스크(타원·다각형) + feather + 키프레임, 마스크 안만 노출·톤 조정
//
// 원리 (비생성형, 픽셀 단위 연산만):
//  - 원본 Y'CbCr 평면을 원래 형식(비트 심도·크로마 서브샘플링) 그대로 받아 처리한다. 마스크 밖(alpha=0)은 손대지 않아 비트 동일.
//  - 노출(EV): 선형광에서 ×2^EV. Y'에 원본 전송 특성의 정확한 곡선(BT.709/601/2020: 선형 구간 + 1.099·L^0.45 − 0.099,
//    sRGB, SMPTE 240M, 감마 2.2/2.8)을 적용한다: Y'출력 = OETF(2^EV · OETF⁻¹(Y')). 크로마는 같은 비율(Y'출력/Y')로.
//    (v1은 거듭제곱 근사 V = L^0.45로 암부 선형 구간에서 덜 밝아졌다 — RGB 참값 대비 오차 0.036 → 0.010~0.014, D-026)
//  - 색역 제한: 밝힌 결과의 R'G'B' 한 채널이 1을 넘으면(밝은 피부) 그 채널이 1이 되도록 크로마를 줄인다 — 실제로 빛이 늘면
//    채널이 먼저 포화해 흰색 쪽으로 가는 것과 같은 방향. 색 행렬을 모르면 601·709·2020 중 가장 보수적인 값.
//  - 그림자/중간톤/대비는 Y'에 대한 곡선이고, 크로마는 같은 비율(Y'출력/Y'원본)로 바꿔 채도 비율을 유지한다.
//  - 모든 곡선은 f(0)=0, 단조 증가 → 완전히 검게 기록된 픽셀은 검은 그대로다. 없는 디테일을 만들 수 없다(T-06).
//  - 결과 = 원본 + w·(처리 − 원본), w = 마스크 alpha × 혼합(mix)%.
//  - (D-063) 인물 모양 마스크 skin_mask: 그린/추적한 영역 안에서 얼굴 가운데의 실제 피부색(Cb·Cr)과 닮은 픽셀만 남기고,
//    원본 밝기를 길잡이로 한 가이드 필터로 경계를 다듬는다 — 동그란 타원이 아니라 얼굴·목·귀 윤곽을 따른다. 영역 밖은 그대로 0.
//  - (D-063) 채움광 relight: 노출을 화면 전체에 똑같이 곱하지 않고, 부드럽게 만든 밑밝기(가이드 필터)가 어두운 곳은 더,
//    밝은 곳은 덜 올린다(반사판처럼). 이득 지도가 부드러워 피부 결·국소 대비는 그대로. 픽셀마다 단조·f(0)=0 그대로 — 검정은 검정.
import { applyKey, validateKey } from './colorkey.mjs';
import { EngineError } from './tools.mjs';

export const EXPOSURE_ALGORITHM = 'nrs-masked-exposure-2';
// v3(D-076): params.algorithm이 이 값일 때만. 없으면(예전 프로젝트) v2 그대로 — 결과 재현성.
//  - 마스크 선택·밑밝기 분석은 언제나 원본 프레임(노이즈·화이트밸런스 앞)에서, 노출은 처리된 프레임에 — 기준 프레임 학습과 같은 기준
//  - 얼굴 중심 사전(얼굴 안쪽 70%는 색과 관계없이 선택 — 눈·입·수염·그늘진 피부가 빠져 얼룩지지 않게), 색은 바깥(귀·목·머리카락) 판단에만
//  - 명암 보존(shading): 채움광 밑밝기 반경 = 얼굴 크기 × (1/16 → 1/4) — 높을수록 코·볼 그늘 같은 작은 명암은 두고 큰 그늘만 채운다
//  - 하이라이트 보호(highlight): 무릎 위를 부드럽게 눌러 이마·코·안경 반사가 갑자기 잘리지 않게(원본보다 어둡게는 안 함)
//  - 극암부(선형광 0.4% 아래)는 채움광 추가 이득을 줄인다(잡음·검정 증폭 제한)
export const EXPOSURE_ALGORITHM_V3 = 'nrs-masked-exposure-3';
// v4(2026-11-11 목표 2 — 클립 고정): v3와 같은 선택·밝히기 계산이되 **프레임마다 다시 계산하지 않는다**.
//  클립에서 고른 대표 프레임 몇 장으로 인물 매트와 채움광 밑밝기를 한 번 정해(픽셀별 중앙값) 모든 프레임에 같은 매트·같은 이득 지도를 쓴다.
//  인터뷰처럼 인물이 거의 움직이지 않는 클립용 — 프레임 사이에 바뀌는 값이 없어 깜빡임이 없다. 많이 움직이는 클립은 대상이 아니다(다루지 않음)
export const EXPOSURE_ALGORITHM_V4 = 'nrs-masked-exposure-4';
export const isStatic = (p) => p?.algorithm === EXPOSURE_ALGORITHM_V4;
export const isV3 = (p) => p?.algorithm === EXPOSURE_ALGORITHM_V3 || p?.algorithm === EXPOSURE_ALGORITHM_V4; // v3 계열(명암 보존·하이라이트 보호·얼굴 중심)
const OETF_EXP = 0.45;
// 거듭제곱 근사가 성립하는 SDR 전송 특성 (ffprobe color_transfer 이름)
const POWER_TRANSFERS = new Set(['bt709', 'smpte170m', 'bt470bg', 'bt470m', 'bt2020-10', 'bt2020-12', 'iec61966-2-1', 'gamma22', 'gamma28', 'smpte240m']);
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67']);

// ---------------------------------------------------------------- 파라미터
export const EXPOSURE_LIMITS = {
  ev: [-3, 3],
  shadows: [-100, 100],
  midtones: [-100, 100],
  contrast: [-50, 100],
  saturation: [-100, 100],
  feather: [0, 500], // 픽셀
  expand: [-200, 200], // 픽셀 (+ 확대, − 축소)
  mix: [0, 100],
  relight: [0, 100], // 채움광(%) — 0 = 예전처럼 마스크 안 같은 노출
  skin_mask: [0, 100], // 인물 모양 마스크(%) — 0 = 그린 모양 그대로
  shading: [0, 100], // v3 명암 보존(%)
  highlight: [0, 100], // v3 하이라이트 보호(%)
  target_pct: [10, 80], // 자동 제안의 피부 밝은 면 목표(Y′ %) — 렌더에는 쓰지 않음
  max_ev: [0, 3], // 자동 제안의 최대 보정(스톱) — 렌더에는 쓰지 않음
};

export function validateExposureParams(p) {
  for (const [k, [lo, hi]] of Object.entries(EXPOSURE_LIMITS)) {
    const v = p[k];
    if (v == null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new EngineError('BAD_PARAM', `${k}는 ${lo}~${hi} 사이 숫자여야 합니다.`, 2);
  }
  validateKey(p.key);
  if (p.algorithm != null && ![EXPOSURE_ALGORITHM, EXPOSURE_ALGORITHM_V3, EXPOSURE_ALGORITHM_V4].includes(p.algorithm)) throw new EngineError('BAD_PARAM', `algorithm은 ${EXPOSURE_ALGORITHM}, ${EXPOSURE_ALGORITHM_V3}, ${EXPOSURE_ALGORITHM_V4} 중 하나여야 합니다.`, 2);
  if (p.assume_transfer != null && p.assume_transfer !== 'bt709') throw new EngineError('BAD_PARAM', 'assume_transfer는 null 또는 "bt709"만 쓸 수 있습니다.', 2);
}

const full = (p) => ({ ev: 0, shadows: 0, midtones: 0, contrast: 0, saturation: 0, feather: 0, expand: 0, mix: 100, relight: 0, skin_mask: 0, shading: 0, highlight: 0, assume_transfer: null, ...p });
// 값이 모두 중립이거나 혼합 0이면 처리하지 않는다(결과 = 원본)
export function isExposureActive(filter) {
  if (!filter?.enabled) return false;
  const p = full(filter.params);
  if (p.mix <= 0) return false;
  return p.ev !== 0 || p.shadows !== 0 || p.midtones !== 0 || p.contrast !== 0 || p.saturation !== 0;
}

// 전송 특성 확인: 미기재면 사용자가 명시적으로 고른 경우에만 진행(임의 Rec.709 가정 금지 — F-05/§2)
export function resolveTransfer(videoStream, params) {
  const t = videoStream?.color_transfer;
  if (t && HDR_TRANSFERS.has(t)) throw new EngineError('HDR_UNSUPPORTED', `HDR 전송 특성(${t})은 노출 보정을 지원하지 않습니다(임의 SDR 변환 금지).`, 3);
  if (t && t !== 'unknown') {
    if (!POWER_TRANSFERS.has(t)) throw new EngineError('TRANSFER_UNSUPPORTED', `전송 특성 ${t}은(는) 지원하지 않습니다.`, 3);
    return { transfer: t, assumed: false };
  }
  if (params.assume_transfer === 'bt709') return { transfer: 'bt709', assumed: true };
  throw new EngineError('COLOR_ASSUMPTION_REQUIRED', '원본에 전송 특성(감마) 정보가 없습니다. 인물 노출 설정에서 "BT.709로 간주"를 직접 선택해야 렌더할 수 있습니다.', 3);
}

// ---------------------------------------------------------------- 전송 특성 곡선 (L 선형 → V 감마, 역)
const recCurve = (a, b, s) => ({ oetf: (L) => (L < b ? s * L : a * L ** 0.45 - (a - 1)), inv: (V) => (V < s * b ? V / s : ((V + (a - 1)) / a) ** (1 / 0.45)) });
const powCurve = (g) => ({ oetf: (L) => L ** (1 / g), inv: (V) => V ** g });
const REC = recCurve(1.099, 0.018, 4.5);
export const TRANSFER_CURVES = {
  bt709: REC, smpte170m: REC, 'bt2020-10': REC, 'bt2020-12': REC,
  smpte240m: recCurve(1.1115, 0.0228, 4),
  'iec61966-2-1': { oetf: (L) => (L <= 0.0031308 ? 12.92 * L : 1.055 * L ** (1 / 2.4) - 0.055), inv: (V) => (V <= 0.04045 ? V / 12.92 : ((V + 0.055) / 1.055) ** 2.4) },
  gamma22: powCurve(2.2), bt470m: powCurve(2.2), gamma28: powCurve(2.8), bt470bg: powCurve(2.8),
};
// 색 행렬 (Kr, Kb) — 색역 제한에만 쓴다
const MATRICES = { bt709: [0.2126, 0.0722], smpte170m: [0.299, 0.114], bt470bg: [0.299, 0.114], bt2020nc: [0.2627, 0.0593] };
export const gamutMatrices = (colorSpace) => (MATRICES[colorSpace] ? [MATRICES[colorSpace]] : Object.values(MATRICES).filter((m, i, a) => a.indexOf(m) === i));
// 크로마 배율 k의 상한: y + k·(채널 오프셋)이 모든 행렬에서 [0, 1] 안
function gamutK(y, cb, cr, k, mats) {
  for (const [kr, kb] of mats) {
    const r = 2 * (1 - kr) * cr, b = 2 * (1 - kb) * cb, g = (-kr * r - kb * b) / (1 - kr - kb);
    for (const d of [r, g, b]) {
      if (d > 0 && y + k * d > 1) k = Math.max(0, (1 - y) / d);
      else if (d < 0 && y + k * d < 0) k = Math.max(0, -y / d);
    }
  }
  return k;
}

// ---------------------------------------------------------------- 톤 (정규화 Y': 0 = 검정, 1 = 흰색)
export function makeTone(params, transfer = 'bt709') {
  const p = full(params);
  const m = Math.pow(2, p.ev * OETF_EXP); // 기록 범위 아래(y < 0)에만 쓰는 근사 배율
  const curve = TRANSFER_CURVES[transfer] || REC, gain = Math.pow(2, p.ev);
  const a = p.shadows / 100; // 그림자: y + a·y·(1−y)^3 (a∈[−1,1]에서 단조, f(0)=0, f(1)=1)
  const g = Math.pow(2, -p.midtones / 100); // 중간톤: y^g
  const k = 1 + p.contrast / 100; // 대비: 0.5 기준 S곡선 — y<0.5: 0.5·(2y)^k, y≥0.5: 1 − 0.5·(2(1−y))^k (f(0)=0, f(1)=1)
  return (y) => {
    if (y <= 0) return y * m;
    let v = p.ev ? curve.oetf(gain * curve.inv(y)) : y;
    if (v < 1) {
      if (a) v = v + a * v * (1 - v) ** 3;
      if (g !== 1) v = Math.pow(v, g);
      if (k !== 1) v = v < 0.5 ? 0.5 * Math.pow(2 * v, k) : 1 - 0.5 * Math.pow(2 * (1 - v), k);
    }
    return v;
  };
}

// 채움광 밑밝기: 선형광을 가이드 필터로 부드럽게 한 B와 기준 Bref(마스크 안 중앙값, 목표보다 밝으면 목표보다 어두운 곳들의 중앙값)
// shading(v3, 0~100): 밑밝기 반경 = 영역 크기 × (1/16 + 3/16 × shading/100). v2는 언제나 1/16
export const relightRadius = (w, h, shading = 0) => Math.max(4, Math.round(Math.min(w, h) * (1 / 16 + (3 / 16) * Math.max(0, Math.min(1, shading / 100)))));
// v3(shading ≠ null): 밑밝기 = 피부 가중 평균(가중 = 마스크 alpha, 마스크 안 중앙값의 40%보다 어두운 픽셀(눈·눈썹·수염·머리카락)은 0) 두 번 —
//   배경·어두운 부분이 섞여 얼굴 가운데를 어둡게 보지 않게. 반경이 클수록 작은 명암(코 그늘)은 밑밝기에 안 들어가 그대로 남는다.
// v2(shading = null): 예전 그대로(밝기를 길잡이로 한 가이드 필터, 반경 1/16)
export function relightBase(buf, f, mask, transfer, shading = null) {
  const curve = TRANSFER_CURVES[transfer] || REC, src = planesOf(buf, f), W = f.width, { x0, y0, w, h, a } = mask;
  const Lin = new Float64Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) Lin[j * w + i] = curve.inv(Math.max(0, Math.min(1, (src.y[(y0 + j) * W + x0 + i] - f.yBlack) / f.yScale)));
  let B;
  if (shading == null) B = guidedFilter(Lin, Lin, w, h, relightRadius(w, h, 0), 1e-3);
  else {
    const ins = [];
    for (let k = 0; k < w * h; k += 3) if (a[k] >= 0.5) ins.push(Lin[k]);
    ins.sort((p, q) => p - q);
    const floor = ins.length ? 0.4 * ins[ins.length >> 1] : 0;
    const wt = Float64Array.from(a, (v, k) => (Lin[k] >= floor ? v : 0)), wl = Float64Array.from(wt, (v, k) => v * Lin[k]);
    const r = relightRadius(w, h, shading);
    let num = boxMean(wl, w, h, r), den = boxMean(wt, w, h, r);
    num = boxMean(num, w, h, r); den = boxMean(den, w, h, r);
    const all = boxMean(boxMean(Lin, w, h, r), w, h, r); // 가중이 0인 곳(피부 없음)은 보통 평균
    B = Float64Array.from(num, (v, k) => (den[k] > 1e-6 ? v / den[k] : all[k]));
  }
  const inside = [];
  for (let k = 0; k < w * h; k += 3) if (a[k] >= 0.5) inside.push(B[k]);
  if (!inside.length) return { B, bref: null };
  inside.sort((x, y) => x - y);
  const T = curve.inv(0.42), dark = inside.filter((v) => v < T);
  return { B, bref: Math.max(1e-4, inside[inside.length >> 1] < T || !dark.length ? inside[inside.length >> 1] : dark[dark.length >> 1]) };
}

// 채움광 이득 지도: 픽셀마다 노출(스톱). 밑밝기 B가 기준 Bref보다 어두우면 더, 밝으면 덜(가중 0~1.5), relight%만큼 1에서 옮긴다
export function relightEv(params, B, Bref, transfer) {
  const p = full(params), curve = TRANSFER_CURVES[transfer] || REC, rl = p.relight / 100, v3 = isV3(p);
  const T = curve.inv(0.42), span = Math.log2(T / Bref);
  const evAt = new Float32Array(B.length);
  for (let k = 0; k < B.length; k++) {
    let wt = span > 0.05 ? Math.max(0, Math.min(1.5, Math.log2(T / Math.max(1e-4, B[k])) / span)) : 1;
    if (v3 && wt > 1) { const d = Math.max(0, Math.min(1, (B[k] - 0.0005) / 0.0035)); wt = 1 + (wt - 1) * d * d * (3 - 2 * d); } // 극암부: 추가 이득 줄임
    evAt[k] = p.ev * (1 + (wt - 1) * rl);
  }
  return evAt;
}

// makeTone과 같은 곡선, 노출만 픽셀마다(채움광). 같은 ev면 makeTone(params)(y)와 같은 값
export function makeToneFast(params, transfer, ev, y) {
  const curve = TRANSFER_CURVES[transfer] || REC;
  if (y <= 0) return y * Math.pow(2, ev * OETF_EXP);
  let v = ev ? curve.oetf(Math.pow(2, ev) * curve.inv(y)) : y;
  if (v < 1) {
    const a = params.shadows / 100, g = Math.pow(2, -params.midtones / 100), k = 1 + params.contrast / 100;
    if (a) v = v + a * v * (1 - v) ** 3;
    if (g !== 1) v = Math.pow(v, g);
    if (k !== 1) v = v < 0.5 ? 0.5 * Math.pow(2 * v, k) : 1 - 0.5 * Math.pow(2 * (1 - v), k);
  }
  return v;
}

// ---------------------------------------------------------------- 픽셀 형식
// 평면 Y'CbCr만 지원(원본 형식 그대로 처리). 그 밖의 형식은 조용히 변환하지 않고 거부한다(T-14).
export function pixelFormat(pixFmt, width, height, colorRange) {
  const m = String(pixFmt || '').match(/^(yuvj?)(420|422|444)p(?:(9|10|12|14|16)le)?$/);
  if (!m) throw new EngineError('PIXFMT_UNSUPPORTED', `픽셀 형식 ${pixFmt}은(는) 인물 노출 처리에서 지원하지 않습니다(평면 YUV 4:2:0/4:2:2/4:4:4만).`, 3);
  const bits = m[3] ? Number(m[3]) : 8;
  const sx = m[2] === '444' ? 1 : 2, sy = m[2] === '420' ? 2 : 1;
  const cw = Math.ceil(width / sx), ch = Math.ceil(height / sy);
  const bps = bits > 8 ? 2 : 1;
  const fullRange = m[1] === 'yuvj' || colorRange === 'pc';
  const s = 1 << (bits - 8);
  const max = (1 << bits) - 1;
  return {
    pixFmt, width, height, bits, bps, sx, sy, cw, ch, fullRange,
    rangeAssumed: m[1] !== 'yuvj' && !colorRange,
    // 정규화: Y' (검정 0, 흰색 1), C (−0.5 ~ 0.5)
    yBlack: fullRange ? 0 : 16 * s, yScale: fullRange ? max : 219 * s,
    cZero: 128 * s, cScale: fullRange ? max : 224 * s,
    max,
    lumaSize: width * height * bps,
    chromaSize: cw * ch * bps,
    frameSize: (width * height + 2 * cw * ch) * bps,
  };
}

// 프레임 Buffer → 평면 보기 (복사 없음)
export function planesOf(buf, f) {
  const view = (off, n) => (f.bps === 2 ? new Uint16Array(buf.buffer, buf.byteOffset + off, n) : new Uint8Array(buf.buffer, buf.byteOffset + off, n));
  return { y: view(0, f.width * f.height), u: view(f.lumaSize, f.cw * f.ch), v: view(f.lumaSize + f.chromaSize, f.cw * f.ch) };
}

// ---------------------------------------------------------------- 마스크
// 좌표는 프레임 기준 정규화(0~1). 타원: {cx, cy, rx, ry, angle}(rx는 폭 기준, ry는 높이 기준, angle 도)
// 다각형: {points: [[x, y], ...]}
const NUM_KEYS = { ellipse: ['cx', 'cy', 'rx', 'ry', 'angle'] };

export function validateMask(mask) {
  const bad = (m) => {
    throw new EngineError('BAD_MASK', `마스크 ${mask?.id ?? ''}: ${m}`, 2);
  };
  if (!mask || !['ellipse', 'polygon'].includes(mask.type)) bad('type은 ellipse 또는 polygon이어야 합니다.');
  if (!Array.isArray(mask.keyframes) || !mask.keyframes.length) bad('키프레임이 1개 이상 있어야 합니다.');
  const frames = new Set();
  let n = null;
  for (const k of mask.keyframes) {
    if (!Number.isInteger(k.frame) || k.frame < 0) bad('키프레임 frame은 0 이상 정수여야 합니다.');
    if (frames.has(k.frame)) bad(`같은 프레임(${k.frame})에 키프레임이 두 개 있습니다.`);
    frames.add(k.frame);
    if (mask.type === 'ellipse') {
      for (const key of NUM_KEYS.ellipse) if (typeof (k[key] ?? 0) !== 'number' || !Number.isFinite(k[key] ?? 0)) bad(`${key} 값이 올바르지 않습니다.`);
      if (!(k.rx > 0 && k.ry > 0)) bad('rx, ry는 0보다 커야 합니다.');
    } else {
      if (!Array.isArray(k.points) || k.points.length < 3) bad('다각형은 점이 3개 이상이어야 합니다.');
      if (n != null && k.points.length !== n) bad('모든 키프레임의 다각형 점 개수가 같아야 보간할 수 있습니다.');
      n = k.points.length;
      for (const pt of k.points) if (!Array.isArray(pt) || pt.length !== 2 || !pt.every(Number.isFinite)) bad('다각형 점 형식이 올바르지 않습니다.');
    }
  }
  // 얼굴 추적 유실 구간(D-076, 선택): [[첫 프레임, 끝 프레임], ...]
  if (mask.lost_ranges != null) {
    if (!Array.isArray(mask.lost_ranges) || mask.lost_ranges.length > 10000) bad('lost_ranges는 [[시작, 끝], ...] 배열이어야 합니다.');
    for (const r of mask.lost_ranges) if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isInteger) || r[0] < 0 || r[1] < r[0]) bad('lost_ranges 구간이 올바르지 않습니다.');
  }
}

// 추적 유실 구간에서 노출을 끄는 가중치(v3): 구간 안 0, 앞뒤 ramp 프레임에 걸쳐 1로 — 놓친 얼굴 자리(다른 사람·배경일 수 있음)를 계속 밝히지 않는다
// 유실 구간 사이에 잠깐(minHit 프레임 미만)만 잡힌 곳도 유실로 합친다 — 켜졌다 꺼지는 깜빡임을 막는다(실측: 검출 8%인 화면 녹화에서 v3가 깜빡임)
export function lostFade(mask, n, ramp = 6, minHit = 15) {
  let w = 1;
  const merged = [];
  for (const r of [...(mask?.lost_ranges || [])].sort((p, q) => p[0] - q[0])) {
    const last = merged.at(-1);
    if (last && r[0] - last[1] - 1 < minHit) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  for (const [a, b] of merged) {
    const d = n < a ? a - n : n > b ? n - b : 0;
    w = Math.min(w, d >= ramp ? 1 : d / ramp);
  }
  return w;
}

// 키프레임 사이는 선형 보간, 처음 앞·마지막 뒤는 그 키프레임을 유지
export function maskShapeAt(mask, frame) {
  const ks = [...mask.keyframes].sort((a, b) => a.frame - b.frame);
  if (frame <= ks[0].frame) return ks[0];
  if (frame >= ks.at(-1).frame) return ks.at(-1);
  let i = 0;
  while (ks[i + 1].frame < frame) i++;
  const a = ks[i], b = ks[i + 1];
  if (b.frame === frame) return b;
  const t = (frame - a.frame) / (b.frame - a.frame);
  const lerp = (x, y) => x + (y - x) * t;
  if (mask.type === 'ellipse') return Object.fromEntries([['frame', frame], ...NUM_KEYS.ellipse.map((k) => [k, lerp(a[k] ?? 0, b[k] ?? 0)])]);
  return { frame, points: a.points.map((p, j) => [lerp(p[0], b.points[j][0]), lerp(p[1], b.points[j][1])]) };
}

// 마스크 alpha(0~1)를 bbox 영역에만 계산. 결과: { x0, y0, w, h, a: Float32Array } (bbox 밖은 0)
// 부호 거리 s(픽셀, 안쪽 음수)에서 alpha = smoothstep((expand − s)/feather + 0.5)
export function rasterizeMask(type, shape, W, H, { feather = 0, expand = 0 } = {}) {
  const pad = Math.max(0, expand) + feather / 2 + 2;
  let sd, bx0, by0, bx1, by1;
  if (type === 'ellipse') {
    const cx = shape.cx * W, cy = shape.cy * H, Rx = shape.rx * W, Ry = shape.ry * H;
    const th = ((shape.angle || 0) * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
    const ex = Math.sqrt((Rx * c) ** 2 + (Ry * s) ** 2), ey = Math.sqrt((Rx * s) ** 2 + (Ry * c) ** 2);
    bx0 = cx - ex - pad; bx1 = cx + ex + pad; by0 = cy - ey - pad; by1 = cy + ey + pad;
    sd = (x, y) => {
      const dx = x - cx, dy = y - cy;
      const u = (dx * c + dy * s) / Rx, v = (-dx * s + dy * c) / Ry;
      const d = Math.hypot(u, v);
      if (d < 1e-9) return -Math.min(Rx, Ry);
      const grad = Math.hypot(u / Rx, v / Ry) / d; // |∇d|
      return (d - 1) / grad;
    };
  } else {
    const P = shape.points.map(([x, y]) => [x * W, y * H]);
    bx0 = Math.min(...P.map((p) => p[0])) - pad; bx1 = Math.max(...P.map((p) => p[0])) + pad;
    by0 = Math.min(...P.map((p) => p[1])) - pad; by1 = Math.max(...P.map((p) => p[1])) + pad;
    sd = (x, y) => {
      let dmin = Infinity, inside = false;
      for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
        const [xi, yi] = P[i], [xj, yj] = P[j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        const ex = xi - xj, ey = yi - yj, L = ex * ex + ey * ey;
        const t = L ? Math.max(0, Math.min(1, ((x - xj) * ex + (y - yj) * ey) / L)) : 0;
        const d = Math.hypot(x - (xj + t * ex), y - (yj + t * ey));
        if (d < dmin) dmin = d;
      }
      return inside ? -dmin : dmin;
    };
  }
  const x0 = Math.max(0, Math.floor(bx0)), y0 = Math.max(0, Math.floor(by0));
  const x1 = Math.min(W, Math.ceil(bx1)), y1 = Math.min(H, Math.ceil(by1));
  const w = Math.max(0, x1 - x0), h = Math.max(0, y1 - y0);
  const a = new Float32Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const s = sd(x0 + i + 0.5, y0 + j + 0.5) - expand;
      let t;
      if (feather <= 0) t = s <= 0 ? 1 : 0;
      else {
        t = Math.min(1, Math.max(0, 0.5 - s / feather));
        t = t * t * (3 - 2 * t);
      }
      a[j * w + i] = t;
    }
  }
  return { x0, y0, w, h, a };
}

// ---------------------------------------------------------------- 가이드 필터 (He·Sun·Tang 2010) — 가장자리를 지키는 평활
// 상자 평균(적분 영상), 경계에서는 안에 있는 픽셀만으로 평균
function boxMean(src, w, h, r) {
  const S = new Float64Array((w + 1) * (h + 1));
  for (let j = 0; j < h; j++) {
    let row = 0;
    for (let i = 0; i < w; i++) { row += src[j * w + i]; S[(j + 1) * (w + 1) + i + 1] = S[j * (w + 1) + i + 1] + row; }
  }
  const out = new Float64Array(w * h);
  for (let j = 0; j < h; j++) {
    const a = Math.max(0, j - r), b = Math.min(h, j + r + 1);
    for (let i = 0; i < w; i++) {
      const c = Math.max(0, i - r), d = Math.min(w, i + r + 1);
      out[j * w + i] = (S[b * (w + 1) + d] - S[a * (w + 1) + d] - S[b * (w + 1) + c] + S[a * (w + 1) + c]) / ((b - a) * (d - c));
    }
  }
  return out;
}
// q = a·I + b, (a, b)는 반경 r 창마다 p를 I의 1차식으로 맞춘 값의 평균. eps가 클수록 더 매끈
export function guidedFilter(I, P, w, h, r, eps) {
  const n = w * h, II = new Float64Array(n), IP = new Float64Array(n);
  for (let k = 0; k < n; k++) { II[k] = I[k] * I[k]; IP[k] = I[k] * P[k]; }
  const mI = boxMean(I, w, h, r), mP = boxMean(P, w, h, r), mII = boxMean(II, w, h, r), mIP = boxMean(IP, w, h, r);
  const A = new Float64Array(n), B = new Float64Array(n);
  for (let k = 0; k < n; k++) { const v = mII[k] - mI[k] * mI[k], c = mIP[k] - mI[k] * mP[k]; A[k] = c / (v + eps); B[k] = mP[k] - A[k] * mI[k]; }
  const mA = boxMean(A, w, h, r), mB = boxMean(B, w, h, r);
  const q = new Float64Array(n);
  for (let k = 0; k < n; k++) q[k] = mA[k] * I[k] + mB[k];
  return q;
}

// 인물 모양 마스크(D-063): m = 그린/추적한 영역(타원 등, feather·expand 적용된 것)을 사람 쪽(얼굴·목)과 배경으로 나눈다.
// GrabCut처럼 두 색 모델을 배운다: 사람 = 영역 가운데(alpha ≥ 0.99, 영역의 가운데 40%), 배경 = 영역 바깥 고리(영역을 25% 넓힌 창에서 alpha = 0인 곳).
// 각각 Y·Cb·Cr 가우스 혼합(3개, 대각 공분산, k-평균으로 시작해 EM 4번)을 맞추고, 영역 안 픽셀마다 사람일 확률 = p사람/(p사람 + p배경).
// 피부색만 보는 방식은 같은 색 계열 배경(따뜻한 조명의 벽·사물함)을 못 뺐다(실제 P2 0153K1). 작은 구멍(눈·콧구멍)은 넓게 평균해 메우고,
// 원본 밝기를 길잡이로 한 가이드 필터로 윤곽에 맞춘다. 결과 alpha ≤ 원래 alpha(영역 밖으로 넓어지지 않음 → 영역 밖은 원본과 비트 동일).
// 사람·배경 표본이 모자라면(영역이 화면을 거의 채움 등) 원래 마스크 그대로. 픽셀 값은 바꾸지 않는다(선택만).
function fitGmm(samples, K = 3, iters = 4) {
  const n = samples.length / 3;
  // k-평균 시작: 밝기 순 등분 지점
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => samples[a * 3] - samples[b * 3]);
  const mu = Array.from({ length: K }, (_, k) => { const i = order[Math.floor(((k + 0.5) / K) * n)]; return [samples[i * 3], samples[i * 3 + 1], samples[i * 3 + 2]]; });
  const vr = Array.from({ length: K }, () => [0.01, 0.002, 0.002]), wt = new Array(K).fill(1 / K);
  const resp = new Float64Array(n * K);
  for (let it = 0; it < iters; it++) {
    for (let i = 0; i < n; i++) {
      let tot = 0;
      for (let k = 0; k < K; k++) {
        let q = Math.log(wt[k] + 1e-12);
        for (let c = 0; c < 3; c++) q += -0.5 * Math.log(vr[k][c]) - (samples[i * 3 + c] - mu[k][c]) ** 2 / (2 * vr[k][c]);
        resp[i * K + k] = q;
      }
      const mx = Math.max(...resp.subarray(i * K, i * K + K));
      for (let k = 0; k < K; k++) { resp[i * K + k] = Math.exp(resp[i * K + k] - mx); tot += resp[i * K + k]; }
      for (let k = 0; k < K; k++) resp[i * K + k] /= tot;
    }
    for (let k = 0; k < K; k++) {
      let nk = 0; const m = [0, 0, 0], v = [0, 0, 0];
      for (let i = 0; i < n; i++) { const r = resp[i * K + k]; nk += r; for (let c = 0; c < 3; c++) m[c] += r * samples[i * 3 + c]; }
      if (nk < 1e-6) continue;
      for (let c = 0; c < 3; c++) m[c] /= nk;
      for (let i = 0; i < n; i++) { const r = resp[i * K + k]; for (let c = 0; c < 3; c++) v[c] += r * (samples[i * 3 + c] - m[c]) ** 2; }
      mu[k] = m; vr[k] = v.map((x, c) => Math.max(c ? 4e-5 : 4e-4, x / nk)); wt[k] = nk / n;
    }
  }
  return { K, mu, vr, wt };
}
const gmmEval = ({ K, mu, vr, wt }) => (y, cb, cr) => {
  let t = 0;
  for (let k = 0; k < K; k++) t += wt[k] * Math.exp(-((y - mu[k][0]) ** 2) / (2 * vr[k][0]) - ((cb - mu[k][1]) ** 2) / (2 * vr[k][1]) - ((cr - mu[k][2]) ** 2) / (2 * vr[k][2])) / Math.sqrt(vr[k][0] * vr[k][1] * vr[k][2]);
  return t;
};
// 사람·배경 색 모델만 배운다(D-069 — 렌더 전에 몇 프레임에서 미리 배워 두고 모든 프레임이 같은 값을 쓰게). 표본이 모자라면 null
// skinOnly(v3): 사람 표본에서 가장 어두운 15%(눈·눈썹·수염·콧구멍)를 뺀다 — 그것들은 얼굴 중심 사전이 맡고, 같은 색인 머리카락이 사람 쪽으로 분류되지 않게
export function fitPersonModels(m, buf, f, { skinOnly = false } = {}) {
  if (!m.w || !m.h) return null;
  const p = planesOf(buf, f), W = f.width, H = f.height, { x0, y0, w, h, a } = m;
  const px = (X, Y) => { const ci = Math.floor(Y / f.sy) * f.cw + Math.floor(X / f.sx); return [(p.y[Y * W + X] - f.yBlack) / f.yScale, (p.u[ci] - f.cZero) / f.cScale, (p.v[ci] - f.cZero) / f.cScale]; };
  const alphaAt = (X, Y) => { const i = X - x0, j = Y - y0; return i >= 0 && j >= 0 && i < w && j < h ? a[j * w + i] : 0; };
  let fg = [];
  const bg = [];
  const stepF = Math.max(1, Math.round(Math.sqrt((w * h * 0.16) / 4000)));
  for (let j = Math.floor(h * 0.3); j < Math.ceil(h * 0.7); j += stepF) for (let i = Math.floor(w * 0.3); i < Math.ceil(w * 0.7); i += stepF) if (a[j * w + i] >= 0.99) fg.push(...px(x0 + i, y0 + j));
  const ex = Math.round(Math.max(w, h) * 0.25), bx0 = Math.max(0, x0 - ex), by0 = Math.max(0, y0 - ex), bx1 = Math.min(W, x0 + w + ex), by1 = Math.min(H, y0 + h + ex);
  const stepB = Math.max(1, Math.round(Math.sqrt(((bx1 - bx0) * (by1 - by0)) / 6000)));
  for (let Y = by0; Y < by1; Y += stepB) for (let X = bx0; X < bx1; X += stepB) if (alphaAt(X, Y) <= 0) bg.push(...px(X, Y));
  if (skinOnly && fg.length / 3 >= 50) {
    const ys = []; for (let i = 0; i < fg.length; i += 3) ys.push(fg[i]);
    ys.sort((p, q) => p - q);
    var darkCut = ys[Math.floor(0.15 * ys.length)];
    const cut = darkCut, kept = [];
    for (let i = 0; i < fg.length; i += 3) if (fg[i] > cut) kept.push(fg[i], fg[i + 1], fg[i + 2]);
    fg = kept;
  }
  if (fg.length / 3 < 50 || bg.length / 3 < 50) return null;
  return { fg: fitGmm(fg), bg: fitGmm(bg), fg_samples: fg.length / 3, bg_samples: bg.length / 3, ...(skinOnly && { dark_cut: darkCut }) };
}
// anchors(선택, D-069): [{ w, models }] — 렌더 전에 0.5초마다 배운 모델 중 이 프레임 앞뒤 두 개와 시간 가중치.
// 사람일 확률을 둘의 가중 평균으로 → 프레임마다·작업자마다 같은 값이 서서히 바뀐다(깜빡임 없음). 없으면 이 프레임에서 배운다(미리보기)
// 얼굴 중심 사전(v3): 그린/추적한 모양(넓히기 전) 안쪽 약 70% — 경계는 부드럽게(반경 30%에 걸쳐). 색과 관계없이 얼굴로 본다
export function faceCore(type, shape, W, H) {
  const raw = rasterizeMask(type, shape, W, H, { feather: 0, expand: 0 });
  let n = 0;
  for (const v of raw.a) n += v;
  const r = Math.sqrt(n / Math.PI); // 같은 넓이 원의 반지름(px)
  return r >= 2 ? rasterizeMask(type, shape, W, H, { feather: 0.3 * r, expand: -0.3 * r }) : null;
}
// opts.core(v3): faceCore 결과 — 얼굴 안쪽은 색 판정과 관계없이 남긴다(눈·입·수염·그늘진 피부). 결과는 여전히 ≤ 원래 alpha
export function refineSkinMask(m, buf, f, amount, anchors = null, { core = null } = {}) {
  const s = Math.max(0, Math.min(1, amount / 100));
  if (s <= 0 || !m.w || !m.h) return m;
  const p = planesOf(buf, f), W = f.width, { x0, y0, w, h, a } = m;
  const px = (X, Y) => { const ci = Math.floor(Y / f.sy) * f.cw + Math.floor(X / f.sx); return [(p.y[Y * W + X] - f.yBlack) / f.yScale, (p.u[ci] - f.cZero) / f.cScale, (p.v[ci] - f.cZero) / f.cScale]; };
  let parts = (anchors || []).filter((x) => x.models && x.w > 0);
  if (!parts.length) {
    const own = fitPersonModels(m, buf, f, { skinOnly: !!core });
    if (!own) return m;
    parts = [{ w: 1, models: own }];
  }
  const evals = parts.map((x) => ({ w: x.w, F: gmmEval(x.models.fg), B: gmmEval(x.models.bg) }));
  const wsum = evals.reduce((t, x) => t + x.w, 0);
  // v3: 피부 어두운 기준(dark_cut)의 절반보다 어두운 곳은 사람 피부로 보지 않는다(머리카락·어두운 옷 — 얼굴 안쪽은 중심 사전이 따로 남김)
  const cuts = core ? parts.filter((x) => x.models.dark_cut != null) : [];
  const darkCut = cuts.length ? cuts.reduce((t, x) => t + x.w * x.models.dark_cut, 0) / cuts.reduce((t, x) => t + x.w, 0) : null;
  const I = new Float64Array(w * h), L = new Float64Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const k = j * w + i, [yy, cb, cr] = px(x0 + i, y0 + j);
    I[k] = Math.max(0, Math.min(1, yy));
    if (a[k] <= 0) continue;
    let v = 0;
    for (const e of evals) { const f1 = e.F(yy, cb, cr), b1 = e.B(yy, cb, cr); v += e.w * (f1 + b1 > 0 ? f1 / (f1 + b1) : 0.5); }
    L[k] = v / wsum;
    if (darkCut != null && darkCut > 0) { const t = Math.max(0, Math.min(1, (yy - 0.35 * darkCut) / (0.3 * darkCut))); L[k] *= t * t * (3 - 2 * t); }
  }
  // 작은 구멍 메우기(얼굴 폭의 약 1/24 반경 평균) → 사람일 확률이 절반 넘는 곳을 더 또렷하게(0.35~0.65 → 0~1)
  const Ls = boxMean(L, w, h, Math.max(2, Math.round(Math.min(w, h) / 24)));
  const P = new Float64Array(w * h);
  const coreAt = core ? (k) => { const X = x0 + (k % w) - core.x0, Y = y0 + Math.floor(k / w) - core.y0; return X >= 0 && Y >= 0 && X < core.w && Y < core.h ? core.a[Y * core.w + X] : 0; } : () => 0;
  for (let k = 0; k < w * h; k++) {
    if (a[k] <= 0) continue;
    const t = Math.max(0, Math.min(1, (Ls[k] - 0.35) / 0.3)), sm = t * t * (3 - 2 * t);
    P[k] = a[k] * (1 - s + s * Math.max(sm, coreAt(k)));
  }
  const r = Math.max(3, Math.round(Math.min(w, h) / 40));
  const q = guidedFilter(I, P, w, h, r, 1e-3);
  const out = new Float32Array(w * h);
  for (let k = 0; k < w * h; k++) out[k] = a[k] > 0 ? Math.max(0, Math.min(a[k], q[k])) : 0;
  return { ...m, a: out, skin: { anchors: parts.length } };
}

// ---------------------------------------------------------------- 클립 고정(v4): 대표 프레임들로 매트·밑밝기를 한 번 정한다
// 대표 프레임 번호: 클립을 같은 길이 7구간으로 나눈 가운데(짧은 클립은 있는 만큼)
export const STATIC_SAMPLES = 7;
export function staticFrameList(total) {
  const t = Math.max(1, total | 0), k = Math.min(STATIC_SAMPLES, t);
  return [...new Set(Array.from({ length: k }, (_, i) => Math.min(t - 1, Math.floor(((i + 0.5) * t) / k))))];
}
// bufs: 대표 프레임들의 **원본** 버퍼. shapeFrame: 마스크 모양을 읽을 프레임(고정 모양 하나).
// 프레임마다 v3와 같은 방법으로 인물 매트(색상 키 × 인물 모양)와 밑밝기를 구한 뒤 픽셀별 중앙값 →
//   매트는 작은 반경 평균으로 한 번 더 부드럽게(그린 영역 alpha를 넘지 않음 — 영역 밖은 원본 그대로), 밑밝기도 같은 반경 평균.
// 반환 { m: 고정 매트, B: 고정 밑밝기(선형광) | null, bref: 기준 밑밝기 | null, samples }
// 중앙값이라 고개를 잠깐 돌리거나 손이 지나간 프레임 하나는 결과에 남지 않는다. 사람이 자리를 옮기는 클립은 대상이 아니다
export function buildStaticPerson(bufs, f, mask, shapeFrame, params, transfer) {
  const p = full(params), shape = maskShapeAt(mask, shapeFrame);
  const geom = rasterizeMask(mask.type, shape, f.width, f.height, { feather: p.feather || 0, expand: p.expand || 0 });
  const { w, h } = geom, N = w * h;
  if (!N || !bufs.length) return { m: geom, B: null, bref: null, samples: 0 };
  const core = faceCore(mask.type, shape, f.width, f.height);
  const per = bufs.map((buf) => {
    const keyed = applyKey(geom, buf, f, p.key);
    const m = p.skin_mask > 0 ? refineSkinMask(keyed, buf, f, p.skin_mask, null, { core }) : keyed;
    return { a: m.a, ...(transfer ? relightBase(buf, f, m, transfer, p.shading || 0) : { B: null, bref: null }) };
  });
  const K = per.length, tmp = new Float64Array(K);
  const med = (get) => { const out = new Float64Array(N); for (let k = 0; k < N; k++) { for (let i = 0; i < K; i++) tmp[i] = get(per[i], k); out[k] = K === 1 ? tmp[0] : (tmp.sort(), K % 2 ? tmp[K >> 1] : (tmp[K / 2 - 1] + tmp[K / 2]) / 2); } return out; };
  const r = Math.max(1, Math.round(Math.min(w, h) / 80));
  const aMed = boxMean(med((x, k) => x.a[k]), w, h, r);
  const a = Float32Array.from(aMed, (v, k) => Math.max(0, Math.min(geom.a[k], v)));
  const withB = per.filter((x) => x.B && x.bref != null);
  let B = null, bref = null;
  if (withB.length === K) {
    B = boxMean(med((x, k) => x.B[k]), w, h, r);
    const bs = per.map((x) => x.bref).sort((x, y) => x - y);
    bref = K % 2 ? bs[K >> 1] : Math.sqrt(bs[K / 2 - 1] * bs[K / 2]);
  }
  return { m: { ...geom, a, skin: { static: K } }, B, bref, samples: K };
}

// ---------------------------------------------------------------- 프레임 처리
// buf: 원본 프레임(그대로 둔다), 반환: 새 Buffer + 통계. alpha=0 픽셀은 원본 값 그대로 복사된다.
// color: { transfer, colorSpace } — 원본의 전송 특성(resolveTransfer 결과)과 색 행렬(ffprobe color_space)
export function processFrame(buf, f, mask, params, stats, color = {}) {
  const p = full(params);
  const out = Buffer.from(buf);
  const src = planesOf(buf, f), dst = planesOf(out, f);
  const tone = makeTone(p, color.transfer);
  const mats = gamutMatrices(color.colorSpace);
  const mix = p.mix / 100, sat = 1 + p.saturation / 100;
  const { x0, y0, w, h, a } = mask;
  const yN = (v) => (v - f.yBlack) / f.yScale;
  const yQ = (n) => Math.min(f.max, Math.max(0, Math.round(n * f.yScale + f.yBlack)));
  const cQ = (n) => Math.min(f.max, Math.max(0, Math.round(n * f.cScale + f.cZero)));
  const W = f.width;
  // 채움광(D-063): 픽셀마다 노출 배수. 밑밝기 B(선형광, 가이드 필터로 부드럽게)가 마스크 안 중앙값 Bref보다 어두우면 더, 밝으면 덜.
  // 가중 w = log2(T/B)/log2(T/Bref)를 0~1.5로 자르고 relight%만큼 1에서 옮긴다(T = 목표 42% 밝기). ev ≤ 0이면 쓰지 않는다
  const rl = p.relight / 100;
  const v3 = isV3(p);
  let evAt = null;
  if (color.evAt !== undefined) evAt = color.evAt; // v4(클립 고정): 미리 정한 이득 지도 — 이 프레임에서 다시 재지 않는다
  else if (rl > 0 && p.ev > 0 && w && h) {
    // v3: 밑밝기는 분석 영상(원본 프레임, color.analysis)에서 — 마스크 선택·기준 밑밝기와 같은 기준. 노출은 buf(처리된 프레임)에 건다
    const { B, bref } = relightBase(v3 && color.analysis ? color.analysis : buf, f, mask, color.transfer, v3 ? p.shading : null);
    // 렌더는 미리 정한 기준(앞뒤 기준 프레임에서 시간 보간, D-069)을 쓴다 — 프레임마다 중앙값이 흔들려 밝기가 깜빡이지 않게
    if (bref != null) evAt = relightEv(p, B, color.bref ?? bref, color.transfer);
  }
  // v3 하이라이트 보호: 무릎(1 − 0.3·highlight) 위를 지수 어깨로 — 기울기 1에서 시작해 1에 다가감, 원본보다 어둡게는 안 함
  const knee = 1 - 0.3 * (p.highlight / 100);
  const shoulder = v3 && p.highlight > 0 ? (v, y) => (v > knee && v > y ? Math.max(y, knee + (1 - knee) * (1 - Math.exp(-(v - knee) / (1 - knee)))) : v) : (v) => v;
  const toneAt = evAt ? (k, y) => shoulder(makeToneFast(p, color.transfer, evAt[k], y), y) : (k, y) => shoulder(tone(y), y);
  // 루마
  for (let j = 0; j < h; j++) {
    const row = (y0 + j) * W;
    for (let i = 0; i < w; i++) {
      const al = a[j * w + i] * mix;
      if (al <= 0) continue;
      const idx = row + x0 + i;
      const y = yN(src.y[idx]);
      let o = toneAt(j * w + i, y);
      // 원본이 이미 범위 밖(초백색 등)이면 그 값까지만 허용 — 중립 설정은 항등
      o = Math.min(Math.max(o, Math.min(0, y)), Math.max(1, y));
      if (a[j * w + i] >= 0.5) {
        stats.mask_px++;
        if (y <= 0.02) stats.crushed_px++;
        if (y >= 0.995) stats.src_clipped_px++;
        else if (o >= 0.995) stats.new_clipped_px++;
      }
      dst.y[idx] = yQ(y + al * (o - y));
    }
  }
  // 크로마: 블록 평균 alpha와 블록 평균 루마로 같은 비율을 적용
  const cx0 = Math.floor(x0 / f.sx), cy0 = Math.floor(y0 / f.sy);
  const cx1 = Math.ceil((x0 + w) / f.sx), cy1 = Math.ceil((y0 + h) / f.sy);
  for (let cj = cy0; cj < Math.min(f.ch, cy1); cj++) {
    for (let ci = cx0; ci < Math.min(f.cw, cx1); ci++) {
      let as = 0, ys = 0, n = 0, es = 0, en = 0;
      for (let dy = 0; dy < f.sy; dy++) {
        for (let dx = 0; dx < f.sx; dx++) {
          const X = ci * f.sx + dx, Y = cj * f.sy + dy;
          if (X >= f.width || Y >= f.height) continue;
          n++;
          ys += yN(src.y[Y * W + X]);
          const li = X - x0, lj = Y - y0;
          if (li >= 0 && lj >= 0 && li < w && lj < h) { as += a[lj * w + li]; if (evAt) { es += evAt[lj * w + li]; en++; } }
        }
      }
      const al = (as / n) * mix;
      if (al <= 0) continue;
      const ym = ys / n;
      const yt = shoulder(evAt && en ? makeToneFast(p, color.transfer, es / en, ym) : tone(ym), ym);
      const yo = Math.min(Math.max(yt, Math.min(0, ym)), Math.max(1, ym));
      const ratio = ym > 1e-3 ? Math.min(16, Math.max(0, yo / ym)) : Math.pow(2, p.ev * OETF_EXP);
      let k = ratio * sat;
      const idx = cj * f.cw + ci;
      const cb = (src.u[idx] - f.cZero) / f.cScale, cr = (src.v[idx] - f.cZero) / f.cScale;
      if (k > 1 && (cb || cr)) {
        // 밝힌 뒤 R'G'B'가 범위를 넘지 않게. 원본부터 범위 밖이면 원본 채도 아래로는 줄이지 않는다
        const inGamut = gamutK(ym, cb, cr, 1, mats) >= 1 - 1e-6;
        k = Math.min(k, inGamut ? gamutK(Math.min(1, yo), cb, cr, k, mats) : Math.max(1, gamutK(Math.min(1, yo), cb, cr, k, mats)));
      }
      for (const pl of ['u', 'v']) {
        const c = pl === 'u' ? cb : cr;
        let o = c * k;
        const lim = Math.max(0.5, Math.abs(c));
        o = Math.max(-lim, Math.min(lim, o));
        dst[pl][idx] = cQ(c + al * (o - c));
      }
    }
  }
  return out;
}

export const newExposureStats = () => ({ frames: 0, mask_px: 0, crushed_px: 0, src_clipped_px: 0, new_clipped_px: 0, lost_frames: 0 });

// 클리핑·암부 경고 (F-03 5번, T-06)
export function exposureWarnings(stats) {
  const w = [];
  if (!stats.mask_px) {
    w.push({ code: 'MASK_EMPTY', message: '마스크 영역이 화면 밖이거나 비어 있어 아무것도 바뀌지 않았습니다.' });
    return w;
  }
  const pct = (n) => ((100 * n) / stats.mask_px).toFixed(1);
  if (stats.lost_frames > 0) w.push({ code: 'FACE_TRACK_LOST', message: `얼굴 추적을 놓친 구간(앞뒤 전환 포함) ${stats.lost_frames}프레임은 노출 보정을 줄이거나 껐습니다. 그 구간은 마스크를 직접 고치세요.` });
  if (stats.crushed_px / stats.mask_px > 0.005) w.push({ code: 'SHADOW_CRUSHED', message: `마스크 안 ${pct(stats.crushed_px)}%가 거의 완전한 검정으로 기록되어 있습니다. 기록되지 않은 디테일은 복구할 수 없습니다(밝혀도 평평하게 남음).` });
  if (stats.src_clipped_px / stats.mask_px > 0.005) w.push({ code: 'SOURCE_HIGHLIGHT_CLIPPED', message: `마스크 안 ${pct(stats.src_clipped_px)}%는 원본에서 이미 하이라이트가 잘렸습니다. 잘린 부분은 복구할 수 없습니다.` });
  if (stats.new_clipped_px / stats.mask_px > 0.005) w.push({ code: 'OUTPUT_HIGHLIGHT_CLIPPING', message: `보정 때문에 마스크 안 ${pct(stats.new_clipped_px)}%가 흰색으로 잘립니다. EV를 낮추세요.` });
  return w;
}

// 히스토그램(정규화 Y' 0~1을 64칸) — 화면 표시용. alphaMask가 있으면 마스크 안(≥0.5)만
export function lumaHistogram(buf, f, mask = null, bins = 64) {
  const { y } = planesOf(buf, f);
  const hist = new Array(bins).fill(0);
  const add = (v) => {
    const n = (v - f.yBlack) / f.yScale;
    hist[Math.min(bins - 1, Math.max(0, Math.floor(n * bins)))]++;
  };
  if (!mask) {
    for (let i = 0; i < y.length; i += 3) add(y[i]);
  } else {
    for (let j = 0; j < mask.h; j++) for (let i = 0; i < mask.w; i++) if (mask.a[j * mask.w + i] >= 0.5) add(y[(mask.y0 + j) * f.width + mask.x0 + i]);
  }
  return hist;
}
