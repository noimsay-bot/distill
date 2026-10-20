// 작업자 실패 뒤 정리(D-051): 영상 처리 작업자가 실패해도 렌더가 오류로 끝나고, 남는 스레드·ffmpeg·연결이 없어 프로세스가 스스로 끝난다.
// 멈춤 자체를 잡아야 하므로 별도 프로세스(worker_failure_child.mjs)로 돌리고, 제한 시간 안에 스스로 끝나는지 본다.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';

const child = fileURLToPath(new URL('./worker_failure_child.mjs', import.meta.url));
let ctx;
before(async () => {
  ctx = await makeContext();
});
after(() => ctx && cleanupContext(ctx));

function runChild(fault, dir) {
  return new Promise((resolve) => {
    const env = { ...process.env, NRS_THREADS: '2', NRS_TEST_FAULT: fault };
    const c = spawn(process.execPath, [child, ctx.files.video422, dir], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', timedOut = false;
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => {
      timedOut = true;
      c.kill();
    }, 120000);
    c.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, out, err });
    });
  });
}

for (const [fault, why] of [
  ['worker-clone', '작업자 만들기 실패(workerData 복제 불가, DataCloneError) — 2026-10-20 멈춤 재현'],
  ['worker-crash', '작업자 스레드가 처리 중 잡히지 않는 예외로 죽음'],
]) {
  test(`D-051 ${fault}: ${why} → 렌더 오류, 출력·임시 파일 없음, 프로세스 정상 종료`, async (t) => {
    const dir = path.join(ctx.dir, fault);
    fs.mkdirSync(dir);
    const before = await sha256File(ctx.files.video422);
    const r = await runChild(fault, dir);
    assert.equal(r.timedOut, false, `제한 시간 안에 끝나지 않음(작업자·ffmpeg·연결이 남음)\n${r.out}\n${r.err}`);
    assert.equal(r.code, 0, r.err);
    const res = JSON.parse(r.out);
    assert.equal(res.direct.ok, false, JSON.stringify(res.direct));
    assert.ok(res.job, '렌더 작업이 끝나지 않음');
    assert.equal(res.job.ok, false, JSON.stringify(res.job));
    assert.ok(res.job.error?.code && res.job.error.message, JSON.stringify(res.job.error));
    assert.deepEqual(res.leftover, []);
    assert.equal(await sha256File(ctx.files.video422), before);
    t.diagnostic(JSON.stringify({ direct: res.direct.code, job: res.job.error }));
  });
}
