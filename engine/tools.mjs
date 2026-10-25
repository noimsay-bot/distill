// 외부 도구 탐지와 안전한 실행 (shell 문자열 결합 없이 인수 배열로만 실행 — DEVELOPMENT_SPEC §10)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

function candidates(name) {
  const list = [];
  const envKey = `NRS_${name.toUpperCase()}`; // 사용자가 직접 지정: NRS_FFMPEG, NRS_FFPROBE
  if (process.env[envKey]) list.push(process.env[envKey]);
  if (process.platform === 'win32') {
    list.push(path.join('C:/Program Files/Shotcut', exe(name)));
    list.push(path.join(os.homedir(), 'AppData/Local/Programs/Shotcut', exe(name)));
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) list.push(path.join(dir, exe(name)));
  return list;
}

export function findTool(name) {
  for (const c of candidates(name)) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

export class EngineError extends Error {
  // code: 기계용 코드, exitCode: CLI 종료 코드(§5.3)
  constructor(code, message, exitCode = 2, detail = undefined) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    this.detail = detail;
  }
}

export function requireTool(name) {
  const p = findTool(name);
  if (!p) throw new EngineError('TOOL_MISSING', `${name}를 찾지 못했습니다. Shotcut을 설치하거나 NRS_${name.toUpperCase()} 환경 변수로 경로를 지정하세요.`, 3);
  return p;
}

// 백그라운드 작업(표시용 프록시·개요 썸네일·파형)의 외부 프로세스 우선순위를 낮춘다(D-086) — 첫 화면·탐색·보정 미리보기·렌더가 CPU를 먼저 쓰게.
// 결과는 같고 순서만 양보한다. 실패해도(권한 등) 무시 — 우선순위만 그대로일 뿐이다
export function lowerPriority(child) {
  try { if (child?.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  return child;
}

// 인수 배열로 실행. stdout은 Buffer 또는 문자열, stderr는 문자열(최근 64KB). background = 낮은 우선순위(lowerPriority)
export function run(file, args, { timeoutMs = 0, binary = false, signal, onStderr, background = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    if (background) lowerPriority(p);
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => {
      err = (err + d).slice(-65536);
      onStderr?.(String(d));
    });
    const timer = timeoutMs ? setTimeout(() => p.kill(), timeoutMs) : null;
    let failed = null;
    p.on('error', (e) => {
      if (timer) clearTimeout(timer);
      // 취소(AbortError)는 프로세스를 끝내라고 한 직후에 온다 — 끝날 때까지 기다린 뒤 알린다(Windows에서 아직 출력 파일을 잡고 있으면 부르는 쪽이 지우지 못한다)
      if (p.pid != null && p.exitCode == null && p.signalCode == null) failed = e;
      else reject(e);
    });
    p.on('close', (code, sig) => {
      if (timer) clearTimeout(timer);
      if (failed) return reject(failed);
      const buf = Buffer.concat(out);
      resolve({ code, signal: sig, stdout: binary ? buf : buf.toString('utf8'), stderr: err });
    });
  });
}
