// 출력 재사용 검사 도중의 원본 변경(리뷰 후속 R1, research/filmcraft-review-followup-2026-10-25, D-093) 정상 동작 회귀 시험.
// 리뷰 재현 스크립트는 문제가 있으면 성공했다 — 여기서는 검사 도중 같은 크기 변경·삭제·교체·기준 파일 변경을 거부(MEDIA_MISMATCH)하고,
// 취소는 CANCELLED, 그대로면 계속 재사용, 실패 뒤 기존 출력·보고서·프로젝트 해시가 그대로인지 확인한다.
// 시점 제어만 후킹한다: 해당 파일의 SHA-256 읽기(fs.createReadStream)가 시작될 때 시험 소유 복사본을 바꾼다. 해시·stat·검증 결과는 대체하지 않는다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext, settleFiles } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { addSource, createProject, validateProject } from '../engine/project_store.mjs';
import { renderProject, reusableRender } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';

// 시험 서버의 LOCALAPPDATA·작업 폴더는 이 시험 프로세스 전용 임시 폴더(사용자 설정·작업 목록을 건드리지 않음)
const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-race-appdata-'));
process.env.LOCALAPPDATA = appData;
const { createRestoreService } = await import('../app/lib/restore_api.mjs');

let ctx, server, base, handle;
before(async () => {
  ctx = await makeContext();
  handle = createRestoreService({ workDir: path.join(ctx.dir, 'work'), getShot: () => null });
  server = http.createServer(async (req, res) => {
    if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.closeAllConnections();
  server?.close();
  await handle?.close();
  if (ctx) cleanupContext(ctx);
  fs.rmSync(appData, { recursive: true, force: true });
});

async function call(p, body) {
  const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
async function waitJob() {
  for (let i = 0; i < 1200; i++) {
    const { body } = await call('/api/restore/state');
    if (body.job?.finished) return body.job;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('렌더가 끝나지 않음');
}
const copy = (from, name) => { const f = path.join(ctx.dir, name); fs.copyFileSync(from, f); settleFiles([f]); return f; };
// 같은 크기로 내용만 바꾼다(가운데 1바이트 뒤집기)
function flipByte(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    const pos = Math.floor(fs.fstatSync(fd).size / 2), b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, pos); b[0] ^= 0xff; fs.writeSync(fd, b, 0, 1, pos);
  } finally { fs.closeSync(fd); }
}
// 같은 내용의 새 파일로 바꿔 끼운다(파일 번호만 다름 — 내용 해시로는 구별되지 않는 교체)
function replaceSame(file) {
  fs.copyFileSync(file, `${file}.new`);
  fs.renameSync(`${file}.new`, file);
}
// target의 SHA-256 읽기가 시작될 때 한 번 action(시점 제어만)
function onHashStart(target, action) {
  const orig = fs.createReadStream;
  const hook = { fired: false, restore: () => { fs.createReadStream = orig; } };
  fs.createReadStream = function (file, ...args) {
    if (!hook.fired && path.resolve(String(file)) === path.resolve(target)) {
      hook.fired = true;
      action();
    }
    return orig.call(this, file, ...args);
  };
  return hook;
}
async function withHook(target, action, fn) {
  const hook = onHashStart(target, action);
  try { return await fn(); } finally { hook.restore(); assert.ok(hook.fired, `후킹 지점(${path.basename(target)})에 도달하지 않음`); }
}
const enableHighpass = (p) => { const af = p.clips[0].filters.find((f) => f.id === 'audio_restore'); af.enabled = true; af.params.highpass_hz = 80; };
async function wav(name, seconds) {
  const f = path.join(ctx.dir, name);
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`, '-ac', '2', '-c:a', 'pcm_s16le', f]);
  assert.equal(r.code, 0, r.stderr);
  settleFiles([f]);
  return f;
}
// 정상 렌더 한 번 + 재사용 확인. 이후 실패 시험에서 출력·보고서·프로젝트 해시가 그대로인지 볼 기준값
async function rendered(p, name) {
  const out = path.join(ctx.dir, `${name}.mkv`), rp = path.join(ctx.dir, `${name}.restoration_report.json`);
  const t0 = performance.now();
  await renderProject(p, out, { reportPath: rp });
  const renderMs = performance.now() - t0;
  const t1 = performance.now();
  assert.ok((await reusableRender(p, out, rp))?.reused, '그대로면 재사용');
  const reuseMs = performance.now() - t1;
  return { out, rp, renderMs, reuseMs, outSha: await sha256File(out), report: fs.readFileSync(rp, 'utf8'), hashes: JSON.stringify(p.sources.map((s) => [s.sha256, s.audio?.sha256 ?? null])) };
}
function assertIntact(p, r, label) {
  return (async () => {
    assert.equal(await sha256File(r.out), r.outSha, `${label}: 기존 출력 그대로`);
    assert.equal(fs.readFileSync(r.rp, 'utf8'), r.report, `${label}: 보고서 그대로`);
    assert.equal(JSON.stringify(p.sources.map((s) => [s.sha256, s.audio?.sha256 ?? null])), r.hashes, `${label}: 프로젝트 해시를 바뀐 원본으로 고치지 않음`);
  })();
}
const isMismatch = (e) => e.code === 'MEDIA_MISMATCH';

test('RACE 출력 해시 중 주 영상·별도 음성 같은 크기 변경, 앞서 확인한 파일의 뒤늦은 변경 → MEDIA_MISMATCH, 되돌리면 재사용', async () => {
  const src = copy(ctx.files.video, 'race_src.mov');
  const audio = await wav('race_audio.wav', 10);
  const p = createProject('race');
  await addSource(p, src, { audio: { path: audio, sha256: await sha256File(audio) } });
  enableHighpass(p);
  const r = await rendered(p, 'race_out');
  const originals = { [src]: fs.readFileSync(src), [audio]: fs.readFileSync(audio) };
  const restore = () => { for (const [f, b] of Object.entries(originals)) fs.writeFileSync(f, b); settleFiles(Object.keys(originals)); };
  const cases = [
    // 리뷰 재현과 같은 시점: 출력 해시가 시작될 때
    ['주 영상 같은 크기 변경(출력 해시 중)', r.out, () => flipByte(src), src],
    ['별도 음성 같은 크기 변경(출력 해시 중)', r.out, () => flipByte(audio), audio],
    // 주 영상 해시가 끝나고 별도 음성을 해시하기 시작할 때 주 영상을 바꾼다 — 해시 비교로는 못 잡고 상태 지문만 잡는다
    ['앞서 확인한 주 영상 변경(별도 음성 해시 중)', audio, () => flipByte(src), src],
    ['주 영상 삭제(출력 해시 중)', r.out, () => fs.rmSync(src), src],
    ['앞서 확인한 주 영상 삭제(별도 음성 해시 중)', audio, () => fs.rmSync(src), src],
    ['별도 음성 삭제(그 해시 시작 때)', audio, () => fs.rmSync(audio), audio],
    ['주 영상을 같은 내용의 새 파일로 교체(출력 해시 중)', r.out, () => replaceSame(src), src],
    ['별도 음성을 같은 내용의 새 파일로 교체(주 영상 해시 중)', src, () => replaceSame(audio), audio],
  ];
  for (const [label, at, change, changed] of cases) {
    const sizeBefore = fs.statSync(changed).size;
    await withHook(at, change, () => assert.rejects(reusableRender(p, r.out, r.rp), isMismatch, label));
    if (fs.existsSync(changed)) assert.equal(fs.statSync(changed).size, sizeBefore, `${label}: 크기는 같다(크기 비교로는 못 잡는 변경)`);
    await assertIntact(p, r, label);
    restore();
    assert.ok((await reusableRender(p, r.out, r.rp))?.reused, `${label}: 원래 내용으로 돌아오면 다시 재사용`);
  }
  // 바뀐 원본은 독립 확인에서도 바뀐 것으로(시험이 실제 파일을 바꿨는지)
  flipByte(src);
  assert.equal((await validateProject(p, { deep: true })).ok, false);
  restore();
  console.log(JSON.stringify({ render_ms: Math.round(r.renderMs), reuse_check_ms: Math.round(r.reuseMs) }));
});

test('RACE 톤 맞추기 기준 파일이 재사용 확인 도중 바뀌거나 교체되면 재사용 성공 없음', async () => {
  const src = copy(ctx.files.video, 'race_match_src.mov'), ref = copy(ctx.files.clean, 'race_ref.wav');
  const p = createProject('race-match');
  await addSource(p, src);
  const af = p.clips[0].filters.find((f) => f.id === 'audio_restore');
  af.enabled = true;
  af.params.match = { amount: 50, ref_path: ref, ref_channel: 0, level: true };
  const r = await rendered(p, 'race_match_out');
  assert.ok(JSON.parse(r.report).dependencies.audio.match_refs[0].sha256, '기준 파일 내용이 의존성에 있다');
  const original = fs.readFileSync(ref);
  for (const [label, at, change] of [
    ['기준 파일 같은 크기 변경(출력 해시 중)', r.out, () => flipByte(ref)],
    ['기준 파일 같은 크기 변경(원본 해시 중)', src, () => flipByte(ref)],
    ['기준 파일 같은 내용 교체(출력 해시 중)', r.out, () => replaceSame(ref)],
    ['기준 파일 삭제(원본 해시 중)', src, () => fs.rmSync(ref)],
  ]) {
    await withHook(at, change, () => assert.rejects(reusableRender(p, r.out, r.rp), isMismatch, label));
    await assertIntact(p, r, label);
    fs.writeFileSync(ref, original);
    settleFiles([ref]);
    assert.ok((await reusableRender(p, r.out, r.rp))?.reused, `${label}: 되돌리면 재사용`);
  }
});

test('RACE 확인 도중 취소 → CANCELLED(성공 없음), 방금 쓴 원본은 지문을 믿지 않고 재사용하지 않음', async () => {
  const src = copy(ctx.files.video, 'race_cancel_src.mov');
  const p = createProject('race-cancel');
  await addSource(p, src);
  const r = await rendered(p, 'race_cancel_out');
  for (const [label, at] of [['출력 해시 중 취소', r.out], ['원본 해시 중 취소', src]]) {
    const ac = new AbortController();
    await withHook(at, () => ac.abort(), () => assert.rejects(reusableRender(p, r.out, r.rp, { signal: ac.signal }), (e) => e.code === 'CANCELLED', label));
    await assertIntact(p, r, label);
  }
  // 내용은 같아도 방금 쓴 파일(쓰는 중일 수 있고 시각 해상도 안의 쓰기는 지문에 안 보일 수 있음) → null(렌더 경로로), 오류·성공 아님
  fs.writeFileSync(src, fs.readFileSync(src));
  assert.equal(await reusableRender(p, r.out, r.rp), null);
  settleFiles([src]);
  assert.ok((await reusableRender(p, r.out, r.rp))?.reused);
});

test('RACE API: 열기 → 렌더 → 재사용 확인 중 원본 변경은 실패 게시, 취소는 CANCELLED, 그대로면 재사용', async () => {
  const src = copy(ctx.files.video, 'race_api_src.mov'), out = path.join(ctx.dir, 'race_api_out.mov');
  const reportPath = path.join(ctx.dir, 'race_api_out.restoration_report.json');
  const original = fs.readFileSync(src);
  assert.equal((await call('/api/restore/new', { path: src })).status, 200);
  const projectSha = (await call('/api/restore/state')).body.project.sources[0].sha256;
  let t0 = performance.now();
  await call('/api/restore/render', { output: out });
  const first = await waitJob();
  const renderMs = performance.now() - t0;
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.notEqual(first.stage, 'reused');
  const outSha = await sha256File(out), report = fs.readFileSync(reportPath, 'utf8');
  t0 = performance.now();
  await call('/api/restore/render', { output: out });
  const same = await waitJob();
  const reuseMs = performance.now() - t0;
  assert.equal(same.ok, true);
  assert.equal(same.stage, 'reused');
  const intact = async (label) => {
    assert.equal(await sha256File(out), outSha, `${label}: 출력 그대로`);
    assert.equal(fs.readFileSync(reportPath, 'utf8'), report, `${label}: 보고서 그대로`);
    assert.equal((await call('/api/restore/state')).body.project.sources[0].sha256, projectSha, `${label}: 프로젝트 해시 그대로`);
  };
  for (const [label, change] of [['같은 크기 변경', () => flipByte(src)], ['같은 내용 교체', () => replaceSame(src)], ['삭제', () => fs.rmSync(src)]]) {
    const job = await withHook(out, change, async () => { await call('/api/restore/render', { output: out }); return waitJob(); });
    assert.equal(job.ok, false, `${label}: ${JSON.stringify(job)}`);
    assert.equal(job.error.code, 'MEDIA_MISMATCH', label);
    assert.notEqual(job.stage, 'reused');
    assert.equal(job.report, undefined, `${label}: 성공 보고서를 게시하지 않음`);
    await intact(label);
    fs.writeFileSync(src, original);
    settleFiles([src]);
  }
  // 출력 해시 중 화면 취소: 해시 읽기를 취소 요청이 처리될 때까지 미룬다(시점만 — 해시는 실제 파일에서)
  const orig = fs.createReadStream;
  let fired = false;
  fs.createReadStream = function (file, ...args) {
    if (fired || path.resolve(String(file)) !== path.resolve(out)) return orig.call(this, file, ...args);
    fired = true;
    const pt = new PassThrough();
    call('/api/restore/cancel', {}).then((c) => { assert.equal(c.status, 200); }).then(() => orig.call(fs, file, ...args).on('error', (e) => pt.destroy(e)).pipe(pt));
    return pt;
  };
  let cancelled;
  try {
    await call('/api/restore/render', { output: out });
    cancelled = await waitJob();
  } finally { fs.createReadStream = orig; }
  assert.ok(fired);
  assert.equal(cancelled.ok, false, JSON.stringify({ ...cancelled, report: !!cancelled.report }));
  assert.equal(cancelled.error.code, 'CANCELLED');
  assert.equal(cancelled.report, undefined);
  await intact('취소');
  // 모두 되돌린 뒤 정상 재사용
  t0 = performance.now();
  await call('/api/restore/render', { output: out });
  const back = await waitJob();
  const reuseMs2 = performance.now() - t0;
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(back.stage, 'reused');
  console.log(JSON.stringify({ api_render_ms: Math.round(renderMs), api_reuse_ms: Math.round(reuseMs), api_reuse_after_restore_ms: Math.round(reuseMs2) }));
});
