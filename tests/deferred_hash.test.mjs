// 원본 SHA-256 확인을 열기 뒤로(D-054): 열기는 해시를 기다리지 않고, 렌더·저장은 확인이 끝난 뒤에만. 확인 전에는 '확인됨'이 아니다
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { addSource, createProject, validateProject } from '../engine/project_store.mjs';
import { requireTool } from '../engine/tools.mjs';
import { shotWorkingSource } from '../app/lib/restore_source.mjs';

process.env.NRS_TEST_HASH_DELAY_MS = '700'; // 이 파일의 서비스만(시험 파일마다 프로세스가 따로)
const { createRestoreService } = await import('../app/lib/restore_api.mjs');

let ctx, workDir, server, base, shots;
before(async () => {
  ctx = await makeContext();
  workDir = path.join(ctx.dir, 'work');
  shots = { fileshot: { id: 'fileshot', label: 'FILE', source: 'file', video: [{ file: ctx.files.video, frames: 299 }], channels: [] } };
  const handle = createRestoreService({ workDir, getShot: (n) => shots[n] || null });
  server = http.createServer(async (req, res) => { if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end(); });
  server.keepAliveTimeout = 120000;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server?.close(); if (ctx) cleanupContext(ctx); });

async function call(p, body) {
  const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
async function until(fn, what) {
  for (let i = 0; i < 400; i++) { const s = (await call('/api/restore/state')).body; if (fn(s)) return s; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error(`기다림 초과: ${what}`);
}

test('DH 확인 전(SHA-256 없음) 원본은 validateProject가 확인됨으로 보지 않는다', async () => {
  const p = createProject('x');
  await addSource(p, ctx.files.stereo, { hashPending: true });
  assert.equal(p.sources[0].sha256, null);
  for (const deep of [false, true]) {
    const v = await validateProject(p, { deep });
    assert.equal(v.ok, false);
    assert.equal(v.issues[0].code, 'SOURCE_UNVERIFIED');
  }
});

test('DH shotWorkingSource deferHash: 값은 null로 바로 돌려주고 hashing이 실제 해시를 준다', async () => {
  const tools = { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') };
  const fracs = [];
  const r = await shotWorkingSource(shots.fileshot, path.join(workDir, 'src'), tools, () => {}, { deferHash: true, onHash: (f) => fracs.push(f) });
  assert.equal(r.sha256, null);
  assert.deepEqual(r.origin.map((o) => o.sha256), [null]);
  const h = await r.hashing;
  const want = await sha256File(ctx.files.video);
  assert.equal(h.sha256, want);
  assert.equal(h.origin[0].sha256, want);
  // 미루지 않으면 예전처럼 해시를 기다려 돌려준다
  const now = await shotWorkingSource(shots.fileshot, path.join(workDir, 'src'), tools);
  assert.equal(now.sha256, want);
  assert.equal(now.hashing, undefined);
});

test('DH 열기는 확인을 기다리지 않음 → 렌더는 확인 뒤 시작, 보고서 원본 해시 = 실제', async () => {
  const before = await sha256File(ctx.files.video);
  const r = await call('/api/restore/new-shot', { name: 'fileshot' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const src = r.body.project.sources[0];
  assert.equal(src.sha256, null, '열기가 해시를 기다림');
  assert.ok(src.key, '캐시 이름(key)이 없음');
  assert.equal(r.body.validation.pending, true);
  assert.equal(r.body.validation.ok, false, '확인 전인데 확인됨으로 표시');
  assert.ok(r.body.hashing && !r.body.hashing.done);
  // 확인 중에 렌더를 누르면 기다렸다가 렌더한다
  await call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 30 } });
  const out = path.join(ctx.dir, 'dh_out.mov');
  const rr = await call('/api/restore/render', { output: out });
  assert.equal(rr.status, 200, JSON.stringify(rr.body));
  assert.equal(rr.body.job.phase, 'hashing');
  const done = await until((s) => s.job?.finished, '렌더');
  assert.equal(done.job.ok, true, JSON.stringify(done.job.error));
  assert.equal(done.job.report.sources[0].sha256_before, before);
  assert.ok(done.job.report.sources.every((x) => x.unchanged));
  assert.equal(done.project.sources[0].sha256, before);
  assert.equal(done.project.sources[0].key, src.key, '확인 뒤 캐시 이름이 바뀜');
  assert.equal(done.project.sources[0].origin[0].sha256, before);
  assert.equal(done.validation.ok, true);
  assert.equal(done.hashing, null);
  assert.ok(done.project.history.some((h) => h.action === 'source_hashed' && h.sha256 === before && h.deferred));
  assert.equal(await sha256File(ctx.files.video), before, '원본이 바뀜');
});

test('DH 파일 불러오기(add)도 바로 열고, 작업 저장은 확인이 끝난 해시로', async () => {
  const before = await sha256File(ctx.files.stereo);
  const r = await call('/api/restore/add', { paths: [ctx.files.stereo] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const i = r.body.workspace.items.findIndex((x) => path.basename(x.path) === path.basename(ctx.files.stereo));
  assert.equal(r.body.workspace.active, i);
  assert.equal(r.body.project.sources[0].sha256, null);
  assert.equal(r.body.validation.pending, true);
  // 저장은 확인이 끝날 때까지 기다린다 — 저장본에 null이 들어가지 않는다
  const sv = await call('/api/restore/session/save', {});
  assert.equal(sv.status, 200, JSON.stringify(sv.body));
  const saved = JSON.parse(fs.readFileSync(path.join(workDir, 'restore-session.json'), 'utf8'));
  for (const it of saved.items) assert.match(it.project.sources[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(saved.items[i].project.sources[0].sha256, before);
  assert.equal(sv.body.validation.ok, true);
  await call('/api/restore/exit', { save: false });
});

test('DH 확인 중 원본이 바뀌면 확인 실패 → 렌더 거부', async () => {
  const copy = path.join(ctx.dir, 'changing.wav');
  fs.copyFileSync(ctx.files.stereo, copy);
  const r = await call('/api/restore/add', { paths: [copy] });
  assert.equal(r.body.validation.pending, true);
  fs.appendFileSync(copy, Buffer.alloc(16)); // 확인(지연 700ms)이 끝나기 전에 원본이 바뀜
  const s = await until((x) => x.hashing?.done, '확인 실패');
  assert.equal(s.validation.ok, false);
  assert.equal(s.validation.issues[0].code, 'SOURCE_CHANGED');
  assert.equal(s.project.sources[0].sha256, null, '바뀐 원본의 해시를 기준으로 기록함');
  const bad = path.join(ctx.dir, 'changing_out.wav');
  await call('/api/restore/render', { output: bad });
  const j = await until((x) => x.job?.output === bad && x.job.finished, '렌더 거부');
  assert.equal(j.job.ok, false);
  assert.equal(j.job.error.code, 'SOURCE_CHANGED');
});
