// M3 저조도 영상 노이즈 감소 (DEVELOPMENT_SPEC F-04) — 비생성형 시간축 + 공간 필터 'nrs-temporal-spatial-1'
//
// 시간축: 픽셀마다 앞뒤 프레임(반경 r ≤ 2)의 같은 위치 값을 가중 평균한다.
//   가중치 g(d) = (1 − (d/σ)²)²  (d < σ), 0 (d ≥ σ)   d = |이웃 − 현재|
//   → 차이가 잡음 범위(σ)보다 큰 곳(움직이는 물체)은 섞지 않아 잔상이 생기지 않는다.
//   장면 전환: 현재 프레임과 평균 절대 차이가 루마 범위의 8%를 넘는 이웃(그리고 그 너머)은 쓰지 않는다.
// 공간: 시간축 결과에 4방향 이웃(인터레이스면 같은 필드의 위아래 = 2줄 간격)을 같은 g로 가중 평균(강도 = spatial%).
// 결과는 항상 실제로 기록된 픽셀 값들의 볼록 결합이다 → 이웃 값 범위를 벗어난 새 값·새 디테일이 생길 수 없다.
//
// 강도 매핑: σ_luma = strength/100 × 0.06 × (루마 범위), σ_chroma = chroma/100 × 0.06 × (크로마 범위)
import { planesOf } from './exposure.mjs';
import { EngineError } from './tools.mjs';

export const DENOISE_ALGORITHM = 'nrs-temporal-spatial-1';
const SIGMA_MAX = 0.06;
const CUT_THRESHOLD = 0.08;

export function validateDenoiseParams(p) {
  for (const [k, lo, hi] of [['strength', 0, 100], ['chroma', 0, 100], ['spatial', 0, 100], ['mix', 0, 100]]) {
    const v = p[k];
    if (v != null && (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)) throw new EngineError('BAD_PARAM', `${k}는 ${lo}~${hi} 사이 숫자여야 합니다.`, 2);
  }
  if (p.temporal_radius != null && ![0, 1, 2].includes(p.temporal_radius)) throw new EngineError('BAD_PARAM', 'temporal_radius는 0, 1, 2 중 하나여야 합니다.', 2);
}

const full = (p) => ({ strength: 0, chroma: 0, spatial: 0, temporal_radius: 0, mix: 100, ...p });
export function isDenoiseActive(filter) {
  if (!filter?.enabled) return false;
  const p = full(filter.params);
  return p.mix > 0 && (p.strength > 0 || p.chroma > 0) && (p.temporal_radius > 0 || p.spatial > 0);
}
export const denoiseRadius = (filter) => (isDenoiseActive(filter) ? full(filter.params).temporal_radius : 0);

export const newDenoiseStats = () => ({ frames: 0, neighbors_used: 0, neighbors_cut: 0 });

// 장면 전환 판단: 루마 평균 절대 차이(16픽셀마다 표본)
function lumaDiff(a, b, f) {
  let s = 0, n = 0;
  for (let i = 0; i < a.length; i += 16) {
    s += Math.abs(a[i] - b[i]);
    n++;
  }
  return s / n / f.yScale;
}

const weightTable = (sigma, max) => {
  // |d| 정수값별 가중치 표 (d ≥ σ → 0)
  const n = Math.min(max + 1, Math.ceil(sigma) + 1);
  const t = new Float32Array(n);
  for (let d = 0; d < n; d++) t[d] = d < sigma ? (1 - (d / sigma) ** 2) ** 2 : 0;
  return t;
};

// frames: 이웃 프레임 Buffer 배열(가운데 = 처리할 프레임), center: 가운데 인덱스
// 반환: 새 Buffer
export function denoiseFrame(frames, center, f, params, { interlaced = false } = {}, stats = newDenoiseStats()) {
  const p = full(params);
  const cur = planesOf(frames[center], f);
  // 장면 전환 이웃 제외(가운데에서 바깥으로, 한 번 끊기면 그 너머도 제외)
  const use = [];
  for (const dir of [-1, 1]) {
    for (let k = center + dir; k >= 0 && k < frames.length; k += dir) {
      if (Math.abs(k - center) > p.temporal_radius) break;
      if (lumaDiff(cur.y, planesOf(frames[k], f).y, f) > CUT_THRESHOLD) {
        stats.neighbors_cut++;
        break;
      }
      use.push(k);
    }
  }
  stats.neighbors_used += use.length;
  stats.frames++;
  const nb = use.map((k) => planesOf(frames[k], f));
  const out = Buffer.from(frames[center]);
  const dst = planesOf(out, f);
  const mix = p.mix / 100, sp = p.spatial / 100;
  const dy = interlaced ? 2 : 1;
  // 속도: 내부 루프에 클로저·반복자 없이 형식 배열만 쓴다(1080 4:2:2 한 프레임 = 약 400만 표본)
  const plane = (key, w, h, sigma) => {
    if (sigma <= 0) return;
    const tab = weightTable(sigma, f.max);
    const tl = tab.length;
    const src = cur[key];
    const n = src.length;
    const qs = nb.map((q) => q[key]);
    const nq = qs.length;
    const T = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v0 = src[i];
      let acc = v0, ws = 1;
      for (let k = 0; k < nq; k++) {
        const qv = qs[k][i];
        const d = qv > v0 ? qv - v0 : v0 - qv;
        if (d < tl) {
          const wt = tab[d];
          acc += wt * qv;
          ws += wt;
        }
      }
      T[i] = acc / ws;
    }
    let S = T;
    if (sp > 0) {
      S = new Float32Array(n);
      const step = dy * w;
      for (let y = 0; y < h; y++) {
        const up = y >= dy, down = y + dy < h;
        for (let x = 0; x < w; x++) {
          const i = y * w + x, v0 = T[i];
          let acc = v0, ws = 1, j, d, wt;
          if (x > 0) { j = T[i - 1]; d = (j > v0 ? j - v0 : v0 - j) | 0; if (d < tl) { wt = sp * tab[d]; acc += wt * j; ws += wt; } }
          if (x < w - 1) { j = T[i + 1]; d = (j > v0 ? j - v0 : v0 - j) | 0; if (d < tl) { wt = sp * tab[d]; acc += wt * j; ws += wt; } }
          if (up) { j = T[i - step]; d = (j > v0 ? j - v0 : v0 - j) | 0; if (d < tl) { wt = sp * tab[d]; acc += wt * j; ws += wt; } }
          if (down) { j = T[i + step]; d = (j > v0 ? j - v0 : v0 - j) | 0; if (d < tl) { wt = sp * tab[d]; acc += wt * j; ws += wt; } }
          S[i] = acc / ws;
        }
      }
    }
    const o = dst[key];
    for (let i = 0; i < n; i++) o[i] = Math.round(src[i] + mix * (S[i] - src[i]));
  };
  plane('y', f.width, f.height, (p.strength / 100) * SIGMA_MAX * f.yScale);
  const cs = (p.chroma / 100) * SIGMA_MAX * f.cScale;
  plane('u', f.cw, f.ch, cs);
  plane('v', f.cw, f.ch, cs);
  return out;
}
