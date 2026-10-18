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
import { validateKey } from './colorkey.mjs';
import { EngineError } from './tools.mjs';

export const EXPOSURE_ALGORITHM = 'nrs-masked-exposure-2';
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
};

export function validateExposureParams(p) {
  for (const [k, [lo, hi]] of Object.entries(EXPOSURE_LIMITS)) {
    const v = p[k];
    if (v == null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new EngineError('BAD_PARAM', `${k}는 ${lo}~${hi} 사이 숫자여야 합니다.`, 2);
  }
  validateKey(p.key);
  if (p.assume_transfer != null && p.assume_transfer !== 'bt709') throw new EngineError('BAD_PARAM', 'assume_transfer는 null 또는 "bt709"만 쓸 수 있습니다.', 2);
}

const full = (p) => ({ ev: 0, shadows: 0, midtones: 0, contrast: 0, saturation: 0, feather: 0, expand: 0, mix: 100, assume_transfer: null, ...p });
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
  // 루마
  for (let j = 0; j < h; j++) {
    const row = (y0 + j) * W;
    for (let i = 0; i < w; i++) {
      const al = a[j * w + i] * mix;
      if (al <= 0) continue;
      const idx = row + x0 + i;
      const y = yN(src.y[idx]);
      let o = tone(y);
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
      let as = 0, ys = 0, n = 0;
      for (let dy = 0; dy < f.sy; dy++) {
        for (let dx = 0; dx < f.sx; dx++) {
          const X = ci * f.sx + dx, Y = cj * f.sy + dy;
          if (X >= f.width || Y >= f.height) continue;
          n++;
          ys += yN(src.y[Y * W + X]);
          const li = X - x0, lj = Y - y0;
          if (li >= 0 && lj >= 0 && li < w && lj < h) as += a[lj * w + li];
        }
      }
      const al = (as / n) * mix;
      if (al <= 0) continue;
      const ym = ys / n;
      const yo = Math.min(Math.max(tone(ym), Math.min(0, ym)), Math.max(1, ym));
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

export const newExposureStats = () => ({ frames: 0, mask_px: 0, crushed_px: 0, src_clipped_px: 0, new_clipped_px: 0 });

// 클리핑·암부 경고 (F-03 5번, T-06)
export function exposureWarnings(stats) {
  const w = [];
  if (!stats.mask_px) {
    w.push({ code: 'MASK_EMPTY', message: '마스크 영역이 화면 밖이거나 비어 있어 아무것도 바뀌지 않았습니다.' });
    return w;
  }
  const pct = (n) => ((100 * n) / stats.mask_px).toFixed(1);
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
