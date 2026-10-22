// 화이트밸런스 '기준 카드'(D-078) 상자 계산(화면 전용). 상자는 프레임 기준 정규화 [x, y, w, h](0~1) —
// 화면 표시 배율·레터박스와 무관(플레이어 위 SVG가 프레임과 같은 0~1 좌표). 엔진 측정(whitebalance_v3.mjs boxPixels)과 같은 픽셀 경계 규칙.
// 카드는 측정 위치만 정한다 — 그 자리의 실제 조명을 재는 것이 아니라 상자 아래 원본 픽셀(흰색·회색 물체)을 잰다.
window.CardGeom = (() => {
  const MIN = 0.01; // 최소 크기(정규화)
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  // 프레임 안으로(크기 유지, 넘치면 줄임)
  function clampBox([x, y, w, h]) {
    w = clamp(w, MIN, 1); h = clamp(h, MIN, 1);
    return [clamp(x, 0, 1 - w), clamp(y, 0, 1 - h), w, h];
  }
  // 처음 위치: 점을 가운데로, 프레임 짧은 변의 12% 정사각형(픽셀 기준)
  function initial([cx, cy], W, H) {
    const s = 0.12 * Math.min(W, H), w = s / W, h = s / H;
    return clampBox([cx - w / 2, cy - h / 2, w, h]);
  }
  const move = (b, dx, dy) => clampBox([b[0] + dx, b[1] + dy, b[2], b[3]]);
  // 모서리 손잡이(0 왼위·1 오위·2 오아래·3 왼아래)를 p로 — 반대 모서리는 그대로
  function resize(b, corner, [px, py]) {
    const x1 = b[0] + b[2], y1 = b[1] + b[3];
    const ax = corner === 1 || corner === 2 ? b[0] : x1, ay = corner >= 2 ? b[1] : y1; // 고정 모서리
    const span = (a, p) => { const w = Math.max(MIN, Math.abs(p - a)); return [p < a ? a - w : a, w]; }; // 고정 모서리에서 p 쪽으로, 최소 크기
    const [x0, w] = span(ax, clamp(px, 0, 1)), [y0, h] = span(ay, clamp(py, 0, 1));
    return clampBox([x0, y0, w, h]);
  }
  const corners = (b) => [[b[0], b[1]], [b[0] + b[2], b[1]], [b[0] + b[2], b[1] + b[3]], [b[0], b[1] + b[3]]];
  const inside = (b, [x, y]) => x >= b[0] && x <= b[0] + b[2] && y >= b[1] && y <= b[1] + b[3];
  // 엔진과 같은 픽셀 범위 [x0, x1) × [y0, y1)
  function pixels(b, W, H) {
    const x0 = clamp(Math.floor(b[0] * W), 0, W - 1), y0 = clamp(Math.floor(b[1] * H), 0, H - 1);
    return { x0, y0, x1: clamp(Math.ceil((b[0] + b[2]) * W), x0 + 1, W), y1: clamp(Math.ceil((b[1] + b[3]) * H), y0 + 1, H) };
  }
  return { clampBox, initial, move, resize, corners, inside, pixels, MIN };
})();
