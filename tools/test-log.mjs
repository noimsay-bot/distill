// 전체 시험과 로그 기록(D-082, D-174). 설치 시험이 실패해도 나머지를 검사하고 실패 코드를 유지한다.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize, testGroups, totals } from './test-suite.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const consoleOnly = process.argv[2] === '--console';
const logFile = consoleOnly ? null : path.resolve(process.argv[2] || path.join(ROOT, 'test-media', 'test-logs', `npm-test-${new Date().toISOString().replace(/[:.]/g, '-')}.log`));
if (logFile) fs.mkdirSync(path.dirname(logFile), { recursive: true });
const out = logFile && fs.createWriteStream(logFile);
out?.write(`# node ${process.version} · 시작 ${new Date().toISOString()}\n`);

const results = [];
for (const files of testGroups(ROOT)) {
  const args = ['--test', '--test-reporter=spec', ...process.argv.slice(3), ...files];
  const title = files.length === 1 ? files[0] : `시험 파일 ${files.length}개`;
  console.log(`\n▶ ${title}`);
  out?.write(`# node ${args.join(' ')}\n`);
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      (stream === child.stdout ? process.stdout : process.stderr).write(chunk);
      out?.write(chunk);
      text += chunk;
    });
  }
  const [code, signal] = await once(child, 'close');
  results.push(summarize(text, code, signal));
  if (signal) break;
}
const summary = totals(results);
process.exitCode = summary.exit_code;
const line = `전체 ${summary.tests}개 · 통과 ${summary.pass}개 · 실패 ${summary.fail}개 · 취소 ${summary.cancelled}개 · 건너뜀 ${summary.skipped}개 · 종료 코드 ${summary.exit_code}`;
console.log('\n' + line);
if (out) {
  out.end(`\n# ${line}\n# 끝 ${new Date().toISOString()}\n# EXIT=${summary.exit_code}\n# SUMMARY=${JSON.stringify(summary)}\n`);
  await once(out, 'finish');
  console.log('로그 파일 ' + path.relative(ROOT, logFile));
}
