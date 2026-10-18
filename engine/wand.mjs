// 마법봉 선택 — 'nrs-magic-wand-1'
// 화면을 클릭한 지점과 색·밝기가 비슷하고 이어진 영역을 찾아 다각형 마스크 모양으로 돌려준다(마스크만, 픽셀은 바꾸지 않는다).
// 1) 원본 프레임을 최대 640칸 폭 격자로 평균(Y'·Cb·Cr, 정규화)
// 2) 클릭 지점 3×3 평균과의 거리 d = √(ΔY'² + 2·(ΔCb² + ΔCr²)) ≤ 허용 범위인 칸을 4방향으로 이어 채운다
// 3) 구멍 메우기 + 닫힘(팽창 → 침식)으로 잔 구멍·톱니를 정리하고, 바깥 경계를 따라가
// 4) 둘레 길이 기준으로 같은 간격 N점 다각형으로(키프레임 사이 보간을 위해 점 개수·시작점·방향을 일정하게)
import { planesOf } from './exposure.mjs';
import { EngineError } from './tools.mjs';

export const WAND_ALGORITHM = 'nrs-magic-wand-1';

// 격자: 칸 하나가 원본 cell×cell 픽셀
function grid(buf, f) {
  const cell = Math.max(1, Math.ceil(f.width / 640));
  const gw = Math.floor(f.width / cell), gh = Math.floor(f.height / cell);
  const p = planesOf(buf, f);
  const Y = new Float32Array(gw * gh), U = new Float32Array(gw * gh), V = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let y = 0, u = 0, v = 0, n = 0;
    for (let j = 0; j < cell; j++) for (let i = 0; i < cell; i++) {
      const X = gx * cell + i, Yp = gy * cell + j;
      const ci = Math.floor(Yp / f.sy) * f.cw + Math.floor(X / f.sx);
      y += p.y[Yp * f.width + X]; u += p.u[ci]; v += p.v[ci]; n++;
    }
    const k = gy * gw + gx;
    Y[k] = (y / n - f.yBlack) / f.yScale; U[k] = (u / n - f.cZero) / f.cScale; V[k] = (v / n - f.cZero) / f.cScale;
  }
  return { gw, gh, cell, Y, U, V };
}

function morph(m, gw, gh, dilate) {
  const o = new Uint8Array(m.length);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let v = dilate ? 0 : 1;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const X = x + dx, Y = y + dy;
      const s = X < 0 || Y < 0 || X >= gw || Y >= gh ? 0 : m[Y * gw + X];
      if (dilate) v |= s; else v &= s;
    }
    o[y * gw + x] = v;
  }
  return o;
}

// 바깥 경계 따라가기(Moore 이웃, 시계 방향). 반환: 칸 중심 좌표 목록
function traceBoundary(m, gw, gh) {
  let s = -1;
  for (let i = 0; i < m.length && s < 0; i++) if (m[i]) s = i;
  if (s < 0) return [];
  const at = (x, y) => x >= 0 && y >= 0 && x < gw && y < gh && m[y * gw + x];
  const dirs = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const sx = s % gw, sy = Math.floor(s / gw);
  const pts = [[sx, sy]];
  let x = sx, y = sy, d = 6; // 시작 칸은 맨 위 왼쪽이므로 위쪽에서 들어온 것으로 본다
  for (let guard = 0; guard < 4 * m.length; guard++) {
    let found = false;
    for (let k = 0; k < 8; k++) {
      const nd = (d + 6 + k) % 8; // 왼쪽 뒤부터 시계 방향으로 찾는다
      const nx = x + dirs[nd][0], ny = y + dirs[nd][1];
      if (at(nx, ny)) { x = nx; y = ny; d = nd; found = true; break; }
    }
    if (!found || (x === sx && y === sy)) break;
    pts.push([x, y]);
  }
  return pts;
}

// 둘레 길이 기준 N점. 시작점 = 중심에서 오른쪽(각도 0)에 가장 가까운 점, 방향 = 화면 기준 시계 방향
export function resampleContour(pts, n) {
  if (pts.length < 3) return null;
  let area = 0;
  for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; area += a[0] * b[1] - b[0] * a[1]; }
  const P = area < 0 ? [...pts].reverse() : pts; // 화면 좌표(y 아래)에서 area > 0 = 시계 방향
  const cx = P.reduce((s, p) => s + p[0], 0) / P.length, cy = P.reduce((s, p) => s + p[1], 0) / P.length;
  let s0 = 0, best = Infinity;
  P.forEach(([x, y], i) => { const a = Math.abs(Math.atan2(y - cy, x - cx)); if (x > cx && a < best) { best = a; s0 = i; } });
  const Q = [...P.slice(s0), ...P.slice(0, s0)];
  const cum = [0];
  for (let i = 1; i <= Q.length; i++) cum.push(cum[i - 1] + Math.hypot(Q[i % Q.length][0] - Q[i - 1][0], Q[i % Q.length][1] - Q[i - 1][1]));
  const L = cum.at(-1), out = [];
  let j = 0;
  for (let k = 0; k < n; k++) {
    const t = (k * L) / n;
    while (cum[j + 1] < t) j++;
    const a = Q[j], b = Q[(j + 1) % Q.length], u = (t - cum[j]) / Math.max(1e-9, cum[j + 1] - cum[j]);
    out.push([a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]);
  }
  return out;
}

// x, y: 정규화(0~1) 클릭 위치, tolerance: 0~100, points: 다각형 점 개수
export function magicWand(buf, f, x, y, { tolerance = 30, points = 48 } = {}) {
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) throw new EngineError('BAD_PARAM', '클릭 위치가 화면 밖입니다.', 2);
  if (!(tolerance >= 0 && tolerance <= 100)) throw new EngineError('BAD_PARAM', '허용 범위는 0~100이어야 합니다.', 2);
  if (!Number.isInteger(points) || points < 8 || points > 400) throw new EngineError('BAD_PARAM', '점 개수는 8~400 정수여야 합니다.', 2);
  const g = grid(buf, f);
  const { gw, gh, Y, U, V } = g;
  const px = Math.min(gw - 1, Math.floor(x * gw)), py = Math.min(gh - 1, Math.floor(y * gh));
  let sy = 0, su = 0, sv = 0, sn = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const X = px + dx, Yy = py + dy;
    if (X < 0 || Yy < 0 || X >= gw || Yy >= gh) continue;
    const k = Yy * gw + X; sy += Y[k]; su += U[k]; sv += V[k]; sn++;
  }
  sy /= sn; su /= sn; sv /= sn;
  const T = (tolerance / 100) * 0.35, T2 = T * T;
  const ok = (k) => (Y[k] - sy) ** 2 + 2 * ((U[k] - su) ** 2 + (V[k] - sv) ** 2) <= T2;
  let m = new Uint8Array(gw * gh);
  const stack = [py * gw + px];
  m[stack[0]] = 1;
  while (stack.length) {
    const k = stack.pop(), kx = k % gw, ky = (k - kx) / gw;
    for (const [nx, ny] of [[kx + 1, ky], [kx - 1, ky], [kx, ky + 1], [kx, ky - 1]]) {
      if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
      const q = ny * gw + nx;
      if (!m[q] && ok(q)) { m[q] = 1; stack.push(q); }
    }
  }
  // 닫힘 + 구멍 메우기(가장자리에서 닿지 않는 바깥 칸 = 구멍)
  m = morph(morph(m, gw, gh, true), gw, gh, false);
  m[py * gw + px] = 1;
  const outside = new Uint8Array(gw * gh);
  const st2 = [];
  for (let i = 0; i < gw; i++) for (const j of [0, gh - 1]) { const q = j * gw + i; if (!m[q] && !outside[q]) { outside[q] = 1; st2.push(q); } }
  for (let j = 0; j < gh; j++) for (const i of [0, gw - 1]) { const q = j * gw + i; if (!m[q] && !outside[q]) { outside[q] = 1; st2.push(q); } }
  while (st2.length) {
    const k = st2.pop(), kx = k % gw, ky = (k - kx) / gw;
    for (const [nx, ny] of [[kx + 1, ky], [kx - 1, ky], [kx, ky + 1], [kx, ky - 1]]) {
      if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
      const q = ny * gw + nx;
      if (!m[q] && !outside[q]) { outside[q] = 1; st2.push(q); }
    }
  }
  // 클릭한 칸과 이어진 덩어리만(닫힘으로 붙은 다른 덩어리 제외)
  const comp = new Uint8Array(gw * gh);
  const st3 = [py * gw + px];
  comp[st3[0]] = 1;
  while (st3.length) {
    const k = st3.pop(), kx = k % gw, ky = (k - kx) / gw;
    for (const [nx, ny] of [[kx + 1, ky], [kx - 1, ky], [kx, ky + 1], [kx, ky - 1]]) {
      if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
      const q = ny * gw + nx;
      if (!comp[q] && (m[q] || !outside[q])) { comp[q] = 1; st3.push(q); }
    }
  }
  let count = 0;
  for (const v of comp) count += v;
  const warnings = [];
  if (count < 12) throw new EngineError('WAND_TOO_SMALL', '고른 영역이 너무 작습니다. 허용 범위를 높이거나 다른 곳을 클릭하세요.', 2);
  const areaPct = (100 * count) / (gw * gh);
  if (areaPct > 60) warnings.push({ code: 'WAND_TOO_LARGE', message: `화면의 ${areaPct.toFixed(0)}%가 선택됐습니다. 배경까지 번졌다면 허용 범위를 낮추세요.` });
  const contour = traceBoundary(comp, gw, gh);
  const res = resampleContour(contour, points);
  if (!res) throw new EngineError('WAND_TOO_SMALL', '영역 경계를 찾지 못했습니다.', 2);
  // 칸 중심 → 정규화 좌표
  const pts = res.map(([cx, cy]) => [Math.round(((cx + 0.5) / gw) * 1e4) / 1e4, Math.round(((cy + 0.5) / gh) * 1e4) / 1e4]);
  return { algorithm: WAND_ALGORITHM, points: pts, area_pct: Math.round(areaPct * 10) / 10, seed: { y: Math.round(sy * 1000) / 1000, cb: Math.round(su * 1000) / 1000, cr: Math.round(sv * 1000) / 1000 }, warnings };
}
