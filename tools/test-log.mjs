// 전체 시험을 로그 파일로 남기며 실행(D-082): `npm run test:log [-- 로그 경로]`
// 출력을 화면과 파일에 같이 쓰고, 끝에 실제 종료 코드·요약(통과·실패·건너뜀·todo·실행 오류)을 파일에 적은 뒤 **그 종료 코드로** 끝난다
// (`npm test > log; echo …`처럼 뒤 명령이 종료 코드를 덮어쓰지 않게). 실행 옵션은 npm test와 같다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const logFile = path.resolve(process.argv[2] || path.join(ROOT, 'test-media', 'test-logs', `npm-test-${new Date().toISOString().replace(/[:.]/g, '-')}.log`));
fs.mkdirSync(path.dirname(logFile), { recursive: true });
const out = fs.createWriteStream(logFile);
const args = ['--test', '--test-reporter=spec', 'tests/**/*.test.mjs'];
out.write(`# node ${process.version} ${args.join(' ')}\n# 시작 ${new Date().toISOString()}\n`);
const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
let text = '';
for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { (s === child.stdout ? process.stdout : process.stderr).write(d); out.write(d); text += d; });
child.on('close', (code, signal) => {
  const n = (k) => Number((text.match(new RegExp(`ℹ ${k} (\\d+)`)) || [])[1] ?? NaN);
  const summary = { exit_code: code, signal, tests: n('tests'), pass: n('pass'), fail: n('fail'), cancelled: n('cancelled'), skipped: n('skipped'), todo: n('todo'), runner_errors: (text.match(/Unable to deserialize|ERR_TEST_FAILURE|failureType: '(?!testCodeFailure)[a-zA-Z]+'/g) || []).length };
  out.end(`\n# 끝 ${new Date().toISOString()}\n# EXIT=${code}\n# SUMMARY=${JSON.stringify(summary)}\n`, () => {
    console.log(`\n로그: ${path.relative(ROOT, logFile)} · 종료 코드 ${code} · ${JSON.stringify(summary)}`);
    process.exitCode = code ?? 1;
  });
});
