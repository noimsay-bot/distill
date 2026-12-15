// 복구 화면 작업 목록: 여러 파일 누적 → 파일마다 설정 유지 → 종료 때 저장하면 다음 실행에 이어서, 저장 안 하면 초기화
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createRestoreService } from '../app/lib/restore_api.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';

let ctx, workDir;
const servers = [];
before(async () => {
  ctx = await makeContext();
  workDir = path.join(ctx.dir, 'work');
});
after(() => {
  for (const s of servers) s.close();
  if (ctx) cleanupContext(ctx);
});

// 서버 한 번 실행 = 서비스 하나(종료하면 onExit이 불린다)
async function start() {
  const exits = [];
  const handle = createRestoreService({ workDir, onExit: () => exits.push(Date.now()) });
  const server = http.createServer(async (req, res) => {
    if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, body) => {
    const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { call, exits, close: () => server.close() };
}
const names = (v) => v.workspace.items.map((x) => path.basename(x.path));
// 원본 SHA-256 확인은 열기 뒤에 돈다(D-054) — 끝날 때까지 상태를 다시 읽는다
async function settled(call) {
  for (let i = 0; i < 200; i++) {
    const s = (await call('/api/restore/state')).body;
    if (!s.hashing) return s;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('원본 확인이 끝나지 않음');
}

test('WS 여러 파일 누적 → 전환해도 파일마다 설정 유지 → 저장하면 다음 실행에 이어서', async () => {
  const { video, stereo, noisy } = ctx.files;
  const before = await Promise.all([video, stereo, noisy].map(sha256File));
  const a = await start();

  const added = await a.call('/api/restore/add', { paths: [stereo, noisy] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(names(added.body), [path.basename(stereo), path.basename(noisy)]);
  assert.equal(added.body.workspace.active, 0);
  assert.equal(added.body.workspace.dirty, true);
  // 두 번째 불러오기는 누적되고, 이미 있는 파일은 건너뛴다
  const more = await a.call('/api/restore/add', { paths: [noisy, video] });
  assert.deepEqual(names(more.body), [stereo, noisy, video].map((x) => path.basename(x)));
  assert.equal(more.body.workspace.active, 2, '새로 더한 첫 파일이 열림');

  // 1번 파일에 음성 복구를 켜고 다른 파일로 갔다 와도 그대로
  await a.call('/api/restore/select', { index: 1 });
  assert.equal((await a.call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 40 } })).status, 200);
  const sw = await a.call('/api/restore/select', { index: 0 });
  assert.equal(path.basename(sw.body.project.sources[0].path), path.basename(stereo));
  assert.equal(sw.body.project.clips[0].filters.find((f) => f.id === 'audio_restore').enabled, false);
  const back = await a.call('/api/restore/select', { index: 1 });
  const af = back.body.project.clips[0].filters.find((f) => f.id === 'audio_restore');
  assert.equal(af.enabled, true);
  assert.equal(af.params.strength, 40);
  assert.deepEqual(back.body.workspace.items[1].effects, ['audio_restore']);
  assert.equal((await a.call('/api/restore/select', { index: 9 })).body.code, 'BAD_PARAM');

  // 종료(저장) → 저장본이 남고 서버 종료 신호
  const ex = await a.call('/api/restore/exit', { save: true });
  assert.equal(ex.body.saved, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(a.exits.length, 1);
  assert.ok(fs.existsSync(path.join(workDir, 'restore-session.json')));
  a.close();

  // 다음 실행: 목록·열린 파일·설정이 이어지고, 원본은 다시 확인(SHA-256)한다
  const b = await start();
  const st0 = (await b.call('/api/restore/state')).body;
  // 크기·시각은 바로 확인하고 SHA-256 비교는 뒤에서 — 그동안은 '확인됨'이 아니다
  assert.ok(st0.validation.pending || st0.validation.ok, JSON.stringify(st0.validation));
  const st = await settled(b.call);
  assert.deepEqual(names(st), [stereo, noisy, video].map((x) => path.basename(x)));
  assert.equal(st.workspace.active, 1);
  assert.equal(st.workspace.dirty, false);
  assert.equal(st.validation.ok, true);
  assert.equal(st.project.clips[0].filters.find((f) => f.id === 'audio_restore').params.strength, 40);
  assert.ok(st.info?.audio.length, '미디어 정보를 다시 읽음');

  // 종료(저장 안 함) → 저장본 삭제, 다음 실행은 빈 목록
  assert.equal((await b.call('/api/restore/exit', { save: false })).body.saved, false);
  assert.equal(fs.existsSync(path.join(workDir, 'restore-session.json')), false);
  b.close();
  const c = await start();
  const empty = (await c.call('/api/restore/state')).body;
  assert.equal(empty.workspace.items.length, 0);
  assert.equal(empty.project, null);
  c.close();

  assert.deepEqual(await Promise.all([video, stereo, noisy].map(sha256File)), before, '원본이 바뀜');
});

test('WS 없는 파일은 실패 목록으로 알리고 나머지는 더한다', async () => {
  const a = await start();
  const r = await a.call('/api/restore/add', { paths: [path.join(ctx.dir, 'none.wav'), ctx.files.stereo] });
  assert.equal(r.status, 200);
  assert.equal(r.body.failed.length, 1);
  assert.deepEqual(names(r.body), [path.basename(ctx.files.stereo)]);
  assert.equal((await a.call('/api/restore/add', { paths: [] })).body.code, 'BAD_PARAM');
  await a.call('/api/restore/exit', { save: false });
  a.close();
});

test('WS 목록에서 파일 빼기: 다른 파일·열린 파일·마지막 파일, 설정 유지, 저장본에 반영, 원본 그대로', async () => {
  const { video, stereo, noisy } = ctx.files;
  const before = await Promise.all([video, stereo, noisy].map(sha256File));
  const a = await start();
  await a.call('/api/restore/add', { paths: [stereo, noisy, video] });
  await a.call('/api/restore/select', { index: 2 });
  await a.call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 30 } });

  // 열려 있지 않은 앞 파일을 빼면 열린 파일(video)은 그대로, 번호만 당겨진다
  const r1 = await a.call('/api/restore/remove', { index: 0 });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.deepEqual(names(r1.body), [noisy, video].map((x) => path.basename(x)));
  assert.equal(r1.body.workspace.active, 1);
  assert.equal(path.basename(r1.body.project.sources[0].path), path.basename(video));
  assert.equal(r1.body.project.clips[0].filters.find((f) => f.id === 'audio_restore').params.strength, 30, '열린 파일 설정이 사라짐');
  assert.equal(r1.body.workspace.dirty, true);

  // 열린 파일을 빼면 남은 파일(앞)을 연다
  const r2 = await a.call('/api/restore/remove', { index: 1 });
  assert.deepEqual(names(r2.body), [path.basename(noisy)]);
  assert.equal(r2.body.workspace.active, 0);
  assert.equal(path.basename(r2.body.project.sources[0].path), path.basename(noisy));
  assert.equal((await a.call('/api/restore/remove', { index: 5 })).body.code, 'BAD_PARAM');

  // 저장하면 뺀 파일은 다음 실행에 없다
  await a.call('/api/restore/session/save', {});
  a.close();
  const b = await start();
  const st = (await b.call('/api/restore/state')).body;
  assert.deepEqual(names(st), [path.basename(noisy)]);
  // 마지막 파일을 빼면 빈 목록, 열린 파일 없음
  const r3 = await b.call('/api/restore/remove', { index: 0 });
  assert.equal(r3.body.workspace.items.length, 0);
  assert.equal(r3.body.workspace.active, -1);
  assert.equal(r3.body.project, null);
  assert.equal((await b.call('/api/restore/filter', { id: 'audio_restore', enabled: true })).body.code, 'NO_PROJECT');
  await b.call('/api/restore/exit', { save: false });
  b.close();
  assert.deepEqual(await Promise.all([video, stereo, noisy].map(sha256File)), before, '원본이 바뀜');
});

test('WS 렌더 중 종료: 그냥은 거절, 확인(force)하면 렌더를 멈추고 저장하고 끝낸다(D-165)', async () => {
  const a = await start(), out = path.join(ctx.dir, 'exit-while.mov');
  await a.call('/api/restore/add', { paths: [ctx.files.video] });
  await settled(a.call);
  assert.equal((await a.call('/api/restore/render', { output: out })).status, 200);
  assert.equal((await a.call('/api/restore/exit', { save: true })).body.code, 'BUSY');
  assert.equal(a.exits.length, 0);
  assert.equal((await a.call('/api/restore/exit', { save: true, force: true })).body.saved, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(a.exits.length, 1);
  assert.equal(fs.existsSync(out), false, '만들다 만 파일이 남음');
  a.close();
  const b = await start();
  assert.deepEqual(names((await b.call('/api/restore/state')).body), [path.basename(ctx.files.video)]);
  await b.call('/api/restore/exit', { save: false });
  b.close();
});
