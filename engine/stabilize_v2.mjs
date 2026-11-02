// 흔들림 보정 v2 경로 계획(D-077) — params.algorithm = 'nrs-stabilize-2'일 때만. 없으면 v1(stabilize.mjs planStabilization) 그대로.
// 분석(analyzeShake)·적용(warpFrame)은 v1과 같다. 바뀌는 것은 보정 계획(어디를 얼마나 옮길지)뿐.
// 우선순위: ① 헤드룸 보존 + 의도한 카메라 동작 보존 ② 걷기 세로 진동 ③ 좌우 잔떨림·기울기 ④ 그 안에서 크롭·구도. 충돌하면 흔들림을 남긴다.
//
// 좌표·용어(문서화한 기준):
//  - 보정 c = [dx, dy, dr, dl] (단위마다, 원본 px·라디안·로그 배율), 확대 z(클립 전체 하나). 출력 픽셀(가운데 기준 x, y) → 원본 위치
//      X = A·x − B·y + dx + W/2,  Y = B·x + A·y + dy + H/2,  A = e^dl/z·cos dr, B = e^dl/z·sin dr   (warpFrame과 같은 식)
//  - 헤드룸 = 머리 윗부분(얼굴 상자 위로 얼굴 높이의 60% — 머리카락·모자)이 프레임 위 가장자리에서 떨어진 거리 / 프레임 높이.
//    원본 헤드룸 h0 = max(0, 머리 위 y) / H, 출력 헤드룸 h1 = 출력 좌표에서 같은 점의 y / H. 조건: h1 ≥ h0 − 0.2%(반올림 여유)
//    — 원본에 있던 머리 위 여백(비율)을 줄이지 않는다. 원본부터 잘린 머리(y < 0)는 h0 = 0으로 보고 출력 위 가장자리가 그 머리 폭에서
//    원본 위 가장자리(y = 0)보다 아래를 자르지 않게 한다(추가 손실 0). 여러 사람이면 모두(가장 높은 머리), 머리 폭 양 끝 두 점을 회전까지 넣어 검사.
//  - 확인할 수 없는 단위(보호 켬, 0.5초 안에 머리 정보 없음, 사용자가 '인물 없음'으로 확인하지 않음): 머리가 프레임 맨 위에 있다고 본다(h0 = 0) —
//    위 가장자리를 자르지 않는 쪽으로. 검출 실패를 '인물 없음'으로 보지 않는다.
//  - 보정 제외(의도한 동작): 구간 안 보정 = 0(원본 변환 그대로), 평활 경로도 구간 안에서 원래 경로에 묶어 드리프트가 넘어가지 않게,
//    구간 밖 0.5초에 걸쳐 보정량을 완만히 0으로. 확대는 클립 전체 하나라 구간에서 줌이 바뀌지 않는다.
//    헤드룸 보호가 크롭 창을 아래로 옮길 때(세로 오프셋, 1초 이상에 걸쳐 천천히)는 제외 구간 안에도 같은 오프셋이 걸린다 —
//    창 위치만 천천히 바뀌고 프레임 사이 움직임(팬·틸트·줌의 크기·방향·타이밍)은 원본과 같다(시험: 프레임 간 보정 변화 < 0.5px).
import { maskShapeAt } from './exposure.mjs';
import { STAB_ALGORITHM, smoothPath, verticalShare } from './stabilize.mjs';
import { EngineError } from './tools.mjs';

export const STAB_ALGORITHM_V2 = 'nrs-stabilize-2';
// v3(D-080): v2 + 보정 제외 구간(의도한 틸트·수동 제외 등)의 세로 보정을 구간 안에서 상수로 — 헤드룸 처리가 제외한 움직임을 다시 바꾸지 않게.
// 계획 함수는 같고(planStabilizationV2) 이 부분만 다르다. 값이 'nrs-stabilize-2'인 예전 프로젝트는 그대로 재현
export const STAB_ALGORITHM_V3 = 'nrs-stabilize-3';
// v4(D-096): v3와 같고 헤드룸 보호의 정의만 다르다 — '보정 때문에 머리끝(추정 머리 위)이 화면 밖으로 잘리지 않음'.
// v3는 '출력 머리 위 여백 ≥ 원본 여백'이라 확대(크롭)하면 창을 거의 맨 위에 붙여야 해서 세로 보정이 사실상 꺼졌다(실제 P2 클립: 세로 떨림 16.0 → 14.5px만).
// 원본에서 이미 잘린 머리(위 < 0)는 지금보다 더 잘리지 않게(맨 위 줄 기준). v3 프로젝트는 v3 그대로(재현성)
export const STAB_ALGORITHM_V4 = 'nrs-stabilize-4';
export const isStabV2 = (p) => p?.algorithm === STAB_ALGORITHM_V2 || p?.algorithm === STAB_ALGORITHM_V3 || p?.algorithm === STAB_ALGORITHM_V4;
const HEAD_UP = 0.6; // 얼굴 상자 위로 머리카락·모자: 얼굴 높이 × 0.6

export function validateStabParamsV2(p) {
  const bad = (m) => { throw new EngineError('BAD_PARAM', m, 2); };
  if (p.algorithm != null && ![STAB_ALGORITHM, STAB_ALGORITHM_V2, STAB_ALGORITHM_V3, STAB_ALGORITHM_V4].includes(p.algorithm)) bad(`algorithm은 ${STAB_ALGORITHM}, ${STAB_ALGORITHM_V2}, ${STAB_ALGORITHM_V3} 중 하나여야 합니다.`);
  if (p.exclude_ranges != null) {
    if (!Array.isArray(p.exclude_ranges) || p.exclude_ranges.length > 10000) bad('exclude_ranges는 [[시작 프레임, 끝 프레임], ...] 배열이어야 합니다.');
    for (const r of p.exclude_ranges) if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isInteger) || r[0] < 0 || r[1] < r[0]) bad('exclude_ranges 구간이 올바르지 않습니다.');
  }
  for (const k of ['headroom_protect', 'auto_intent', 'heads_absent']) if (p[k] != null && typeof p[k] !== 'boolean') bad(`${k}는 참/거짓이어야 합니다.`);
}

// 의도한 카메라 동작 찾기(자동): 0.4초 창에서 한 성분의 평균이 크고 방향이 한쪽으로 이어지는 곳(일관성 ≥ 0.75)이 0.3초 넘게 지속.
//   팬 = 가로 이동(단위당 폭의 0.4% 이상), 틸트 = 세로 이동(높이 기준 같은 비율), 줌 = 크기 변화(단위당 로그 0.002 이상 — 앞으로 걸어 다가가는 것도 포함).
// 걷기의 오르내림은 방향이 계속 바뀌어 평균이 0에 가깝다. 한 단위 이동량만으로 판단하지 않는다.
// 반환: [[u0, u1, kind]] 단위 구간(앞뒤 0.15초 넓힘, 같은 종류끼리 0.3초보다 짧은 틈은 합침). kind: 'pan' | 'tilt' | 'zoom'
// 의도한 성분만 원본 그대로 둔다(팬 → 가로·회전, 틸트 → 세로·회전, 줌 → 크기). 다른 성분의 떨림은 계속 보정
export const INTENT_DIMS = { pan: [0, 2], tilt: [1, 2], zoom: [3] };
export function detectIntent(motion, W, rate, H = (W * 9) / 16) {
  const n = motion.length, win = Math.max(3, Math.round(0.4 * rate)), half = win >> 1;
  const T = { pan: 0.004 * W, tilt: 0.004 * H, zoom: 0.002 }, D = { pan: 0, tilt: 1, zoom: 3 };
  const minRun = Math.round(0.3 * rate), pad = Math.round(0.15 * rate), gap = Math.round(0.3 * rate);
  const all = [];
  for (const kind of ['pan', 'tilt', 'zoom']) {
    const d = D[kind], flag = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      let sv = 0, av = 0, k = 0;
      for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) { if (motion[j][4]) continue; sv += motion[j][d]; av += Math.abs(motion[j][d]); k++; }
      if (k >= half && Math.abs(sv) / k >= T[kind] && Math.abs(sv) / Math.max(1e-12, av) >= 0.75) flag[i] = 1;
    }
    const out = [];
    for (let i = 0; i < n; ) {
      if (!flag[i]) { i++; continue; }
      let j = i;
      while (j < n && flag[j]) j++;
      if (j - i >= minRun) out.push([Math.max(0, i - pad), Math.min(n - 1, j - 1 + pad), kind]);
      i = j;
    }
    for (const r of out) { const l = all.findLast((x) => x[2] === kind); if (l && r[0] - l[1] <= gap) l[1] = Math.max(l[1], r[1]); else all.push(r); }
  }
  return all.sort((p, q) => p[0] - q[0]);
}

// 단위마다 가장 높은 머리 위 y(원본 px, 위가 0)·머리 폭(가운데 기준 x)과 근거: 'manual' | 'auto' | 'unknown' | 'absent'
// heads(분석): { step, samples: [{ n, boxes: [[x, y, w, h] 0~1] }] } — n은 프레임 번호. 0.5초 안에 얼굴이 있는 표본이 없으면 확인 불가(맨 위로 봄)
// manualTop(frame): 사용자가 그린 머리 보호 마스크(head1) → { top, xs } 또는 null
export function headTops(nUnits, unitFrame, { W, H, fps, heads, manualTop, absent }) {
  const out = Array.from({ length: nUnits }, () => ({ top: 0, xs: [-W / 2, W / 2], src: 'unknown' }));
  const near = Math.round(0.5 * fps), samples = heads?.samples || [];
  let si = 0;
  for (let u = 0; u < nUnits; u++) {
    const fr = unitFrame(u);
    const m = manualTop?.(fr);
    if (m) { out[u] = { top: m.top, xs: m.xs, src: 'manual' }; continue; }
    if (absent) { out[u] = { top: null, xs: null, src: 'absent' }; continue; }
    while (si + 1 < samples.length && samples[si + 1].n <= fr) si++;
    let cand = [samples[si], samples[si + 1]].filter((s) => s && Math.abs(s.n - fr) <= near);
    let extra = 0;
    if (!cand.some((s) => s.boxes.length)) {
      // 0.5초 안에 얼굴이 없으면: 앞뒤 2초 안에 둘 다 얼굴이 잡혔을 때만 그 사이를 같은 사람으로 보고 두 검출을 합쳐(더 높은 머리) 여유를 크게(+0.3).
      // 한쪽만 있거나 2초보다 멀면 확인 불가
      let a = si, b = si + 1;
      while (a >= 0 && samples[a] && !samples[a].boxes.length && fr - samples[a].n <= 2 * fps) a--;
      while (b < samples.length && !samples[b].boxes.length && samples[b].n - fr <= 2 * fps) b++;
      const A = samples[a], B = samples[b];
      if (!(A?.boxes.length && B?.boxes.length && fr - A.n <= 2 * fps && B.n - fr <= 2 * fps)) continue; // 확인 불가 → 맨 위로 본다(검출 실패 ≠ 인물 없음)
      cand = [A, B];
      extra = 0.3;
    }
    const boxes = cand.flatMap((s) => s.boxes);
    const sparse = extra > 0 || cand.length < 2 || cand.some((s) => !s.boxes.length); // 한쪽에서만 잡힘 → 신뢰 낮음: 머리 위 여유를 더
    let top = Infinity, x0 = Infinity, x1 = -Infinity;
    for (const [bx, by, bw, bh] of boxes) {
      top = Math.min(top, (by - bh * (HEAD_UP + (extra || (sparse ? 0.2 : 0)))) * H);
      x0 = Math.min(x0, (bx - bw * 0.15) * W - W / 2); x1 = Math.max(x1, (bx + bw * 1.15) * W - W / 2);
    }
    out[u] = { top, xs: [x0, x1], src: 'auto' };
  }
  return out;
}

// 출력에서 원본 점(Xs, Ys: 원본 px)이 보이는 출력 y(가운데 기준) — 위 식의 역
function outY(c, z, Xs, Ys, W, H) {
  const s = Math.exp(c[3]) / z, A = Math.cos(c[2]) * s, B = Math.sin(c[2]) * s, det = A * A + B * B;
  const px = Xs - c[0] - W / 2, py = Ys - c[1] - H / 2;
  return (-B * px + A * py) / det;
}
// 헤드룸 위반량(px, 양수면 위반): 출력 헤드룸 < 원본 헤드룸. inside(v4, D-096): 출력에서 머리 위가 화면 위(0)보다 위로 나가면(잘리면) 위반
// tol: 허용 손실(px). v2는 예전 그대로 0.002 × 높이(1080p 2.16px — 실제로 머리 위가 잘려도 통과, 예전 프로젝트 재현용으로만 남김),
// v3(D-081)는 HEADROOM_EPS(부동소수점 계산 오차만 — 실제 픽셀 손실은 허용하지 않음)
export const HEADROOM_EPS = 1e-6;
export function headroomDeficit(c, z, head, W, H, tol = 0.002 * H, inside = false) {
  if (!head || head.top == null) return 0;
  const t0 = Math.max(0, head.top), need = inside ? 0 : t0;
  let worst = -Infinity;
  for (const x of head.xs) {
    const Xs = Math.max(-W / 2, Math.min(W / 2, x)) + W / 2;
    worst = Math.max(worst, need - (outY(c, z, Xs, t0, W, H) + H / 2) - tol);
  }
  return worst;
}
// 원본 헤드룸·출력 헤드룸(비율) — 검증·보고용
export function headroomPair(c, z, head, W, H) {
  if (!head || head.top == null) return null;
  const t0 = Math.max(0, head.top);
  const ys = head.xs.map((x) => outY(c, z, Math.max(-W / 2, Math.min(W / 2, x)) + W / 2, t0, W, H) + H / 2);
  return { orig: t0 / H, out: Math.min(...ys) / H };
}

// 사용자가 그린 머리 보호 마스크(head1: 타원·다각형, 키프레임) → 프레임마다 { top(원본 px), xs(가운데 기준 머리 폭 양 끝) }
// 마스크 모양의 위쪽 끝을 머리 위로 본다(머리카락·모자까지 그리면 됨)
export function maskTopFn(mask, W, H) {
  if (!mask?.keyframes?.length) return null;
  return (frame) => {
    const s = maskShapeAt(mask, frame);
    if (mask.type === 'ellipse') {
      const th = ((s.angle || 0) * Math.PI) / 180, Rx = s.rx * W, Ry = s.ry * H;
      const ex = Math.sqrt((Rx * Math.cos(th)) ** 2 + (Ry * Math.sin(th)) ** 2), ey = Math.sqrt((Rx * Math.sin(th)) ** 2 + (Ry * Math.cos(th)) ** 2);
      return { top: s.cy * H - ey, xs: [s.cx * W - ex - W / 2, s.cx * W + ex - W / 2] };
    }
    const ys = s.points.map((p) => p[1] * H), xs = s.points.map((p) => p[0] * W - W / 2);
    return { top: Math.min(...ys), xs: [Math.min(...xs), Math.max(...xs)] };
  };
}

const MANUAL_PIN = 1e6;
export function planStabilizationV2(analysis, params, { manualTop = null } = {}) {
  const p = { mode: 'smooth', smoothing: 1.5, max_crop: 8, vertical: 0, headroom_protect: true, auto_intent: true, heads_absent: false, exclude_ranges: [], ...params };
  validateStabParamsV2(p);
  const vb = (p.vertical || 0) / 100;
  const { width: W, height: H } = analysis;
  const field = analysis.units === 'field';
  const fps = analysis.fps_num && analysis.fps_den ? analysis.fps_num / analysis.fps_den : 29.97;
  const rate = fps * (field ? 2 : 1);
  const unitFrame = (u) => (field ? u >> 1 : u);
  // 1) 분석 실패와 장면 전환: cut_kind(분석 기록)가 'fail'이고 0.2초 이하이면 앞뒤 움직임 평균으로 잇는다(영상은 만들지 않음, 변환값만).
  //    더 길면 끊고 그 구간은 보정 해제. 기록이 없는 예전 분석은 모두 장면 전환(예전과 같음)
  const motion = analysis.motion.map((m) => [...m]);
  const kind = analysis.cut_kind || {};
  const failOff = new Uint8Array(motion.length);
  const bridged = [], longFails = [];
  for (let i = 1; i < motion.length; ) {
    if (!(motion[i][4] && kind[i] === 'fail')) { i++; continue; }
    let j = i;
    while (j < motion.length && motion[j][4] && kind[j] === 'fail') j++;
    const prev = motion[i - 1], next = motion[j];
    if (j - i <= Math.round(0.2 * rate) && prev && !prev[4] && next && !next[4]) {
      for (let k = i; k < j; k++) motion[k] = [(prev[0] + next[0]) / 2, (prev[1] + next[1]) / 2, (prev[2] + next[2]) / 2, (prev[3] + next[3]) / 2, 0];
      bridged.push([i, j - 1]);
    } else { for (let k = i; k < j; k++) failOff[k] = 1; longFails.push([i, j - 1]); }
    i = j;
  }
  // 2) 보정 제외 = 수동 구간(프레임 → 단위) ∪ 자동 의도 동작 ∪ 긴 분석 실패
  const last = motion.length - 1;
  const manual = (p.exclude_ranges || []).map(([a, b]) => (field ? [2 * a, 2 * b + 1] : [a, b])).filter(([a]) => a <= last).map(([a, b]) => [a, Math.min(b, last)]);
  const auto = p.auto_intent ? detectIntent(motion, W, rate, H) : [];
  // 성분별 제외 표시: exd[d][i] — 수동·긴 실패는 모든 성분, 자동은 의도한 성분만
  const exd = [0, 1, 2, 3].map(() => new Uint8Array(motion.length));
  for (const [a, b] of manual) for (let i = a; i <= b; i++) for (const e of exd) e[i] = 1;
  for (const [a, b, kind] of auto) for (let i = a; i <= b; i++) for (const d of INTENT_DIMS[kind]) exd[d][i] = 1;
  for (let i = 0; i < motion.length; i++) if (failOff[i]) for (const e of exd) e[i] = 1;
  const ex = Uint8Array.from(exd[0], (_, i) => (exd[0][i] && exd[1][i] && exd[2][i] && exd[3][i] ? 1 : 0)); // 모든 성분 제외(헤드룸 오프셋만 허용)
  // 3) 경로 평활(v1과 같은 L1 근사·같은 강도 매핑), 제외 단위는 원래 경로에 묶는다
  const crop = p.max_crop / 100, marginX = (W * crop) / 2, marginY = (H * crop) / 2, radius = Math.hypot(W, H) / 2;
  const bounds = [marginX * 0.75, marginY * verticalShare(vb), (0.25 * Math.min(marginX, marginY)) / radius, crop / 4];
  const lam = 1 / (p.smoothing * rate) ** 2 * 40;
  const w = p.mode === 'tripod' ? [10, 1, 1] : [1, 10, 100];
  const segs = [];
  let s0 = 0;
  for (let i = 1; i <= motion.length; i++) if (i === motion.length || motion[i][4]) { segs.push([s0, i]); s0 = i; }
  const corr = motion.map(() => [0, 0, 0, 0]);
  for (const [a, b] of segs) {
    for (let d = 0; d < 4; d++) {
      const c = new Float64Array(b - a);
      let acc = 0;
      for (let i = a; i < b; i++) { if (i > a) acc += motion[i][d]; c[i - a] = acc; }
      const pinW = Float64Array.from({ length: b - a }, (_, k) => (exd[d][a + k] ? MANUAL_PIN : 1));
      const sm = smoothPath(c, { w, lam: d === 1 ? lam / (1 + vb) ** 2 : lam, bound: bounds[d], pinW });
      for (let i = a; i < b; i++) corr[i][d] = c[i - a] - sm[i - a];
    }
  }
  // 4) 제외 구간(성분별) 안 0, 밖 0.5초에 걸쳐 완만히(같은 장면 구간 안에서만)
  const R = Math.max(1, Math.round(0.5 * rate));
  for (let d = 0; d < 4; d++) {
    const e = exd[d], dist = new Float64Array(motion.length).fill(Infinity);
    for (const [a, b] of segs) {
      let l = -Infinity;
      for (let i = a; i < b; i++) { if (e[i]) l = i; dist[i] = Math.min(dist[i], i - l); }
      l = Infinity;
      for (let i = b - 1; i >= a; i--) { if (e[i]) l = i; dist[i] = Math.min(dist[i], l - i); }
    }
    for (let i = 0; i < motion.length; i++) { const t = Math.min(1, dist[i] / R); corr[i][d] *= t * t * (3 - 2 * t); }
  }
  // 5) 확대: v1과 같은 방법(모든 단위에서 네 모서리가 원본 안). 클립 전체 하나 — 제외 구간에서 줌이 바뀌지 않는다
  const zmax = 1 / (1 - crop);
  // 가장자리 유효성: v2는 출력 모서리 화소 중심이 원본 화소 중심 범위 안(반 화소 안쪽). v3(D-081)는 출력 화면 모서리가 원본 화면 안 —
  // 헤드룸과 같은 연속 좌표(가장자리 = 0, H). 반 화소 기준이면 머리가 맨 위에 닿은(또는 확인 불가) 프레임에서 확대 > 1일 때
  // 크롭 창을 위에 붙여도 0.5(1 − 1/z)px만큼 가장자리 조건과 어긋났고, 0.002H 허용치가 그 어긋남과 실제 손실을 함께 덮었다.
  // 원본 화면 안이면 마지막 반 화소는 재표본이 가장자리 화소를 그대로 쓴다(새 내용 없음)
  const v4 = p.algorithm === STAB_ALGORITHM_V4, v3 = p.algorithm === STAB_ALGORITHM_V3 || v4, edge = v3 ? 0 : 0.5, tol = v3 ? HEADROOM_EPS : 0.002 * H;
  const corners = [[-W / 2 + edge, -H / 2 + edge], [W / 2 - edge, -H / 2 + edge], [-W / 2 + edge, H / 2 - edge], [W / 2 - edge, H / 2 - edge]];
  const fits = ([dx, dy, dr, dl], z) => corners.every(([x, y]) => {
    const s = Math.exp(dl) / z, cr = Math.cos(dr) * s, sr = Math.sin(dr) * s;
    const X = cr * x - sr * y + dx, Y = sr * x + cr * y + dy;
    return Math.abs(X) <= W / 2 - edge + 1e-6 && Math.abs(Y) <= H / 2 - edge + 1e-6;
  });
  const shrink = (c, z, keepY) => {
    if (fits(c, z)) return c;
    const scaled = (m) => (keepY ? [c[0] * m, c[1], c[2] * m, c[3] * m] : c.map((v) => v * m));
    if (keepY && !fits(scaled(0), z)) return shrink(c, z, false);
    let lo = 0, hi = 1;
    for (let it = 0; it < 24; it++) { const mid = (lo + hi) / 2; if (fits(scaled(mid), z)) lo = mid; else hi = mid; }
    return scaled(lo);
  };
  for (let i = 0; i < corr.length; i++) corr[i] = ex[i] ? [0, 0, 0, 0] : shrink(corr[i], zmax, vb > 0).map((v, d) => (exd[d][i] ? 0 : v));
  let z = 1;
  for (const c of corr) if (!fits(c, z)) {
    let lo = z, hi = zmax;
    for (let it = 0; it < 24; it++) { const mid = (lo + hi) / 2; if (fits(c, mid)) hi = mid; else lo = mid; }
    z = hi;
  }
  z = Math.min(zmax, Math.ceil(z * 1e4) / 1e4);
  // 6) 헤드룸 보호: 단위마다 헤드룸을 지키는 세로 보정 상한 U. 크롭 창을 아래 여유 쪽으로 옮기는 오프셋 oy = U − dy가 음수인 곳을
  //    부드럽게 감싸(반경 1초 최솟값 + 0.5초 평균 — 필요한 만큼은 반드시 내려가고 갑자기 바뀌지 않음) 더한다.
  //    가장자리 밖으로 나가면 세로 보정을 줄이고, 그래도 남는 위반은 그 단위의 보정 전체를 원본 쪽으로 줄인다(흔들림이 남음 — 헤드룸 우선)
  const heads = p.headroom_protect ? headTops(corr.length, unitFrame, { W, H, fps, heads: analysis.heads, manualTop, absent: p.heads_absent }) : null;
  const hstat = { protect: !!p.headroom_protect, manual: 0, auto: 0, unknown: 0, absent: 0, original_cut: 0, limited: 0, reduced: 0, violations: 0, detector: analysis.heads?.detector || null };
  let limitedRanges = [];
  // v3: 세로가 제외된 연속 구간(같은 장면 구간 안). 이 구간의 세로 보정은 상수(고정 크롭 위치)여야 한다 — 시간에 따라 바뀌면 의도한 틸트를 바꾼다
  const fixedRuns = [];
  if (v3) for (const [a, b] of segs) for (let i = a; i < b; ) { if (!exd[1][i]) { i++; continue; } let j = i; while (j < b && exd[1][j]) j++; fixedRuns.push([i, j - 1, a, b - 1]); i = j; }
  if (heads) {
    for (const h of heads) { hstat[h.src]++; if (h.top != null && h.top < 0) hstat.original_cut++; }
    // 확대는 클립 하나. 헤드룸 때문에 세로 보정을 잃는 단위가 있으면 최대 크롭 안에서 확대를 몇 가지 시험해 잃는 양이 가장 적은 것을 쓴다
    // (확대가 크면 같은 헤드룸 비율을 지키면서도 창이 움직일 여유가 커진다). 의도한 동작 구간은 이미 보정 0이라 줌이 바뀌지 않는다
    const want = corr.map((x) => [...x]);
    let best = null;
    for (const zc of [...new Set([z, ...[0.25, 0.5, 0.75, 1].map((t) => z + (zmax - z) * t)].map((v) => Math.min(zmax, Math.ceil(v * 1e4) / 1e4)))]) {
      const r = applyHeadroom(want.map((x) => [...x]), zc, heads, { W, H, rate, fits, shrink, corners, fixedRuns, edge, tol, v3fix: v3, inside: v4 });
      // 잃은 떨림 보정 = (최종 − 원하던 보정)에서 0.5초 평균을 뺀 빠른 성분 — 천천히 바뀌는 크롭 창 오프셋은 손실이 아니다
      const loss = [0, 1].reduce((sum, d) => sum + highPassAbs(r.corr.map((x, i) => x[d] - want[i][d]), Math.max(1, Math.round(0.5 * rate))), 0) + 1e3 * r.violations;
      if (!best || loss < best.loss - 1e-6) best = { ...r, z: zc, loss };
      if (r.limited === 0) break;
    }
    for (let i = 0; i < corr.length; i++) corr[i] = best.corr[i];
    z = best.z;
    Object.assign(hstat, { limited: best.limited, reduced: best.reduced, violations: best.violations, ...(best.fixed && { fixed_runs: best.fixed }) });
    // 최종 변환에서 잰 헤드룸 여유(D-081): 가장 나쁜 단위의 (출력 − 원본) px와 원본보다 줄어든 단위 수(허용치 없이). v2는 0.002H 허용치 때문에 0이 아닐 수 있다
    // v4는 여백이 줄어드는 것이 정상이고, 머리 위가 화면 밖으로 나간 단위 수(cut_units)·출력 머리 위의 가장 작은 값(min_top_px)이 판정 기준
    let worst = Infinity, lost = 0, minTop = Infinity, cut = 0;
    for (let i = 0; i < corr.length; i++) { const hp = headroomPair(corr[i], z, heads[i], W, H); if (!hp) continue; const d = (hp.out - hp.orig) * H; worst = Math.min(worst, d); if (d < -HEADROOM_EPS) lost++; minTop = Math.min(minTop, hp.out * H); if (hp.out * H < -HEADROOM_EPS && hp.orig > 0) cut++; }
    Object.assign(hstat, { rule: v4 ? 'head_inside' : 'keep_original', worst_margin_px: Number.isFinite(worst) ? Math.round(worst * 1000) / 1000 : null, lost_units: lost, min_top_px: Number.isFinite(minTop) ? Math.round(minTop * 1000) / 1000 : null, cut_units: cut });
    limitedRanges = best.ranges;
  }
  const jitter = corr.reduce((s, c) => s + c[0] ** 2 + c[1] ** 2, 0) / Math.max(1, corr.length);
  const toFrames = (rs) => rs.map(([a, b]) => [unitFrame(a), unitFrame(b)]);
  return {
    algorithm: v4 ? STAB_ALGORITHM_V4 : p.algorithm === STAB_ALGORITHM_V3 ? STAB_ALGORITHM_V3 : STAB_ALGORITHM_V2, corr, zoom: z, crop_pct: Math.round((1 - 1 / z) * 1000) / 10, units: analysis.units, mean_correction_px: Math.round(Math.sqrt(jitter) * 10) / 10, segments: segs.length,
    excluded: { manual: toFrames(manual), auto: auto.map(([a, b, kind]) => [unitFrame(a), unitFrame(b), kind]), long_fail: toFrames(longFails), bridged_fail: toFrames(bridged) },
    headroom: { ...hstat, limited_ranges: toFrames(limitedRanges).slice(0, 200) },
    heads,
  };
}
// 정해진 확대 zc에서 헤드룸 적용: ① 지킬 세로 상한까지 크롭 창을 부드럽게 내린다(최솟값 1초 + 평균 0.5초 — 필요한 만큼은 반드시)
// ② 가장자리 밖이면 세로를 가장자리까지 되돌린다 ③ 그래도 위반이면 가로·회전·크기 보정을 줄이며 세로는 헤드룸 상한·가장자리 안으로 다시 맞춘다.
// ④ 보정이 0이어도 지킬 수 없으면 위반(확대 자체가 너무 큼)
export function applyHeadroom(corr, zc, heads, { W, H, rate, fits, shrink, corners, fixedRuns = null, edge = 0.5, tol = 0.002 * H, v3fix = false, inside = false }) {
  let limited = 0, reduced = 0, violations = 0;
  const fixedReport = fixedRuns ? [] : null;
  const ranges = [];
  // 위쪽이 막히는 단위(크롭 창을 위 가장자리에 붙여야 하는 곳)에서는 회전·크기 보정이 위 가장자리 경계를 프레임마다 바꿔
  // 세로 흔들림을 새로 만든다(실측: 확인 불가 구간이 많은 실제 클립에서 세로 빠른 떨림 5.5 → 9.2px). 그런 곳은 회전·크기 보정을
  // 0.5초에 걸쳐 부드럽게 줄인다(우선순위: 헤드룸 > 세로 > 기울기)
  const r0 = Math.max(1, Math.round(0.5 * rate));
  const topFree = Float64Array.from(corr, (c, i) => {
    const h = heads[i];
    if (!h || h.top == null) return 1;
    // 창을 위 가장자리에 붙인 위치(lo)에서 헤드룸이 허락하는 가장 아래 위치(u)까지의 여유. v2는 maxDyFor를 lo에서 시작해 lo가 헤드룸을 지키면
    // 그대로 lo를 돌려받아 여유가 늘 0이었다 — 머리 정보가 있으면 회전·크기 보정이 항상 꺼졌다(D-081에서 찾음, v2는 재현용으로 그대로).
    // v3는 아래 가장자리(hi)에서 시작해 실제 상한을 찾는다
    const [lo, hi] = yRange(c, zc, corners, H, edge), u = maxDyFor([c[0], v3fix ? hi : lo, c[2], c[3]], zc, h, W, H, tol, inside);
    return Math.max(0, Math.min(1, (u - lo) / (0.004 * H))); // 세로로 움직일 여유가 프레임 높이 0.4% 아래면 0
  });
  const keepRot = envelopeMin(topFree, r0);
  for (let i = 0; i < corr.length; i++) if (keepRot[i] < 1) corr[i] = [corr[i][0], corr[i][1], corr[i][2] * keepRot[i], corr[i][3] * keepRot[i]];
  let need = Float64Array.from(corr, (c, i) => Math.min(0, maxDyFor(c, zc, heads[i], W, H, tol, inside) - c[1]));
  let oy = envelopeMin(need, Math.max(1, Math.round(0.5 * rate)));
  // v3(D-080): 세로 제외 구간 — 구간 안 오프셋은 상수 c(구간과 앞뒤 0.5초 안 필요량의 최솟값 — 모든 프레임에서 헤드룸 충족),
  //   구간 밖 0.5초에 걸쳐 원래 오프셋으로 이어 붙인다(오프셋은 계속 '필요량 이하' → 헤드룸 유지, 경계 튐 없음).
  //   상수 오프셋으로 가장자리 안에 들지 않으면(가로·크기 보정 때문에 세로 범위가 프레임마다 다름) 그 구간의 다른 성분 보정도
  //   0.5초에 걸쳐 0으로(그 구간 흔들림 보정 포기 — 원본 쪽으로 후퇴) 하고 다시 정한다. 그러면 세로 범위가 상수라 위 가장자리에 맞춘
  //   크롭 창(확대된 원본 위 여백 ≥ 원본 위 여백)은 항상 헤드룸을 지킨다
  if (fixedRuns?.length) {
    const R = Math.max(1, Math.round(0.5 * rate)), sm = (t) => t * t * (3 - 2 * t);
    const solve = () => {
      const res = Float64Array.from(oy), out = [];
      for (const [a, b, s0, s1] of fixedRuns) {
        const lo = Math.max(s0, a - R), hi = Math.min(s1, b + R);
        let c = 0;
        for (let i = lo; i <= hi; i++) c = Math.min(c, oy[i]);
        for (let i = a; i <= b; i++) c = Math.min(c, need[i]);
        // 상수 세로 위치가 모든 프레임에서 가장자리 안이어야(세로 범위의 교집합)
        let yl = -Infinity, yh = Infinity;
        for (let i = a; i <= b; i++) { const [l, h] = yRange([corr[i][0], 0, corr[i][2], corr[i][3]], zc, corners, H, edge); yl = Math.max(yl, l - corr[i][1]); yh = Math.min(yh, h - corr[i][1]); }
        c = Math.max(c, yl);
        // 가장자리 때문에 더 올리지 못했으면(c = yl) 그 위치에서 모든 프레임이 헤드룸을 지키는지 다시 확인
        let ok = yl <= yh;
        for (let i = a; ok && i <= b; i++) if (headroomDeficit([corr[i][0], corr[i][1] + c, corr[i][2], corr[i][3]], zc, heads[i], W, H, tol, inside) > 0) ok = false;
        out.push({ a, b, c, ok });
        for (let i = a; i <= b; i++) res[i] = c;
        for (let i = lo; i < a; i++) { const t = sm((a - i) / R); res[i] = Math.min(res[i], c + (oy[i] - c) * t); }
        for (let i = b + 1; i <= hi; i++) { const t = sm((i - b) / R); res[i] = Math.min(res[i], c + (oy[i] - c) * t); }
      }
      return { res, out };
    };
    let r = solve();
    const bad = r.out.filter((x) => !x.ok);
    if (bad.length) {
      for (const { a, b } of bad) {
        const [, , s0, s1] = fixedRuns.find((x) => x[0] === a);
        for (let i = Math.max(s0, a - R); i <= Math.min(s1, b + R); i++) {
          const t = i < a ? sm((a - i) / R) : i > b ? sm((i - b) / R) : 0;
          corr[i] = [corr[i][0] * t, corr[i][1], corr[i][2] * t, corr[i][3] * t];
        }
      }
      need = Float64Array.from(corr, (c, i) => Math.min(0, maxDyFor(c, zc, heads[i], W, H, tol, inside) - c[1]));
      oy = envelopeMin(need, R);
      r = solve();
    }
    oy = r.res;
    fixedReport.push(...r.out.map((x) => ({ range: [x.a, x.b], offset_px: Math.round(x.c * 10) / 10, gave_up_other_axes: bad.some((y) => y.a === x.a) })));
  }
  const fixedAt = fixedRuns?.length ? new Uint8Array(corr.length) : null;
  if (fixedAt) for (const [a, b] of fixedRuns) for (let i = a; i <= b; i++) fixedAt[i] = 1;
  // 세로를 가장자리 안 범위로(네 모서리에서 바로 구한 범위 — 가로·회전·크기는 그대로)
  const fitY = (c) => { const [lo, hi] = yRange(c, zc, corners, H, edge); return lo <= hi ? [c[0], Math.max(lo, Math.min(hi, c[1])), c[2], c[3]] : c; };
  for (let i = 0; i < corr.length; i++) {
    if (oy[i] < -1e-9) {
      let c = fitY([corr[i][0], corr[i][1] + oy[i], corr[i][2], corr[i][3]]);
      if (!fits(c, zc)) c = shrink(c, zc, false);
      corr[i] = c;
      limited++;
      const l = ranges.at(-1);
      if (l && l[1] === i - 1) l[1] = i; else ranges.push([i, i]);
    }
    const h = heads[i];
    if (headroomDeficit(corr[i], zc, h, W, H, tol, inside) <= 0) continue;
    if (fixedAt?.[i]) { violations++; continue; } // 상수 위치로도 못 지킴(확대 자체가 너무 큼) — 세로를 프레임마다 바꾸지 않고 위반으로 보고
    // ③ 가로·회전·크기를 m배로 줄이고 세로는 헤드룸 상한(그리고 가장자리 안)으로 — 되는 가장 큰 m
    const at = (m) => { const c0 = [corr[i][0] * m, corr[i][1], corr[i][2] * m, corr[i][3] * m]; const dy = Math.min(c0[1], maxDyFor(c0, zc, h, W, H, tol, inside)); return fitY([c0[0], dy, c0[2], c0[3]]); };
    const okAt = (m) => { const c = at(m); return fits(c, zc) && headroomDeficit(c, zc, h, W, H, tol, inside) <= 0; };
    reduced++;
    if (!okAt(0)) { violations++; corr[i] = at(0); continue; }
    let lo = 0, hi = 1;
    for (let it = 0; it < 30; it++) { const mid = (lo + hi) / 2; if (okAt(mid)) lo = mid; else hi = mid; }
    corr[i] = at(lo);
  }
  return { corr, limited, reduced, violations, ranges, fixed: fixedReport };
}
// 헤드룸을 지키는 가장 큰 dy(이분 탐색). 머리 정보가 없으면 제한 없음
function maxDyFor(c, z, h, W, H, tol, inside = false) {
  if (!h || h.top == null) return Infinity;
  let hi = c[1];
  if (headroomDeficit(c, z, h, W, H, tol, inside) <= 0) return hi;
  let lo = c[1] - 2 * H;
  for (let it = 0; it < 40; it++) { const mid = (lo + hi) / 2; if (headroomDeficit([c[0], mid, c[2], c[3]], z, h, W, H, tol, inside) <= 0) lo = mid; else hi = mid; }
  return lo;
}
// 가로·회전·크기를 그대로 둘 때 네 모서리가 원본 안에 드는 dy 범위 [lo, hi] (fits의 세로 조건과 같은 식, edge = 안쪽 여유)
function yRange(c, z, corners, H, edge) {
  const s = Math.exp(c[3]) / z, cr = Math.cos(c[2]) * s, sr = Math.sin(c[2]) * s, m = H / 2 - edge;
  let lo = -Infinity, hi = Infinity;
  for (const [x, y] of corners) { const v = sr * x + cr * y; lo = Math.max(lo, -m - v); hi = Math.min(hi, m - v); }
  return [lo + 1e-7, hi - 1e-7];
}
function highPassAbs(x, r) {
  let s = 0;
  for (let i = 0; i < x.length; i++) { let m = 0, k = 0; for (let j = Math.max(0, i - r); j <= Math.min(x.length - 1, i + r); j++) { m += x[j]; k++; } s += Math.abs(x[i] - m / k); }
  return s;
}
// 부드러운 아래 감싸기: 반경 2r 최솟값 → 반경 r 평균. 결과 ≤ 입력(필요한 만큼은 반드시), 갑자기 바뀌지 않음
function envelopeMin(x, r) {
  const n = x.length, m = new Float64Array(n), o = new Float64Array(n);
  for (let i = 0; i < n; i++) { let v = Infinity; for (let j = Math.max(0, i - 2 * r); j <= Math.min(n - 1, i + 2 * r); j++) if (x[j] < v) v = x[j]; m[i] = v; }
  for (let i = 0; i < n; i++) { let s = 0, k = 0; for (let j = Math.max(0, i - r); j <= Math.min(n - 1, i + r); j++) { s += m[j]; k++; } o[i] = s / k; }
  return o;
}
