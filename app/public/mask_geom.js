// 타원 마스크 회전 계산(화면 전용). 엔진(engine/exposure.mjs rasterizeMask)과 같은 규칙:
// 회전은 픽셀 공간에서 한다(가로·세로 비율이 다른 프레임에서도 모양이 그대로). angle은 도, 화면 아래가 +y라 + 값이 시계 방향.
// 좌표는 프레임 기준 정규화(0~1), rx는 폭 기준, ry는 높이 기준.
window.MaskGeom = (() => {
  const rad = (a) => ((a || 0) * Math.PI) / 180;
  // 정규화 점이 타원 안인지
  function inside(s, [x, y], W, H) {
    const th = rad(s.angle), c = Math.cos(th), sn = Math.sin(th);
    const dx = (x - s.cx) * W, dy = (y - s.cy) * H;
    const u = (dx * c + dy * sn) / (s.rx * W), v = (-dx * sn + dy * c) / (s.ry * H);
    return u * u + v * v <= 1;
  }
  // 회전 손잡이: 타원의 위쪽 축(회전 0°일 때 위) 끝에서 gap 픽셀 더 바깥
  function handle(s, W, H, gap) {
    const th = rad(s.angle), r = s.ry * H + gap;
    return [s.cx + (r * Math.sin(th)) / W, s.cy - (r * Math.cos(th)) / H];
  }
  // 손잡이를 점 쪽으로 끌었을 때의 각도(도): 위쪽 축이 중심 → 점 방향을 향한다
  function angleTo(s, [x, y], W, H) {
    return (Math.atan2((x - s.cx) * W, -(y - s.cy) * H) * 180) / Math.PI;
  }
  // 이전 각도에 가장 가까운 같은 방향(±360) — 키프레임 보간이 먼 쪽으로 한 바퀴 돌지 않게
  const unwrap = (prev, a) => a + 360 * Math.round(((prev || 0) - a) / 360);
  // 표시용 −180 < a ≤ 180, 0.1° 단위(나머지 연산의 부동소수점 끝자리를 보이지 않게)
  const normalize = (a) => { const r = Math.round((((((a || 0) % 360) + 540) % 360) - 180) * 10) / 10; return r === -180 ? 180 : r; };
  // SVG: 픽셀 단위 타원(중심 0,0)을 정규화 viewBox(0~1)에 회전해 그리는 transform
  const transform = (s, W, H) => `translate(${s.cx} ${s.cy}) scale(${1 / W} ${1 / H}) rotate(${s.angle || 0})`;
  return { inside, handle, angleTo, unwrap, normalize, transform };
})();
