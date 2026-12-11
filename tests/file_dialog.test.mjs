import assert from 'node:assert/strict';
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
