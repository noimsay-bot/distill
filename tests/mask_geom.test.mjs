// 화면의 타원 마스크 회전 계산(app/public/mask_geom.js)이 엔진 마스크(engine/exposure.mjs rasterizeMask)와 같은 모양인지:
// 플레이어에 그린 회전 타원 = 렌더에 쓰이는 영역. 회전은 픽셀 공간(16:9 프레임에서 정규화 좌표로 돌리면 모양이 찌그러진다).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { rasterizeMask } from '../engine/exposure.mjs';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../app/public/mask_geom.js', import.meta.url), 'utf8'), ctx);
const G = ctx.window.MaskGeom;

test('MASK-rot 화면 안쪽 판정 = 엔진 마스크(16:9, 여러 각도, 픽셀 중심)', () => {
  const W = 320, H = 180;
  for (const angle of [0, 30, -45, 90, 135, 400]) {
    const s = { cx: 0.45, cy: 0.55, rx: 0.2, ry: 0.3, angle };
    const m = rasterizeMask('ellipse', s, W, H, { feather: 0 });
    let diff = 0, inside = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = x - m.x0, j = y - m.y0;
        const engine = i >= 0 && j >= 0 && i < m.w && j < m.h ? m.a[j * m.w + i] > 0.5 : false;
        const ui = G.inside(s, [(x + 0.5) / W, (y + 0.5) / H], W, H);
        if (engine !== ui) diff++;
        if (engine) inside++;
      }
    }
    assert.ok(inside > 1000, `각도 ${angle}: 마스크가 너무 작음 ${inside}`);
    assert.equal(diff, 0, `각도 ${angle}: 화면과 엔진이 ${diff}픽셀 다름`);
  }
  // 정규화 좌표에서 돌린 모양과는 다르다(픽셀 공간 회전을 확인 — 16:9에서 차이가 커야 한다)
  const s = { cx: 0.5, cy: 0.5, rx: 0.1, ry: 0.35, angle: 45 };
  const c = Math.SQRT1_2;
  let naiveDiff = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const px = (x + 0.5) / W - 0.5, py = (y + 0.5) / H - 0.5;
    const naive = ((px * c + py * c) / 0.1) ** 2 + ((-px * c + py * c) / 0.35) ** 2 <= 1;
    if (naive !== G.inside(s, [(x + 0.5) / W, (y + 0.5) / H], W, H)) naiveDiff++;
  }
  assert.ok(naiveDiff > 500, `정규화 좌표 회전과 차이가 작음 ${naiveDiff}`);
});

test('MASK-rot SVG transform으로 그린 타원 경계 = 엔진 경계, + 각도는 시계 방향', () => {
  const W = 1920, H = 1080, s = { cx: 0.4, cy: 0.6, rx: 0.15, ry: 0.25, angle: 30 };
  // transform="translate(cx cy) scale(1/W 1/H) rotate(a)"를 점 (px, py)에 적용
  const t = G.transform(s, W, H);
  const [tx, ty, sx, sy, a] = t.match(/-?\d[\d.]*(?:e-?\d+)?/g).map(Number);
  const apply = ([px, py]) => { const th = (a * Math.PI) / 180; return [tx + sx * (px * Math.cos(th) - py * Math.sin(th)), ty + sy * (px * Math.sin(th) + py * Math.cos(th))]; };
  for (let k = 0; k < 24; k++) {
    const phi = (k / 24) * 2 * Math.PI, R = [s.rx * W, s.ry * H];
    const onEdge = (f) => apply([R[0] * f * Math.cos(phi), R[1] * f * Math.sin(phi)]);
    assert.equal(G.inside(s, onEdge(0.99), W, H), true, `경계 안쪽 ${k}`);
    assert.equal(G.inside(s, onEdge(1.01), W, H), false, `경계 바깥 ${k}`);
  }
  // 긴 축(ry, 0°일 때 세로)이 30° 시계 방향: 위쪽 끝이 중심보다 오른쪽
  const top = apply([0, -s.ry * H]);
  assert.ok(top[0] > s.cx && top[1] < s.cy);
});

test('MASK-rot 회전 손잡이 ↔ 각도, 이어지는 각도(unwrap), 표시용 각도', () => {
  const W = 1920, H = 1080;
  for (const angle of [0, 20, -70, 150, -179, 270]) {
    const s = { cx: 0.5, cy: 0.5, rx: 0.1, ry: 0.2, angle };
    const h = G.handle(s, W, H, 30);
    assert.ok(Math.abs(G.normalize(G.angleTo(s, h, W, H) - angle)) < 1e-9, `각도 ${angle}`);
    assert.ok(!G.inside(s, h, W, H), '손잡이가 타원 안');
  }
  assert.equal(G.unwrap(170, -170), 190);
  assert.equal(G.unwrap(-170, 170), -190);
  assert.equal(G.unwrap(720, 10), 730);
  assert.equal(G.unwrap(0, 30), 30);
  assert.deepEqual([190, -190, 540, -180, 0, 180].map(G.normalize), [-170, 170, 180, 180, 0, 180]);
});
