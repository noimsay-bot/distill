// 표시 시간 축만 바꾼다. 원본 프레임/컷/I/O는 변경하지 않는다.
window.TimelineView = (() => {
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const span = (total, zoom) => Math.max(0, total) / clamp(zoom || 1, 1, 200);
  function normalize(view, total) {
    view.zoom = clamp(view.zoom || 1, 1, 200);
    view.scroll = clamp(view.scroll || 0, 0, Math.max(0, total - span(total, view.zoom)));
    return view;
  }
  const toTime = (x, width, view, total) => view.scroll + x / Math.max(1, width) * span(total, view.zoom);
  const toX = (t, width, view, total) => (t - view.scroll) / Math.max(1e-9, span(total, view.zoom)) * width;
  function zoomAt(view, total, zoom, fraction = 0.5) {
    const anchor = toTime(fraction, 1, view, total);
    view.zoom = clamp(zoom, 1, 200);
    view.scroll = anchor - fraction * span(total, view.zoom);
    return normalize(view, total);
  }
  function sync(prefix, view, total) {
    normalize(view, total);
    const $ = (suffix) => document.getElementById(prefix + suffix);
    $('Zoom').value = Math.log(view.zoom) / Math.log(200) * 100;
    $('ZoomLabel').textContent = `${Math.round(view.zoom * 100)}%`;
    $('Pan').disabled = view.zoom === 1;
    $('Pan').value = total > span(total, view.zoom) ? view.scroll / (total - span(total, view.zoom)) * 1000 : 0;
  }
  function bind(prefix, view, total, changed, anchor = () => 0.5) {
    const $ = (suffix) => document.getElementById(prefix + suffix);
    const set = (zoom) => { zoomAt(view, total(), zoom, anchor()); changed(); };
    $('ZoomIn').onclick = () => set(view.zoom * 1.5);
    $('ZoomOut').onclick = () => set(view.zoom / 1.5);
    $('Fit').onclick = () => { view.zoom = 1; view.scroll = 0; changed(); };
    $('Zoom').oninput = () => set(Math.pow(200, Number($('Zoom').value) / 100));
    $('Pan').oninput = () => { view.scroll = Number($('Pan').value) / 1000 * Math.max(0, total() - span(total(), view.zoom)); changed(); };
  }
  return { span, normalize, toTime, toX, zoomAt, sync, bind };
})();
