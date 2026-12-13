// D-158: 다크·화이트 색. 두 쪽의 변수가 같고, 쓰는 변수는 모두 있고, 글자가 바탕에서 읽히는지
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'public');
const read = (f) => fs.readFileSync(path.join(PUB, f), 'utf8');
const css = read('fc-theme.css'), html = read('index.html');
const block = (start) => {
  const a = css.indexOf(start);
  assert.ok(a >= 0, `${start} 없음`);
  return Object.fromEntries([...css.slice(a, css.indexOf('}', a)).matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
};
const dark = block(':root {'), light = block(':root[data-theme="light"] {');
const SHARED = ['radius-sm', 'font', 'mono']; // 색이 아닌 것
const scripts = [...html.matchAll(/<script src="\/static\/([\w.]+)"/g)].map((m) => m[1]);

test('THEME-1 다크와 화이트의 색 이름이 같다', () => {
  assert.deepEqual(Object.keys(dark).filter((k) => !SHARED.includes(k)).sort(), Object.keys(light).sort());
});

test('THEME-2 화면·스크립트가 쓰는 변수는 모두 있고, 캔버스에 색을 직접 적지 않는다', () => {
  assert.ok(scripts[0] === 'theme.js' && html.indexOf('theme.js') < html.indexOf('</head>'), '첫 화면부터 고른 색이 나오려면 <head>에서 먼저');
  const local = new Set([...(css + html).matchAll(/[{;]\s*--([\w-]+):/g)].map((m) => m[1])); // --ar 같은 자리 변수 포함
  for (const f of ['fc-theme.css', 'index.html', ...scripts]) {
    const s = read(f);
    for (const m of s.matchAll(/(?:var\(|uiColor\(')--([\w-]+)/g)) assert.ok(m[1] in dark || local.has(m[1]), `${f}: --${m[1]} 없음`);
    if (f.endsWith('.js') && f !== 'theme.js') {
      const bad = [...s.matchAll(/'#[0-9a-fA-F]{3,8}'|rgba?\(\d[^)]*\)/g)].map((m) => m[0]).filter((c) => c !== "'#000'"); // 검정은 영상 바탕
      assert.deepEqual(bad, [], `${f}에 직접 적은 색`);
    }
  }
});

const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const lum = (h) => { const [r, g, b] = rgb(h).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
test('THEME-3 글자와 바탕의 대비 4.5 이상(WCAG AA)', () => {
  const pairs = [['text', 'panel-bg'], ['text-dim', 'panel-bg'], ['text-faint', 'panel-bg'], ['text-faint', 'control-well'], ['text-faint', 'header-bg'], ['text-dim', 'control-surface'], ['hot-text', 'panel-bg'], ['hot-text', 'pill-active'],
    ['pri-ink', 'pri'], ['pri-ink', 'pri-hover'], ['timecode', 'panel-bg'], ['err-text', 'panel-bg'], ['ok-text', 'panel-bg'], ['warn-text', 'panel-bg'], ['cut-text', 'panel-bg'], ['up-text', 'panel-bg'], ['short', 'panel-bg'], ['toast-text', 'toast-bg'], ['warn-text', 'toast-bg'],
    ['tl-ruler-text', 'tl-ruler'], ['tl-text', 'tl-video'], ['tl-text', 'tl-sync'], ['tl-text', 'tl-restored'], ['tl-text', 'tl-missing'], ['tl-text', 'tl-audio'], ['track-ink', 'track-target']];
  for (const [name, t] of [['다크', dark], ['화이트', light]]) {
    const low = pairs.map(([a, b]) => [a, b, contrast(t[a], t[b])]).filter((x) => x[2] < 4.5).map(([a, b, c]) => `${a}/${b} ${c.toFixed(2)}`);
    assert.deepEqual(low, [], name);
  }
});

test('THEME-4 전환: 창이 기억한 값 → 저장값 → 다크, 바꾸면 알리고 창에 전한다', () => {
  const run = ({ saved = null, host } = {}) => {
    const store = new Map(saved ? [['nrs.theme', saved]] : []), events = [], posted = [], on = {};
    const btn = { setAttribute() {}, blur() {} }, root = { dataset: {} };
    const window = { nrsHostTheme: host, chrome: { webview: { postMessage: (m) => posted.push(m) } }, dispatchEvent: (e) => events.push(e.type) };
    const document = { documentElement: root, querySelector: () => null, getElementById: () => btn, addEventListener: (k, f) => { on[k] = f; } };
    const api = new Function('window', 'document', 'localStorage', 'getComputedStyle', 'Event', `${read('theme.js')}; return UiTheme;`)(window, document,
      { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, () => ({ getPropertyValue: (n) => ` ${root.dataset.theme}${n} ` }), class { constructor(t) { this.type = t; } });
    on.DOMContentLoaded();
    return { api, btn, root, store, events, posted };
  };
  assert.equal(run().api.current(), 'dark');
  assert.equal(run({ host: 'light' }).api.current(), 'light');
  assert.equal(run({ saved: 'dark', host: 'light' }).api.current(), 'light', '포트가 바뀌었을 때 남은 예전 값이 창의 값을 이김');
  assert.equal(run({ saved: 'light' }).api.current(), 'light');
  assert.equal(run({ saved: 'zz' }).api.current(), 'dark');
  const r = run();
  assert.equal(r.api.color('--text'), 'dark--text');
  assert.match(r.btn.textContent, /화이트/);
  r.btn.onclick();
  assert.equal(r.root.dataset.theme, 'light');
  assert.equal(r.store.get('nrs.theme'), 'light');
  assert.deepEqual(r.events, ['themechange']);
  assert.equal(r.posted.at(-1), 'theme:light');
  assert.equal(r.api.color('--text'), 'light--text', '바꾼 뒤에도 예전 색을 씀');
  assert.match(r.btn.textContent, /다크/);
});
