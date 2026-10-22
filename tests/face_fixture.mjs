// 합성 얼굴 도형(시험 전용, 실제 얼굴 아님) — tests/exposure_v3.test.mjs와 비교 스크립트가 같이 쓴다
import { planesOf } from '../engine/exposure.mjs';

export const W = 320, H = 240;
// 합성 얼굴 한 장(정규화 Y' 0~1, Cb·Cr −0.5~0.5) → 원하는 픽셀 형식 Buffer
// opts: { dx 얼굴 가로 이동, tone 피부 밝기 배율, bgLike 왼쪽 배경을 피부와 비슷한 색으로 }
export function faceYcc(x, y, { dx = 0, tone = 1, seed = 1, flat = false } = {}) {
  const cx = 160 + dx, cy = 120;
  const u = (x - cx) / 45, v = (y - cy) / 60, r = Math.hypot(u, v);
  const ell = (ex, ey, rx, ry) => ((x - ex) / rx) ** 2 + ((y - ey) / ry) ** 2 <= 1;
  const n = (((Math.sin(x * 12.9898 + y * 78.233 + seed) * 43758.5453) % 1) - 0.5) * 0.01; // 결정적 잡음 ±0.5%
  // 머리카락(얼굴 위 모자 모양)
  if (ell(cx, cy - 55, 52, 22) && y < cy - 40) return [0.06 + n, 0, 0];
  if (r <= 1) {
    // 피부: 왼쪽(밝은 면) 0.38 → 오른쪽(그늘 면) 0.14
    let Y = (flat ? 0.26 : 0.38 - 0.24 * ((x - (cx - 45)) / 90)) * tone;
    if (ell(cx + 8, cy + 4, 6, 14)) Y *= 0.7; // 코 그늘
    if (ell(cx - 10, cy - 36, 6, 4)) return [0.9 + n, -0.03, 0.04]; // 이마 반사
    if (ell(cx - 16, cy - 12, 9, 5) || ell(cx + 16, cy - 12, 9, 5)) return [0.07 + n, 0.0, 0.01]; // 눈
    if (ell(cx, cy + 28, 18, 5)) return [0.12 * tone + n, -0.01, 0.05]; // 입
    if (y > cy + 38) return [0.1 * tone + n, -0.01, 0.015]; // 수염
    return [Y + n, -0.07, 0.09];
  }
  if (Math.abs(x - cx) < 20 && y > cy + 55) return [0.2 * tone + n, -0.07, 0.09]; // 목
  return x < 160 ? [0.5 + n, -0.06, 0.07] : [0.45 + n, 0.05, -0.03]; // 왼쪽: 피부와 비슷한 따뜻한 배경
}
export function frameBuf(f, opts) {
  const buf = Buffer.alloc(f.frameSize), p = planesOf(buf, f);
  for (let y = 0; y < f.height; y++) for (let x = 0; x < f.width; x++) p.y[y * f.width + x] = Math.round(Math.max(0, Math.min(1, faceYcc(x, y, opts)[0])) * f.yScale + f.yBlack);
  for (let cy = 0; cy < f.ch; cy++) for (let cx = 0; cx < f.cw; cx++) {
    const [, cb, cr] = faceYcc(cx * f.sx, cy * f.sy, opts);
    p.u[cy * f.cw + cx] = Math.round(cb * f.cScale + f.cZero); p.v[cy * f.cw + cx] = Math.round(cr * f.cScale + f.cZero);
  }
  return buf;
}
