#!/usr/bin/env node
// Windows 배포본 만들기(M5, D-058 · D-153): 프로그램 폴더와 설치 파일(오프라인).
//   node tools/package.mjs [--out dist] [--shotcut <Shotcut 폴더>] [--node <node.exe>] [--name 폴더이름] [--verify] [--installer] [--no-exe] [--no-separation]
// 만드는 것: <out>/<name>/  (--installer면 그 폴더를 담은 <out>/DISTILL Setup <버전>-<커밋>.exe 도)
//   DISTILL.exe              프로그램(D-153): 자체 창(WebView2)에 화면, 편집 엔진은 창 없이 뒤에서. 처음 실행 때 바탕 화면 아이콘
//   Microsoft.Web.WebView2.*.dll, WebView2Loader.dll   자체 창용 Microsoft WebView2 SDK(서명됨, licenses/WebView2-*.txt)
//   support/브라우저로 열기(문제 해결).bat   예전 실행기(엔진 창이 보이고 기본 브라우저로 연다 — 로그를 볼 때)
//   app/ engine/ cli/        앱·엔진·CLI 코드(저장소에서 추적 중인 파일 + 무시되지 않은 새 파일)
//   runtime/node.exe         이 PC의 Node 실행 파일(버전은 manifest에)
//   runtime/shotcut/         Shotcut 설치 폴더 전체(ffmpeg·ffprobe·melt와 그 DLL·MLT 플러그인 — 라이선스 파일 포함)
//   licenses/                Node 라이선스 글, Shotcut·FFmpeg·Node 소스 코드 받는 곳(D-156), WebView2 라이선스
//   배포본_안내.txt, THIRD_PARTY_NOTICES.md
//   DISTILL 사용설명서.pdf   그림 있는 설명서(D-161, tools/make_manual.ps1이 PPT에서 만듦). 처음 실행할 때 한 번 열리고, 바탕 화면 바로 가기가 이것을 연다
//   package-manifest.json    파일마다 크기·SHA-256, 커밋, 도구 버전(같은 배포본인지 확인용)
//   app/bin/deep-filter.exe  소리 나누기용 음성 분리 엔진(DeepFilterNet3, D-155) — 고정한 SHA-256과 같을 때만 넣는다. --no-separation이면 뺀다
// 넣지 않는 것: app/bin의 다른 실행 파일, 시험·문서 원본, 사내 영상(test-media 등).
// 생성형 처리 금지 감사(engine/safety.mjs)를 먼저 돌려 걸리면 만들지 않는다.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditRepository } from '../engine/safety.mjs';
import { DFN_SHA256, DFN_VERSION } from '../engine/separation.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_DIRS = ['app', 'engine', 'cli'];
const TOP_FILES = ['package.json', 'THIRD_PARTY_NOTICES.md'];
export const MANUAL = 'DISTILL 사용설명서.pdf'; // tools/launcher/Common.cs의 ManualName과 같아야 한다
// 그림 있는 사용설명서(D-161): git에 없는 파일이라 빠뜨리기 쉽다 — 없거나 PPT를 고친 뒤 다시 만들지 않았으면 배포본을 만들지 않는다
export function checkManual(pdf, pptx = pdf.replace(/\.pdf$/i, '.pptx')) {
  const again = 'tools/make_manual.ps1로 만드세요';
  if (!fs.existsSync(pdf)) throw new Error(`사용설명서 PDF가 없습니다: ${pdf} — ${again}`);
  if (fs.readFileSync(pdf).subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error(`사용설명서가 PDF가 아닙니다: ${pdf} — ${again}`);
  if (fs.existsSync(pptx) && fs.statSync(pptx).mtimeMs > fs.statSync(pdf).mtimeMs) throw new Error(`사용설명서 PPT가 PDF보다 새것입니다: ${pptx} — ${again}`);
}
const EXCLUDE = [/^app\/bin\/.*\.exe$/i]; // 실행 파일은 아래 SEPARATION_EXE만 해시를 확인하고 따로 넣는다
export const SEPARATION_EXE = 'app/bin/deep-filter.exe';
export const APP_EXE = 'DISTILL.exe';
export const FALLBACK_BAT = 'support/브라우저로 열기(문제 해결).bat';
const LAUNCHER_DIR = path.join(REPO, 'tools', 'launcher');
const WEBVIEW2 = path.join(LAUNCHER_DIR, 'webview2');
export const WEBVIEW2_FILES = ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll'];

// D-156: 함께 배포하는 도구의 라이선스 글·소스 안내. 글에 적힌 버전과 실제로 넣는 도구의 버전이 같아야 한다
const LICENSES_DIR = path.join(REPO, 'tools', 'licenses');
export const LICENSE_FILES = ['Node-LICENSE.txt', '소스코드_받는곳.txt'];
export const LICENSED_VERSIONS = { node: '24.22.0', shotcut: '26.9.27', ffmpeg: 'n9.0.2-12-gc867e13549' };
export function checkLicensedVersions(found) {
  const bad = Object.entries(LICENSED_VERSIONS).filter(([k, v]) => found[k] !== v);
  if (bad.length) throw new Error(`라이선스·소스 안내의 버전이 넣으려는 도구와 다릅니다: ${bad.map(([k, v]) => `${k} 안내 ${v} / 실제 ${found[k] || '확인 못 함'}`).join(', ')} — tools/licenses의 글과 LICENSED_VERSIONS를 새 버전에 맞게 고치세요`);
}
// Shotcut 버전은 shotcut.exe의 파일 정보에서 읽는다(실행하면 창이 뜬다)
function shotcutVersion(dir) {
  const exe = path.join(dir, 'shotcut.exe');
  if (!fs.existsSync(exe)) return null;
  return toolVersion('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`]) || null;
}

// 실행 파일 만들기: Windows에 들어 있는 .NET Framework 4 컴파일러(csc.exe)로 tools/launcher/*.cs를 컴파일(아이콘·매니페스트 포함)
export function findCsc(windir = process.env.WINDIR || 'C:\\Windows') {
  return ['Framework64', 'Framework'].map((d) => path.join(windir, 'Microsoft.NET', d, 'v4.0.30319', 'csc.exe')).find((p) => fs.existsSync(p)) || null;
}
function csc(outFile, sources, extra = []) {
  const exe = findCsc();
  if (!exe) throw new Error('.NET Framework 컴파일러(csc.exe)를 찾지 못해 실행 파일을 만들 수 없습니다.');
  const tmpOut = path.join(path.dirname(outFile), `build-${process.pid}.exe`); // csc에 한글 출력 이름을 주지 않는다
  try {
    execFileSync(exe, ['-nologo', '-target:winexe', '-platform:x64', '-codepage:65001', '-optimize',
      `-win32icon:${path.join(REPO, 'app', 'public', 'icon.ico')}`, `-win32manifest:${path.join(LAUNCHER_DIR, 'app.manifest')}`,
      '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll', ...extra, `-out:${tmpOut}`, ...sources.map((x) => path.join(LAUNCHER_DIR, x))], { windowsHide: true, stdio: 'pipe', maxBuffer: 16 << 20 });
  } catch (e) { fs.rmSync(tmpOut, { force: true }); throw new Error(`실행 파일을 컴파일하지 못했습니다: ${String(e.stdout || e.message).slice(0, 800)}`); }
  fs.renameSync(tmpOut, outFile);
}
// 프로그램(자체 창) + 옆에 둘 WebView2 SDK 파일·라이선스
export function compileLauncher(outFile) {
  csc(outFile, ['NewsEditor.cs', 'Common.cs'], WEBVIEW2_FILES.slice(0, 2).map((d) => `-r:${path.join(WEBVIEW2, d)}`));
  const dir = path.dirname(outFile);
  for (const d of WEBVIEW2_FILES) fs.copyFileSync(path.join(WEBVIEW2, d), path.join(dir, d));
  fs.mkdirSync(path.join(dir, 'licenses'), { recursive: true });
  fs.copyFileSync(path.join(WEBVIEW2, 'LICENSE.txt'), path.join(dir, 'licenses', 'WebView2-LICENSE.txt'));
  fs.copyFileSync(path.join(WEBVIEW2, 'NOTICE.txt'), path.join(dir, 'licenses', 'WebView2-NOTICE.txt'));
}
// 설치 파일: 프로그램 폴더 전체를 zip으로 묶어 설치 프로그램 안에 넣는다
export function buildInstaller(dest, outFile) {
  const zip = path.join(path.dirname(outFile), `payload-${process.pid}.zip`);
  fs.rmSync(zip, { force: true });
  try {
    const ps = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory('${dest.replace(/'/g, "''")}', '${zip.replace(/'/g, "''")}', [IO.Compression.CompressionLevel]::Optimal, $false)`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: 'pipe' });
    csc(outFile, ['Setup.cs', 'Common.cs'], ['-r:System.Web.Extensions.dll', '-r:System.IO.Compression.dll', '-r:System.IO.Compression.FileSystem.dll', `-resource:${zip},payload.zip`]);
  } finally { fs.rmSync(zip, { force: true }); }
}
export const installerName = (version, commit) => `DISTILL Setup ${version}-${commit.slice(0, 7)}.exe`;

export function parseArgs(argv) {
  const o = { out: path.join(REPO, 'dist'), shotcut: null, node: process.execPath, name: null, verify: false, exe: true, installer: false, separation: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--verify') o.verify = true;
    else if (a === '--no-exe') o.exe = false;
    else if (a === '--installer') o.installer = true;
    else if (a === '--no-separation') o.separation = false;
    else if (['--out', '--shotcut', '--node', '--name'].includes(a)) o[a.slice(2)] = argv[++i];
    else throw new Error(`알 수 없는 인수: ${a}`);
  }
  return o;
}

// Shotcut 폴더: 지정 > SHOTCUT_DIR > 기본 설치 위치. ffmpeg·ffprobe·melt가 모두 있어야 한다
export function findShotcut(given) {
  const cands = [given, process.env.SHOTCUT_DIR, 'C:/Program Files/Shotcut', path.join(os.homedir(), 'AppData/Local/Programs/Shotcut')].filter(Boolean);
  for (const d of cands) if (['ffmpeg.exe', 'ffprobe.exe', 'melt.exe'].every((x) => fs.existsSync(path.join(d, x)))) return path.resolve(d);
  throw new Error(`Shotcut 폴더(ffmpeg.exe·ffprobe.exe·melt.exe)를 찾지 못했습니다: ${cands.join(', ')}`);
}

// 넣을 코드 파일: git이 추적 중인 파일 + 무시되지 않은 새 파일(작업 중인 변경 포함 — manifest에 git_dirty 기록)
function codeFiles() {
  const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', ...CODE_DIRS, ...TOP_FILES], { cwd: REPO, encoding: 'utf8' });
  return out.split('\0').filter(Boolean).map((f) => f.replace(/\\/g, '/')).filter((f) => !EXCLUDE.some((re) => re.test(f)) && fs.existsSync(path.join(REPO, f))).sort();
}

const sha256 = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file, { highWaterMark: 1 << 22 }).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});
function walk(dir, base = dir) {
  const r = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) r.push(...walk(p, base));
    else if (e.isFile()) r.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return r.sort();
}
function toolVersion(exe, args) {
  try {
    // Windows 경로로 받은 도구가 텍스트 파일이거나 비어 있으면 실행하지 않는다.
    // MZ 확인은 버전·라이선스 검사를 대체하지 않는다. 버전을 못 읽으면 기존과 같이 null이다.
    if (process.platform === 'win32' && path.isAbsolute(exe) && /\.exe$/i.test(exe)) {
      const header = Buffer.alloc(2);
      const fd = fs.openSync(exe, 'r');
      try { fs.readSync(fd, header); } finally { fs.closeSync(fd); }
      if (header.toString('latin1') !== 'MZ') return null;
    }
    return execFileSync(exe, args, { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim();
  } catch { return null; }
}

// 문제 해결용 실행기(.bat): 포함된 도구만 쓰게 경로를 고정한다(설치된 다른 Shotcut·Node에 기대지 않음). 데이터는 %LOCALAPPDATA%\NewsEditor 그대로.
// 서버 창(로그)이 보이고 기본 브라우저 탭으로 연다 — 평소에는 'DISTILL.exe'를 쓴다
export function launcherText() {
  return [
    '@echo off',
    'chcp 65001 >nul',
    'title DISTILL',
    'set "ROOT=%~dp0..\\"',
    'set "SHOTCUT_DIR=%ROOT%runtime\\shotcut"',
    'set "NRS_FFMPEG=%SHOTCUT_DIR%\\ffmpeg.exe"',
    'set "NRS_FFPROBE=%SHOTCUT_DIR%\\ffprobe.exe"',
    'if not exist "%ROOT%runtime\\node.exe" (echo runtime\\node.exe 가 없습니다. 배포본 폴더 전체를 복사하세요. & pause & exit /b 1)',
    'if not exist "%NRS_FFMPEG%" (echo runtime\\shotcut\\ffmpeg.exe 가 없습니다. 배포본 폴더 전체를 복사하세요. & pause & exit /b 1)',
    'cd /d "%ROOT%app"',
    '"%ROOT%runtime\\node.exe" server.mjs %*',
    'pause',
    '',
  ].join('\r\n');
}

function readmeText(m) {
  return [
    'DISTILL — Windows 배포본',
    '',
    `버전 ${m.version} · 커밋 ${m.git_commit}${m.git_dirty ? ' (커밋 안 된 변경 포함)' : ''} · 만든 때 ${m.built_at}`,
    '',
    '설치: "DISTILL Setup …exe"를 실행하면 이 사용자에게 설치되고(관리자 권한 필요 없음) 바탕 화면·시작 메뉴에 아이콘이 생깁니다.',
    '사용설명서: 바탕 화면의 "DISTILL 사용설명서" 또는 이 폴더의 "DISTILL 사용설명서.pdf". 처음 실행할 때 한 번 저절로 열립니다.',
    '      제거는 Windows 설정 → 앱 → 설치된 앱 → DISTILL.',
    '실행: "DISTILL.exe" — 자체 프로그램 창이 뜹니다(브라우저·터미널 창 없음). 처음 실행 때 바탕 화면 아이콘이 없으면 만듭니다.',
    '      창을 닫으면 프로그램이 꺼집니다. 작업을 이어 하려면 화면의 \'종료\' 버튼으로 저장 여부를 고른 뒤 끄세요.',
    '      처음 실행할 때 Windows가 "PC 보호" 창을 띄우면(서명 없는 프로그램) "추가 정보" → "실행"을 누르세요.',
    '      화면은 Windows에 들어 있는 Microsoft Edge WebView2 런타임으로 그립니다(Windows 11 기본 포함). 없으면 Edge 앱 창으로 엽니다.',
    '문제가 있을 때: 로그는 %LOCALAPPDATA%\\NewsEditor\\logs\\app.log. "support\\브라우저로 열기(문제 해결).bat"은 엔진 창(로그)을 보이고 기본 브라우저로 엽니다.',
    '      Node.js·Shotcut을 따로 설치하지 않아도 됩니다(runtime 폴더에 들어 있음).',
    '데이터: 설정·복구 작업 목록·미리보기 캐시는 %LOCALAPPDATA%\\NewsEditor 에 저장됩니다(배포본 폴더를 바꿔도 이어짐).',
    '네트워크: 쓰지 않습니다. 미디어를 외부로 보내지 않습니다. 원본 파일은 읽기만 합니다.',
    '포트: 기본 4310. 다른 프로그램이 쓰고 있으면 4311~4320 중 빈 포트로 엽니다(NRS_PORT 환경 변수로 지정 가능).',
    '확인: package-manifest.json 에 파일마다 SHA-256이 있습니다. 복사한 뒤 바뀌었는지 확인할 때 씁니다.',
    '',
    `포함된 도구: Node ${m.tools.node} · Shotcut ${m.tools.shotcut || '버전 확인 못 함'} · ${m.tools.ffmpeg || 'ffmpeg 버전 확인 못 함'} · ${m.tools.melt || 'melt 버전 확인 못 함'}`,
    '라이선스: Shotcut·FFmpeg(GPL)·Node.js의 라이선스와 소스 코드 받는 곳은 licenses\\소스코드_받는곳.txt, 그 밖은 THIRD_PARTY_NOTICES.md.',
    '          다른 사람에게 나눠 줄 때는 설치 파일이나 이 폴더를 통째로 주세요(라이선스 글이 함께 가야 합니다).',
    m.tools.separation
      ? `음성 분리 엔진: ${m.tools.separation} — 소리 나누기에 씁니다(이 PC 안에서만 동작, 기본 꺼짐). Microsoft Visual C++ 2015-2022 재배포 패키지(x64)가 필요합니다. 없는 PC에서는 화면에 안내가 나오고 소리 나누기만 꺼집니다.`
      : '음성 분리 엔진: 들어 있지 않음 — 소리 나누기를 쓸 수 없습니다.',
    '포함하지 않은 것: 시험 파일, 사내 영상.',
    '',
  ].join('\r\n');
}

export async function buildPackage(opts) {
  const audit = auditRepository(REPO);
  if (audit.findings?.length) throw new Error(`생성형 처리 금지 감사에 걸려 배포본을 만들지 않습니다: ${JSON.stringify(audit.findings.slice(0, 3))}`);
  const shotcut = findShotcut(opts.shotcut);
  const nodeExe = path.resolve(opts.node);
  if (!fs.existsSync(nodeExe)) throw new Error(`node.exe가 없습니다: ${nodeExe}`);
  const sepExe = path.join(REPO, SEPARATION_EXE);
  if (opts.separation !== false) {
    if (!fs.existsSync(sepExe)) throw new Error(`음성 분리 엔진이 없습니다: ${SEPARATION_EXE} (빼고 만들려면 --no-separation)`);
    if ((await sha256(sepExe)) !== DFN_SHA256) throw new Error(`음성 분리 엔진 파일이 검증한 것과 다릅니다(SHA-256): ${SEPARATION_EXE}`);
  }
  const manual = opts.manual || path.join(REPO, MANUAL);
  checkManual(manual);
  const nodeVersion = toolVersion(nodeExe, ['--version'])?.replace(/^v/, '') || null;
  const ffmpegVersion = toolVersion(path.join(shotcut, 'ffmpeg.exe'), ['-hide_banner', '-version']);
  const shotcutVer = shotcutVersion(shotcut);
  // licenseCheck: false는 가짜 도구로 만드는 시험에서만
  if (opts.licenseCheck !== false) checkLicensedVersions({ node: nodeVersion, shotcut: shotcutVer, ffmpeg: ffmpegVersion?.match(/^ffmpeg version (\S+)/)?.[1] });
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const git = (args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim();
  const commit = git(['rev-parse', '--short=12', 'HEAD']);
  const dirty = git(['status', '--porcelain', '--', ...CODE_DIRS, ...TOP_FILES, 'tools']) !== '';
  const name = opts.name || `DISTILL-${pkg.version}-${commit}`;
  const dest = path.resolve(opts.out, name);
  if (fs.existsSync(dest)) throw new Error(`이미 있습니다: ${dest} (지우거나 --name으로 다른 이름을 주세요)`);
  // 임시 폴더에 다 만든 뒤 이름을 바꾼다 — 도중에 실패하면 반쯤 만든 배포본이 남지 않게
  const tmp = `${dest}.part${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    fs.mkdirSync(tmp, { recursive: true });
    for (const f of codeFiles()) {
      fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      fs.copyFileSync(path.join(REPO, f), path.join(tmp, f));
    }
    if (opts.separation !== false) {
      fs.mkdirSync(path.dirname(path.join(tmp, SEPARATION_EXE)), { recursive: true });
      fs.copyFileSync(sepExe, path.join(tmp, SEPARATION_EXE));
    }
    fs.mkdirSync(path.join(tmp, 'runtime'), { recursive: true });
    fs.copyFileSync(nodeExe, path.join(tmp, 'runtime', 'node.exe'));
    fs.cpSync(shotcut, path.join(tmp, 'runtime', 'shotcut'), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(tmp, FALLBACK_BAT)), { recursive: true });
    fs.writeFileSync(path.join(tmp, FALLBACK_BAT), launcherText());
    fs.mkdirSync(path.join(tmp, 'licenses'), { recursive: true });
    for (const f of LICENSE_FILES) fs.copyFileSync(path.join(LICENSES_DIR, f), path.join(tmp, 'licenses', f));
    fs.copyFileSync(manual, path.join(tmp, MANUAL));
    if (opts.exe !== false) compileLauncher(path.join(tmp, APP_EXE));
    const manifest = {
      name, version: pkg.version, git_commit: commit, git_dirty: dirty, built_at: new Date().toISOString(),
      tools: {
        node: nodeVersion,
        shotcut: shotcutVer,
        ffmpeg: ffmpegVersion,
        melt: toolVersion(path.join(shotcut, 'melt.exe'), ['--version']),
        separation: opts.separation !== false ? DFN_VERSION : null,
        shotcut_dir: shotcut,
      },
      no_generation_audit: { findings: 0 },
      excluded: opts.separation !== false ? [] : [`${SEPARATION_EXE} (--no-separation)`],
      files: [],
    };
    fs.writeFileSync(path.join(tmp, '배포본_안내.txt'), readmeText(manifest));
    for (const f of walk(tmp)) manifest.files.push({ path: f, size: fs.statSync(path.join(tmp, f)).size, sha256: await sha256(path.join(tmp, f)) });
    manifest.total_bytes = manifest.files.reduce((a, x) => a + x.size, 0);
    fs.writeFileSync(path.join(tmp, 'package-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.renameSync(tmp, dest);
    return { dest, manifest };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// 배포본 확인: manifest의 해시가 맞는지, 포함된 node로 서버를 띄워 화면·엔진 도구가 배포본 안의 것인지
export async function verifyPackage(dest, { port = 4399 } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'package-manifest.json'), 'utf8'));
  const bad = [];
  for (const f of manifest.files) {
    const p = path.join(dest, f.path);
    if (!fs.existsSync(p) || fs.statSync(p).size !== f.size || (await sha256(p)) !== f.sha256) bad.push(f.path);
  }
  if (bad.length) throw new Error(`배포본 파일이 manifest와 다릅니다: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` 외 ${bad.length - 5}개` : ''}`);
  const { spawn } = await import('node:child_process');
  const shotcut = path.join(dest, 'runtime', 'shotcut');
  // 실행기(.bat)와 같은 환경 변수. 데이터 폴더는 시험용 임시 폴더로(사용자의 설정·작업 목록을 건드리지 않게)
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-pkg-data-'));
  const env = { ...process.env, SHOTCUT_DIR: shotcut, NRS_FFMPEG: path.join(shotcut, 'ffmpeg.exe'), NRS_FFPROBE: path.join(shotcut, 'ffprobe.exe'), LOCALAPPDATA: data };
  delete env.NRS_DEEP_FILTER; // 배포본 안의 엔진을 보게
  const child = spawn(path.join(dest, 'runtime', 'node.exe'), ['server.mjs', '--no-open', '--port', String(port)], { cwd: path.join(dest, 'app'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  try {
    let st = null;
    for (let i = 0; i < 80 && !st; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try { st = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json(); } catch {}
    }
    if (!st) throw new Error(`배포본 서버가 응답하지 않습니다:\n${log.slice(-800)}`);
    const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    if (!st.engine?.ok || !same(st.engine.shotcutDir, shotcut)) throw new Error(`배포본 서버가 포함된 Shotcut을 쓰지 않습니다: ${JSON.stringify(st.engine)}`);
    if (!page.includes('<html')) throw new Error('배포본 화면(index.html)을 받지 못했습니다.');
    // 음성 분리 엔진: 넣었으면 배포본 안의 것이 실제로 켜져야 한다
    let sep = null;
    for (let i = 0; i < 80; i++) {
      sep = (await (await fetch(`http://127.0.0.1:${port}/api/restore/state`)).json()).capabilities?.separation;
      if (sep && !sep.checking) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!!manifest.tools.separation !== !!sep?.available) throw new Error(`음성 분리 엔진 상태가 manifest와 다릅니다: ${JSON.stringify(sep)}`);
    return { files: manifest.files.length, engine: st.engine, separation: sep, log: log.trim() };
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r).once('error', r));
    fs.rmSync(data, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const t = Date.now();
    const { dest, manifest } = await buildPackage(opts);
    console.log(`배포본: ${dest}`);
    console.log(`파일 ${manifest.files.length}개 · ${(manifest.total_bytes / 1048576).toFixed(0)}MB · ${((Date.now() - t) / 1000).toFixed(1)}초${manifest.git_dirty ? ' · 커밋 안 된 변경 포함' : ''}`);
    if (opts.verify) {
      const v = await verifyPackage(dest);
      console.log(`확인: manifest 해시 ${v.files}개 일치 · 포함된 node로 서버 실행 · 엔진 ${v.engine.shotcutDir} · 음성 분리 ${v.separation.available ? '켜짐' : '없음'}`);
    }
    if (opts.installer) {
      const t2 = Date.now();
      const out = path.join(path.dirname(dest), installerName(manifest.version, manifest.git_commit));
      buildInstaller(dest, out);
      console.log(`설치 파일: ${out} · ${(fs.statSync(out).size / 1048576).toFixed(0)}MB · ${((Date.now() - t2) / 1000).toFixed(1)}초`);
    }
  } catch (e) {
    console.error(`배포본을 만들지 못했습니다: ${e.message}`);
    process.exit(1);
  }
}
