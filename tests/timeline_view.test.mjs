import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
const source = fs.readFileSync(new URL('../app/public/timeline_view.js', import.meta.url), 'utf8');
const elements = new Map();
const el = (id) => { if (!elements.has(id)) elements.set(id, {}); return elements.get(id); };
const context = { window: {}, document: { getElementById: el } };
vm.runInNewContext(source, context);
const V = context.window.TimelineView;

test('시간 축: 마우스 위치를 고정해 확대, 이동 뒤 좌표·시간 왕복, 양끝 제한, 전체 보기', () => {
  const view = { zoom: 1, scroll: 0 }, total = 120;
  V.zoomAt(view, total, 8, 0.75);
  assert.equal(V.toTime(750, 1000, view, total), 90);
  assert.equal(V.toX(90, 1000, view, total), 750);
  assert.equal(V.span(total, view.zoom), 15);
  view.scroll = 10000; V.normalize(view, total);
  assert.equal(view.scroll, 105);
  view.scroll = -20; V.normalize(view, total); assert.equal(view.scroll, 0);
  V.zoomAt(view, total, 0.5); assert.equal(view.zoom, 1); assert.equal(view.scroll, 0);
  V.zoomAt(view, total, 1000); assert.equal(view.zoom, 200);
  assert.ok(Number.isFinite(V.toX(0, 0, view, 0)));
});

test('편집·복구 공통 컨트롤: 버튼·배율 슬라이더·좌우 이동·전체 보기 실제 이벤트', () => {
  for (const prefix of ['tl', 'seq']) {
    const view = { zoom: 1, scroll: 0 }; let calls = 0;
    const draw = () => { calls++; V.sync(prefix, view, 100); };
    V.bind(prefix, view, () => 100, draw, () => 0.5);
    el(prefix + 'ZoomIn').onclick(); assert.equal(view.zoom, 1.5);
    el(prefix + 'Zoom').value = 75; el(prefix + 'Zoom').oninput();
    assert.ok(view.zoom > 50);
    el(prefix + 'Pan').value = 1000; el(prefix + 'Pan').oninput();
    assert.ok(Math.abs(view.scroll + V.span(100, view.zoom) - 100) < 1e-9);
    el(prefix + 'ZoomOut').onclick(); assert.ok(view.zoom < 60);
    el(prefix + 'Fit').onclick(); assert.equal(view.zoom, 1); assert.equal(view.scroll, 0);
    assert.equal(el(prefix + 'Pan').disabled, true); assert.ok(calls >= 5);
  }
});
