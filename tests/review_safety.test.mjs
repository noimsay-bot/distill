// D-173. 화면·서버 경계는 실제 함수 본문으로 시험하고 인코더·대화상자만 대체한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { PassThrough } from 'node:stream';
import { checkOutputLocation, planOutputs, publishOutputs, stageName } from '../engine/output_guard.mjs';
import { EngineError } from '../engine/tools.mjs';
import { mediaIdentity, sourceReplaced } from '../app/lib/library.mjs';
import { resolveShot } from '../app/lib/source_links.mjs';

const read = f => fs.readFileSync(f, 'utf8').replaceAll('\r', '');
const server = read('app/server.mjs'), api = read('app/lib/restore_api.mjs');
const ui = read('app/public/restore.js'), seq = read('app/public/seq.js');
const part = (s, start, end) => {
  const i = s.indexOf(start), j = s.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, start);
  return s.slice(i, j) + '\n';
};
const noop = () => {};
function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('출력 보호 — 원본·하드 링크·보조 파일 간 충돌과 P2 경로 차단', t => {
  const dir = sandbox(t), src = path.join(dir, 'src.wav'), link = path.join(dir, 'removed.wav');
  fs.writeFileSync(src, 'original');
  fs.linkSync(src, link);
  const out = path.join(dir, 'out.wav');
  for (const aux of [src, link, out]) assert.throws(() => planOutputs([out, aux], [src], true), { code: 'OUTPUT_IS_SOURCE' });
  for (const p of ['CLIP', 'VIDEO']) fs.mkdirSync(path.join(dir, 'CONTENTS', p), { recursive: true });
  assert.throws(() => checkOutputLocation(out), { code: 'PROTECTED_OUTPUT' });
  if (process.platform === 'win32') for (const p of ['E:\\out.mxf', '\\\\?\\E:\\out.mxf'])
    assert.throws(() => checkOutputLocation(p), { code: 'PROTECTED_OUTPUT' });
  assert.equal(read(src), 'original');
});

test('최종 교체 실패 시 보고서까지 되돌림, 외부 변경·중단 시 이전 파일 유지', t => {
  const dir = sandbox(t), out = path.join(dir, 'a.mxf'), report = path.join(dir, 'a.json');
  for (const f of [out, report]) fs.writeFileSync(f, 'old');
  const draft = stageName(report), temp = stageName(out);
  fs.writeFileSync(draft, 'draft');
  const save = (plan, signal) => publishOutputs(plan, [[draft, report], [temp, out]], [], signal);
  const plan = () => planOutputs([out, report], [], true);
  assert.throws(() => save(plan()), { code: 'ENOENT' }); // 최종 임시 파일 유실
  assert.deepEqual([read(out), read(report)], ['old', 'old']);
  fs.writeFileSync(draft, 'draft');
  fs.writeFileSync(temp, 'new');
  assert.throws(() => save(plan(), AbortSignal.abort()), { code: 'CANCELLED' });
  const before = plan();
  fs.writeFileSync(out, 'other');
  assert.throws(() => save(before), { code: 'OUTPUT_CHANGED' });
  assert.deepEqual([read(out), read(report)], ['other', 'old']);
  save(plan());
  assert.deepEqual([read(out), read(report)], ['new', 'draft']);
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('동명·같은 크기 원본 — 정확한 경로 우선, 이동은 유일한 지문만, 교체 감지', t => {
  const f = path.join(sandbox(t), 'a.mov');
  fs.writeFileSync(f, 'AAAA');
  const identity = mediaIdentity([f]);
  const shot = d => ({ key: 'file:' + d + ':\\cam\\a.mov:4', identity });
  const a = shot('D'), b = shot('F'), c = shot('G');
  assert.equal(resolveShot([b, a], a), a);
  assert.equal(resolveShot([b], a), b);
  assert.equal(resolveShot([b, c], a), null);
  assert.equal(resolveShot([b], { key: a.key }), null);
  assert.equal(resolveShot([{ ...b, identity: 'different' }], a), null);
  const original = { ...a, video: [{ file: f }] };
  assert.equal(sourceReplaced(original), false);
  fs.renameSync(f, f + '.old');
  fs.writeFileSync(f, 'BBBB');
  assert.equal(sourceReplaced(original), true);
});

for (const mode of ['원본', '불일치', '검사 오류', '검사 중 취소', '뒤늦은 파일', '측정 불가', '정상']) {
  test('MXF 출력 — ' + mode, async t => {
    const dir = sandbox(t), target = path.join(dir, 'news.mxf'), report = path.join(dir, 'news.export_report.json');
    const project = path.join(dir, 'current.mlt'), state = {};
    fs.writeFileSync(project, 'mlt');
    if (mode !== '뒤늦은 파일') for (const f of [target, report]) fs.writeFileSync(f, 'old');
    const ctx = { fs, path, crypto, state, process, performance, AbortController, planOutputs, publishOutputs,
      checkOutputLocation, stageName, restoreApi: { openFiles: () => [] }, restoredFiles: {}, sanitizeName: s => s,
      presetById: () => ({}), checkSupported: noop, ffmpegCaps: noop, FFMPEG: '', FFPROBE: '', DATA_DIR: dir,
      ensureDir: noop, describePreset: noop, createEta: () => ({}), speeds: { get: noop, set: noop },
      warmVideoFacts: noop, planFast: () => ({ segments: [1] }), MELT: '', hashLater: noop, presetArgs: noop, ffmpegVideoArgs: noop,
      renderFast: ({ out }) => { fs.writeFileSync(out, 'new'); return { done: Promise.resolve({ ok: true, log: '' }), cancel: noop }; },
      verifyExport: async () => {
        if (mode === '검사 중 취소') state.exportJob.abort.abort();
        if (mode === '뒤늦은 파일') fs.writeFileSync(target, 'other');
        if (mode === '검사 오류') throw new Error('probe');
        return { ok: !['불일치', '측정 불가'].includes(mode), fails: Number(mode === '불일치'), unknown: Number(mode === '측정 불가'), checks: [] };
      } };
    vm.runInNewContext(part(server, 'const exportTarget =', 'const exportBatch =') +
      part(server, 'async function beginExport(', '// 출력 경로 상태'), ctx);
    const file = mode === '원본' ? target : path.join(dir, 'source.mov');
    const start = ctx.beginExport({ createdAt: Date.now(), path: project, total: 80, fastItems: [{ shot: { video: [{ file }] } }] },
      { presetId: 'a', filename: 'news', outDir: dir, overwrite: true });
    if (mode === '원본') {
      await assert.rejects(start, { code: 'OUTPUT_IS_SOURCE' });
      assert.equal(read(target), 'old');
      return;
    }
    const { job, done } = await start;
    await done;
    const ok = ['측정 불가', '정상'].includes(mode);
    assert.equal(job.ok, ok, job.log);
    assert.equal(read(target), ok ? 'new' : mode === '뒤늦은 파일' ? 'other' : 'old');
    if (ok) {
      const saved = JSON.parse(read(report));
      assert.equal(saved.output.path, target);
      assert.equal(saved.status, mode === '측정 불가' ? 'unmeasured' : 'verified');
    }
    else if (mode === '뒤늦은 파일') assert.ok(!fs.existsSync(report));
    else assert.equal(read(report), 'old');
    if (['불일치', '검사 오류'].includes(mode)) {
      assert.equal(read(job.rejected), 'new');
      const rejected = JSON.parse(read(job.reportPath));
      assert.equal(rejected.status, mode === '불일치' ? 'preset_mismatch' : 'verification_error');
      assert.equal(rejected.output.path, job.rejected);
    }
    else assert.equal(job.rejected, undefined);
    assert.ok(!fs.readdirSync(dir).some(f => f.startsWith('.')));
  });
}

test('한글 UTF-8 요청을 한 바이트씩 보내도 두 API 모두 그대로 읽음', async () => {
  for (const [code, fn] of [[server, 'readBody'], [api, 'readJson']]) {
    const c = { EngineError };
    vm.runInNewContext(part(code, 'function ' + fn + '(req)', '\n}') + '}', c);
    const s = new PassThrough(), data = { path: '국회 현장\\취재🎤.mxf' }, result = c[fn](s);
    for (const b of Buffer.from(JSON.stringify(data))) s.write(Buffer.from([b]));
    s.end();
    assert.equal((await result).path, data.path);
    const bad = new PassThrough(), invalid = c[fn](bad);
    bad.end('{');
    await assert.rejects(invalid, /요청 형식/);
  }
});

test('MXF 구성 중 취소하면 출력하지 않고 시작 실패 뒤 재시도 가능', async () => {
  const btn = {}, calls = [], M = { want: { shot: 'A', id: 'job' }, phase: 'link' };
  let release;
  const wait = new Promise(r => { release = r; });
  const c = { M, S: { project: {} }, crypto, $: () => btn, window: { seqBuildRestored: () => wait,
    binExportTarget: () => ({ outDir: 'out', filename: 'news' }), seqRestoreSnapshot: noop },
    api: async u => { calls.push(u); if (u === '/api/restore/render') throw new Error('시작 실패'); return {}; },
    source: () => ({ metadata: { has_video: true } }), shotForSource: () => 'A', renderJob: noop, setHtml: noop };
  vm.runInNewContext(part(ui, 'const mxfRunning =', '// 이름 짓기') + part(ui, 'async function renderMxf(', 'function renderMxfJob(') +
    part(ui, "$('cancelBtn').onclick =", 'async function pollJob(') + 'this.running = mxfRunning;', c);
  const creating = c.continueMxf({ report: { output: { path: 'out' } } });
  await new Promise(r => setImmediate(r));
  assert.equal(M.phase, 'build');
  await btn.onclick();
  release();
  await creating;
  assert.match(M.error, /취소/);
  assert.ok(!calls.includes('/api/export'));
  await assert.rejects(c.renderMxf(null), /시작 실패/);
  assert.equal(c.running(), false);
  assert.equal(btn.disabled, false);
});

test('영상 조정 — 같은 클립의 연속 변경 병합, 다른 클립이면 지연 요청 차단', async () => {
  const sent = [], S = { clipEpoch: 1, videoRevision: 0 };
  const c = { S, setTimeout, clearTimeout, status: noop, $: noop, F: {}, loadFrame: noop, updateStabPlan: noop,
    api: async (url, body) => { sent.push(body); return { videoRevision: 1 }; }, apply: v => Object.assign(S, v) };
  vm.runInNewContext(part(ui, 'let fxPending =', 'let stabPlanSeq ='), c);
  c.queueFx('stabilize', { max_crop: 6 });
  c.queueFx('stabilize', { smoothing: 2 });
  assert.ok(await c.flushFx());
  assert.equal(sent[0].clipEpoch, 1);
  assert.equal(sent[0].params.max_crop, 6);
  assert.equal(sent[0].params.smoothing, 2);
  const pending = c.sendFx('stabilize', { params: { max_crop: 15 } });
  S.clipEpoch++;
  assert.equal(await pending, false);
  assert.equal(sent.length, 1);
});

test('브라우저 용량 초과 — 최신 편집으로 서버 전송 및 종료 저장, 실패 알림', async () => {
  const notes = [], requests = [];
  let send;
  const window = { seqMsg: msg => notes.push(msg) };
  const localStorage = { getItem: () => null, setItem: () => { throw Error('quota'); } };
  vm.runInNewContext(read('app/public/work.js'), { window, localStorage, clearTimeout: noop, setTimeout: fn => (send = fn),
    fetch: async (u, req) => { requests.push(JSON.parse(req.body)); return { ok: false }; } });
  const w = window.nrsWork;
  w.touch('nrs.seq', [{ id: 1 }]);
  w.touch('nrs.seq', [{ id: 2 }]);
  w.touch('nrs.exqueue', [{ label: '현장' }]);
  await send();
  assert.equal(requests[0].work['nrs.seq'][0].id, 2);
  assert.equal((await w.finish()).work['nrs.exqueue'][0].label, '현장');
  assert.equal(notes.length, 2);
});

test('오늘 일정 — 흔들림 측정 중 편집이 바뀌면 이전 결과 적용과 출력 중단', async () => {
  const btn = {}, Q = { clips: [] }, notes = [];
  const c = { Q, $: () => btn, SK: {}, nextId: 1, editRevision: 0, stopPlay: noop, saveIO: noop, draw: noop, palTab: noop,
    msg: s => notes.push(s), window: { binTodayShots: () => ({ shots: [{ name: '오늘', frames: 100 }] }) },
    edit: (k, f) => { Q.clips = f(); c.editRevision++; },
    shakeAllClips: async () => { Q.clips = [{ name: '원래 편집' }]; c.editRevision++; return {}; } };
  vm.runInNewContext(part(seq, 'async function todayExport()', "$('seqToday').onclick"), c);
  await c.todayExport();
  assert.match(notes[0], /편집이 바뀌어/);
  assert.equal(Q.clips[0].name, '원래 편집');
  assert.equal(btn.disabled, false);
});

test('되돌리기와 다시 실행 — 타임라인 구간·선택 클립·채널 복원', () => {
  const Q = { undo: [], redo: [], clips: [{ id: 3 }], tIn: 2, tOut: 8, sel: 3, pick: new Set([3]), pickCh: new Set([2]) };
  const c = { Q, changed: noop, saveIO: noop };
  vm.runInNewContext(part(seq, 'const historyState =', 'function changed()') + part(seq, 'function restoreEdit(', 'function addClip('), c);
  c.commit('cut');
  Object.assign(Q, { clips: [], tIn: null, tOut: null, sel: null });
  Q.pick.clear(); Q.pickCh.clear();
  c.undo();
  assert.deepEqual([Q.clips[0].id, Q.tIn, Q.tOut, Q.sel, ...Q.pick, ...Q.pickCh], [3, 2, 8, 3, 3, 2]);
  c.redo();
  assert.deepEqual([Q.clips.length, Q.tIn, Q.tOut, Q.pick.size, Q.pickCh.size], [0, null, null, 0, 0]);
});
