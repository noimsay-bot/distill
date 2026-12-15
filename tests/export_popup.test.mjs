// 내보내기는 따로 된 화면이 아니라 창(D-169): 내보내기 단추·F11·Alt+3 → 내보내기 창(바로 내보내기 · 목록에 추가),
// 머리줄 편집·복구 옆 '내보내기 목록' → 목록 창(모두 내보내기). 화면 글과 코드 모양으로 확인한다(브라우저 확인은 TEST_REPORT).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../app/public/${f}`, import.meta.url), 'utf8');
const html = read('index.html'), q = read('export_queue.js'), restore = read('restore.js'), bin = read('bin.js');
const dialog = (id) => { const m = html.match(new RegExp(`<dialog id="${id}"[\\s\\S]*?</dialog>`)); assert.ok(m, `${id} 창이 없음`); return m[0]; };

test('POPUP-1 내보내기 화면(작업 화면 전체)은 없고, 설정·대상·출력 단추가 모두 내보내기 창 안에 있다', () => {
  assert.doesNotMatch(html, /id="wsExport"|mode-export|id="exportBack"|id="xqOpen"|id="exportBtn"/);
  const d = dialog('exqDlg');
  for (const id of ['xTargets', 'exqNow', 'phrase', 'dateOn', 'chips', 'content', 'camera', 'reporter', 'pool', 'outDir', 'outDirPick', 'fname', 'presetSel', 'presetForm', 'xSumTimeline', 'exqOnce', 'exqAdd', 'rMode', 'outRange', 'renderBtn', 'cancelBtn', 'toSeqBtn'])
    assert.ok(d.includes(`id="${id}"`), `내보내기 창에 ${id}가 없음`);
  assert.match(d, />바로 내보내기</);
  assert.match(d, />목록에 추가</);
  // 같은 id가 두 번 있으면 bin.js·restore.js가 엉뚱한 칸을 읽는다
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), []);
});

test('POPUP-2 목록은 따로 된 창이고, 머리줄 편집·복구 바로 옆 단추로 연다', () => {
  const d = dialog('exqListDlg');
  for (const id of ['exqList', 'exqAll', 'exqStop', 'exqClear', 'exqBar']) assert.ok(d.includes(`id="${id}"`), `목록 창에 ${id}가 없음`);
  assert.ok(!dialog('exqDlg').includes('id="exqList"'), '내보내기 창에는 목록이 없다');
  assert.match(html, /<\/nav>\s*<button class="hbtn" id="exqListOpen"[^>]*>☰ 내보내기 목록/);
  assert.match(q, /\$\('exqListOpen'\)\.onclick = openList/);
});

test('POPUP-3 목록에 추가하면 내보내기 창이 닫힌다 · 바로 내보내기는 창을 닫지 않고 진행을 보인다', () => {
  const add = q.slice(q.indexOf("$('exqAdd').onclick"), q.indexOf("$('exqOnce').onclick"));
  assert.match(add, /addNow\(\)[\s\S]*dlg\.close\(\)/);
  const once = q.slice(q.indexOf("$('exqOnce').onclick"), q.indexOf("$('exqAll').onclick"));
  assert.doesNotMatch(once, /dlg\.close/);
  assert.match(q, /\$\('exqAll'\)\.onclick = \(\) => run\(left\(\)\)/, '모두 내보내기 = 남은 것 전부를 서버 차례 출력으로');
  assert.match(q, /exqBarNow/);
});

test('POPUP-4 내보내기 단추 · F11 · Alt+3 · 렌더하고 타임라인에 넣기 → 모두 같은 창, 복구 화면이면 복구 클립 쪽', () => {
  assert.match(restore, /\$\('exportOpen'\)\.onclick = \(\) => window\.openExportDialog\?\.\(\)/);
  assert.match(restore, /\$\('goRender'\)\.onclick = \(\) => window\.openExportDialog\?\.\('restore'\)/);
  assert.match(restore, /if \(m === 'export'\) window\.openExportDialog\?\.\(\)/);
  assert.match(restore, /if \(m === 'export'\) return window\.openExportDialog\?\.\(\)/, "예전 setMode('export')도 창으로");
  assert.match(q, /e\.key !== 'F11'[\s\S]{0,200}window\.openExportDialog\(\)/);
  assert.match(q, /window\.getMode\?\.\(\) === 'restore' && window\.hasRestoreProject\?\.\(\) \? 'restore' : 'timeline'/);
  assert.match(restore, /document\.querySelectorAll\('#exqDlg \.xsec'\)/);
  // 화면 모드는 편집·복구 둘뿐
  assert.doesNotMatch(restore, /mode-export|lastContent/);
  assert.doesNotMatch(bin, /\/api\/export'/, '타임라인 전체 출력도 바로 내보내기(In·Out 없으면 전체)가 한다');
});

test('POPUP-5 In·Out을 둘 다 잡지 않으면 편집 타임라인 내보내기는 알림 없이 반응하지 않는다(D-170)', () => {
  assert.match(read('seq.js'), /both: Q\.tIn != null && Q\.tOut != null/);
  assert.match(q, /const nowRange = \(\) => \{ const r = window\.seqRange\(\); return r\.in == null \|\| !r\.both \? null : r; \};/);
  const open = q.slice(q.indexOf('window.openExportDialog = '), q.indexOf('const openList'));
  assert.match(open, /if \(target === 'timeline' && !nowRange\(\)\) return;/, '창을 열지 않는다');
  const before = open.slice(0, open.indexOf('if (target === '));
  assert.doesNotMatch(before, /alert|confirm|say\(|seqMsg/, '경고를 띄우지 않는다');
  assert.ok(open.indexOf('!nowRange()) return;') < open.indexOf('showModal'));
  // 창 안에서도 단추가 구간 없이는 눌리지 않는다(복구 클립 쪽에서 편집 타임라인으로 바꾼 경우)
  assert.match(q, /\$\('exqOnce'\)\.disabled = !r \|\| running\(\);/);
  assert.match(q, /\$\('exqAdd'\)\.disabled = !r \|\| !!q;/);
  assert.doesNotMatch(q, /In·Out을 잡지 않아 타임라인 전체/);
});
