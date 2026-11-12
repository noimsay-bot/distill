// 흔들림 보정 (자이로 없는 카메라용, 영상 기반) — 'nrs-stabilize-1'
//
// 1) 분석: 원본을 줄인 밝기 화면(인터레이스면 필드별)에서 격자 블록 매칭(2단 피라미드 + 소수점 위치)으로 블록 이동을 구하고,
//    튀는 값을 걸러(반복 가중 최소제곱) 화면 전체 닮음 변환(이동·회전·확대)을 맞춘다. 블록이 모자라거나 오차가 크면 장면 전환으로 끊는다.
// 2) 경로: 프레임 사이 변환을 누적한 카메라 경로를 L1 근사(가중 반복 최소제곱, Grundmann 2011 "L1 최적 카메라 경로" 방식)로 평활화한다.
//    모드 tripod = 고정(1차 차분 위주), smooth = 부드러운 패닝(2·3차 차분 위주). 크롭 한도를 넘지 않게 경로를 묶는다.
// 3) 적용: 원본 픽셀을 옮기기만 한다(Catmull-Rom 보간, 가까운 2×2 원본 값 범위로 제한). 비는 테두리는 확대로 잘라 낸다 — 테두리를 그려 채우지 않는다(생성 금지).
//    인터레이스는 필드마다 같은 필드에서만 가져와 필드가 섞이지 않는다. 보정이 0이고 확대가 1이면 결과는 원본과 같다.
import { spawn } from 'node:child_process';
import { planesOf } from './exposure.mjs';
import { EngineError, requireTool } from './tools.mjs';
import { validateStabParamsV2 } from './stabilize_v2.mjs';

export const STAB_ALGORITHM = 'nrs-stabilize-1';
export const STAB_ANALYSIS_VERSION = 2;
const AW = 640; // 분석 폭(px)

// ---------------------------------------------------------------- 파라미터
export function validateStabParams(p) {
  const num = (v, lo, hi, name) => {
    if (v == null) return;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new EngineError('BAD_PARAM', `${name}는 ${lo}~${hi} 사이 숫자여야 합니다.`, 2);
  };
  num(p.smoothing, 0.1, 10, 'smoothing');
  num(p.max_crop, 0, 25, 'max_crop');
  num(p.vertical, 0, 100, 'vertical');
  validateStabParamsV2(p);
  if (p.mode != null && !['smooth', 'tripod'].includes(p.mode)) throw new EngineError('BAD_PARAM', 'mode는 smooth 또는 tripod여야 합니다.', 2);
  if (p.analysis != null && (typeof p.analysis !== 'object' || !Array.isArray(p.analysis.motion))) throw new EngineError('BAD_PARAM', 'analysis 형식이 올바르지 않습니다.', 2);
}
export const isStabActive = (filter) => !!(filter?.enabled && (filter.params?.max_crop ?? 8) > 0);

// ---------------------------------------------------------------- 분석: 블록 매칭
function sad(a, b, w, ax, ay, bx, by, bs) {
  let s = 0;
  for (let j = 0; j < bs; j++) {
    const ra = (ay + j) * w + ax, rb = (by + j) * w + bx;
    for (let i = 0; i < bs; i++) s += Math.abs(a[ra + i] - b[rb + i]);
  }
  return s;
}
function half(img, w, h) {
  const w2 = w >> 1, h2 = h >> 1, o = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) o[y * w2 + x] = (img[2 * y * w + 2 * x] + img[2 * y * w + 2 * x + 1] + img[(2 * y + 1) * w + 2 * x] + img[(2 * y + 1) * w + 2 * x + 1]) / 4;
  return { img: o, w: w2, h: h2 };
}
// a(이전) → b(현재): 블록 위치 p가 b에서 p+v에 있음. 반환: [{x, y, vx, vy}] (분석 해상도, 중심 기준 좌표)
export function blockVectors(a, b, w, h, { bs = 24, R = 16 } = {}) {
  const A1 = half(a, w, h), B1 = half(b, w, h);
  const out = [];
  const nx = 12, ny = 8, mx = R * 2 + 4, my = R * 2 + 4;
  for (let gy = 0; gy < ny; gy++) {
    for (let gx = 0; gx < nx; gx++) {
      const x0 = Math.round(mx + (gx * (w - 2 * mx - bs)) / (nx - 1)), y0 = Math.round(my + (gy * (h - 2 * my - bs)) / (ny - 1));
      if (x0 < mx || y0 < my || x0 + bs > w - mx || y0 + bs > h - my) continue;
      // 질감 없는 블록은 건너뜀
      let m = 0, v = 0;
      for (let j = 0; j < bs; j++) for (let i = 0; i < bs; i++) m += a[(y0 + j) * w + x0 + i];
      m /= bs * bs;
      for (let j = 0; j < bs; j++) for (let i = 0; i < bs; i++) v += (a[(y0 + j) * w + x0 + i] - m) ** 2;
      if (v / (bs * bs) < 4) continue;
      // 1단: 절반 해상도 ±R/2 전수 탐색
      const hb = bs >> 1, hx = x0 >> 1, hy = y0 >> 1, hR = Math.ceil(R / 2);
      let best = Infinity, bx = 0, by = 0;
      for (let dy = -hR; dy <= hR; dy++) for (let dx = -hR; dx <= hR; dx++) {
        if (hx + dx < 0 || hy + dy < 0 || hx + dx + hb > B1.w || hy + dy + hb > B1.h) continue;
        const s = sad(A1.img, B1.img, A1.w, hx, hy, hx + dx, hy + dy, hb);
        if (s < best) { best = s; bx = dx; by = dy; }
      }
      // 2단: 원 해상도 ±2 다듬기
      let cx = bx * 2, cy = by * 2;
      best = Infinity;
      const S = new Map();
      for (let dy = cy - 2; dy <= cy + 2; dy++) for (let dx = cx - 2; dx <= cx + 2; dx++) {
        if (x0 + dx < 0 || y0 + dy < 0 || x0 + dx + bs > w || y0 + dy + bs > h) continue;
        const s = sad(a, b, w, x0, y0, x0 + dx, y0 + dy, bs);
        S.set(`${dx},${dy}`, s);
        if (s < best) { best = s; cx = dx; cy = dy; }
      }
      // 소수점: 포물선 맞춤
      const g = (dx, dy) => S.get(`${dx},${dy}`);
      const sub = (l, c, r) => (l == null || r == null || l + r - 2 * c <= 0 ? 0 : Math.max(-0.5, Math.min(0.5, (l - r) / (2 * (l + r - 2 * c)))));
      const fx = cx + sub(g(cx - 1, cy), best, g(cx + 1, cy)), fy = cy + sub(g(cx, cy - 1), best, g(cx, cy + 1));
      out.push({ x: x0 + bs / 2 - w / 2, y: y0 + bs / 2 - h / 2, vx: fx, vy: fy, err: best / (bs * bs) });
    }
  }
  return out;
}
// 닮음 변환 x' = a x − b y + tx, y' = b x + a y + ty (반복 가중 최소제곱, 2px 넘는 잔차 제외)
export function fitSimilarity(vs, ay = 1) {
  if (vs.length < 4) return null;
  let wts = vs.map(() => 1), sol = null;
  for (let it = 0; it < 4; it++) {
    // 정규 방정식 4×4 (미지수 a, b, tx, ty), y는 화면 비율 ay로 맞춘 좌표
    const M = Array.from({ length: 4 }, () => new Float64Array(5));
    vs.forEach((v, i) => {
      const w = wts[i];
      if (!w) return;
      const x = v.x, y = v.y * ay, X = v.x + v.vx, Y = (v.y + v.vy) * ay;
      const rows = [[x, -y, 1, 0, X], [y, x, 0, 1, Y]];
      for (const r of rows) for (let p = 0; p < 4; p++) for (let q = 0; q < 5; q++) M[p][q] += w * r[p] * r[q];
    });
    // 가우스 소거
    for (let c = 0; c < 4; c++) {
      let piv = c;
      for (let r = c + 1; r < 4; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      [M[c], M[piv]] = [M[piv], M[c]];
      if (Math.abs(M[c][c]) < 1e-9) return null;
      for (let r = 0; r < 4; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let q = c; q < 5; q++) M[r][q] -= f * M[c][q]; }
    }
    sol = [0, 1, 2, 3].map((c) => M[c][4] / M[c][c]);
    const [a, b, tx, ty] = sol;
    const res = vs.map((v) => {
      const x = v.x, y = v.y * ay;
      return Math.hypot(a * x - b * y + tx - (v.x + v.vx), b * x + a * y + ty - (v.y + v.vy) * ay);
    });
    const sorted = [...res].sort((p, q) => p - q);
    const thr = Math.max(0.6, 2.5 * sorted[Math.floor(sorted.length / 2)]);
    wts = res.map((r) => (r <= thr ? 1 / Math.max(0.2, r) : 0));
    if (wts.filter(Boolean).length < 4) return null;
  }
  const [a, b, tx, ty] = sol;
  const inliers = wts.filter(Boolean).length;
  return { tx, ty: ty / ay, rot: Math.atan2(b, a), lscale: Math.log(Math.hypot(a, b)), inliers };
}

// 블록 이동을 시작값으로 삼아 두 회색 영상의 실제 픽셀을 맞춘다. 좌표와 이동량은
// 원본 프레임 픽셀 단위라 가로/세로 축소율이 다르거나 필드를 분리해도 같은 식이다.
function solveFour(M, rhs) {
  const a = M.map((row, i) => [...row, rhs[i]]);
  for (let k = 0; k < 4; k++) {
    let pivot = k;
    for (let j = k + 1; j < 4; j++) if (Math.abs(a[j][k]) > Math.abs(a[pivot][k])) pivot = j;
    if (Math.abs(a[pivot][k]) < 1e-7) return null;
    [a[k], a[pivot]] = [a[pivot], a[k]];
    const d = a[k][k];
    for (let j = k; j < 5; j++) a[k][j] /= d;
    for (let i = 0; i < 4; i++) if (i !== k) {
      const t = a[i][k];
      for (let j = k; j < 5; j++) a[i][j] -= t * a[k][j];
    }
  }
  return a.map((row) => row[4]);
}

export function refineSimilarity(a, b, w, h, initial, sx = 1, sy = 1) {
  let p = [initial.tx * sx, initial.ty * sy, initial.rot, initial.lscale];
  const sample = (x, y) => {
    const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
    const o = iy * w + ix;
    return (b[o] * (1 - fx) + b[o + 1] * fx) * (1 - fy) +
      (b[o + w] * (1 - fx) + b[o + w + 1] * fx) * fy;
  };
  for (let it = 0; it < 4; it++) {
    const M = Array.from({ length: 4 }, () => new Float64Array(4));
    const rhs = new Float64Array(4);
    const scale = Math.exp(p[3]), c = Math.cos(p[2]) * scale, s = Math.sin(p[2]) * scale;
    let count = 0;
    for (let y = 5; y < h - 5; y += 3) for (let x = 5; x < w - 5; x += 3) {
      const X = (x - w / 2) * sx, Y = (y - h / 2) * sy;
      const rx = c * X - s * Y, ry = s * X + c * Y;
      const bx = (rx + p[0]) / sx + w / 2, by = (ry + p[1]) / sy + h / 2;
      if (bx < 2 || bx >= w - 3 || by < 2 || by >= h - 3) continue;
      const residual = sample(bx, by) - a[y * w + x];
      const gx = (sample(bx + 1, by) - sample(bx - 1, by)) / 2;
      const gy = (sample(bx, by + 1) - sample(bx, by - 1)) / 2;
      if (gx * gx + gy * gy < 1) continue;
      // 큰 차이는 움직이는 피사체·조명 변화일 수 있으므로 영향력을 제한한다.
      const weight = Math.min(1, 12 / Math.max(1, Math.abs(residual)));
      const j = [gx / sx, gy / sy, gx * (-ry / sx) + gy * (rx / sy), gx * (rx / sx) + gy * (ry / sy)];
      for (let i = 0; i < 4; i++) {
        rhs[i] -= weight * j[i] * residual;
        for (let k = 0; k <= i; k++) M[i][k] += weight * j[i] * j[k];
      }
      count++;
    }
    if (count < 200) return initial;
    for (let i = 0; i < 4; i++) for (let k = i + 1; k < 4; k++) M[i][k] = M[k][i];
    const delta = solveFour(M, rhs);
    if (!delta || !delta.every(Number.isFinite)) return initial;
    // 블록 정합이 틀린 장면에서 폭주하지 않도록 한 반복의 크기를 제한한다.
    p = p.map((v, i) => v + Math.max(-[sx, sy, 0.01, 0.01][i], Math.min([sx, sy, 0.01, 0.01][i], delta[i])));
    if (Math.hypot(delta[0], delta[1]) < 0.01 && Math.abs(delta[2]) < 1e-5 && Math.abs(delta[3]) < 1e-5) break;
  }
  return { ...initial, tx: p[0] / sx, ty: p[1] / sy, rot: p[2], lscale: p[3] };
}

// 밝기 영상(분석용) 읽기: ffmpeg로 줄인 회색 프레임(인터레이스면 필드)을 차례로 받는다
function grayStream(file, v, interlaced, onImage, signal) {
  return new Promise((resolve, reject) => {
    const fieldH = interlaced ? v.height / 2 : v.height;
    const ah = Math.max(16, Math.round(((fieldH * AW) / v.width) / 2) * 2);
    const vf = `${interlaced ? 'separatefields,' : ''}scale=${AW}:${ah}:flags=area,format=gray`;
    const p = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', file, '-map', `0:${v.index}`, '-vf', vf, '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    const size = AW * ah;
    let pend = Buffer.alloc(0), err = '';
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    p.stdout.on('data', (d) => {
      pend = pend.length ? Buffer.concat([pend, d]) : d;
      while (pend.length >= size) {
        onImage(Float32Array.from(pend.subarray(0, size)), AW, ah);
        pend = pend.subarray(size);
      }
    });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ ah }) : reject(new EngineError('DECODE_FAILED', `흔들림 분석용 디코드 실패: ${err.slice(-300)}`, 5))));
  });
}

// 분석: 반환 { units: 'frame'|'field', interlaced, motion: [[tx, ty, rot, lscale, cut]…] } — tx·ty는 원본 프레임 픽셀
export async function analyzeShake(file, v, { interlaced = false, tff = true, signal, onProgress, totalFrames = 0 } = {}) {
  let prev = null, n = 0, prevOff = 0;
  const motion = [];
  // 끊은 곳의 종류(D-077, 선택 기록): 앞뒤 화면 밝기 평균 차가 크면 'scene'(장면 전환), 작으면 'fail'(같은 장면인데 정합 실패 — 가림·흐림·질감 부족).
  // v2 경로 계획만 쓴다(짧은 실패는 이어 붙임). motion 값은 예전과 같아 분석 버전은 그대로
  const cutKind = {};
  const fieldH = interlaced ? v.height / 2 : v.height;
  let scaleX = 1, scaleY = 1;
  await grayStream(file, v, interlaced, (img, w, h) => {
    scaleX = v.width / w;
    scaleY = (fieldH / h) * (interlaced ? 2 : 1); // 분석 px → 프레임 줄
    // 필드의 프레임 줄 위치: 위 필드 = 짝수 줄(0), 아래 필드 = 홀수 줄(1). tff면 첫 필드가 위
    const off = interlaced ? ((n % 2 === 0) === tff ? 0 : 1) : 0;
    if (prev) {
      const vs = blockVectors(prev, img, w, h);
      const rough = fitSimilarity(vs, scaleY / scaleX);
      const fit = rough && refineSimilarity(prev, img, w, h, rough, scaleX, scaleY);
      const ay = scaleY / scaleX, sc = fit && Math.exp(fit.lscale);
      const ca = fit && Math.cos(fit.rot) * sc, sa = fit && Math.sin(fit.rot) * sc;
      const matched = fit ? vs.filter((v) => {
        const y = v.y * ay;
        return Math.hypot(ca * v.x - sa * y + fit.tx - (v.x + v.vx),
          sa * v.x + ca * y + fit.ty * ay - (v.y + v.vy) * ay) <= 2;
      }).length : 0;
      if (matched < Math.max(6, vs.length * 0.3)) { // 장면 전환·분석 불가 → 끊음
        let d = 0;
        for (let i = 0; i < img.length; i += 7) d += Math.abs(img[i] - prev[i]);
        cutKind[motion.length] = d / Math.ceil(img.length / 7) > 20 ? 'scene' : 'fail';
        motion.push([0, 0, 0, 0, 1]);
      }
      else {
        // 인터레이스: 같은 장면도 위→아래 필드로 바뀌면 줄 위치가 1줄 다르므로 겉보기 이동에 (off 차이)를 더해 실제 이동으로
        motion.push([fit.tx * scaleX, fit.ty * scaleY + (off - prevOff), fit.rot, fit.lscale, 0]);
      }
    } else motion.push([0, 0, 0, 0, 1]);
    prev = img;
    prevOff = off;
    n++;
    if (totalFrames) onProgress?.(Math.min(0.99, n / (totalFrames * (interlaced ? 2 : 1))));
  }, signal);
  const r = (x) => Math.round(x * 1000) / 1000;
  return { version: STAB_ANALYSIS_VERSION, units: interlaced ? 'field' : 'frame', interlaced, width: v.width, height: v.height, fps_num: v.fps_num, fps_den: v.fps_den, cut_kind: cutKind, motion: motion.map((m) => [r(m[0]), r(m[1]), Math.round(m[2] * 1e6) / 1e6, Math.round(m[3] * 1e6) / 1e6, m[4]]) };
}

// ---------------------------------------------------------------- 경로 평활화 (L1 근사)
// 대칭 띠 행렬(반폭 3) 풀이: A = λI + Σ_k Dkᵀ W_k Dk. 띠 촐레스키.
function solveBanded(diag, n, rhs) {
  const b = 3, L = Array.from({ length: n }, () => new Float64Array(b + 1));
  for (let i = 0; i < n; i++) {
    for (let j = Math.max(0, i - b); j <= i; j++) {
      let s = diag(i, j);
      for (let k = Math.max(0, i - b); k < j; k++) s -= L[i][i - k] * L[j][j - k];
      if (i === j) L[i][0] = Math.sqrt(Math.max(s, 1e-12));
      else L[i][i - j] = s / L[j][0];
    }
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = rhs[i]; for (let k = Math.max(0, i - b); k < i; k++) s -= L[i][i - k] * y[k]; y[i] = s / L[i][0]; }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = y[i]; for (let k = i + 1; k <= Math.min(n - 1, i + b); k++) s -= L[k][k - i] * x[k]; x[i] = s / L[i][0]; }
  return x;
}
const DIFF = [[-1, 1], [1, -2, 1], [-1, 3, -3, 1]];
// c: 원래 경로, 반환: 평활 경로. w = [w1, w2, w3] 차분 가중, lam: 원래 경로에 붙잡는 힘, bound: |p−c| 한도
// pinW(v2, 선택): 단위마다 붙잡는 힘 배율(보정 제외 구간은 크게 — 경로가 원래 경로를 따라감). 없으면 예전과 같은 계산
export function smoothPath(c, { w = [1, 1, 1], lam = 1, bound = Infinity, iters = 12, pinW = null } = {}) {
  const n = c.length;
  if (n < 4) return Float64Array.from(c);
  let p = Float64Array.from(c);
  const pin = new Float64Array(n).fill(lam);
  if (pinW) for (let i = 0; i < n; i++) pin[i] *= pinW[i];
  for (let round = 0; round < 3; round++) {
    for (let it = 0; it < iters; it++) {
      // 차분별 가중치(IRLS): w_k / max(ε, |D_k p|)
      const wd = DIFF.map((d, k) => {
        const m = n - d.length + 1, out = new Float64Array(Math.max(0, m));
        for (let i = 0; i < m; i++) { let s = 0; for (let j = 0; j < d.length; j++) s += d[j] * p[i + j]; out[i] = w[k] / Math.max(0.01, Math.abs(s)); }
        return out;
      });
      const A = new Map();
      const add = (i, j, v) => { const key = i >= j ? i * n + j : j * n + i; A.set(key, (A.get(key) || 0) + v); };
      for (let i = 0; i < n; i++) add(i, i, pin[i]);
      DIFF.forEach((d, k) => {
        for (let r = 0; r < wd[k].length; r++) for (let a = 0; a < d.length; a++) for (let b = 0; b <= a; b++) add(r + a, r + b, wd[k][r] * d[a] * d[b]);
      });
      const rhs = Float64Array.from(c, (v, i) => pin[i] * v);
      p = solveBanded((i, j) => A.get(i * n + j) || 0, n, rhs);
    }
    // 한도를 넘는 곳은 원래 경로 쪽으로 강하게 붙잡고 다시 푼다
    let over = false;
    for (let i = 0; i < n; i++) if (Math.abs(p[i] - c[i]) > bound) { pin[i] *= 50; over = true; }
    if (!over) break;
  }
  for (let i = 0; i < n; i++) p[i] = c[i] + Math.max(-bound, Math.min(bound, p[i] - c[i]));
  return p;
}

// 분석 + 설정 → 단위(프레임/필드)별 보정 [dx, dy, drot, dls] 와 확대 z
// 보정 = 원래 누적 경로 − 평활 경로 (출력 q는 원본의 q + 보정 위치를 보여 준다)
// 세로 보정 강화 vertical(0~100, D-062 — 어깨에 메고 걸을 때 걸음마다 위아래로 흔들린다):
//   세로 평활 시간 = smoothing × (1 + v), 세로 이동 한도 = 여백 × (0.75 + 0.2v), 여백이 모자라면 가로·회전·크기 보정을 먼저 줄이고 세로는 끝까지 남긴다.
//   v = vertical/100. 없거나 0이면 예전과 같은 계산(같은 결과).
export const verticalShare = (v) => 0.75 + 0.2 * v;
export function planStabilization(analysis, params) {
  const p = { mode: 'smooth', smoothing: 1.5, max_crop: 8, vertical: 0, ...params };
  const vb = (p.vertical || 0) / 100;
  const { motion, width: W, height: H } = analysis;
  const rate = (analysis.fps_num && analysis.fps_den ? analysis.fps_num / analysis.fps_den : 29.97) * (analysis.units === 'field' ? 2 : 1);
  const crop = p.max_crop / 100;
  const marginX = (W * crop) / 2, marginY = (H * crop) / 2;
  const radius = Math.hypot(W, H) / 2;
  const bounds = [marginX * 0.75, marginY * verticalShare(vb), (0.25 * Math.min(marginX, marginY)) / radius, crop / 4];
  // 강도: 평활 시간(초) → 원래 경로에 붙잡는 힘 λ (작을수록 매끈)
  const lam = 1 / (p.smoothing * rate) ** 2 * 40;
  const w = p.mode === 'tripod' ? [10, 1, 1] : [1, 10, 100];
  // 장면 전환(cut)마다 구간을 나눠 따로 평활화
  const segs = [];
  let s0 = 0;
  for (let i = 1; i <= motion.length; i++) if (i === motion.length || motion[i][4]) { segs.push([s0, i]); s0 = i; }
  const corr = motion.map(() => [0, 0, 0, 0]);
  for (const [a, b] of segs) {
    for (let d = 0; d < 4; d++) {
      const c = new Float64Array(b - a);
      let acc = 0;
      for (let i = a; i < b; i++) { if (i > a) acc += motion[i][d]; c[i - a] = acc; }
      const sm = smoothPath(c, { w, lam: d === 1 ? lam / (1 + vb) ** 2 : lam, bound: bounds[d] });
      for (let i = a; i < b; i++) corr[i][d] = c[i - a] - sm[i - a];
    }
  }
  // 모든 단위에서 네 모서리가 원본 안에 들도록 필요한 확대(최대 1/(1−crop)).
  // 한도 밖 보정은 원본 경로 쪽으로 줄여 가장자리 복제 없이 실패하지 않게 한다.
  const zmax = 1 / (1 - crop);
  const corners = [[-W / 2 + 0.5, -H / 2 + 0.5], [W / 2 - 0.5, -H / 2 + 0.5], [-W / 2 + 0.5, H / 2 - 0.5], [W / 2 - 0.5, H / 2 - 0.5]];
  const fits = ([dx, dy, dr, dl], z) => corners.every(([x, y]) => {
    const s = Math.exp(dl) / z, cr = Math.cos(dr) * s, sr = Math.sin(dr) * s;
    const X = cr * x - sr * y + dx, Y = sr * x + cr * y + dy;
    return Math.abs(X) <= W / 2 - 0.5 + 1e-6 && Math.abs(Y) <= H / 2 - 0.5 + 1e-6;
  });
  for (const c of corr) if (!fits(c, zmax)) {
    // 세로 강화: 세로(dy)는 두고 가로·회전·크기부터 줄여 본다. 그래도 안 되면 예전처럼 넷 다 같이 줄인다
    const keepY = vb > 0 && fits([0, c[1], 0, 0], zmax);
    const scaled = (m) => (keepY ? [c[0] * m, c[1], c[2] * m, c[3] * m] : c.map((v) => v * m));
    let lo = 0, hi = 1;
    for (let it = 0; it < 24; it++) {
      const mid = (lo + hi) / 2;
      if (fits(scaled(mid), zmax)) lo = mid; else hi = mid;
    }
    const s = scaled(lo);
    for (let d = 0; d < 4; d++) c[d] = s[d];
  }
  let z = 1;
  for (const c of corr) if (!fits(c, z)) {
    let lo = z, hi = zmax;
    for (let it = 0; it < 24; it++) {
      const mid = (lo + hi) / 2;
      if (fits(c, mid)) hi = mid; else lo = mid;
    }
    z = hi;
  }
  const jitter = corr.reduce((s, c) => s + c[0] ** 2 + c[1] ** 2, 0) / Math.max(1, corr.length);
  z = Math.min(zmax, Math.ceil(z * 1e4) / 1e4);
  return { corr, zoom: z, crop_pct: Math.round((1 - 1 / z) * 1000) / 10, units: analysis.units, mean_correction_px: Math.round(Math.sqrt(jitter) * 10) / 10, segments: segs.length };
}

// ---------------------------------------------------------------- 적용: 원본 형식 그대로 재표본
// 보간: Catmull-Rom 4×4(위상 256단계 표), 결과는 가장 가까운 2×2 원본 값 범위로 제한.
// 이중선형은 반 픽셀 이동에서 4px 주기 디테일을 50%로 줄이고, 이동량이 프레임마다 달라 선명도가 깜빡였다(D-026).
const PHASES = 256;
const WEIGHTS = Array.from({ length: PHASES + 1 }, (_, i) => {
  const t = i / PHASES, t2 = t * t, t3 = t2 * t;
  return Float64Array.of((-t3 + 2 * t2 - t) / 2, (3 * t3 - 5 * t2 + 2) / 2, (-3 * t3 + 4 * t2 + t) / 2, (t3 - t2) / 2);
});
// u: 프레임 번호. 인터레이스면 필드 2u(위/첫 필드), 2u+1의 보정을 각 필드에 쓴다(tff 기준).
export function warpFrame(buf, f, plan, u, { interlaced = false, tff = true } = {}) {
  const out = Buffer.from(buf);
  const src = planesOf(buf, f), dst = planesOf(out, f);
  const z = plan.zoom;
  const fields = interlaced ? [0, 1] : [null];
  let moved = false;
  for (const fp of fields) {
    // fp: 0 = 위 필드(짝수 줄), 1 = 아래 필드. 시간 순서는 tff면 위가 먼저
    const idx = interlaced ? 2 * u + (tff ? fp : 1 - fp) : u;
    const c = plan.corr[idx];
    if (!c) throw new EngineError('STAB_ANALYSIS_STALE', `프레임 ${u}의 흔들림 분석 결과가 없습니다. 다시 분석하세요.`, 2);
    const [dx, dy, dr, dl] = c;
    if (!dx && !dy && !dr && !dl && z === 1) continue;
    moved = true;
    const s = Math.exp(dl) / z, A = Math.cos(dr) * s, B = Math.sin(dr) * s;
    const W = f.width, H = f.height, Cx = W / 2, Cy = H / 2;
    // 같은 계산을 같은 순서로(출력 바이트 동일, 시험) 하되, 열·행마다 바뀌지 않는 곱(A·x, B·x, A·y, B·y)은 한 번만 구하고
    // 픽셀마다 부르던 작은 함수(행 위치·경계 고정·가로 보간)를 풀어 썼다(D-053)
    const plane = (key, pw, ph, sx, sy) => {
      const S = src[key], D = dst[key];
      const nf = fp == null ? ph - 1 : Math.floor((ph - 1 - fp) / 2); // 마지막 줄 번호(필드면 필드 줄 번호)
      const rs = fp == null ? pw : 2 * pw, r0 = fp == null ? 0 : fp * pw; // 줄 k의 시작 = r0 + k·rs
      const st = rs;
      const one = sx === 1 && sy === 1;
      const Ax = new Float64Array(pw), Bx = new Float64Array(pw);
      for (let q = 0; q < pw; q++) { const x = (q + 0.5) * sx - Cx; Ax[q] = A * x; Bx[q] = B * x; }
      const cx = (i) => (i < 0 ? 0 : i > pw - 1 ? pw - 1 : i);
      const cy = (k) => (k < 0 ? 0 : k > nf ? nf : k);
      for (let r = 0; r < ph; r++) {
        if (fp != null && r % 2 !== fp) continue;
        const y = (r + 0.5) * sy - Cy, By = B * y, Ay = A * y, ro = r * pw;
        for (let q = 0; q < pw; q++) {
          // 출력 위치(프레임 좌표, 픽셀 중심) → 원본 위치
          // 휘도(sx = sy = 1)는 나눗셈을 건너뛴다 — x/1 = x(IEEE에서 정확히 같은 값)
          let X = one ? Ax[q] - By + dx + Cx - 0.5 : (Ax[q] - By + dx + Cx) / sx - 0.5, Y = one ? Bx[q] + Ay + dy + Cy - 0.5 : (Bx[q] + Ay + dy + Cy) / sy - 0.5;
          X = Math.max(0, Math.min(pw - 1, X));
          // 세로 위치: 프레임이면 줄 번호, 필드면 같은 필드 줄 번호 k = (Y − fp)/2
          const K = Math.max(0, Math.min(nf, fp == null ? Y : (Y - fp) / 2));
          const x0 = Math.floor(X), k0 = Math.floor(K);
          const wx = WEIGHTS[Math.round((X - x0) * PHASES)], wy = WEIGHTS[Math.round((K - k0) * PHASES)];
          let v, lo, hi;
          if (x0 >= 1 && x0 + 2 < pw && k0 >= 1 && k0 + 2 <= nf) {
            // 안쪽: 경계 검사 없이
            const o1 = r0 + k0 * rs + x0, o0 = o1 - st, o2 = o1 + st, o3 = o2 + st;
            const w0 = wx[0], w1 = wx[1], w2 = wx[2], w3 = wx[3];
            v = wy[0] * (w0 * S[o0 - 1] + w1 * S[o0] + w2 * S[o0 + 1] + w3 * S[o0 + 2])
              + wy[1] * (w0 * S[o1 - 1] + w1 * S[o1] + w2 * S[o1 + 1] + w3 * S[o1 + 2])
              + wy[2] * (w0 * S[o2 - 1] + w1 * S[o2] + w2 * S[o2 + 1] + w3 * S[o2 + 2])
              + wy[3] * (w0 * S[o3 - 1] + w1 * S[o3] + w2 * S[o3 + 1] + w3 * S[o3 + 2]);
            const a = S[o1], b = S[o1 + 1], c = S[o2], d = S[o2 + 1];
            lo = a < b ? a : b; if (c < lo) lo = c; if (d < lo) lo = d;
            hi = a > b ? a : b; if (c > hi) hi = c; if (d > hi) hi = d;
          } else {
            v = 0; lo = Infinity; hi = -Infinity;
            for (let j = 0; j < 4; j++) {
              const o = r0 + cy(k0 - 1 + j) * rs;
              v += wy[j] * (wx[0] * S[o + cx(x0 - 1)] + wx[1] * S[o + cx(x0)] + wx[2] * S[o + cx(x0 + 1)] + wx[3] * S[o + cx(x0 + 2)]);
              if (j === 1 || j === 2) {
                const a = S[o + cx(x0)], b = S[o + cx(x0 + 1)];
                if (a < lo) lo = a; if (b < lo) lo = b; if (a > hi) hi = a; if (b > hi) hi = b;
              }
            }
          }
          // 가장 가까운 2×2 원본 값 범위로 제한: 링잉(넘침)이 없고 원본에 없던 밝기·색이 생기지 않는다
          D[ro + q] = Math.round(v < lo ? lo : v > hi ? hi : v);
        }
      }
    };
    plane('y', W, H, 1, 1);
    plane('u', f.cw, f.ch, f.sx, f.sy);
    plane('v', f.cw, f.ch, f.sx, f.sy);
  }
  return moved ? out : buf;
}

// 자동 값 제안: 흔들림 크기(고주파 성분)로 평활 시간·크롭 한도
export function suggestStab(analysis) {
  const m = analysis.motion;
  const mag = m.map((x) => Math.hypot(x[0], x[1]));
  const sorted = [...mag].sort((a, b) => a - b);
  const p90 = sorted[Math.floor(0.9 * (sorted.length - 1))] || 0;
  // 프레임당 이동 90% 분위수(원본 px) → 화면 폭 대비. 필드 단위 분석은 한 단계가 반 프레임이라 프레임당으로 맞춘다(D-059)
  const rel = (p90 * (analysis.units === 'field' ? 2 : 1)) / analysis.width;
  // 걷기(2026-11-11 목표 1): 세로 움직임이 걸음 주기로 되풀이되면 걷기 촬영 값(D-070에서 실제 0156CB로 정한 평활 3초·세로 100)을 제안하고 크롭을 15%까지 허용
  const walk = detectWalking(analysis);
  const smoothing = walk.walking ? 3 : rel > 0.01 ? 2 : rel > 0.004 ? 1.5 : 1;
  // 세로 강화(D-062): 먼저 같은 평활로 가로·세로 떨림 폭을 재서 세로가 더 크면(어깨에 메고 걷기) 80, 아니면 40
  // 크롭 한도(D-059): 그 평활 시간으로 매끈하게 했을 때 원래 경로가 평활 경로에서 벗어나는 크기(95% 분위수)를 담을 만큼.
  // planStabilization의 이동 한도(여백 × 0.75)와 같은 식으로 거꾸로 구한다. 예전에는 한 단계 이동량으로만 정해
  // 실제 P2 1080i(떨림 ±13px)에서 3%로 제한되어 떨림이 10~18%만 줄었다
  const W = analysis.width, H = analysis.height;
  const rate = (analysis.fps_num && analysis.fps_den ? analysis.fps_num / analysis.fps_den : 29.97) * (analysis.units === 'field' ? 2 : 1);
  const lam = 1 / (smoothing * rate) ** 2 * 40;
  const p95 = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(0.95 * (s.length - 1))] || 0; };
  const deviation = (vb) => {
    const devs = [[], []];
    let s0 = 0;
    for (let i = 1; i <= m.length; i++) {
      if (i < m.length && !m[i][4]) continue;
      for (let d = 0; d < 2; d++) {
        const c = new Float64Array(i - s0);
        let acc = 0;
        for (let k = s0; k < i; k++) { if (k > s0) acc += m[k][d]; c[k - s0] = acc; }
        const sm = smoothPath(c, { w: [1, 10, 100], lam: d === 1 ? lam / (1 + vb) ** 2 : lam });
        for (let k = 0; k < c.length; k++) devs[d].push(Math.abs(c[k] - sm[k]));
      }
      s0 = i;
    }
    return [p95(devs[0]), p95(devs[1])];
  };
  const d0 = deviation(0);
  const vertical = walk.walking ? 100 : d0[1] / H > d0[0] / W ? 80 : 40;
  const vb = vertical / 100;
  const dev = deviation(vb);
  const need = Math.max((2 * dev[0]) / 0.75 / W, (2 * dev[1]) / verticalShare(vb) / H) * 100 * 1.1;
  const cap = walk.walking ? 15 : 10;
  // 자동 크롭은 10%까지(D-062): 그보다 많이 필요하면 대개 흔들림이 아니라 의도한 큰 움직임(빠른 틸트·패닝)을 따라가지 못하는 것 —
  // 실제 P2 0157WR(책상 → 천장 틸트)은 12.9%로 키워도 떨림이 11.5 → 10.3px만 줄었다. 더 필요하면 사용자가 올린다
  const max_crop = Math.round(Math.max(3, Math.min(cap, need)) * 10) / 10;
  return { params: { mode: 'smooth', smoothing, max_crop, vertical }, measured: { p90_shift_px: Math.round(p90 * 10) / 10, deviation_p95_px: dev.map((x) => Math.round(x * 10) / 10), vertical_dominant: vertical >= 80, needed_crop_pct: Math.round(need * 10) / 10, crop_capped: need > cap, crop_cap_pct: cap, walking: walk.walking, step_hz: walk.step_hz, walk_periodicity: walk.periodicity, units: analysis.units, count: m.length, cuts: m.filter((x) => x[4]).length - 1 } };
}

// 걷기 판정: 세로 이동(단위당 dy)의 자기상관이 걸음 주기(1.2~2.8Hz)에서 0.3 이상이고, 세로 떨림 RMS가 높이의 0.1% 이상인 구간이 클립의 30% 이상.
// 2초 창(1초씩 옮김)마다 따로 본다 — 걷다 멈추는 클립도 잡는다. 의도한 틸트(한 방향)는 주기가 없어 걸리지 않는다.
// 반환 { walking, step_hz(걸음 주기 중앙값), periodicity(걷는 창의 자기상관 중앙값), share(걷는 창 비율) }
export function detectWalking(analysis) {
  const m = analysis.motion, H = analysis.height;
  const rate = (analysis.fps_num && analysis.fps_den ? analysis.fps_num / analysis.fps_den : 29.97) * (analysis.units === 'field' ? 2 : 1);
  const win = Math.round(2 * rate), hop = Math.max(1, Math.round(rate)), lo = Math.max(2, Math.floor(rate / 2.8)), hi = Math.ceil(rate / 1.2);
  const none = { walking: false, step_hz: null, periodicity: null, share: 0 };
  if (m.length < win || hi >= win / 2) return none;
  const hz = [], per = [];
  let wins = 0;
  for (let s = 0; s + win <= m.length; s += hop) {
    wins++;
    const x = new Float64Array(win);
    let mean = 0, cut = false;
    for (let i = 0; i < win; i++) { if (m[s + i][4] && i) cut = true; x[i] = m[s + i][1]; mean += x[i]; }
    if (cut) continue;
    mean /= win;
    let e = 0;
    for (let i = 0; i < win; i++) { x[i] -= mean; e += x[i] * x[i]; }
    // 단위당 이동의 RMS → 걸음 한 번의 위치 진폭 ≈ rms·주기/(2π). 진폭이 높이의 0.1% 아래면 삼각대·손떨림 수준
    if (e <= 0) continue;
    let best = 0, lag = 0;
    for (let k = lo; k <= hi; k++) { let c = 0; for (let i = 0; i + k < win; i++) c += x[i] * x[i + k]; c /= e * ((win - k) / win); if (c > best) { best = c; lag = k; } }
    const amp = (Math.sqrt(e / win) * lag) / (2 * Math.PI);
    if (best >= 0.3 && amp >= 0.001 * H) { hz.push(rate / lag); per.push(best); }
  }
  const med = (a) => [...a].sort((p, q) => p - q)[a.length >> 1];
  const share = wins ? hz.length / wins : 0;
  if (share < 0.3) return { ...none, share: Math.round(share * 100) / 100 };
  return { walking: true, step_hz: Math.round(med(hz) * 100) / 100, periodicity: Math.round(med(per) * 100) / 100, share: Math.round(share * 100) / 100 };
}
