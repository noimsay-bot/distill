// 재생용 보정 미리보기 영상(D-094, engine/chain_preview.mjs): 작업 구간을 렌더와 같은 영상 효과 체인으로 처리한다.
// 무손실 모드로 만든 구간의 프레임이 같은 프레임의 정지 미리보기(previewChainFrame — 렌더와 바이트 같음, D-079)와 픽셀 단위로 같은지,
// 표시용 H.264의 프레임 수·크기, 구간 제한·효과 없음 거부, 취소 뒤 남는 파일 없음, 원본 불변을 확인한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { CHAIN_PREVIEW_MAX_SEC, renderChainPreview, renderChainPreviewIsolated } from '../engine/chain_preview.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect, inspectSource } from '../engine/media_io.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { decodeFrames, previewChainFrame } from '../engine/video_render.mjs';

let ctx;
before(async () => { ctx = await makeContext(); });
after(() => { if (ctx) cleanupContext(ctx); });

async function project() {
  const p = createProject('chain-preview');
  await addSource(p, ctx.files.video);
  const fx = (id) => p.clips[0].filters.find((x) => x.id === id);
  // 시간축 이웃을 쓰는 노이즈(반경 2) + 전역 WB — 구간 경계의 이웃 프레임 처리까지 렌더와 같은지 본다
  Object.assign(fx('video_denoise'), { enabled: true, params: { ...fx('video_denoise').params, strength: 40, chroma: 30, temporal_radius: 2 } });
  Object.assign(fx('white_balance'), { enabled: true, params: { ...fx('white_balance').params, algorithm: 'nrs-white-balance-2', temperature: 25, assume_color: 'bt709' } });
  return p;
}

test('CHAINPV 무손실 구간 = 같은 프레임의 정지 미리보기(렌더와 같은 처리), 프레임 수 그대로', async () => {
  const p = await project();
  const before = await sha256File(ctx.files.video);
  const out = path.join(ctx.dir, 'pv_lossless.mkv');
  const r = await renderChainPreview(p, { start: 100, count: 30, output: out, lossless: true });
  assert.equal(r.count, 30);
  const info = await inspect(out);
  const { frames } = await decodeFrames(out, info.video[0], 0, 40);
  assert.equal(frames.length, 30, '구간 프레임 수 그대로(복제·삭제 없음)');
  const srcInfo = await inspectSource(p.sources[0]);
  for (const k of [0, 1, 15, 28, 29]) {
    const ref = await previewChainFrame(p, 100 + k, { info: srcInfo });
    assert.ok(ref.active);
    assert.ok(frames[k].equals(ref.out), `프레임 ${100 + k}: 정지 미리보기와 픽셀이 다름`);
    assert.ok(!frames[k].equals(ref.orig), `프레임 ${100 + k}: 효과가 적용되지 않음`);
  }
  // 영상 처음(이웃이 앞에 없음)도 같은 규칙
  const out0 = path.join(ctx.dir, 'pv_lossless0.mkv');
  await renderChainPreview(p, { start: 0, count: 3, output: out0, lossless: true });
  const f0 = (await decodeFrames(out0, (await inspect(out0)).video[0], 0, 5)).frames;
  assert.equal(f0.length, 3);
  assert.ok(f0[0].equals((await previewChainFrame(p, 0, { info: srcInfo })).out));
  assert.equal(await sha256File(ctx.files.video), before, '원본 불변');
});

test('CHAINPV 표시용 H.264(작업자 스레드): 프레임 수·축소 크기, 구간 제한·효과 없음 거부, 취소 뒤 파일 없음', async () => {
  const p = await project();
  const out = path.join(ctx.dir, 'pv.mp4');
  const progress = [];
  const r = await renderChainPreviewIsolated(p, { start: 30, count: 60, output: out, maxWidth: 160, onProgress: (x) => progress.push(x) });
  const info = await inspect(out);
  assert.equal(info.video[0].codec, 'h264');
  assert.equal(info.video[0].width, 160);
  assert.equal(r.width, 160);
  assert.equal(info.audio.length, 0, '음성은 넣지 않음(A/B 미리듣기가 따로)');
  assert.equal((await decodeFrames(out, info.video[0], 0, 100)).frames.length, 60);
  assert.ok(progress.length && progress.at(-1) > 0.9);
  // 제한
  const fps = 30000 / 1001;
  await assert.rejects(renderChainPreview(p, { start: 0, count: Math.ceil(CHAIN_PREVIEW_MAX_SEC * fps) + 1, output: path.join(ctx.dir, 'x.mp4') }), (e) => e.code === 'BAD_PARAM');
  await assert.rejects(renderChainPreview(p, { start: 290, count: 20, output: path.join(ctx.dir, 'x.mp4') }), (e) => e.code === 'BAD_PARAM', '영상 끝을 넘는 구간');
  const off = createProject('off');
  await addSource(off, ctx.files.video);
  await assert.rejects(renderChainPreview(off, { start: 0, count: 10, output: path.join(ctx.dir, 'x.mp4') }), (e) => e.code === 'NO_VIDEO_EFFECT', '효과 없으면 원본을 보정본처럼 만들지 않음');
  // 취소: 진행 중 끊으면 CANCELLED, 결과·임시 파일 없음
  const ac = new AbortController();
  const cancelled = path.join(ctx.dir, 'pv_cancel.mp4');
  await assert.rejects(renderChainPreviewIsolated(p, { start: 0, count: 200, output: cancelled, signal: ac.signal, onProgress: (x) => { if (x > 0.05) ac.abort(); } }), (e) => e.code === 'CANCELLED');
  assert.ok(!fs.existsSync(cancelled));
  assert.deepEqual(fs.readdirSync(ctx.dir).filter((n) => n.startsWith('pv_cancel')), []);
});

test('CHAINPV API: 보정 미리보기 영상 만들기 → 상태 ready → 영상 받기(Range), 효과 끄면 만들지 않음, 효과 바꾸면 새로', async () => {
  const http = await import('node:http');
  const { createRestoreService } = await import('../app/lib/restore_api.mjs');
  const handle = createRestoreService({ workDir: path.join(ctx.dir, 'work'), getShot: () => null });
  const server = http.createServer(async (req, res) => { if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, body, headers = {}) => {
    const r = await fetch(base + p, body === undefined ? { headers } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, headers: r.headers, body: r.headers.get('content-type')?.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
  };
  const ready = async () => {
    for (let i = 0; i < 600; i++) {
      const { body } = await call('/api/restore/state?light=1');
      if (body.pv?.status !== 'building') return body.pv;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('미리보기 영상이 끝나지 않음');
  };
  try {
    assert.equal((await call('/api/restore/new', { path: ctx.files.video })).status, 200);
    assert.equal((await call('/api/restore/filter', { id: 'white_balance', enabled: true, params: { algorithm: 'nrs-white-balance-2', temperature: 25, assume_color: 'bt709' } })).status, 200);
    const b1 = await call('/api/restore/pv-build', { start_frame: 10, end_frame: 70, max_width: 320 });
    assert.equal(b1.status, 200, JSON.stringify(b1.body));
    const pv = await ready();
    assert.equal(pv.status, 'ready', JSON.stringify(pv));
    assert.equal(pv.start_frame, 10);
    assert.equal(pv.count, 60);
    assert.equal(pv.file, undefined, '내부 경로는 화면에 보내지 않음');
    const full = await call(`/api/restore/pv-video?k=${pv.key}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-type'), 'video/mp4');
    const part = await call(`/api/restore/pv-video?k=${pv.key}`, undefined, { Range: 'bytes=0-99' });
    assert.equal(part.status, 206);
    assert.equal(part.body.length, 100);
    assert.ok(part.body.equals(full.body.subarray(0, 100)));
    assert.equal((await call('/api/restore/pv-video?k=wrong')).status, 404);
    // 같은 요청은 다시 만들지 않음, 효과 값이 바뀌면 새 key
    assert.equal((await call('/api/restore/pv-build', { start_frame: 10, end_frame: 70, max_width: 320 })).body.pv.key, pv.key);
    await call('/api/restore/filter', { id: 'white_balance', params: { temperature: 30 } });
    const b2 = await call('/api/restore/pv-build', { start_frame: 10, end_frame: 70, max_width: 320 });
    assert.notEqual(b2.body.pv.key, pv.key);
    assert.equal((await ready()).status, 'ready');
    assert.equal((await call(`/api/restore/pv-video?k=${pv.key}`)).status, 404, '예전 영상은 더 이상 보내지 않음');
    // 영상 효과가 모두 꺼지면 만들지 않는다(원본을 보정본처럼 보이지 않게)
    await call('/api/restore/filter', { id: 'white_balance', enabled: false });
    await call('/api/restore/pv-build', { start_frame: 10, end_frame: 70, max_width: 320 });
    const off = await ready();
    assert.equal(off.status, 'failed');
    assert.equal(off.error.code, 'NO_VIDEO_EFFECT');
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await handle.close();
  }
});
