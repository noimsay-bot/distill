// 고정 영역·기준 명암 + 시간에 따라 부드러운 보정량. 실제 픽셀/필드는 시간축에서 섞지 않는다.
import { faceCore, isV3, maskShapeAt, planesOf, rasterizeMask, refineSkinMask, relightBase, TRANSFER_CURVES } from './exposure.mjs';
import { applyKey } from './colorkey.mjs';

export const isFixedExposure = (p) => p?.region_mode === 'fixed';

export function fixedExposureReference(buf, f, mask, p, transfer) {
  const shape = maskShapeAt(mask, p.region_frame ?? p.reference_frame ?? 0);
  const raster = applyKey(rasterizeMask(mask.type, shape, f.width, f.height, { feather: p.feather || 0, expand: p.expand || 0 }), buf, f, p.key);
  const core = isV3(p) ? faceCore(mask.type, shape, f.width, f.height) : null;
  const fixedMask = refineSkinMask(raster, buf, f, p.skin_mask || 0, null, { core });
  const base = relightBase(buf, f, fixedMask, transfer, isV3(p) ? p.shading || 0 : null);
  return { fixedMask, base, level: exposureLevel(buf, f, fixedMask, transfer) };
}

export function exposureLevel(buf, f, mask, transfer) {
  const y = planesOf(buf, f).y, inv = TRANSFER_CURVES[transfer].inv, values = [];
  const stride = Math.max(1, Math.ceil(Math.sqrt(mask.w * mask.h / 4096)));
  for (let j = 0; j < mask.h; j += stride) for (let i = 0; i < mask.w; i += stride) {
    if (mask.a[j * mask.w + i] < 0.5) continue;
    const v = (y[(j + mask.y0) * f.width + i + mask.x0] - f.yBlack) / f.yScale;
    if (v > 0.01 && v < 0.98) values.push(inv(v));
  }
  values.sort((a, b) => a - b);
  return values.length ? values[values.length >> 1] : null;
}

// 작은 측정 흔들림은 따라가지 않는다. 보정량만 초 단위로 평활화하고 변화율도 제한한다.
export function exposureCurve(samples, reference, p) {
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const tau = p.adaptation_sec ?? 1.5;
  const maxUp = Math.max(0, Math.min(1, 3 - (p.ev || 0)));
  const raw = samples.map((s) => {
    let delta = p.ev > 0 && reference > 0 && s.level > 0 ? 0.65 * Math.log2(reference / s.level) : 0;
    if (Math.abs(delta) < 0.1) delta = 0;
    return { ...s, delta: clamp(delta, -Math.max(0, p.ev || 0), maxUp) };
  });
  const curve = raw.map((s) => {
    let sum = 0, weight = 0;
    for (const q of raw) {
      const dt = Math.abs(q.t - s.t);
      if (dt > tau * 3) continue;
      const w = Math.exp(-0.5 * (dt / tau) ** 2);
      sum += w * q.delta; weight += w;
    }
    return { n: s.n, t: s.t, delta: weight ? sum / weight : 0 };
  });
  // 최대 0.5스톱/초. 병렬 처리·역순 스크럽에서도 같은 곡선.
  for (let i = 1; i < curve.length; i++) {
    const max = 0.5 * Math.max(0, curve[i].t - curve[i - 1].t);
    curve[i].delta = clamp(curve[i].delta, curve[i - 1].delta - max, curve[i - 1].delta + max);
  }
  for (let i = curve.length - 2; i >= 0; i--) {
    const max = 0.5 * Math.max(0, curve[i + 1].t - curve[i].t);
    curve[i].delta = clamp(curve[i].delta, curve[i + 1].delta - max, curve[i + 1].delta + max);
  }
  // 사용자가 고른 기준 프레임에서는 입력한 EV를 그대로 적용한다.
  const referenceDelta = exposureDelta(curve, p.reference_frame || 0, p.reference_time ?? null);
  for (const s of curve) s.delta = clamp(s.delta - referenceDelta, -Math.max(0, p.ev || 0), maxUp);
  return curve;
}

export function exposureDelta(curve, n, time = null) {
  if (!curve.length) return 0;
  let a = curve[0], b = a;
  for (const s of curve) { b = s; if (s.n >= n) break; a = s; }
  const t = time != null && b.t > a.t ? Math.max(0, Math.min(1, (time - a.t) / (b.t - a.t))) : b.n > a.n ? Math.max(0, Math.min(1, (n - a.n) / (b.n - a.n))) : 0;
  return a.delta + (b.delta - a.delta) * t;
}
