// D-174. 설치 시험은 한 번만 실행하며 앞 묶음에서 생긴 실패를 뒤 묶음의 성공으로 지우지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, testGroups, totals } from '../tools/test-suite.mjs';

test('Windows 설치 시험은 별도 실행하고 전체 파일을 빠짐없이 한 번씩 실행', () => {
  const root = process.cwd();
  const groups = testGroups(root, 'win32');
  assert.equal(groups.length, 4);
  assert.deepEqual(groups[0], ['tests/package.test.mjs']);
  assert.deepEqual(groups[1], ['tests/p2_direct.test.mjs']);
  assert.deepEqual(groups[2], ['tests/proxy_segments.test.mjs']);
  assert.ok(groups[3].includes('tests/test_suite.test.mjs'));
  const all = groups.flat();
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual(all.sort(), testGroups(root, 'linux').flat());
});

test('설치와 일반 시험 집계 — 앞 단계 실패, 신호 종료, 요약 누락을 성공으로 보고하지 않음', () => {
  const report = (n, fail) => `ℹ tests ${n}\nℹ pass ${n - fail}\nℹ fail ${fail}\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n`;
  const initial = summarize(report(5, 1), 1, null), rest = summarize(report(20, 0), 0, null);
  const result = totals([initial, rest]);
  assert.deepEqual([result.tests, result.pass, result.fail, result.exit_code], [25, 24, 1, 1]);
  assert.equal(totals([rest, rest]).exit_code, 0);
  assert.equal(summarize('', 0, null).exit_code, 1);
  assert.equal(summarize('', null, 'SIGTERM').exit_code, 1);
  assert.equal(totals([rest, summarize(report(1, 0), 3, null)]).exit_code, 3);
});
