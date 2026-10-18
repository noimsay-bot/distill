// 색상 범위 키 (HSL 세컨더리 방식, FilmCraft render/effects.rs hsl_key 참고 — MIT OR Apache-2.0)
// 마스크 안에서 색상·채도·밝기 범위에 드는 픽셀만 고른다(영역 선택만 — 픽셀 값을 만들지 않음).
// FilmCraft는 RGB→HSL에서 키를 잡지만, 여기서는 원본 Y'CbCr에서 바로 계산해 색 행렬을 가정하지 않는다:
//   색상 = atan2(Cr, Cb)(도), 채도 = 2·|CbCr| (0~1 근사), 밝기 = 정규화 Y'
// 키 = 색상항 × 채도항 × 밝기항, 각 항은 경계에서 soft 폭으로 부드럽게.
import { planesOf } from './exposure.mjs';
import { EngineError } from './tools.mjs';

export const KEY_DEFAULT = { enabled: false, hue: 30, hue_range: 40, sat_min: 10, luma_min: 5, luma_max: 95, soft: 30, invert: false };

export function validateKey(k) {
  if (k == null) return;
  if (typeof k !== 'object') throw new EngineError('BAD_PARAM', 'key는 객체여야 합니다.', 2);
  const num = (v, lo, hi, name) => {
    if (v == null) return;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new EngineError('BAD_PARAM', `key.${name}는 ${lo}~${hi} 사이 숫자여야 합니다.`, 2);
  };
  num(k.hue, 0, 360, 'hue');
  num(k.hue_range, 1, 360, 'hue_range');
  num(k.sat_min, 0, 100, 'sat_min');
  num(k.luma_min, 0, 100, 'luma_min');
  num(k.luma_max, 0, 100, 'luma_max');
  num(k.soft, 0, 100, 'soft');
  if (k.luma_min != null && k.luma_max != null && k.luma_min > k.luma_max) throw new EngineError('BAD_PARAM', 'key.luma_min이 luma_max보다 큽니다.', 2);
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export function keyValue(k, Y, cb, cr) {
  const soft = Math.max(0.01, ((k.soft ?? 30) / 100) * 0.3);
  let h = (Math.atan2(cr, cb) * 180) / Math.PI;
  if (h < 0) h += 360;
  const dh = Math.min(Math.abs(h - k.hue), 360 - Math.abs(h - k.hue)) / 360;
  const mh = 1 - clamp01((dh - k.hue_range / 360 / 2) / soft);
  const s = Math.min(1, 2 * Math.hypot(cb, cr));
  const ms = clamp01((s - k.sat_min / 100) / soft);
  const ml = Math.min(clamp01((Y - k.luma_min / 100) / soft), clamp01((k.luma_max / 100 - Y) / soft));
  const v = mh * ms * ml;
  return k.invert ? 1 - v : v;
}

// 기하 마스크(m: {x0,y0,w,h,a})에 키를 곱한 새 마스크. buf: 키를 잡을 프레임(그 단계의 입력)
export function applyKey(m, buf, f, key) {
  if (!key?.enabled) return m;
  const k = { ...KEY_DEFAULT, ...key };
  const p = planesOf(buf, f);
  const a = new Float32Array(m.a.length);
  for (let j = 0; j < m.h; j++) {
    const Yr = m.y0 + j;
    for (let i = 0; i < m.w; i++) {
      const al = m.a[j * m.w + i];
      if (al <= 0) continue;
      const X = m.x0 + i;
      const ci = Math.floor(Yr / f.sy) * f.cw + Math.floor(X / f.sx);
      const Y = (p.y[Yr * f.width + X] - f.yBlack) / f.yScale;
      a[j * m.w + i] = al * keyValue(k, Y, (p.u[ci] - f.cZero) / f.cScale, (p.v[ci] - f.cZero) / f.cScale);
    }
  }
  return { ...m, a };
}

// 고른 지점의 색에서 키 값 제안(색상 중심·밝기 범위)
export function suggestKey(buf, f, px, py, r = 3) {
  const p = planesOf(buf, f);
  let Y = 0, cb = 0, cr = 0, n = 0;
  for (let y = Math.max(0, py - r); y <= Math.min(f.height - 1, py + r); y++) for (let x = Math.max(0, px - r); x <= Math.min(f.width - 1, px + r); x++) {
    const ci = Math.floor(y / f.sy) * f.cw + Math.floor(x / f.sx);
    Y += (p.y[y * f.width + x] - f.yBlack) / f.yScale; cb += (p.u[ci] - f.cZero) / f.cScale; cr += (p.v[ci] - f.cZero) / f.cScale; n++;
  }
  Y /= n; cb /= n; cr /= n;
  let h = (Math.atan2(cr, cb) * 180) / Math.PI;
  if (h < 0) h += 360;
  const s = Math.min(1, 2 * Math.hypot(cb, cr));
  return { ...KEY_DEFAULT, enabled: true, hue: Math.round(h), hue_range: 40, sat_min: Math.max(0, Math.round(s * 100 * 0.4)), luma_min: Math.max(0, Math.round(Y * 100 - 30)), luma_max: Math.min(100, Math.round(Y * 100 + 30)) };
}
