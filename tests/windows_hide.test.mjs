// 터미널 창이 뜨지 않게(D-153): 실행 파일(DISTILL.exe)은 서버를 콘솔 없이 띄운다. 콘솔 없는 프로세스가 콘솔 프로그램(ffmpeg·ffprobe·melt·powershell·node)을
// windowsHide 없이 띄우면 Windows가 새 터미널 창을 만든다 — 앱·엔진의 모든 프로세스 실행에 windowsHide: true가 있어야 한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.mjs') ? [path.join(dir, e.name)] : []);

// child_process에서 가져온 이름(as로 바꾼 이름 포함)으로 부른 곳의 인수 전체(괄호 짝 맞춤)
export function launchCalls(src) {
  const names = new Set();
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?child_process['"]/g))
    for (const part of m[1].split(',')) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if (['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'].includes(orig)) names.add(alias || orig);
    }
  for (const m of src.matchAll(/import\s+(?:\*\s+as\s+)?(\w+)\s+from\s*['"](?:node:)?child_process['"]/g)) for (const n of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) names.add(`${m[1]}.${n}`);
  const out = [];
  for (const name of names) {
    const re = new RegExp(`(?<![\\w.])${name.replace('.', '\\.')}\\(`, 'g');
    for (const m of src.matchAll(re)) {
      let i = m.index + m[0].length, depth = 1, q = null;
      for (; i < src.length && depth; i++) {
        const c = src[i];
        if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
        if (c === "'" || c === '"' || c === '`') q = c;
        else if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      out.push({ name, line: src.slice(0, m.index).split('\n').length, args: src.slice(m.index + m[0].length, i - 1) });
    }
  }
  return out;
}

test('HIDE 앱·엔진·CLI의 모든 프로세스 실행에 windowsHide(터미널 창 안 뜸)', () => {
  const bad = [];
  let n = 0;
  for (const f of ['app', 'engine', 'cli'].flatMap((d) => files(path.join(REPO, d)))) {
    for (const c of launchCalls(fs.readFileSync(f, 'utf8'))) {
      n++;
      // windowsHide: false는 일부러 창을 보이는 GUI 프로그램(Shotcut·탐색기)만 — 이름을 적어 둔다
      if (!/windowsHide\s*:\s*true/.test(c.args) && !(/windowsHide\s*:\s*false/.test(c.args) && /SHOTCUT|explorer\.exe|browser/.test(c.args))) bad.push(`${path.relative(REPO, f)}:${c.line} ${c.name}`);
    }
  }
  assert.ok(n > 20, `찾은 실행이 너무 적음(${n}) — 검사가 고장남`);
  assert.deepEqual(bad, []);
});

test('HIDE 검사기: 여러 줄·as 이름·문자열 속 괄호', () => {
  const src = `import { spawn as sp, execFileSync } from 'node:child_process';\nsp('a', [')'], {\n  stdio: 'pipe',\n  windowsHide: true,\n});\nexecFileSync('b', ['x'])`;
  const c = launchCalls(src);
  assert.equal(c.length, 2);
  assert.match(c.find((x) => x.name === 'sp').args, /windowsHide: true/);
  assert.equal(c.find((x) => x.name === 'execFileSync').line, 6);
});
