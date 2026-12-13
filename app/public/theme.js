// 화면 색(D-158): 다크 / 화이트. 색 값은 fc-theme.css 한 곳에만 있고(:root = 다크, :root[data-theme="light"] = 화이트),
// canvas(타임라인·파형·미터)는 uiColor('--이름')으로 같은 변수를 읽는다. 바꾸면 'themechange'를 알려 다시 그린다.
// 첫 화면부터 고른 색으로 나오게 <head>에서 먼저 실행한다. 프로그램 창(DISTILL.exe)에는 제목줄 색을 맞추라고 알린다.
const UiTheme = (() => {
  const KEY = 'nrs.theme';
  const root = document.documentElement;
  const valid = (v) => (v === 'light' || v === 'dark' ? v : null);
  let cache = new Map();
  const stored = () => { try { return valid(localStorage.getItem(KEY)); } catch { return null; } };
  const current = () => (root.dataset.theme === 'light' ? 'light' : 'dark');
  const color = (name) => {
    let v = cache.get(name);
    if (v === undefined) { v = getComputedStyle(root).getPropertyValue(name).trim(); if (v) cache.set(name, v); }
    return v;
  };
  function apply(v) {
    root.dataset.theme = v;
    cache = new Map();
    const bar = document.querySelector('meta[name="theme-color"]');
    if (bar) bar.content = v === 'light' ? '#ffffff' : '#1a1412';
    const btn = document.getElementById('themeBtn');
    if (btn) {
      const to = v === 'light' ? '다크' : '화이트';
      btn.textContent = `${v === 'light' ? '☾' : '☀'} ${to}`;
      btn.title = `화면을 ${to} 모드로 바꿉니다(다음에 켤 때도 그대로)`;
      btn.setAttribute('aria-label', `${to} 모드로 바꾸기`);
    }
    try { window.chrome?.webview?.postMessage(`theme:${v}`); } catch { /* 브라우저로 연 경우 */ }
  }
  function set(v) {
    if (!valid(v)) return;
    try { localStorage.setItem(KEY, v); } catch { /* 저장이 막혀 있으면 이번에만 */ }
    if (v === current()) return;
    apply(v);
    window.dispatchEvent(new Event('themechange'));
  }
  // 프로그램 창이 기억한 값(localStorage는 포트마다 따로라 예전 값일 수 있다) → 저장한 값 → 다크
  apply(valid(window.nrsHostTheme) || stored() || 'dark');
  document.addEventListener('DOMContentLoaded', () => {
    apply(current());
    const btn = document.getElementById('themeBtn');
    if (btn) btn.onclick = () => { set(current() === 'light' ? 'dark' : 'light'); btn.blur(); }; // 포커스가 남으면 스페이스(재생)가 이 버튼을 누른다
  });
  return { set, current, color };
})();
const uiColor = UiTheme.color;
