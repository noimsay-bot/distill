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
  const st = (await b.call('/api/restore/state')).body;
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
