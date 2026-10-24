// 필수 품질 판정 실행기(D-082): `npm run test:quality` → tests/quality/*.quality.mjs
// 일반 회귀(npm test)의 통과와 따로 판정한다. 결과:
//   PASS(종료 0)       모든 품질 시험 실행·통과
//   FAIL(종료 1)       하나라도 기준 미달·오류
//   NOT_RUN(종료 3)    엔진·자료가 없어 하나라도 건너뜀 — 합격이 아니다(미실행/미검증)
// todo는 쓰지 않는다(쓰면 INCOMPLETE, 종료 3). 결과 요약을 test-media/quality/에 JSON으로 남긴다(git 제외 폴더).
import fs from 'node:fs';
import path from 'node:path';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(ROOT, 'tests', 'quality');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.quality.mjs')).map((f) => path.join(dir, f));
const results = [];
const stream = run({ files, concurrency: 1, timeout: 60 * 60 * 1000 });
stream.on('test:stdout', (d) => process.stdout.write(d.message));
stream.on('test:stderr', (d) => process.stderr.write(d.message));
for await (const ev of stream) {
  if (ev.type !== 'test:pass' && ev.type !== 'test:fail') continue;
  const d = ev.data;
  if (d.details?.type === 'suite' || d.nesting > 0) continue;
  const status = ev.type === 'test:fail' ? 'fail' : d.skip !== undefined ? 'skip' : d.todo !== undefined ? 'todo' : 'pass';
  const err = d.details?.error;
  results.push({ name: d.name, file: path.relative(ROOT, d.file || ''), status, ms: Math.round(d.details?.duration_ms || 0), ...(status === 'skip' && { reason: d.skip }), ...(err && { error: String(err.cause?.message || err.message).slice(0, 2000) }) });
  console.log(`${{ pass: '✔ 통과', fail: '✖ 실패', skip: '﹣ 미실행', todo: '⚠ todo' }[status]}  ${d.name}${status === 'skip' ? ` — ${d.skip}` : ''}`);
}
const count = (s) => results.filter((r) => r.status === s).length;
const verdict = !results.length ? 'NOT_RUN' : count('fail') ? 'FAIL' : count('skip') ? 'NOT_RUN' : count('todo') ? 'INCOMPLETE' : 'PASS';
const summary = { verdict, at: new Date().toISOString(), node: process.version, counts: { pass: count('pass'), fail: count('fail'), skip: count('skip'), todo: count('todo') }, results };
const outDir = path.join(ROOT, 'test-media', 'quality');
fs.mkdirSync(outDir, { recursive: true });
const file = path.join(outDir, `quality-${summary.at.replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(file, JSON.stringify(summary, null, 2));
console.log(`\n품질 판정: ${{ PASS: '합격', FAIL: '불합격', NOT_RUN: '미실행(미검증 — 합격 아님)', INCOMPLETE: '미완료(todo — 합격 아님)' }[verdict]}  통과 ${summary.counts.pass} · 실패 ${summary.counts.fail} · 미실행 ${summary.counts.skip} · todo ${summary.counts.todo}\n보고서: ${path.relative(ROOT, file)}`);
process.exitCode = { PASS: 0, FAIL: 1, NOT_RUN: 3, INCOMPLETE: 3 }[verdict];
