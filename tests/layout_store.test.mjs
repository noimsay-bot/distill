// 작업공간 배치 저장(app/public/layout_store.js): 버전·범위 검사, 잘못된 값은 그 항목만 기본값, 프로젝트 데이터와 분리(키 하나).
// 화면 골격(index.html): 화면 스크립트가 찾는 모든 고정 ID가 실제로 있는지 — 배치를 바꾸며 기존 기능 연결이 끊기지 않게.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../app/public/layout_store.js', import.meta.url), 'utf8'), ctx);
const LS = ctx.window.LayoutStore;
const plain = (x) => JSON.parse(JSON.stringify(x));
const memStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };

test('LAYOUT-1 기본 배치 = FilmCraft 관찰 비율(위 57%, 위쪽 35.7:35.7:28.3)', () => {
  const d = LS.defaults();
  assert.equal(d.version, LS.VERSION);
  assert.equal(d.splits.edit.top, 0.57);
  assert.equal(d.splits.edit.tl, 0.357);
  assert.equal(d.splits.edit.tc, 0.357);
  assert.ok(Math.abs(1 - d.splits.edit.tl - d.splits.edit.tc - 0.286) < 1e-9);
  assert.equal(d.splits.restore, undefined, '편집·복구는 같은 분할값(edit)을 함께 쓴다');
  assert.equal(d.splits.export.l, 0.19);
  assert.equal(d.splits.export.c, 0.41);
  assert.deepEqual(plain(d.tabs), { src: 'src', side: 'fx', fx: 'audio', prop: 'info', xtarget: 'timeline' });
});

test('LAYOUT-2 저장값 되읽기 · 범위 밖·잘못된 탭은 그 항목만 기본값', () => {
  const raw = LS.defaults();
  raw.splits.edit.top = 0.62;
  raw.splits.edit.bin = 5; // 범위 밖
  raw.splits.import.tl = 0.4;
  raw.tabs.fx = 'wb';
  raw.tabs.prop = 'generate'; // 없는 탭
  raw.tabs.src = 'fx'; // 예전 배치(효과 컨트롤이 원본 자리 탭) — 원본은 늘 보이도록 기본값으로
  raw.tabs.side = 'info';
  raw.folds = { 'audio:EQ': true, 'x': false, 'y': 'yes' };
  raw.fxDesc = true;
  const { layout, issues } = LS.validate(plain(raw));
  assert.equal(layout.splits.edit.top, 0.62);
  assert.equal(layout.splits.edit.bin, LS.SPLITS.edit.bin[2]);
  assert.equal(layout.splits.import.tl, 0.4);
  assert.equal(layout.tabs.fx, 'wb');
  assert.equal(layout.tabs.prop, 'info');
  assert.equal(layout.tabs.src, 'src');
  assert.equal(layout.tabs.side, 'info');
  assert.deepEqual(plain(layout.folds), { 'audio:EQ': true });
  assert.equal(layout.fxDesc, true);
  assert.ok(issues.some((s) => s.includes('edit.bin')));
  assert.ok(issues.some((s) => s.includes('prop')));
});

test('LAYOUT-3 버전 다름·깨진 JSON·객체 아님 → 전부 기본값', () => {
  assert.deepEqual(plain(LS.validate({ version: 999, splits: { edit: { top: 0.7 } } }).layout), plain(LS.defaults()));
  assert.deepEqual(plain(LS.validate('문자열').layout), plain(LS.defaults()));
  const st = memStorage();
  st.setItem(LS.KEY, '{깨짐');
  const r = LS.load(st);
  assert.deepEqual(plain(r.layout), plain(LS.defaults()));
  assert.ok(r.issues.length);
  assert.deepEqual(plain(LS.load(memStorage()).layout), plain(LS.defaults()));
});

test('LAYOUT-4 오른쪽 칸 최소: tl + tc > 0.85면 두 값 모두 기본값', () => {
  const raw = LS.defaults();
  raw.splits.edit.tl = 0.55; raw.splits.edit.tc = 0.6; // 각각은 범위 안, 합이 1.15
  const { layout, issues } = LS.validate(plain(raw));
  assert.equal(layout.splits.edit.tl, 0.357);
  assert.equal(layout.splits.edit.tc, 0.357);
  assert.ok(issues.some((s) => s.includes('tl+tc')));
});

test('LAYOUT-5 저장은 검사한 값만, 한 키에만(프로젝트·작업 목록 키와 섞이지 않음)', () => {
  const st = memStorage();
  const L = LS.defaults();
  L.splits.import.bin = 0.66;
  L.splits.edit.top = 3; // 저장 전에 걸러짐
  assert.equal(LS.save(st, L), true);
  assert.deepEqual([...st.m.keys()], [LS.KEY]);
  const back = LS.load(st).layout;
  assert.equal(back.splits.import.bin, 0.66);
  assert.equal(back.splits.edit.top, 0.57);
  assert.equal(LS.clampSplit('edit', 'top', 0.99), 0.8);
  assert.equal(LS.clampSplit('edit', 'nope', 0.5), null);
  assert.equal(LS.clampSplit('export', 'l', 0.01), 0.12);
});

test('LAYOUT-6 접힌 묶음 수 상한(저장값이 커져도 200개까지만)', () => {
  const raw = LS.defaults();
  raw.folds = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, true]));
  const { layout, issues } = LS.validate(plain(raw));
  assert.equal(Object.keys(layout.folds).length, 200);
  assert.ok(issues.some((s) => s.includes('접힌')));
});

test('LAYOUT-7 화면 스크립트가 찾는 고정 ID가 index.html에 모두 있고 중복이 없다', () => {
  const html = fs.readFileSync(new URL('../app/public/index.html', import.meta.url), 'utf8');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const set = new Set(ids);
  assert.equal(set.size, ids.length, `중복 ID: ${ids.filter((x, i) => ids.indexOf(x) !== i).join(', ')}`);
  // 실행 중에 만드는 요소(템플릿 문자열로 만드는 ID)는 제외
  const dynamic = /^(openOut|wbb_|wbp_|xPath[TR]|key_|[a-z]r_|[a-z]n_|sep[A-Z]|wb[A-Z]?[a-z]*_)/;
  const missing = [];
  const files = ['restore.js', 'seq.js', 'bin.js', 'layout.js', 'meter.js'].map((f) => [f, fs.readFileSync(new URL(`../app/public/${f}`, import.meta.url), 'utf8')]);
  const made = new Set(files.flatMap(([, src]) => [...src.matchAll(/id="([A-Za-z0-9_]+)"/g)].map((m) => m[1]))); // 스크립트가 HTML 문자열로 만드는 요소
  for (const [f, src] of files) {
    for (const m of src.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)) if (!set.has(m[1]) && !made.has(m[1]) && !dynamic.test(m[1])) missing.push(`${f}: ${m[1]}`);
  }
  assert.deepEqual([...new Set(missing)], []);
  // 한 화면(D-126): 파일 서랍 · 가운데 모니터 · 오른쪽 카드 · 아래 타임라인, 내보내기는 창(D-169).
  // 작업 흐름은 편집 · 복구 둘(가져오기 모드 없음), 복구 카드는 음성 복구 · 흔들림 보정 둘뿐
  for (const id of ['modeSeg', 'drawerBtn', 'gMon', 'gSide', 'exqDlg', 'exqListDlg', 'exqListOpen', 'exportOpen', 'pSource', 'pMonitor', 'pTools', 'pMeter', 'pFx', 'pPalette', 'pBin', 'legacyFx', 'goRender', 'selRestore']) assert.ok(set.has(id), id);
  assert.match(html, /data-m="edit"[\s\S]*data-m="restore"/);
  assert.doesNotMatch(html, /data-m="import"/);
  const fxTabs = [...html.matchAll(/<button[^>]*data-t="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(fxTabs, ['audio', 'stab']);
  for (const gone of ['maskSvg', 'eEnabled', 'dEnabled', 'wEnabled', 'histo', 'shotcutBtn', 'analyzeBtn', 'arrangeBtn']) assert.ok(!set.has(gone), `지운 요소가 남음: ${gone}`);
});

test('LAYOUT-6 패널 크기(D-163): 되읽기, 범위 밖은 기본값, 끌기 한계, 화면의 손잡이와 이름이 같다', () => {
  const raw = plain(LS.defaults());
  assert.equal(raw.sizes.side, 340);
  Object.assign(raw.sizes, { side: 500, bot: 99, tree: '40', xl: 38, xc: 60 }); // xl·xc = 없어진 내보내기 화면의 칸(D-169) → 읽지 않음
  const { layout, issues } = LS.validate(raw);
  assert.deepEqual([layout.sizes.side, layout.sizes.bot, layout.sizes.tree], [500, 36, 38]);
  assert.deepEqual([layout.sizes.xl, layout.sizes.xc], [undefined, undefined], '예전 저장값의 xl·xc는 버린다');
  assert.equal(issues.length, 2);
  const old = plain(LS.defaults()); // 예전 저장값(sizes 없음)
  delete old.sizes;
  assert.deepEqual(plain(LS.validate(old)), { layout: plain(LS.defaults()), issues: [] });
  assert.equal(LS.clampSize('bot', 5), 18);
  assert.equal(LS.clampSize('drawer', 5000), 900);
  assert.equal(LS.clampSize('xl', 20), null);
  assert.equal(LS.clampSize('nope', 1), null);
  assert.equal(LS.clampSize('bot', NaN), null);
  const html = fs.readFileSync(new URL('../app/public/index.html', import.meta.url), 'utf8');
  const handles = [...html.matchAll(/class="split [^"]*" data-k="(\w+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(handles, Object.keys(LS.SIZES).sort());
});
