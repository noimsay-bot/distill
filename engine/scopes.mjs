// 영상 스코프 (Lumetri 스코프 방식, FilmCraft scopes 크레이트 참고 — MIT OR Apache-2.0)
// FilmCraft는 표시용 R'G'B'에서 계산하지만, 여기서는 원본 Y'CbCr 평면에서 바로 계산한다 → 색 행렬을 가정하지 않는다.
//  - 루마 파형: 열마다 Y' 분포. 세로 범위 −7%~109%(방송 범위 밖 초백색·초흑색도 보이게), 0%·100% 기준선
//  - YCbCr 퍼레이드: Y' | Cb+½ | Cr+½ 를 나란히
//  - 벡터스코프: Cb 가로, Cr 세로(위가 +), 반경 0.5 = 최대 채도. 피부색 선(123°)은 화면에서 그린다
//  - 히스토그램: Y' 256칸
// 표본은 최대 480×270(1080p는 4픽셀마다)으로 솎아 낸다(평균 없음 — FilmCraft와 같음).
import { planesOf } from './exposure.mjs';
import { encodePng } from './png.mjs';

const MAX_W = 480, MAX_H = 270;
const LO = -0.07, HI = 1.09;

function sampler(f) {
  const sx = Math.max(1, Math.ceil(f.width / MAX_W)), sy = Math.max(1, Math.ceil(f.height / MAX_H));
  return { sx, sy, cols: Math.ceil(f.width / sx), rows: Math.ceil(f.height / sy) };
}
// 밀도 → 밝기(로그 비슷한 감마), 색은 rgb
function paint(grid, w, h, rgbOf) {
  let max = 1;
  for (const v of grid) if (v > max) max = v;
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < grid.length; i++) {
    if (!grid[i]) continue;
    const t = Math.min(1, 0.25 + 0.75 * Math.sqrt(grid[i] / max));
    const [r, g, b] = rgbOf(i);
    out[i * 4] = r * t; out[i * 4 + 1] = g * t; out[i * 4 + 2] = b * t; out[i * 4 + 3] = 255;
  }
  return out;
}
function background(img, w, h, lines) {
  // 투명 배경을 검정으로, 기준선(행 번호들)을 회색으로
  for (let i = 0; i < w * h; i++) if (!img[i * 4 + 3]) { img[i * 4 + 3] = 255; }
  for (const y of lines) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    if (img[o] + img[o + 1] + img[o + 2] === 0) { img[o] = img[o + 1] = img[o + 2] = 60; }
  }
  return img;
}
const rowOf = (v, rows) => Math.round(((HI - v) / (HI - LO)) * (rows - 1));

// 반환: { waveform, parade, vectorscope, histogram } PNG Buffer + 요약 수치
export function computeScopes(buf, f, { rows = 256, vsize = 256 } = {}) {
  const p = planesOf(buf, f);
  const { sx, sy, cols } = sampler(f);
  const yN = (v) => (v - f.yBlack) / f.yScale, cN = (v) => (v - f.cZero) / f.cScale;
  const wf = new Uint32Array(cols * rows);
  const par = new Uint32Array(cols * 3 * rows);
  const vec = new Uint32Array(vsize * vsize);
  const hist = new Uint32Array(256);
  let n = 0, below = 0, above = 0, ySum = 0, satSum = 0;
  for (let y = 0; y < f.height; y += sy) {
    for (let x = 0, c = 0; x < f.width; x += sx, c++) {
      const Y = yN(p.y[y * f.width + x]);
      const ci = Math.floor(y / f.sy) * f.cw + Math.floor(x / f.sx);
      const cb = cN(p.u[ci]), cr = cN(p.v[ci]);
      n++; ySum += Y; satSum += Math.hypot(cb, cr);
      if (Y < 0) below++;
      if (Y > 1) above++;
      const r = rowOf(Y, rows);
      if (r >= 0 && r < rows) wf[r * cols + c]++;
      for (const [k, v] of [[0, Y], [1, cb + 0.5], [2, cr + 0.5]]) {
        const rr = rowOf(v, rows);
        if (rr >= 0 && rr < rows) par[rr * cols * 3 + k * cols + c]++;
      }
      const vx = Math.round((cb / 1.2 + 0.5) * (vsize - 1)), vy = Math.round((0.5 - cr / 1.2) * (vsize - 1));
      if (vx >= 0 && vy >= 0 && vx < vsize && vy < vsize) vec[vy * vsize + vx]++;
      hist[Math.min(255, Math.max(0, Math.round(Y * 255)))]++;
    }
  }
  const lines = [rowOf(0, rows), rowOf(1, rows), rowOf(0.5, rows)];
  const green = () => [120, 255, 140];
  const parCol = (i) => [[230, 230, 230], [90, 150, 255], [255, 90, 90]][Math.floor((i % (cols * 3)) / cols)];
  const vecCol = (i) => {
    const cb = ((i % vsize) / (vsize - 1) - 0.5) * 1.2, cr = (0.5 - Math.floor(i / vsize) / (vsize - 1)) * 1.2;
    // 대략적인 색 표시(표시용): Y'=0.6 기준 709 행렬
    const Y = 0.6, R = Y + 1.5748 * cr, G = Y - 0.1873 * cb - 0.4681 * cr, B = Y + 1.8556 * cb;
    const s = (v) => Math.min(255, Math.max(60, v * 255));
    return [s(R), s(G), s(B)];
  };
  const hmax = Math.max(1, ...hist);
  const hw = 256, hh = 100, himg = new Uint8Array(hw * hh * 4);
  for (let x = 0; x < hw; x++) {
    const top = hh - Math.round((hist[x] / hmax) * (hh - 2));
    for (let y = 0; y < hh; y++) {
      const o = (y * hw + x) * 4;
      const on = y >= top;
      himg[o] = on ? 200 : 0; himg[o + 1] = on ? 200 : 0; himg[o + 2] = on ? 200 : 0; himg[o + 3] = 255;
    }
  }
  return {
    waveform: encodePng(cols, rows, background(paint(wf, cols, rows, green), cols, rows, lines)),
    parade: encodePng(cols * 3, rows, background(paint(par, cols * 3, rows, parCol), cols * 3, rows, lines)),
    vectorscope: encodePng(vsize, vsize, background(paint(vec, vsize, vsize, vecCol), vsize, vsize, [])),
    histogram: encodePng(hw, hh, himg),
    summary: {
      samples: n,
      luma_mean_pct: Math.round((ySum / n) * 1000) / 10,
      below_black_pct: Math.round((below / n) * 1000) / 10,
      above_white_pct: Math.round((above / n) * 1000) / 10,
      chroma_mean: Math.round((satSum / n) * 1000) / 1000,
      waveform_range: [LO, HI],
      vector_extent: 0.6,
    },
  };
}
