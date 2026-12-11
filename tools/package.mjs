#!/usr/bin/env node
// Windows 휴대용 배포본 만들기(M5, D-058): 설치 없이 폴더째 복사해 실행한다(오프라인).
//   node tools/package.mjs [--out dist] [--shotcut <Shotcut 폴더>] [--node <node.exe>] [--name 폴더이름] [--verify] [--no-exe]
// 만드는 것: <out>/<name>/
//   뉴스 편집기.exe          실행 파일(D-152): 서버를 콘솔 창 없이 띄우고 독립된 앱 창으로 연다. 창을 닫으면 모두 끝남. 새 아이콘
//   문제 해결 - 브라우저로 열기.bat   예전 실행기(서버 창이 보이고 기본 브라우저로 연다 — 앱 창이 안 뜰 때·로그를 볼 때)
//   app/ engine/ cli/        앱·엔진·CLI 코드(저장소에서 추적 중인 파일 + 무시되지 않은 새 파일)
//   runtime/node.exe         이 PC의 Node 실행 파일(버전은 manifest에)
//   runtime/shotcut/         Shotcut 설치 폴더 전체(ffmpeg·ffprobe·melt와 그 DLL·MLT 플러그인 — 라이선스 파일 포함)
//   배포본_안내.txt, THIRD_PARTY_NOTICES.md, 사용설명서.md
//   package-manifest.json    파일마다 크기·SHA-256, 커밋, 도구 버전(같은 배포본인지 확인용)
// 넣지 않는 것: 연구용 DeepFilterNet(app/bin/*.exe — 제품 기본 사용 승인 전), 시험·문서 원본, 사내 영상(test-media 등).
// 생성형 처리 금지 감사(engine/safety.mjs)를 먼저 돌려 걸리면 만들지 않는다.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditRepository } from '../engine/safety.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_DIRS = ['app', 'engine', 'cli'];
const TOP_FILES = ['package.json', 'THIRD_PARTY_NOTICES.md', '사용설명서.md'];
const EXCLUDE = [/^app\/bin\/.*\.exe$/i];
export const APP_EXE = '뉴스 편집기.exe';
export const FALLBACK_BAT = '문제 해결 - 브라우저로 열기.bat';

// 실행 파일 만들기: Windows에 들어 있는 .NET Framework 4 컴파일러(csc.exe)로 tools/launcher/NewsEditor.cs를 컴파일(아이콘 포함)
export function findCsc(windir = process.env.WINDIR || 'C:\\Windows') {
  return ['Framework64', 'Framework'].map((d) => path.join(windir, 'Microsoft.NET', d, 'v4.0.30319', 'csc.exe')).find((p) => fs.existsSync(p)) || null;
}
export function compileLauncher(outFile) {
  const csc = findCsc();
  if (!csc) throw new Error('.NET Framework 컴파일러(csc.exe)를 찾지 못해 실행 파일을 만들 수 없습니다.');
  const tmpOut = path.join(path.dirname(outFile), 'NewsEditor.build.exe'); // csc에 한글 출력 이름을 주지 않는다
  try {
    execFileSync(csc, ['-nologo', '-target:winexe', '-codepage:65001', '-optimize', `-win32icon:${path.join(REPO, 'app', 'public', 'icon.ico')}`,
      '-r:System.Windows.Forms.dll', `-out:${tmpOut}`, path.join(REPO, 'tools', 'launcher', 'NewsEditor.cs')], { windowsHide: true, stdio: 'pipe' });
  } catch (e) { throw new Error(`실행 파일을 컴파일하지 못했습니다: ${String(e.stdout || e.message).slice(0, 600)}`); }
  fs.renameSync(tmpOut, outFile);
}

export function parseArgs(argv) {
  const o = { out: path.join(REPO, 'dist'), shotcut: null, node: process.execPath, name: null, verify: false, exe: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--verify') o.verify = true;
    else if (a === '--no-exe') o.exe = false;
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
const toolVersion = (exe, args) => { try { return execFileSync(exe, args, { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim(); } catch { return null; } };

// 문제 해결용 실행기(.bat): 포함된 도구만 쓰게 경로를 고정한다(설치된 다른 Shotcut·Node에 기대지 않음). 데이터는 %LOCALAPPDATA%\NewsEditor 그대로.
// 서버 창(로그)이 보이고 기본 브라우저 탭으로 연다 — 평소에는 '뉴스 편집기.exe'를 쓴다
export function launcherText() {
  return [
    '@echo off',
    'chcp 65001 >nul',
    'title News Editor',
    'set "ROOT=%~dp0"',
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
    '뉴스 원본 편집기 — Windows 휴대용 배포본',
    '',
    `버전 ${m.version} · 커밋 ${m.git_commit}${m.git_dirty ? ' (커밋 안 된 변경 포함)' : ''} · 만든 때 ${m.built_at}`,
    '',
    '실행: 이 폴더의 "뉴스 편집기.exe"를 두 번 누르면 독립된 프로그램 창이 뜹니다(Windows에 들어 있는 Edge로 그림 — 따로 설치할 것 없음).',
    '      창을 닫으면 프로그램이 꺼집니다. 작업을 이어 하려면 화면의 \'종료\' 버튼으로 저장 여부를 고른 뒤 끄세요.',
    '      바탕 화면·작업 표시줄에 두려면 "뉴스 편집기.exe"를 오른쪽 클릭 → 바로 가기 만들기(또는 실행 중 작업 표시줄 아이콘 → 고정).',
    '      처음 실행할 때 Windows가 "PC 보호" 창을 띄우면(서명 없는 프로그램) "추가 정보" → "실행"을 누르세요.',
    '문제가 있을 때: "문제 해결 - 브라우저로 열기.bat"은 서버 창(로그)을 보이고 기본 브라우저로 엽니다.',
    '      실행 파일의 로그는 %LOCALAPPDATA%\\NewsEditor\\logs\\app.log 에 남습니다.',
    '설치: 필요 없습니다. 폴더 전체를 원하는 곳(예: C:\\NewsEditor)에 복사하세요. 경로에 한글·공백이 있어도 됩니다.',
    '      Node.js·Shotcut을 따로 설치하지 않아도 됩니다(runtime 폴더에 들어 있음).',
    '데이터: 설정·복구 작업 목록·미리보기 캐시는 %LOCALAPPDATA%\\NewsEditor 에 저장됩니다(배포본 폴더를 바꿔도 이어짐).',
    '네트워크: 쓰지 않습니다. 미디어를 외부로 보내지 않습니다. 원본 파일은 읽기만 합니다.',
    '포트: 기본 4310. 다른 프로그램이 쓰고 있으면 4311~4320 중 빈 포트로 엽니다(NRS_PORT 환경 변수로 지정 가능).',
    '확인: package-manifest.json 에 파일마다 SHA-256이 있습니다. 복사한 뒤 바뀌었는지 확인할 때 씁니다.',
    '',
    `포함된 도구: Node ${m.tools.node} · ${m.tools.ffmpeg || 'ffmpeg 버전 확인 못 함'} · ${m.tools.melt || 'melt 버전 확인 못 함'}`,
    '라이선스: THIRD_PARTY_NOTICES.md 와 runtime\\shotcut 의 COPYING.txt·LICENSE 를 함께 배포해야 합니다.',
    '          Shotcut·FFmpeg(GPL)를 함께 배포하므로, 사내 배포 전에 라이선스 의무(소스 제공 등)를 확인하세요(미확정 — DECISIONS D-058).',
    '포함하지 않은 것: 연구용 DeepFilterNet(기본 사용 승인 전), 시험 파일, 사내 영상.',
    '',
  ].join('\r\n');
}

export async function buildPackage(opts) {
  const audit = auditRepository(REPO);
  if (audit.findings?.length) throw new Error(`생성형 처리 금지 감사에 걸려 배포본을 만들지 않습니다: ${JSON.stringify(audit.findings.slice(0, 3))}`);
  const shotcut = findShotcut(opts.shotcut);
  const nodeExe = path.resolve(opts.node);
  if (!fs.existsSync(nodeExe)) throw new Error(`node.exe가 없습니다: ${nodeExe}`);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const git = (args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim();
  const commit = git(['rev-parse', '--short=12', 'HEAD']);
  const dirty = git(['status', '--porcelain', '--', ...CODE_DIRS, ...TOP_FILES]) !== '';
  const name = opts.name || `NewsEditor-${pkg.version}-${commit}`;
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
    fs.mkdirSync(path.join(tmp, 'runtime'), { recursive: true });
    fs.copyFileSync(nodeExe, path.join(tmp, 'runtime', 'node.exe'));
    fs.cpSync(shotcut, path.join(tmp, 'runtime', 'shotcut'), { recursive: true });
    fs.writeFileSync(path.join(tmp, FALLBACK_BAT), launcherText());
    if (opts.exe !== false) compileLauncher(path.join(tmp, APP_EXE));
    const manifest = {
      name, version: pkg.version, git_commit: commit, git_dirty: dirty, built_at: new Date().toISOString(),
      tools: {
        node: process.versions.node === toolVersion(nodeExe, ['--version'])?.replace(/^v/, '') ? process.versions.node : toolVersion(nodeExe, ['--version']),
        ffmpeg: toolVersion(path.join(shotcut, 'ffmpeg.exe'), ['-hide_banner', '-version']),
        melt: toolVersion(path.join(shotcut, 'melt.exe'), ['--version']),
        shotcut_dir: shotcut,
      },
      no_generation_audit: { findings: 0 },
      excluded: ['app/bin/*.exe (연구용 DeepFilterNet — 기본 사용 승인 전)'],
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
    return { files: manifest.files.length, engine: st.engine, log: log.trim() };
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
      console.log(`확인: manifest 해시 ${v.files}개 일치 · 포함된 node로 서버 실행 · 엔진 ${v.engine.shotcutDir}`);
    }
  } catch (e) {
    console.error(`배포본을 만들지 못했습니다: ${e.message}`);
    process.exit(1);
  }
}
