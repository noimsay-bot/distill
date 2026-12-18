// 편집 화면 작업의 저장(D-165): 저장하고 끝내면 다음 실행에 이어지고, 저장하지 않으면 빈 화면, 꺼지면 마지막 모습 그대로. 접속 번호(포트)와 무관
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createWorkStore } from '../app/lib/work_store.mjs';

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-work-')); });
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const pageCode = fs.readFileSync(new URL('../app/public/work.js', import.meta.url), 'utf8');

// 화면 흉내: 접속 번호마다 따로인 localStorage + 서버 저장본
function page(store, ls) {
  const sent = [], window = {};
  const ctx = vm.createContext({ window, Date, JSON, Object, Number, String, Promise, clearTimeout, setTimeout,
    localStorage: { getItem: (k) => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k) },
    fetch: async (p, o) => { sent.push(p); return store.save(JSON.parse(o.body)); } });
  vm.runInContext(store.script(), ctx);
  vm.runInContext(pageCode, ctx);
  return { work: window.nrsWork, sent, set: (k, v) => { ls.set(k, JSON.stringify(v)); window.nrsWork.touch(k); }, get: (k) => JSON.parse(ls.get(k) ?? 'null') };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('WK-1 저장본: 다시 열어도 같고, 늦게 온 옛 내용은 버리고, 모르는 키는 담지 않는다', () => {
  const f = path.join(dir, 'a', 'work.json'), s = createWorkStore(f);
  assert.equal(s.get(), null);
  assert.equal(s.save({ at: 20, work: { 'nrs.seq': [{ id: 1 }], 'nrs.theme': 'dark' } }), true);
  assert.equal(s.save({ at: 10, work: { 'nrs.seq': [] } }), false);
  assert.deepEqual(createWorkStore(f).get(), { at: 20, work: { 'nrs.seq': [{ id: 1 }] } });
  assert.throws(() => s.save({ at: 30 }), /올바르지/);
  s.clear();
  assert.equal(createWorkStore(f).get().work, null);
  fs.writeFileSync(f, '{깨짐');
  assert.equal(createWorkStore(f).get(), null);
  const x = createWorkStore(path.join(dir, 'x.json'));
  x.save({ at: 1, work: { 'nrs.seq': [{ name: '</script>' }] } });
  assert.doesNotMatch(x.script(), /<\/script/);
});

test('WK-2 다른 포트로 켜도 이어지고, 저장 안 하고 끝내면 어느 포트든 빈 화면, 설정은 그대로', async () => {
  const f = path.join(dir, 'b.json'), A = new Map([['nrs.theme', '"dark"']]), B = new Map([['nrs.seq', '[{"id":9,"name":"옛것"}]'], ['nrs.exqueue', '[{"id":"q"}]']]);
  const a = page(createWorkStore(f), A);
  a.set('nrs.seq', [{ id: 1, name: '가' }]);
  a.set('nrs.seqio', { in: 3, out: 8 });
  await wait(400); // 강제로 꺼져도 남는 것
  assert.equal(a.sent.length, 1, '바뀐 것을 모아 한 번에 보낸다');
  const b = page(createWorkStore(f), B);
  assert.deepEqual([b.get('nrs.seq'), b.get('nrs.seqio'), b.get('nrs.exqueue')], [[{ id: 1, name: '가' }], { in: 3, out: 8 }, null]);
  assert.deepEqual({ ...b.work.count() }, { clips: 1, marks: 0, queue: 0 });
  // 저장 안 하고 종료: 보내던 것이 끝난 뒤 비운다
  b.set('nrs.seq', [{ id: 2 }]);
  const st = createWorkStore(f);
  await b.work.finish();
  st.clear();
  await wait(400);
  for (const ls of [A, B]) { const p = page(createWorkStore(f), ls); assert.equal(p.work.count().clips, 0); assert.equal(p.get('nrs.seqio'), null); }
  assert.equal(A.get('nrs.theme'), '"dark"');
});

test('WK-3 서버에 닿지 못한 마지막 편집은 화면 저장소에서, 옛 버전의 타임라인은 첫 실행에 그대로 잇는다', async () => {
  const f = path.join(dir, 'c.json'), L = new Map([['nrs.seq', '[{"id":1}]']]);
  const p = page(createWorkStore(f), L);
  assert.equal(p.work.count().clips, 1);
  await wait(20);
  assert.equal(createWorkStore(f).get().work['nrs.seq'].length, 1, '첫 실행에 파일로 옮긴다');
  L.set('nrs.seq', '[{"id":1},{"id":2}]');
  L.set('nrs.workat', String(Date.now() + 5));
  assert.equal(page(createWorkStore(f), L).work.count().clips, 2);
});

test('WK-4 실제 서버: 보낸 작업이 첫 스크립트로 돌아오고, 저장 안 하고 종료하면 서버가 끝나며 비운다', async () => {
  const data = path.join(dir, 'srv'), port = 20000 + Math.floor(Math.random() * 20000), base = `http://127.0.0.1:${port}`;
  const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return r.json(); };
  const run = async () => {
    const p = spawn(process.execPath, [fileURLToPath(new URL('../app/server.mjs', import.meta.url)), '--no-open', '--port', String(port)], { env: { ...process.env, LOCALAPPDATA: data }, windowsHide: true, stdio: 'ignore' });
    const ended = new Promise((r) => p.once('exit', r));
    for (let i = 0; i < 100; i++) { try { await fetch(`${base}/api/state`); break; } catch { await wait(100); } }
    return { p, ended, script: await (await fetch(`${base}/api/work.js`)).text() };
  };
  const work = { 'nrs.seq': [{ id: 1, name: '가', in: 0, out: 9, frames: 10 }], 'nrs.seqpos': 4 };
  let s = await run();
  try {
    assert.match(s.script, /NRS_WORK0 = null/);
    assert.deepEqual(await post('/api/work', { at: 5, work }), { ok: true });
    const refused = await post('/api/restore/exit', { save: true, work: { at: 4, work: { 'nrs.seq': [] } } });
    assert.match(refused.error, /더 최근의 편집/);
    assert.match(await (await fetch(base + '/api/work.js')).text(), /"name":"가"/);
    assert.equal((await post('/api/restore/exit', { save: true, work: { at: 6, work } })).saved, true);
    assert.equal(await s.ended, 0);
    s = await run();
    assert.match(s.script, /"name":"가"/);
    await post('/api/restore/exit', { save: false });
    assert.equal(await s.ended, 0);
    s = await run();
    assert.match(s.script, /"work":null/);
  } finally { s.p.kill(); await s.ended; }
});
