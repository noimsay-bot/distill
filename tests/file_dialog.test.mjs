import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { dialogCommand, pickLocalFile, pickLocalFiles } from '../app/lib/file_dialog.mjs';

test('파일 선택창은 Windows 미디어·프로젝트 파일을 각각 필터링한다', () => {
  const media = Buffer.from(dialogCommand('media')[3], 'base64').toString('utf16le');
  const project = Buffer.from(dialogCommand('project')[3], 'base64').toString('utf16le');
  assert.match(media, /OpenFileDialog/);
  assert.match(media, /\*\.mxf/);
  assert.match(media, /CheckFileExists = \$true/);
  assert.match(media, /TopMost = \$true/);
  assert.match(media, /SetWindowPos/);
  assert.match(project, /\*\.json/);
  assert.throws(() => dialogCommand('other'), /지원하지 않는/);
});

test('파일 선택·취소 결과와 한글 경로를 그대로 전달한다', async () => {
  const path = 'D:\\취재 원본\\인터뷰.mxf';
  const fake = (chosen) => (file, args, options) => {
    assert.equal(file, 'powershell.exe');
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-STA', '-EncodedCommand']);
    assert.equal(options.windowsHide, true);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (chosen) child.stdout.emit('data', Buffer.from(chosen, 'utf8').toString('base64'));
      child.emit('close', 0);
    });
    return child;
  };
  assert.equal(await pickLocalFile('media', fake(path)), path);
  assert.equal(await pickLocalFile('project', fake(null)), null);
});

test('여러 파일 선택: 다중 선택을 켜고 줄바꿈으로 묶인 한글 경로를 목록으로 돌려준다', async () => {
  const multi = Buffer.from(dialogCommand('media', { multiple: true })[3], 'base64').toString('utf16le');
  assert.match(multi, /Multiselect = \$true/);
  assert.match(Buffer.from(dialogCommand('media')[3], 'base64').toString('utf16le'), /Multiselect = \$false/);
  const paths = ['D:\\취재 원본\\인터뷰 1.mxf', 'D:\\취재 원본\\스케치.mp4'];
  const fake = (out) => (file, args) => {
    assert.match(Buffer.from(args[3], 'base64').toString('utf16le'), /Multiselect = \$true/);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (out) child.stdout.emit('data', Buffer.from(out, 'utf8').toString('base64'));
      child.emit('close', 0);
    });
    return child;
  };
  assert.deepEqual(await pickLocalFiles('media', fake(paths.join('\n'))), paths);
  assert.deepEqual(await pickLocalFiles('media', fake(null)), []);
});

test('저장 폴더 선택창(D-148): 폴더 선택창·지금 위치에서 시작·특수 문자는 base64로, 고른 한글 경로·취소', async () => {
  const { folderDialogCommand, pickLocalFolder } = await import('../app/lib/file_dialog.mjs');
  const start = "D:\\정제본 '출력' $x";
  const script = Buffer.from(folderDialogCommand(start)[3], 'base64').toString('utf16le');
  // D-149: 예전 FolderBrowserDialog는 제목을 붙일 수 없어 앱 창 뒤·화면 아래에 숨었다 → 제목 있는 탐색기식 폴더 선택창
  assert.doesNotMatch(script, /FolderBrowserDialog/);
  assert.match(script, /DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7/, 'IFileOpenDialog');
  assert.match(script, /SetOptions\(0x20 \| 0x40 \| 0x800\)/, '폴더 고르기 모드');
  assert.match(script, /BringToFront\('저장할 폴더 선택'\)/, '제목으로 맨 앞에');
  assert.match(script, /SystemParametersInfo\(0x30/, '작업 영역 가운데로');
  assert.match(script, /SetFolder/);
  assert.ok(script.includes(Buffer.from(start, 'utf8').toString('base64')), '시작 경로가 base64로 들어가야 함');
  assert.ok(!script.includes(start), '시작 경로가 스크립트에 그대로 들어감(따옴표·$가 스크립트를 바꿀 수 있음)');
  const picked = 'E:\\뉴스 출력\\12월';
  const fake = (out) => (file, args) => {
    assert.equal(file, 'powershell.exe');
    assert.match(Buffer.from(args[3], 'base64').toString('utf16le'), /FolderPicker/);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (out) child.stdout.emit('data', Buffer.from(out, 'utf8').toString('base64'));
      child.emit('close', 0);
    });
    return child;
  };
  assert.equal(await pickLocalFolder('', fake(picked)), picked);
  assert.equal(await pickLocalFolder('', fake(null)), null);
});

// D-166: PowerShell로 띄운 선택창은 백신(V3 MDP.Powershell.M2514)이 PowerShell을 끝내 '확인'이 먹지 않고, 다음부터 spawn EPERM.
// DISTILL 창 안에서는 창 프로그램이 직접 띄운다(app/public/pick.js ↔ tools/launcher/NewsEditor.cs).
test('선택창이 막혔을 때(D-166): spawn이 바로 던지는 EPERM을 알아볼 수 있는 말로', async () => {
  const { blocked, pickLocalFolder } = await import('../app/lib/file_dialog.mjs');
  const eperm = Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
  assert.match(blocked(eperm).message, /백신 프로그램이 .*PowerShell.* 막았습니다/);
  const other = new Error('x');
  assert.equal(blocked(other), other);
  await assert.rejects(pickLocalFolder('', () => { throw eperm; }), /백신 프로그램/);
});

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
test('선택창은 DISTILL 창이 직접 띄운다(D-166): 화면의 모든 선택창이 nrsPick을 거치고, 창 프로그램이 PowerShell 없이 답한다', () => {
  const html = read('app/public/index.html');
  assert.ok(html.indexOf('/static/pick.js') > 0 && html.indexOf('/static/pick.js') < html.indexOf('/static/restore.js'), 'pick.js가 먼저 실려야 함');
  for (const f of ['bin.js', 'restore.js', 'seq.js', 'export_queue.js']) {
    const s = read(`app/public/${f}`);
    assert.doesNotMatch(s, /\/api\/(file|folder)-dialog/, `${f}가 서버(PowerShell) 선택창을 바로 부름`);
  }
  const pick = read('app/public/pick.js');
  assert.match(pick, /chrome\.webview/);
  assert.match(pick, /\/api\/folder-dialog/, '창 프로그램이 없을 때만 예전 길');
  const cs = read('tools/launcher/NewsEditor.cs');
  assert.match(cs, /StartsWith\("pick\\t"/);
  assert.match(cs, /PostWebMessageAsString\(reply\)/);
  assert.match(cs, /new OpenFileDialog\(\)/);
  assert.match(cs, /SetOptions\(0x20 \| 0x40 \| 0x800\)/, '폴더 고르기 모드');
  assert.doesNotMatch(cs, /"powershell/i, '창 프로그램은 PowerShell을 띄우지 않는다');
  // 파일 종류 필터는 서버 쪽(DIALOGS)과 같아야 한다
  const media = Buffer.from(dialogCommand('media')[3], 'base64').toString('utf16le').match(/Filter = '([^']+)'/)[1];
  assert.ok(cs.includes(media), '미디어 필터가 서버 쪽과 다름');
});

// 화면 쪽 주고받기: 창 프로그램이 있을 때 말 모양·답 풀기, 없을 때 서버 길
test('nrsPick(D-166): 창에 보내는 말과 받은 경로·오류, 창이 없으면 서버로', async () => {
  const vm = await import('node:vm');
  const src = read('app/public/pick.js');
  const sent = [];
  let listener;
  const ctx = { window: { chrome: { webview: { postMessage: (m) => sent.push(m), addEventListener: (t, fn) => { listener = fn; } } } } };
  vm.runInNewContext(src, ctx);
  const p = ctx.window.nrsPick('folder', { start: 'D:\\출력\t' });
  assert.equal(sent[0], 'pick\t1\tfolder\t0\tD:\\출력');
  listener({ data: 'picked\t1\tE:\\뉴스 출력' });
  assert.deepEqual([...await p], ['E:\\뉴스 출력']);
  const q = ctx.window.nrsPick('media', { multiple: true });
  assert.equal(sent[1], 'pick\t2\tmedia\t1\t');
  listener({ data: 'picked\t2\tA.mxf\nB.mxf' });
  assert.deepEqual([...await q], ['A.mxf', 'B.mxf']);
  const c = ctx.window.nrsPick('media');
  listener({ data: 'picked\t3\t' });
  assert.deepEqual([...await c], []);
  const e = ctx.window.nrsPick('project');
  listener({ data: 'pickerror\t4\t선택창을 열지 못했습니다: x' });
  await assert.rejects(e, /열지 못했습니다/);
  // 창 프로그램이 없으면(Edge 앱 창) 서버 길
  const calls = [];
  const ctx2 = { window: {}, fetch: async (url, o) => { calls.push([url, JSON.parse(o.body)]); return { ok: true, json: async () => (url.includes('folder') ? { path: 'C:\\x' } : { path: 'C:\\a.mxf' }) }; } };
  vm.runInNewContext(src, ctx2);
  assert.deepEqual([...await ctx2.window.nrsPick('folder', { start: 'C:\\' })], ['C:\\x']);
  assert.deepEqual([...await ctx2.window.nrsPick('media')], ['C:\\a.mxf']);
  assert.deepEqual(calls, [['/api/folder-dialog', { start: 'C:\\' }], ['/api/file-dialog', { kind: 'media', multiple: false }]]);
});
