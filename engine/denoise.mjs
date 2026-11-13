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
import { wasmPlanes } from './sad_wasm.mjs';
import { EngineError } from './tools.mjs';

export const DENOISE_ALGORITHM = 'nrs-temporal-spatial-1';
export const DENOISE_ALGORITHM_V2 = 'nrs-temporal-spatial-2';
export const isDenoiseV2 = (p) => p?.algorithm === DENOISE_ALGORITHM_V2;
const SIGMA_MAX = 0.06;
const CUT_THRESHOLD = 0.08;

export function validateDenoiseParams(p) {
  for (const [k, lo, hi] of [['strength', 0, 100], ['chroma', 0, 100], ['spatial', 0, 100], ['mix', 0, 100]]) {
    const v = p[k];
    if (v != null && (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)) throw new EngineError('BAD_PARAM', `${k}는 ${lo}~${hi} 사이 숫자여야 합니다.`, 2);
  }
  if (p.temporal_radius != null && ![0, 1, 2].includes(p.temporal_radius)) throw new EngineError('BAD_PARAM', 'temporal_radius는 0, 1, 2 중 하나여야 합니다.', 2);
  if (p.algorithm != null && ![DENOISE_ALGORITHM, DENOISE_ALGORITHM_V2].includes(p.algorithm)) throw new EngineError('BAD_PARAM', `algorithm은 ${DENOISE_ALGORITHM} 또는 ${DENOISE_ALGORITHM_V2}이어야 합니다.`, 2);
}

const full = (p) => ({ strength: 0, chroma: 0, spatial: 0, temporal_radius: 0, mix: 100, ...p });
export function isDenoiseActive(filter) {
  if (!filter?.enabled) return false;
  const p = full(filter.params);
  return p.mix > 0 && (p.strength > 0 || p.chroma > 0) && (p.temporal_radius > 0 || p.spatial > 0);
}
export const denoiseRadius = (filter) => (isDenoiseActive(filter) ? full(filter.params).temporal_radius : 0);

// chroma_*: v2 색 평면(D-081) — 정렬된 표본 수, 시간축에 섞은 수, 결맞은 잔차로 뺀 수, 블록 유효 σ 합·개수(코드)
export const newDenoiseStats = () => ({ frames: 0, neighbors_used: 0, neighbors_cut: 0, blocks: 0, blocks_aligned: 0, blocks_rejected: 0, px: 0, px_temporal: 0, chroma_px: 0, chroma_px_temporal: 0, chroma_px_incoherent: 0, chroma_sigma_sum: 0, chroma_sigma_n: 0 });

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
// motion(v2만, 미리보기 D-111): (이웃 번호 k, 계산 함수) → 블록 정합 결과. 정합은 원본 휘도 두 장(+ 인터레이스)에만 달려 있고 강도·공간·섞기 값과
// 무관하므로 미리보기가 원본 프레임 키로 재사용한다(결과 바이트 같음). 렌더는 넘기지 않는다
export function denoiseFrame(frames, center, f, params, { interlaced = false, motion = null } = {}, stats = newDenoiseStats()) {
  if (isDenoiseV2(params)) return denoiseFrameV2(frames, center, f, params, { interlaced, motion }, stats);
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

// ---------------------------------------------------------------- v2(D-080): 움직임 정렬 + 정렬 신뢰도 + 디테일 보호 'nrs-temporal-spatial-2'
// v1은 이웃 프레임의 같은 자리 값을 차이(< σ)에 따라 섞어, 잡음 범위보다 대비가 작은 움직임(저대비 물체·질감)을 잡음으로 보고 지웠다
// (재현: 배경 32·물체 40, 4px씩 이동, 강도 100 → 물체 36·옆 배경 33 — 대비 절반 + 잔상).
// v2: ① 이웃마다 블록 정합(정수 화소, 반해상도 다이아몬드 탐색 → 원해상도 ±1, 블록마다 따로 — 카메라 하나의 움직임으로 가정하지 않음)
//     ② 정렬 신뢰도: 정합 뒤 평균 절대 차가 잡음으로 설명될 때(≤ 1.6σn + 0.5코드)만 그 블록을 쓴다. 화면 밖 참조 후보는 버린다
//        (가림·새로 드러난 곳·변형·조명 변화·큰 움직임은 차가 커서 빠지고, 그 자리는 현재 프레임만)
//     ③ 화소 문턱 두 개: 값 차 가중(v1과 같은 σ) × 구조 문턱 — 3×3 평균의 차가 1.2σn을 넘으면 섞지 않음(잡음은 3×3 평균에서 σ/3으로 줄지만
//        실제 구조 차이(어긋난 경계·저대비 무늬)는 남는다 → 정렬이 불확실한 저대비 영역은 현재 프레임 우선)
//     ④ 공간 필터: 휘도는 범위 σ를 2σn으로 낮춰(머리카락·피부결·직물·글씨처럼 잡음보다 조금 큰 질감은 남김), 색은 같은 자리 휘도가
//        비슷할 때만 섞는다(교차 양방향 — 색 경계가 번지지 않게)
//  σ_th(강도 매핑)는 v1과 같고 σn = σ_th/3(자동 제안이 강도 = 3σ/0.06으로 정하므로 강도가 뜻하는 잡음 σ).
//  정렬은 섞을 이웃 값을 찾는 데만 쓴다 — 출력 화소 자리·구도는 그대로(재표본·보간 없음), 결과는 여전히 기록된 값들의 볼록 결합.
//  반복 무늬: 다른 주기로 정렬돼도 화소 값·3×3 평균이 같을 때만 섞이므로 다른 내용이 들어오지 않는다.
//  인터레이스: 세로 이동은 2줄 단위(같은 필드), 4:2:0이면 색은 4줄 단위일 때만 시간축에 씀. 부표본 색은 휘도 움직임을 반올림해 쓴다.
//  색은 휘도 정합만 믿지 않는다(D-081, 아래 chromaPlane): 실제 색 잡음·색 잔차의 결맞음을 따로 본다.
const BLOCK = (w) => (w > 2048 ? 32 : 16);
const NOMV = 0x7fff;
function half(y, w, h) {
  const hw = w >> 1, hh = h >> 1, o = new Float32Array(hw * hh);
  for (let j = 0; j < hh; j++) for (let i = 0; i < hw; i++) { const k = 2 * j * w + 2 * i; o[j * hw + i] = (y[k] + y[k + 1] + y[k + w] + y[k + w + 1]) / 4; }
  return { a: o, w: hw, h: hh };
}
// 블록마다 이웃에서 가장 닮은 자리(정수 px). mv: [dx, dy] 블록 순서(찾지 못하면 NOMV), sad: 원해상도 평균 절대 차(코드)
// 1/4 해상도에서 ±range/4 전부 탐색(다이아몬드는 반복 무늬·큰 움직임에서 엉뚱한 곳에 멈췄다) → 1/2 해상도 ±1 → 원해상도 ±1.
// 차이가 2% 안으로 비슷하면 이웃 블록 예측·0에 가까운 쪽(일관된 움직임 — 모호한 곳에서 멀리 튀지 않게)
// dc: 블록 평균 차를 빼고 비교(조명·노출 변화에도 같은 자리를 찾음 — 잡음 추정용. 노이즈 결합은 값이 달라진 곳을 어차피 섞지 않아 쓰지 않음)
export function blockMotion(cur, nb, w, h, { B = BLOCK(w), range = 32, evenY = false, dc = false } = {}) {
  const H1 = half(cur, w, h), H2 = half(nb, w, h), Q1 = half(H1.a, H1.w, H1.h), Q2 = half(H2.a, H2.w, H2.h), qr = range >> 2;
  // 적분 영상(dc일 때 후보 창 평균을 바로)
  const integ = (A) => { const I = new Float64Array((A.w + 1) * (A.h + 1)); for (let y = 0; y < A.h; y++) { let r = 0; for (let x = 0; x < A.w; x++) { r += A.a[y * A.w + x]; I[(y + 1) * (A.w + 1) + x + 1] = I[y * (A.w + 1) + x + 1] + r; } } return I; };
  const meanOf = (A, I, x0, y0, x1, y1) => (I[y1 * (A.w + 1) + x1] - I[y0 * (A.w + 1) + x1] - I[y1 * (A.w + 1) + x0] + I[y0 * (A.w + 1) + x0]) / ((x1 - x0) * (y1 - y0));
  const bw = Math.ceil(w / B), bh = Math.ceil(h / B), mv = new Int16Array(bw * bh * 2).fill(NOMV), sad = new Float32Array(bw * bh).fill(Infinity);
  // 원해상도도 Float32로(정수 코드 그대로 — 값·계산 같음): 차 계산이 한 가지 배열형만 받아 빨라진다(D-113, 예전에는 Uint16/Float32가 섞여 느린 경로)
  const F1 = { a: cur instanceof Float32Array ? cur : Float32Array.from(cur), w, h }, F2 = { a: nb instanceof Float32Array ? nb : Float32Array.from(nb), w, h };
  const II = dc ? new Map([[Q1, integ(Q1)], [Q2, integ(Q2)], [H1, integ(H1)], [H2, integ(H2)], [F1, integ(F1)], [F2, integ(F2)]]) : null;
  // limit: 평균 절대 차가 이 값 이상이면 어차피 쓰지 않는 후보 — 줄 단위로 합이 넘으면 Infinity(값을 쓰는 곳은 limit 미만만 본다).
  // 음이 아닌 수를 더해 가는 합은 줄지 않으므로(부동소수점 덧셈도 단조) 넘은 뒤 끝까지 더해도 limit 미만이 될 수 없다 — 결과 같음(D-113)
  // WebAssembly SIMD 정수 합(D-118, sad_wasm.mjs): 값 ×16이 정수라 합이 JS와 정확히 같다. 한계는 여유를 두어
  // 정말 넘은 것만 멈춘다(−1 → Infinity). 끝까지 잰 값이 한계 이상이어도 그대로 돌려주는데, 부르는 곳은 한계 미만만 쓰므로 고르는 결과가 같다
  //   SIMD 폭(8화소)보다 좁은 줄(16 블록의 1/4 해상도 = 4화소)은 JS가 더 빨라 그쪽으로(실측)
  const WS = dc ? null : wasmPlanes([Q1, Q2, H1, H2, F1, F2]);
  // 판마다 메모리 위치(o)를 같은 모양으로 붙인다 — 판 객체 모양이 섞이면 차 계산이 느린 경로로 빠진다(실측)
  for (const P of [Q1, Q2, H1, H2, F1, F2]) P.o = WS?.offsets.get(P) ?? -1;
  const wsad = WS?.sad;
  const sadAt = (A, Bp, s, bx, by, dx, dy, limit = Infinity) => {
    const bs = B / s, x0 = bx * bs, y0 = by * bs, x1 = Math.min(A.w, x0 + bs), y1 = Math.min(A.h, y0 + bs);
    if (x1 <= x0 || y1 <= y0) return Infinity;
    if (x0 + dx < 0 || y0 + dy < 0 || x1 + dx > Bp.w || y1 + dy > Bp.h) return Infinity;
    if (wsad && bs >= 8) {
      const np = (x1 - x0) * (y1 - y0);
      const thr = limit === Infinity ? Infinity : limit * np * 16 * (1 + 1e-9) + 1;
      const T = wsad(A.o + 2 * (y0 * A.w + x0), 2 * A.w, Bp.o + 2 * ((y0 + dy) * Bp.w + x0 + dx), 2 * Bp.w, x1 - x0, y1 - y0, thr);
      return T < 0 ? Infinity : T / 16 / np;
    }
    const off = dc ? meanOf(A, II.get(A), x0, y0, x1, y1) - meanOf(Bp, II.get(Bp), x0 + dx, y0 + dy, x1 + dx, y1 + dy) : 0;
    const np = (x1 - x0) * (y1 - y0), aa = A.a, ba = Bp.a, aw = A.w, bw2 = Bp.w;
    let t = 0;
    for (let y = y0; y < y1; y++) {
      const r1 = y * aw, r2 = (y + dy) * bw2 + dx;
      for (let x = x0; x < x1; x++) { const d = aa[r1 + x] - ba[r2 + x] - off; t += d < 0 ? -d : d; }
      if (t / np >= limit) return Infinity;
    }
    return t / np;
  };
  // 1/4 해상도 전부 탐색 후보(모든 블록이 같다 — 블록마다 다시 만들지 않음, 순서는 예전과 같은 dy 바깥·dx 안쪽)
  const QC = new Int32Array((2 * qr + 1) * (2 * qr + 1) * 2);
  { let n = 0; for (let dy = -qr; dy <= qr; dy++) for (let dx = -qr; dx <= qr; dx++) { QC[2 * n] = dx; QC[2 * n + 1] = dy; n++; } }
  // 1/4 해상도 전부 탐색을 후보 8개씩 한 번에(D-118, sad8): 끝까지 잰 값(한계 없음)이라 pick이 쓰는 값(한계 미만)은 JS와 같다.
  //   판 밖 후보는 Infinity(sadAt과 같은 범위 조건). SIMD를 못 쓰면 null → 예전처럼 후보마다 sadAt
  const QV = new Float64Array(QC.length >> 1), QS = 2 * qr + 1;
  const quarterAll = (bx, by) => {
    if (!WS) return null;
    const bs = B / 4, x0 = bx * bs, y0 = by * bs, x1 = Math.min(Q1.w, x0 + bs), y1 = Math.min(Q1.h, y0 + bs);
    QV.fill(Infinity);
    if (x1 <= x0 || y1 <= y0) return QV;
    const np = (x1 - x0) * (y1 - y0), out = WS.out, pa = Q1.o + 2 * (y0 * Q1.w + x0);
    for (let dy = -qr; dy <= qr; dy++) {
      if (y0 + dy < 0 || y1 + dy > Q2.h) continue;
      for (let st = -qr; st <= qr; st += 8) {
        WS.sad8(pa, 2 * Q1.w, Q2.o + 2 * ((y0 + dy) * Q2.w + x0 + st), 2 * Q2.w, x1 - x0, y1 - y0, 0);
        for (let j = 0; j < 8 && st + j <= qr; j++) {
          const dx = st + j;
          if (x0 + dx >= 0 && x1 + dx <= Q2.w) QV[(dy + qr) * QS + dx + qr] = out[j] / 16 / np;
        }
      }
    }
    return QV;
  };
  const cbuf = new Int32Array(32), FOY = evenY ? [-2, 0, 2] : [-1, 0, 1];
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    const k = by * bw + bx;
    // 예측(0, 왼쪽, 위) — 거리 = 가장 가까운 예측까지 |dx|+|dy| (예전 Math.min(...map)과 같은 값, 배열 만들기 없음)
    const lx = bx > 0 && mv[2 * (k - 1)] !== NOMV, ux = by > 0 && mv[2 * (k - bw)] !== NOMV;
    const p1x = lx ? mv[2 * (k - 1)] : 0, p1y = lx ? mv[2 * (k - 1) + 1] : 0, p2x = ux ? mv[2 * (k - bw)] : 0, p2y = ux ? mv[2 * (k - bw) + 1] : 0;
    const near = (dx, dy, s) => {
      const X = dx * s, Y = dy * s;
      let m = Math.abs(X) + Math.abs(Y);
      if (lx) { const v = Math.abs(X - p1x) + Math.abs(Y - p1y); if (v < m) m = v; }
      if (ux) { const v = Math.abs(X - p2x) + Math.abs(Y - p2y); if (v < m) m = v; }
      return m;
    };
    // 후보는 [dx0, dy0, dx1, dy1, …] 평평한 배열, n쌍. 고른 후보의 값은 고를 때 끝까지 잰 값(한계 안 — 예전의 다시 재기와 같은 값)
    const pick = (cands, n, A, Bp, s, pre = null) => {
      let bx0 = 0, by0 = 0, found = false, bv = Infinity, bs = Infinity, bn = Infinity;
      for (let c = 0; c < n; c++) {
        const dx = cands[2 * c], dy = cands[2 * c + 1];
        const v = pre ? pre[c] : sadAt(A, Bp, s, bx, by, dx, dy, bs * 1.02 * (1 + 1e-12) + 1e-9);
        if (!Number.isFinite(v)) continue;
        const nd = near(dx, dy, s);
        if (v < bs * 0.98 || (v <= bs * 1.02 && nd < bn)) { if (v < bs) bs = v; bx0 = dx; by0 = dy; bv = v; found = true; bn = nd; }
      }
      return found ? { best: [bx0, by0], v: bv } : null;
    };
    let r = B >= 8 ? pick(QC, QC.length >> 1, Q1, Q2, 4, quarterAll(bx, by)) : null;
    const b0 = r ? 2 * r.best[0] : 0, b1 = r ? 2 * r.best[1] : 0;
    let n = 0;
    for (let oy = -1; oy <= 1; oy++) for (let ox = -1; ox <= 1; ox++) { cbuf[2 * n] = b0 + ox; cbuf[2 * n + 1] = b1 + oy; n++; }
    r = pick(cbuf, n, H1, H2, 2) || r;
    const f0 = r ? 2 * r.best[0] : 0, f1 = r ? 2 * r.best[1] : 0;
    n = 0;
    for (const oy of FOY) for (const ox of [-1, 0, 1]) if (!evenY || (f1 + oy) % 2 === 0) { cbuf[2 * n] = f0 + ox; cbuf[2 * n + 1] = f1 + oy; n++; }
    if (evenY && f1 % 2) { cbuf[2 * n] = f0; cbuf[2 * n + 1] = f1 - 1; n++; cbuf[2 * n] = f0; cbuf[2 * n + 1] = f1 + 1; n++; }
    const fr = pick(cbuf, n, F1, F2, 1);
    if (!fr || !Number.isFinite(fr.v)) continue;
    mv[2 * k] = fr.best[0]; mv[2 * k + 1] = fr.best[1]; sad[k] = fr.v;
  }
  // 2차(3번 반복): 원해상도에서 이웃 블록 움직임과 '가장 잘 맞는 블록들의 흔한 움직임'(차이가 작은 1/3 블록의 최빈값)도 시험 —
  //   저해상도에서 촘촘한 반복 질감이 겹쳐 보여 엉뚱한 곳에 멈춘 블록을 바로잡는다(맞는 움직임이 이웃으로 번져 감)
  const found = [];
  for (let k = 0; k < bw * bh; k++) if (mv[2 * k] !== NOMV) found.push(k);
  const seen = new Int32Array(64);
  // 반복 사이 같은 후보 값 기억(D-113): 블록마다 (후보 → 값). 같은 입력의 같은 계산이라 다시 재도 같은 값 — 다시 재지 않는다.
  //   끝까지 잰 값은 그대로, 한계에서 멈춘 후보(Infinity)는 '그 한계 이상'만 안다 — 지금 한계가 그 이하일 때만 그대로 탈락으로 쓴다
  // cVal: 끝까지 잰 값, 아니면 Infinity이고 cLim = 멈춘 한계(그 이상인 것만 앎)
  const CM = 64, cKey = new Int32Array(bw * bh * CM), cVal = new Float64Array(bw * bh * CM), cLim = new Float64Array(bw * bh * CM), cN = new Uint8Array(bw * bh);
  const cachedSad = (k, bx, by, dx, dy, key, limit) => {
    const o = k * CM, n = cN[k];
    for (let t = 0; t < n; t++) {
      if (cKey[o + t] !== key) continue;
      const v = cVal[o + t];
      if (v !== Infinity) return v; // 끝까지 잰 값
      if (limit <= cLim[o + t]) return Infinity; // 예전 한계 이상인 것은 알고, 지금 한계가 그 이하 → 탈락 그대로
      const r = sadAt(F1, F2, 1, bx, by, dx, dy, limit);
      cVal[o + t] = r; cLim[o + t] = limit;
      return r;
    }
    const r = sadAt(F1, F2, 1, bx, by, dx, dy, limit);
    if (n < CM) { cKey[o + n] = key; cVal[o + n] = r; cLim[o + n] = limit; cN[k] = n + 1; }
    return r;
  };
  for (let pass = 0; pass < 3 && found.length; pass++) {
    const good = [...found].sort((p, q) => sad[p] - sad[q]).slice(0, Math.max(1, Math.ceil(found.length / 3))), cnt = new Map();
    for (const k of good) { const key = `${mv[2 * k]},${mv[2 * k + 1]}`; cnt.set(key, (cnt.get(key) || 0) + 1); }
    const med = [...cnt.entries()].sort((p, q) => q[1] - p[1])[0][0].split(',').map(Number);
    const first = Int16Array.from(mv);
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
      const k = by * bw + bx, base = [[first[2 * k], first[2 * k + 1]], med];
      for (const q of [bx > 0 && k - 1, bx < bw - 1 && k + 1, by > 0 && k - bw, by < bh - 1 && k + bw]) if (q !== false && first[2 * q] !== NOMV) base.push([first[2 * q], first[2 * q + 1]]);
      let best = mv[2 * k] === NOMV ? null : [mv[2 * k], mv[2 * k + 1]], bs = sad[k];
      // 같은 후보를 두 번 재면 결과가 바뀌지 않는다(같은 값은 '0.98배보다 작음'을 다시 넘지 못함) — 이웃 블록 움직임이 같으면 후보가 겹쳐 건너뛴다(D-111, 결과 같음)
      let ns = 0;
      for (const [cx, cy] of base) {
        if (cx === NOMV) continue;
        for (const oy of evenY ? [-2, 0, 2] : [-1, 0, 1]) for (const ox of [-1, 0, 1]) {
          const dx = cx + ox, dy = cy + oy;
          if (evenY && dy % 2) continue;
          if (Math.abs(dx) > range + 2 || Math.abs(dy) > range + 2) continue;
          const key = (dx + 1024) * 2048 + dy + 1024;
          let dup = false;
          for (let t = 0; t < ns; t++) if (seen[t] === key) { dup = true; break; }
          if (dup) continue;
          seen[ns++] = key;
          const v = cachedSad(k, bx, by, dx, dy, key, bs * 0.98);
          if (v < bs * 0.98) { bs = v; best = [dx, dy]; }
        }
      }
      if (best) { mv[2 * k] = best[0]; mv[2 * k + 1] = best[1]; sad[k] = bs; }
    }
  }
  // 움직임 0이 가장 닮은 자리와 잡음 흔들림 안에서 같으면(평균 절대 차가 1 + 2.5/√화소수 배 안) 0을 쓴다 — 구조가 없는 곳에서 수백 자리 중
  // 잡음이 우연히 가장 작게 겹친 자리를 고르면 남은 차가 실제 잡음보다 작아진다(평평한 화면 잡음 σ8을 7.1로 잼)
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    const k = by * bw + bx;
    if (mv[2 * k] === NOMV || (mv[2 * k] === 0 && mv[2 * k + 1] === 0)) continue;
    const z = sadAt(F1, F2, 1, bx, by, 0, 0), np = Math.min(B, w - bx * B) * Math.min(B, h - by * B);
    if (z <= sad[k] * (1 + 2.5 / Math.sqrt(np))) { mv[2 * k] = 0; mv[2 * k + 1] = 0; sad[k] = z; }
  }
  return { mv, sad, B, bw, bh };
}
// 3×3 평균(가장자리는 있는 것만) — 구조 문턱용. 값이 정수 코드라 가로 3합 → 세로 3합(D-111)도 합이 정확히 같다(예전 9번 더하기와 같은 결과)
function box3(a, w, h) {
  const o = new Float32Array(w * h), r = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) r[row + x] = a[row + x] + (x > 0 ? a[row + x - 1] : 0) + (x < w - 1 ? a[row + x + 1] : 0);
  }
  for (let y = 0; y < h; y++) {
    const ny = (y > 0) + 1 + (y < h - 1), row = y * w;
    for (let x = 0; x < w; x++) {
      const nx = (x > 0) + 1 + (x < w - 1);
      o[row + x] = (r[row + x] + (y > 0 ? r[row - w + x] : 0) + (y < h - 1 ? r[row + w + x] : 0)) / (ny * nx);
    }
  }
  return o;
}
// v2가 블록 정합을 찾을 이웃 프레임 위치(denoiseFrameV2와 같은 규칙 — 장면 전환에서 끊음). 정합이 필요 없으면(강도·색 0) 빈 목록.
// 미리보기가 이웃 정합을 미리 여러 작업자로 나눠 계산할 때 쓴다(D-113, motion_pool.mjs)
export function denoiseMotionNeighbors(frames, center, f, params) {
  const p = full(params);
  if (!(p.strength > 0 || p.chroma > 0) || !(p.temporal_radius > 0)) return [];
  const cy = planesOf(frames[center], f).y, use = [];
  for (const dir of [-1, 1]) {
    for (let k = center + dir; k >= 0 && k < frames.length; k += dir) {
      if (Math.abs(k - center) > p.temporal_radius) break;
      if (lumaDiff(cy, planesOf(frames[k], f).y, f) > CUT_THRESHOLD) break;
      use.push(k);
    }
  }
  return use;
}
export function denoiseFrameV2(frames, center, f, params, { interlaced = false, motion = null } = {}, stats = newDenoiseStats()) {
  const p = full(params);
  const cur = planesOf(frames[center], f);
  const use = [];
  for (const dir of [-1, 1]) {
    for (let k = center + dir; k >= 0 && k < frames.length; k += dir) {
      if (Math.abs(k - center) > p.temporal_radius) break;
      if (lumaDiff(cur.y, planesOf(frames[k], f).y, f) > CUT_THRESHOLD) { stats.neighbors_cut++; break; }
      use.push(k);
    }
  }
  stats.neighbors_used += use.length;
  stats.frames++;
  const sigY = (p.strength / 100) * SIGMA_MAX * f.yScale, sigC = (p.chroma / 100) * SIGMA_MAX * f.cScale;
  const W = f.width, H = f.height;
  const nbs = use.map((k) => planesOf(frames[k], f));
  // 이웃마다 블록 정합(휘도) + 블록 신뢰도. 휘도 강도가 0이어도 색을 위해 정합은 같은 문턱(휘도 잡음 기준 최소 1코드)으로
  const gateY = 1.6 * (Math.max(sigY, 3) / 3) + 0.5;
  const motions = sigY > 0 || sigC > 0 ? nbs.map((q, qi) => {
    const find = () => blockMotion(cur.y, q.y, W, H, { evenY: interlaced });
    const m = motion ? motion(use[qi], find) : find();
    const ok = new Uint8Array(m.bw * m.bh);
    for (let k = 0; k < ok.length; k++) {
      stats.blocks++;
      if (m.mv[2 * k] !== NOMV && m.sad[k] <= gateY) { ok[k] = 1; stats.blocks_aligned++; } else stats.blocks_rejected++;
    }
    return { ...m, ok };
  }) : [];
  const out = Buffer.from(frames[center]);
  const dst = planesOf(out, f);
  const mix = p.mix / 100, sp = p.spatial / 100;
  const dyStep = interlaced ? 2 : 1;
  // 휘도(색은 아래 chromaPlane)
  const plane = (key, w, h, sigma) => {
    if (sigma <= 0) return;
    const sn = sigma / 3, tab = weightTable(sigma, f.max), tl = tab.length, gate = Math.max(1, 1.2 * sn);
    const src = cur[key], n = src.length, cb = box3(src, w, h);
    const used = new Uint8Array(n);
    const acc = Float32Array.from(src), wsum = new Float32Array(n).fill(1);
    nbs.forEach((q, qi) => {
      const m = motions[qi], qa = q[key], qb = box3(qa, w, h);
      for (let y = 0; y < h; y++) {
        const lby = Math.min(m.bh - 1, Math.floor(y / m.B)) * m.bw;
        for (let x = 0; x < w; x++) {
          const lb = lby + Math.min(m.bw - 1, Math.floor(x / m.B));
          if (!m.ok[lb]) continue;
          const ddx = m.mv[2 * lb], ddy = m.mv[2 * lb + 1];
          const X = x + ddx, Y = y + ddy;
          if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
          const i = y * w + x, j = Y * w + X, v0 = src[i], qv = qa[j];
          const d = qv > v0 ? qv - v0 : v0 - qv;
          if (d >= tl) continue;
          const dm = qb[j] - cb[i];
          if ((dm < 0 ? -dm : dm) > gate) continue; // 구조 문턱: 저대비 구조 차는 섞지 않음(현재 프레임 우선)
          const wt = tab[d];
          if (wt <= 0) continue;
          acc[i] += wt * qv; wsum[i] += wt;
          used[i] = 1;
        }
      }
    });
    const T = new Float32Array(n);
    for (let i = 0; i < n; i++) T[i] = acc[i] / wsum[i];
    stats.px += n;
    for (let i = 0; i < n; i++) stats.px_temporal += used[i];
    let S = T;
    if (sp > 0) {
      // 휘도: 범위 σ를 2σn으로(잡음보다 조금 큰 질감은 남김)
      const tabS = weightTable(Math.max(1, Math.min(sigma, 2 * sn)), f.max), ts = tabS.length;
      const vs = dyStep;
      S = new Float32Array(n);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x, v0 = T[i];
        let a = v0, ws = 1;
        for (let t = 0; t < 4; t++) {
          const nx = t === 0 ? x - 1 : t === 1 ? x + 1 : x, ny = t === 2 ? y - vs : t === 3 ? y + vs : y;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx, d = Math.abs(T[j] - v0) | 0;
          if (d >= ts) continue;
          const wt = sp * tabS[d];
          a += wt * T[j]; ws += wt;
        }
        S[i] = a / ws;
      }
    }
    const o = dst[key];
    for (let i = 0; i < n; i++) o[i] = Math.round(src[i] + mix * (S[i] - src[i]));
  };
  // 색(D-081): 휘도 정합이 좋다는 것만으로 색을 섞지 않는다 — 휘도가 같고 색만 다른 물체가 움직이면 휘도로는 정지로 보여
  // 예전에는 섞었다(재현: Y 60 평면 위 U 132 막대 2표본, 4표본씩 이동, 강도·색 60 → 막대 색차 4→2, 이전·다음 자리에 색차 1의 잔상).
  //  ① 정렬 잔차 R = 이웃(휘도 움직임을 부표본 비율로 옮긴 자리) − 현재, 색 평면마다.
  //  ② 실제 색 잡음: 블록마다 |R − 중앙값|의 하위 25% 값으로 σ̂(가우스 잡음이면 0.3186·√2σ — 블록 표본의 75%까지 구조가 섞여도 잡음 추정이 부풀지 않음). 유효 σ = min(강도가 뜻하는 σn, max(0.5코드, 1.5σ̂)) — 잡음이 적으면 작은 색 차이도
  //     구조로 보고 섞지 않는다. 잡음이 많으면 강도대로(색 노이즈 제거를 끄지 않음). 이웃이 없으면 강도대로.
  //  ③ 결맞은 잔차: R의 가로·세로 9표본(인터레이스면 같은 필드 줄) 평균이 잡음으로 설명되는 범위(2.5·√2·σ/√개수)를 넘으면 그 표본은
  //     섞지 않는다(현재 프레임 우선) — 색만 움직인 물체·어긋난 색 경계(홀수 화소 이동의 반 표본 어긋남 포함)·가림·새로 드러난 곳.
  //  값 문턱·3×3 구조 문턱·공간 필터의 색 범위도 같은 유효 σ. 결과는 여전히 기록된 값들의 볼록 결합.
  const chromaPlane = (key, w, h, sigma, sx, sy, guide) => {
    if (sigma <= 0) return;
    const sn = sigma / 3, src = cur[key], n = src.length, cb = box3(src, w, h);
    const vs = interlaced ? 2 : 1, L = 4, FLOOR = 0.5;
    const acc = Float64Array.from(src), wsum = new Float64Array(n).fill(1);
    const sEffPix = new Float32Array(n).fill(-1); // 공간 필터용(이웃마다의 블록 유효 σ 중 큰 쪽)
    nbs.forEach((q, qi) => {
      const m = motions[qi], qa = q[key], qb = box3(qa, w, h);
      const R = new Float32Array(n).fill(NaN), J = new Int32Array(n).fill(-1), LB = new Int32Array(n);
      for (let y = 0; y < h; y++) {
        const lby = Math.min(m.bh - 1, Math.floor((y * sy) / m.B)) * m.bw;
        for (let x = 0; x < w; x++) {
          const lb = lby + Math.min(m.bw - 1, Math.floor((x * sx) / m.B)), i = y * w + x;
          LB[i] = lb;
          if (!m.ok[lb]) continue;
          const ddx = m.mv[2 * lb], ddy = m.mv[2 * lb + 1];
          let ox = ddx, oy = ddy;
          if (sx > 1 || sy > 1) { if (interlaced && sy > 1 && ddy % (2 * sy)) continue; ox = Math.round(ddx / sx); oy = Math.round(ddy / sy); }
          const X = x + ox, Y = y + oy;
          if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
          J[i] = Y * w + X; R[i] = qa[J[i]] - src[i];
        }
      }
      // ② 블록 유효 σ
      // 블록별 값 모으기: 블록 번호로 한 번 분류해 형식 배열에서 정렬(예전 블록마다 JS 배열 + 비교 함수 정렬과 같은 값·같은 순서, D-111 — 1080 색 처리 시간 대부분이었다)
      const nb = m.bw * m.bh, sEff = new Float32Array(nb).fill(sn), cnt = new Int32Array(nb + 1);
      for (let i = 0; i < n; i++) if (R[i] === R[i]) cnt[LB[i] + 1]++;
      for (let k = 0; k < nb; k++) cnt[k + 1] += cnt[k];
      const all = new Float32Array(cnt[nb]), fill = cnt.slice(0, nb), devAll = new Float32Array(cnt[nb]);
      for (let i = 0; i < n; i++) if (R[i] === R[i]) all[fill[LB[i]]++] = R[i];
      for (let k = 0; k < nb; k++) {
        const a = all.subarray(cnt[k], cnt[k + 1]);
        if (a.length < 8) continue;
        a.sort();
        const med = a[a.length >> 1], dev = devAll.subarray(cnt[k], cnt[k + 1]);
        for (let t = 0; t < a.length; t++) dev[t] = Math.abs(a[t] - med);
        dev.sort();
        // 정수 코드라 같은 값이 몰려 있다 — 그 값의 반올림 구간(0은 [0, 0.5]) 안에서 몇 번째인지로 연속 값(묶음 자료 분위수). 8bit σ1 잡음이 0으로 재지던 것
        const q = dev.length / 4, v = dev[Math.floor(q)];
        let lo = Math.floor(q), hi = lo + 1;
        while (lo > 0 && dev[lo - 1] === v) lo--;
        while (hi < dev.length && dev[hi] === v) hi++;
        const fr = (q - lo) / (hi - lo), sh = (v === 0 ? 0.5 * fr : v - 0.5 + fr) / (0.3186 * Math.SQRT2);
        sEff[k] = Math.min(sn, Math.max(FLOOR, 1.5 * sh));
        stats.chroma_sigma_sum += sEff[k]; stats.chroma_sigma_n++;
      }
      // ③ 가로·세로 창 평균(누적합, 값 없는 표본은 빼고 셈)
      // 창 합을 밀어 가며(D-111): R은 정수 코드 차라 합·개수가 예전 창마다 더하기와 정확히 같다
      const meanH = new Float32Array(n), cntH = new Uint8Array(n), meanV = new Float32Array(n), cntV = new Uint8Array(n);
      const ok = (i) => R[i] === R[i];
      for (let y = 0; y < h; y++) {
        const row = y * w;
        let s = 0, c = 0;
        for (let xx = 0; xx <= Math.min(w - 1, L); xx++) if (ok(row + xx)) { s += R[row + xx]; c++; }
        for (let x = 0; x < w; x++) {
          meanH[row + x] = c ? s / c : 0; cntH[row + x] = c;
          const out = x - L, inn = x + L + 1;
          if (out >= 0 && ok(row + out)) { s -= R[row + out]; c--; }
          if (inn < w && ok(row + inn)) { s += R[row + inn]; c++; }
        }
      }
      for (let x = 0; x < w; x++) for (let ph = 0; ph < vs; ph++) {
        let s = 0, c = 0;
        for (let t = 0; t <= L; t++) { const yy = ph + t * vs; if (yy < h && ok(yy * w + x)) { s += R[yy * w + x]; c++; } }
        for (let y = ph; y < h; y += vs) {
          meanV[y * w + x] = c ? s / c : 0; cntV[y * w + x] = c;
          const out = y - L * vs, inn = y + (L + 1) * vs;
          if (out >= 0 && ok(out * w + x)) { s -= R[out * w + x]; c--; }
          if (inn < h && ok(inn * w + x)) { s += R[inn * w + x]; c++; }
        }
      }
      for (let i = 0; i < n; i++) {
        const r = R[i];
        if (r !== r) continue;
        const se = sEff[LB[i]];
        if (se > sEffPix[i]) sEffPix[i] = se;
        stats.chroma_px++;
        const k2 = 2.5 * Math.SQRT2 * se;
        if ((cntH[i] >= 5 && Math.abs(meanH[i]) > k2 / Math.sqrt(cntH[i])) || (cntV[i] >= 5 && Math.abs(meanV[i]) > k2 / Math.sqrt(cntV[i]))) { stats.chroma_px_incoherent++; continue; }
        const th = 3 * se, d = r < 0 ? -r : r;
        if (d >= th) continue;
        const dm = qb[J[i]] - cb[i];
        if ((dm < 0 ? -dm : dm) > Math.max(1, 1.2 * se)) continue;
        const wt = (1 - (d / th) ** 2) ** 2;
        if (wt <= 0) continue;
        acc[i] += wt * qa[J[i]]; wsum[i] += wt;
        stats.chroma_px_temporal++;
      }
    });
    const T = new Float32Array(n);
    for (let i = 0; i < n; i++) T[i] = acc[i] / wsum[i];
    let S = T;
    if (sp > 0) {
      // 색 공간 필터: 범위 = 2 × 유효 σ(휘도처럼 — 잡음보다 조금 큰 색 무늬는 남김, 이웃이 없으면 강도대로) + 같은 자리 휘도가 비슷할 때만(교차 양방향 — 색 경계 보호)
      const gtab = weightTable(Math.max(1, (2 * Math.max(sigY, 3)) / 3), f.max), gl = gtab.length;
      const vsS = interlaced && sy > 1 ? 2 : dyStep;
      S = new Float32Array(n);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x, v0 = T[i], th = Math.max(1, 2 * (sEffPix[i] >= 0 ? sEffPix[i] : sn));
        let a = v0, ws = 1;
        const gi = Math.min(H - 1, y * sy) * W + Math.min(W - 1, x * sx);
        for (let t = 0; t < 4; t++) {
          const nx = t === 0 ? x - 1 : t === 1 ? x + 1 : x, ny = t === 2 ? y - vsS : t === 3 ? y + vsS : y;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx, d = Math.abs(T[j] - v0) | 0;
          if (d >= th) continue;
          const gj = Math.min(H - 1, ny * sy) * W + Math.min(W - 1, nx * sx), gd = Math.abs(guide[gj] - guide[gi]) | 0;
          const wt = sp * (1 - (d / th) ** 2) ** 2 * (gd < gl ? gtab[gd] : 0);
          a += wt * T[j]; ws += wt;
        }
        S[i] = a / ws;
      }
    }
    const o = dst[key];
    for (let i = 0; i < n; i++) o[i] = Math.round(src[i] + mix * (S[i] - src[i]));
  };
  plane('y', W, H, sigY);
  chromaPlane('u', f.cw, f.ch, sigC, f.sx, f.sy, cur.y);
  chromaPlane('v', f.cw, f.ch, sigC, f.sx, f.sy, cur.y);
  return out;
}
