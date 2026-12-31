// npm test와 npm run test:log가 같은 파일을 같은 순서로 실행한다.
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

export function testGroups(root, platform = process.platform) {
  const files = fs.readdirSync(path.join(root, 'tests'), { recursive: true, withFileTypes: true })
    .filter(d => d.isFile() && d.name.endsWith('.test.mjs'))
    .map(d => path.relative(root, path.join(d.parentPath ?? d.path, d.name)).replaceAll('\\', '/'))
    .sort();
  if (!files.length) throw new Error('실행할 시험 파일이 없습니다.');
  if (platform !== 'win32') return [files];
  // 설치·재설치·제거를 먼저 끝낸다. P2와 재생 구간의 낮은 우선순위 변환도 다른 인코더와 겹치지 않게 한다
  // (SEG-8은 혼자 2.5초인데 함께 돌면 60초 안에 시작하지 못할 때가 있었다).
  const serial = ['tests/package.test.mjs', 'tests/p2_direct.test.mjs', 'tests/proxy_segments.test.mjs'];
  for (const file of serial) if (!files.includes(file)) throw new Error('필수 시험 파일이 없습니다. ' + file);
  const parallel = files.filter(f => !serial.includes(f));
  return [...serial.map(file => [file]), parallel].filter(group => group.length);
}

export function summarize(text, code, signal) {
  const plain = stripVTControlCharacters(text);
  const read = key => Number(plain.match(new RegExp('^ℹ ' + key + ' (\\d+)', 'm'))?.[1] ?? NaN);
  const counts = Object.fromEntries(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map(k => [k, read(k)]));
  const complete = Object.values(counts).every(Number.isFinite) && counts.tests > 0;
  const runner_errors = (plain.match(/Unable to deserialize|ERR_TEST_FAILURE|failureType: '(?!testCodeFailure)[a-zA-Z]+/g) || []).length;
  return { exit_code: code || (signal || !complete || counts.fail || counts.cancelled ? 1 : 0), signal, ...counts, runner_errors };
}

export function totals(results) {
  const sum = k => results.reduce((n, r) => n + r[k], 0);
  return {
    exit_code: results.find(r => r.exit_code)?.exit_code ?? 0, signal: results.find(r => r.signal)?.signal ?? null,
    tests: sum('tests'), pass: sum('pass'), fail: sum('fail'), cancelled: sum('cancelled'),
    skipped: sum('skipped'), todo: sum('todo'), runner_errors: sum('runner_errors'),
  };
}
