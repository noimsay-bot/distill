// 휴대용 배포본(M5, D-058): 넣는 파일·빼는 파일, 실행기, manifest 해시, 바뀐 파일 감지. 실제 Shotcut 폴더(수백 MB) 대신 작은 가짜 폴더로
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { execFileSync, execSync } from 'node:child_process';
import { APP_EXE, buildInstaller, buildPackage as build, checkLicensedVersions, checkManual, FALLBACK_BAT, findCsc, findShotcut, launcherText, LICENSE_FILES, LICENSED_VERSIONS, MANUAL, parseArgs, SEPARATION_EXE, verifyPackage, WEBVIEW2_FILES } from '../tools/package.mjs';
import { DFN_SHA256 } from '../engine/separation.mjs';

const hasSep = fs.existsSync(path.join(import.meta.dirname, '..', SEPARATION_EXE)); // git에 없는 파일 — 받지 않은 PC에서는 빼고 시험

let dir, fakeShotcut, fakeNode, fakeManual;
const buildPackage = (o) => build({ manual: fakeManual, ...o }); // 설명서 PDF도 git에 없는 파일 — 가짜로
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-pkg-t-'));
  fakeShotcut = path.join(dir, 'Shotcut');
  fs.mkdirSync(path.join(fakeShotcut, 'lib', 'mlt'), { recursive: true });
  for (const f of ['ffmpeg.exe', 'ffprobe.exe', 'melt.exe', 'COPYING.txt', 'lib/mlt/plugin.dll']) fs.writeFileSync(path.join(fakeShotcut, f), `fake ${f}`);
  fakeNode = path.join(dir, 'node.exe');
  fs.writeFileSync(fakeNode, 'fake node');
  fakeManual = path.join(dir, 'manual.pdf');
  fs.writeFileSync(fakeManual, '%PDF-1.7 fake');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('PKG 인수·Shotcut 찾기·실행기', () => {
  assert.equal(parseArgs(['--verify', '--out', 'x']).verify, true);
  assert.throws(() => parseArgs(['--bogus']), /알 수 없는 인수/);
  assert.equal(parseArgs([]).exe, true);
  assert.equal(parseArgs(['--no-exe']).exe, false);
  assert.equal(parseArgs(['--installer']).installer, true);
  assert.equal(parseArgs([]).separation, true);
  assert.equal(parseArgs(['--no-separation']).separation, false);
  assert.equal(findShotcut(fakeShotcut), path.resolve(fakeShotcut));
  const bat = launcherText();
  assert.ok(bat.includes('\r\n') && !/[^\r]\n/.test(bat), '.bat 줄바꿈은 CRLF');
  assert.ok(bat.includes('set "ROOT=%~dp0..\\"'), 'support 폴더에서 한 단계 위가 프로그램 폴더');
  for (const s of ['SHOTCUT_DIR=%ROOT%runtime\\shotcut', 'NRS_FFMPEG=', 'NRS_FFPROBE=', '"%ROOT%runtime\\node.exe" server.mjs']) assert.ok(bat.includes(s), s);
});

test('PKG 라이선스·소스 안내(D-156): 글의 버전 = 고정한 버전, 도구 버전이 다르거나 모르면 거부', async () => {
  const dirL = path.join(import.meta.dirname, '..', 'tools', 'licenses');
  const src = fs.readFileSync(path.join(dirL, '소스코드_받는곳.txt'), 'utf8');
  const { node, shotcut, ffmpeg } = LICENSED_VERSIONS;
  for (const s of [`Shotcut ${shotcut}`, `/v${shotcut}/shotcut-src-${shotcut}.txz`, `FFmpeg ${ffmpeg}`, `/FFmpeg/tree/${ffmpeg.match(/-g([0-9a-f]+)$/)[1]}`, `Node.js ${node}`, `/node/tree/v${node}`, 'COPYING.txt', 'Node-LICENSE.txt']) assert.ok(src.includes(s), s);
  assert.match(fs.readFileSync(path.join(dirL, 'Node-LICENSE.txt'), 'utf8'), /^Node\.js is licensed for use as follows:/);
  checkLicensedVersions({ ...LICENSED_VERSIONS });
  assert.throws(() => checkLicensedVersions({ ...LICENSED_VERSIONS, node: '99.0.0' }), /node 안내 .* 실제 99\.0\.0/);
  assert.throws(() => checkLicensedVersions({ ...LICENSED_VERSIONS, shotcut: null }), /shotcut 안내 .* 확인 못 함/);
  const out = path.join(dir, 'dist-lic');
  await assert.rejects(buildPackage({ out, shotcut: fakeShotcut, node: fakeNode, name: 'L', exe: false, separation: false }), /라이선스·소스 안내의 버전/);
  assert.ok(!fs.existsSync(out), '거부했는데 배포본이 남음');
});

test('PKG 사용설명서(D-161): 없거나, PDF가 아니거나, PPT가 더 새것이면 거부. 실행 파일이 여는 이름과 같음', async () => {
  checkManual(fakeManual);
  const pdf = path.join(dir, 'm2.pdf'), pptx = path.join(dir, 'm2.pptx');
  const out = path.join(dir, 'dist-man');
  await assert.rejects(buildPackage({ out, shotcut: fakeShotcut, node: fakeNode, name: 'M', exe: false, separation: false, licenseCheck: false, manual: pdf }), /사용설명서 PDF가 없습니다/);
  assert.ok(!fs.existsSync(out), '거부했는데 배포본이 남음');
  fs.writeFileSync(pdf, 'x');
  assert.throws(() => checkManual(pdf), /PDF가 아닙니다/);
  fs.writeFileSync(pdf, '%PDF-1.7');
  fs.writeFileSync(pptx, 'x');
  fs.utimesSync(pdf, 1000, 1000);
  assert.throws(() => checkManual(pdf), /PPT가 PDF보다 새것/);
  fs.utimesSync(pptx, 900, 900);
  checkManual(pdf);
  const cs = fs.readFileSync(path.join(import.meta.dirname, '..', 'tools', 'launcher', 'Common.cs'), 'utf8');
  assert.equal(cs.match(/ManualName = "([^"]+)"/)[1], MANUAL);
});

test('PKG 배포본: 코드·도구·안내·manifest, 음성 분리 엔진(해시 고정), 해시 일치 → 파일이 바뀌면 거부', async (t) => {
  const out = path.join(dir, 'dist');
  const exe = process.platform === 'win32' && !!findCsc();
  const { dest, manifest } = await buildPackage({ out, shotcut: fakeShotcut, node: fakeNode, name: 'T', exe, separation: hasSep, licenseCheck: false });
  assert.equal(dest, path.join(out, 'T'));
  for (const tool of ['node', 'ffmpeg', 'melt', 'shotcut']) assert.equal(manifest.tools[tool], null);
  assert.equal(fs.readdirSync(out).length, 1, '임시 폴더가 남음');
  const has = (f) => fs.existsSync(path.join(dest, f));
  // D-153: 프로그램(자체 창 — WebView2, 엔진은 --embedded로 창 없이)과 WebView2 SDK·라이선스, 문제 해결용 .bat(support)
  if (exe) {
    const pe = fs.readFileSync(path.join(dest, APP_EXE));
    assert.equal(pe.subarray(0, 2).toString(), 'MZ', '실행 파일(PE)이 아님');
    assert.ok(pe.includes(Buffer.from('server.mjs ', 'utf16le')) && pe.includes(Buffer.from('--embedded', 'utf16le')), '엔진을 창 없는 모드로 띄워야 함');
    assert.ok(pe.includes(Buffer.from('asInvoker')), '관리자 권한을 요구하면 안 됨(매니페스트)');
    for (const f of [APP_EXE, ...WEBVIEW2_FILES, 'licenses/WebView2-LICENSE.txt', 'licenses/WebView2-NOTICE.txt']) assert.ok(manifest.files.some((x) => x.path === f), `manifest에 ${f}`);
    assert.ok(!fs.readdirSync(dest).some((f) => /^build-\d+\.exe$/.test(f)), '컴파일 중간 파일이 남음');
  } else t.diagnostic('csc.exe 없음 — 실행 파일 확인 건너뜀');
  assert.match(fs.readFileSync(path.join(dest, '배포본_안내.txt'), 'utf8'), /DISTILL\.exe/);
  for (const f of [FALLBACK_BAT, MANUAL, 'app/public/icon.ico', 'app/public/icon.svg', 'app/public/icon-small.svg', '배포본_안내.txt', 'package-manifest.json', 'THIRD_PARTY_NOTICES.md', 'app/server.mjs', 'app/public/index.html', 'engine/render.mjs', 'cli/restoration-cli.mjs', 'runtime/node.exe', 'runtime/shotcut/melt.exe', 'runtime/shotcut/COPYING.txt', 'runtime/shotcut/lib/mlt/plugin.dll']) assert.ok(has(f), f);
  for (const f of LICENSE_FILES) assert.ok(manifest.files.some((x) => x.path === `licenses/${f}`), `manifest에 licenses/${f}`);
  // D-155: 음성 분리 엔진은 고정한 해시 그대로, app/bin의 다른 실행 파일은 넣지 않는다
  const bins = manifest.files.filter((f) => /^app\/bin\/.*\.exe$/i.test(f.path));
  assert.deepEqual(bins.map((f) => [f.path, f.sha256]), hasSep ? [[SEPARATION_EXE, DFN_SHA256]] : []);
  assert.ok(has('app/bin/DeepFilterNet-LICENSE-MIT.txt') && has('app/bin/README.txt'), '엔진 라이선스');
  assert.match(fs.readFileSync(path.join(dest, '배포본_안내.txt'), 'utf8'), hasSep ? /음성 분리 엔진: deep-filter 0\.5\.6/ : /음성 분리 엔진: 들어 있지 않음/);
  assert.ok(!manifest.files.some((f) => /^(tests|test-media|docs|p2-render|p2-test)\//.test(f.path)), '시험·문서·사내 영상이 들어감');
  assert.equal(manifest.no_generation_audit.findings, 0);
  assert.match(manifest.git_commit, /^[0-9a-f]{12}$/);
  for (const f of manifest.files.slice(0, 20)) assert.match(f.sha256, /^[0-9a-f]{64}$/);
  // 같은 이름으로 다시 만들면 덮어쓰지 않는다
  await assert.rejects(buildPackage({ out, shotcut: fakeShotcut, node: fakeNode, name: 'T', exe: false, separation: hasSep, licenseCheck: false }), /이미 있습니다/);
  // 복사한 뒤 파일이 바뀌면 확인에서 거부(서버를 띄우기 전에)
  fs.appendFileSync(path.join(dest, 'engine', 'render.mjs'), '\n// changed\n');
  await assert.rejects(verifyPackage(dest), /manifest와 다릅니다: engine\/render\.mjs/);
});

// D-153: 설치 파일 — 프로그램 폴더를 담고, 사용자 폴더에 풀고, 바탕 화면·시작 메뉴 아이콘과 '앱 및 기능' 등록.
// 실제 바탕 화면·레지스트리는 건드리지 않는다(NRS_SETUP_TEST_ROOT → 임시 폴더, HKCU\Software\NewsEditorSetupTest)
test('PKG 설치 파일: 풀기·바로 가기·등록, 다시 설치하면 프로그램 파일만 바뀜', { skip: process.platform !== 'win32' || !findCsc() }, async () => {
  const out = path.join(dir, 'dist-setup');
  const { dest } = await buildPackage({ out, shotcut: fakeShotcut, node: fakeNode, name: 'S', exe: true, separation: false, licenseCheck: false });
  assert.ok(!fs.existsSync(path.join(dest, SEPARATION_EXE)), '--no-separation인데 엔진이 들어감');
  const setup = path.join(out, 'setup-test.exe');
  buildInstaller(dest, setup);
  assert.ok(!fs.readdirSync(out).some((f) => /^payload-/.test(f)), '중간 zip이 남음');
  const root = path.join(dir, 'setup-root');
  const env = { ...process.env, NRS_SETUP_TEST_ROOT: root, LOCALAPPDATA: path.join(root, 'LocalAppData') };
  // 시작 거부(프로세스 없음)와 설치 프로그램의 자체 거부(종료 코드 1)를 구분한다.
  const runSetup = (exe, phase) => {
    try {
      execFileSync(exe, ['--auto'], { env, windowsHide: true, stdio: 'pipe', timeout: 180000 });
    } catch (e) {
      if (!e.pid) e.message = `설치 시험 '${phase}' 시작 실패 (프로세스 없음) — ${e.message}`;
      throw e;
    }
  };
  const reg = 'HKCU\\Software\\NewsEditorSetupTest\\Uninstall\\NewsEditor';
  const query = (v) => execFileSync('reg.exe', ['query', reg, '/v', v], { encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
  // 한글이 깨지지 않게 PowerShell로 읽는다
  const uninstallCommand = () => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-ItemProperty 'HKCU:\\Software\\NewsEditorSetupTest\\Uninstall\\NewsEditor').UninstallString`], { encoding: 'utf8', windowsHide: true }).trim();
  // 중간에 끊긴 시험이 남긴 시험용 등록이 있으면 설치 프로그램이 그때의 임시 폴더에 설치한다
  try { execFileSync('reg.exe', ['delete', 'HKCU\\Software\\NewsEditorSetupTest', '/f'], { windowsHide: true, stdio: 'ignore' }); } catch { /* 없음 */ }
  try {
    runSetup(setup, '첫 설치');
    const inst = path.join(root, 'Programs', 'NewsEditor');
    for (const f of [APP_EXE, 'app/server.mjs', 'runtime/node.exe', 'runtime/shotcut/melt.exe', 'WebView2Loader.dll', FALLBACK_BAT]) assert.ok(fs.existsSync(path.join(inst, f)), f);
    assert.ok(fs.existsSync(path.join(root, 'Desktop', 'DISTILL.lnk')), '바탕 화면 아이콘');
    // D-161: 바탕 화면의 사용설명서가 설치 폴더의 PDF를 연다
    const manualLink = path.join(root, 'Desktop', 'DISTILL 사용설명서.lnk');
    const target = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (New-Object -ComObject WScript.Shell).CreateShortcut('${manualLink}').TargetPath`], { encoding: 'utf8', windowsHide: true }).trim();
    assert.ok(fs.existsSync(manualLink) && fs.existsSync(target) && path.basename(target) === MANUAL, `바탕 화면 사용설명서: ${target}`);
    assert.ok(!fs.existsSync(path.join(root, 'LocalAppData', 'NewsEditor', 'manual-opened.txt')), '설치만 했는데 설명서를 이미 연 것으로 적힘');
    assert.ok(fs.existsSync(path.join(root, 'StartMenu', 'DISTILL.lnk')), '시작 메뉴');
    assert.match(query('InstallLocation'), /Programs\\NewsEditor/);
    // 제거는 Windows의 cmd가(창 없이) — 우리 프로그램이 지우지 않는다
    const un = uninstallCommand();
    assert.match(un, /^"[^"]+\\conhost\.exe" --headless "[^"]+\\cmd\.exe" \/d \/c rmdir \/s \/q "[^"]+\\Programs\\NewsEditor" & if not exist /);
    assert.ok(un.includes('DISTILL.lnk') && un.includes('reg delete "HKCU\\Software\\NewsEditorSetupTest\\Uninstall\\NewsEditor" /f'), un);
    assert.ok(fs.existsSync(path.join(root, 'LocalAppData', 'NewsEditor', 'desktop-shortcut.txt')), '처음 실행 때 아이콘을 또 만들지 않게');
    // 검증 실패 시 기존 폴더와 등록 정보가 그대로 남아야 한다.
    const server = path.join(dest, 'app/server.mjs'), original = fs.readFileSync(server);
    const broken = path.join(out, 'bad-setup.exe');
    try {
      fs.appendFileSync(server, 'damaged');
      buildInstaller(dest, broken);
    } finally { fs.writeFileSync(server, original); }
    assert.throws(() => runSetup(broken, '손상 확인'), e => e.pid > 0 && e.status === 1);
    assert.deepEqual(fs.readFileSync(path.join(inst, 'app/server.mjs')), original);
    assert.match(query('InstallLocation'), /Programs\\NewsEditor/);
    // 다시 설치 시 추가 파일은 백업에, 사용자 데이터는 원래 위치에 보존한다.
    fs.writeFileSync(path.join(inst, 'old.txt'), 'x');
    fs.writeFileSync(path.join(root, 'LocalAppData', 'NewsEditor', 'keep.txt'), 'x');
    runSetup(setup, '재설치');
    assert.ok(!fs.existsSync(path.join(inst, 'old.txt')), '옛 파일이 남음');
    const backup = fs.readdirSync(path.dirname(inst)).find(n => n.startsWith('NewsEditor.previous-'));
    assert.equal(fs.readFileSync(path.join(path.dirname(inst), backup, 'old.txt'), 'utf8'), 'x');
    assert.ok(fs.existsSync(path.join(root, 'LocalAppData', 'NewsEditor', 'keep.txt')), '사용자 데이터가 지워짐');
    // D-158: 예전 이름(뉴스 편집기.exe)으로 설치한 폴더에 덮어 설치 — 옛 실행 파일과 그것을 가리키는 바로 가기만 지운다
    const oldExe = path.join(inst, '뉴스 편집기.exe');
    fs.renameSync(path.join(inst, APP_EXE), oldExe);
    const oldLinks = [path.join(root, 'Desktop', '뉴스 편집기.lnk'), path.join(root, 'StartMenu', '뉴스 편집기.lnk')];
    const link = (lnk, target) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk}'); $s.TargetPath='${target}'; $s.Save()`], { windowsHide: true, stdio: 'ignore' });
    link(oldLinks[0], oldExe);
    const portable = path.join(root, '뉴스 편집기.exe'); // 다른 곳에 둔 폴더째 배포본
    fs.writeFileSync(portable, 'x');
    link(oldLinks[1], portable);
    runSetup(setup, '이전 이름에서 갱신');
    assert.ok(!fs.existsSync(oldExe) && fs.existsSync(path.join(inst, APP_EXE)), '예전 이름의 설치 위에 새로 설치되지 않음');
    assert.ok(!fs.existsSync(oldLinks[0]), '지워진 실행 파일을 가리키는 옛 바로 가기가 남음');
    assert.ok(fs.existsSync(oldLinks[1]), '다른 곳을 가리키는 바로 가기를 지움');
    assert.ok(fs.existsSync(path.join(root, 'Desktop', 'DISTILL.lnk')), '새 이름의 아이콘');
    assert.ok(fs.existsSync(path.join(root, 'LocalAppData', 'NewsEditor', 'keep.txt')), '사용자 데이터가 지워짐');
    // 다른 파일이 있는 폴더에는 설치하지 않는다
    const other = path.join(root, 'other');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'mine.txt'), 'x');
    execFileSync('reg.exe', ['add', reg, '/v', 'InstallLocation', '/d', other, '/f'], { windowsHide: true, stdio: 'ignore' });
    assert.throws(() => runSetup(setup, '다른 폴더 보호'), e => e.pid > 0 && e.status === 1);
    assert.ok(fs.existsSync(path.join(other, 'mine.txt')));
    // 제거(Windows 설정 → 앱이 실행하는 명령 그대로): 설치 폴더·아이콘·등록이 사라지고 사용자 데이터는 남는다
    execFileSync('reg.exe', ['add', reg, '/v', 'InstallLocation', '/d', inst, '/f'], { windowsHide: true, stdio: 'ignore' });
    execSync(un, { windowsHide: true, timeout: 60000, stdio: 'ignore' });
    assert.ok(!fs.existsSync(inst), '설치 폴더가 남음');
    assert.ok(!fs.existsSync(manualLink), '사용설명서 아이콘이 남음');
    assert.ok(!fs.existsSync(path.join(root, 'Desktop', 'DISTILL.lnk')) && !fs.existsSync(path.join(root, 'StartMenu', 'DISTILL.lnk')), '아이콘이 남음');
    assert.throws(() => query('InstallLocation'), '등록이 남음');
    assert.ok(fs.existsSync(path.join(root, 'LocalAppData', 'NewsEditor', 'keep.txt')), '사용자 데이터가 지워짐');
  } finally {
    try { execFileSync('reg.exe', ['delete', 'HKCU\\Software\\NewsEditorSetupTest', '/f'], { windowsHide: true, stdio: 'ignore' }); } catch { /* 없음 */ }
  }
});
