import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { after, test } from 'node:test';
import { chainPreviewDisplayFilter, renderChainPreview } from '../engine/chain_preview.mjs';
import { proxyState } from '../app/lib/browser_proxy.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrames, frameInterlace } from '../engine/video_render.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-playback-quality-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const W = 320, H = 180, N = 4;

async function fixture(name, { range = 'pc', interlaced = false, tff = true, hdr = false } = {}) {
  // 시험 전용: 10bit 회색 단계와 각 기록 필드에서 위치가 다른 막대.
  const b = Buffer.alloc(W * H * 3);
  const low = range === 'pc' ? 0 : 64, high = range === 'pc' ? 1023 : 940;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = low + Math.round((high - low) * Math.floor(x / 80) / 3);
    if (interlaced) v = x >= (y % 2 ? 176 : 80) && x < (y % 2 ? 208 : 112) ? high : low;
    b.writeUInt16LE(v, 2 * (y * W + x));
  }
  for (let o = W * H * 2; o < b.length; o += 2) b.writeUInt16LE(512, o);
  const raw = path.join(dir, `${name}.raw`), file = path.join(dir, `${name}.mkv`);
  fs.writeFileSync(raw, Buffer.concat(Array.from({ length: N }, () => b)));
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p10le', '-s', `${W}x${H}`, '-framerate', '30000/1001', '-color_range', range, '-i', raw,
    '-vf', `setparams=field_mode=${interlaced ? tff ? 'tff' : 'bff' : 'prog'}:range=${range === 'pc' ? 'full' : 'limited'}:colorspace=bt709:color_primaries=bt709:color_trc=${hdr ? 'smpte2084' : 'bt709'},setsar=4/3`, '-c:v', 'ffv1', file]);
  assert.equal(r.code, 0, r.stderr);
  const p = createProject(name);
  await addSource(p, file);
  const fx = p.clips[0].filters.find((f) => f.id === 'white_balance');
  fx.enabled = true;
  fx.params.assume_color = 'bt709';
  // 실제 활성 체인을 통과시키되 회색 단계는 허용 오차 안에 남는 미세한 이득.
  fx.params.temperature = 0.01;
  return { p, file, sha: await sha256File(file) };
}

async function rgbFrame(file, n = 0) {
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { binary: true });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout;
}

test('재생 색 범위: full/limited 10bit 원본 → limited H.264, RGB 검정·흰색·중간톤·SAR·프레임 수 보존', async () => {
  for (const range of ['pc', 'tv']) {
    const { p, file, sha } = await fixture(`ramp-${range}`, { range });
    const out = path.join(dir, `ramp-${range}.mp4`);
    await renderChainPreview(p, { start: 0, count: N, output: out, maxWidth: W });
    const info = await inspect(out), v = info.video[0];
    assert.equal(v.color_range, 'tv', '브라우저용 값·태그 모두 limited');
    assert.equal(v.pix_fmt, 'yuv420p');
    assert.equal(v.sample_aspect_ratio, '4:3');
    assert.equal(v.color_space, 'bt709');
    assert.equal(v.color_transfer, 'bt709');
    assert.equal((await decodeFrames(out, v, 0, N + 2)).frames.length, N);
    const rgb = await rgbFrame(out);
    const values = [40, 120, 200, 280].map((x) => rgb[(90 * W + x) * 3]);
    for (let i = 0; i < values.length; i++) assert.ok(Math.abs(values[i] - i * 85) <= 3, `${range}: ${values}`);
    // 왼쪽 원본 재생도 같은 원본·동일한 표시 변환을 사용한다. 카메라 프록시 색감에 의존하지 않는다.
    const originalInfo = await inspect(file);
    const state = await proxyState({ id: `source-${range}`, proxy: file, displayFilter: chainPreviewDisplayFilter(originalInfo.video[0], await frameInterlace(file), { width: W, height: H }) }, path.join(dir, 'source-proxies'), { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') });
    const sourcePlayback = state.file || await state.job;
    assert.ok(sourcePlayback);
    assert.equal((await inspect(sourcePlayback)).video[0].color_range, 'tv');
    const origRgb = await rgbFrame(sourcePlayback);
    for (const x of [40, 120, 200, 280]) assert.ok(Math.abs(origRgb[(90 * W + x) * 3] - rgb[(90 * W + x) * 3]) <= 2, '원본/보정 재생의 회색 단계 일치');
    assert.equal(await sha256File(file), sha);
  }
});

test('인터레이스 재생: TFF/BFF의 첫 기록 필드만 표시, 반대 시점 막대 잔상 없음; 무손실 경로는 두 필드 보존', async () => {
  for (const tff of [true, false]) {
    const { p, file, sha } = await fixture(`fields-${tff}`, { interlaced: true, tff });
    assert.deepEqual(await frameInterlace(file), { interlaced: true, top_field_first: tff });
    const out = path.join(dir, `fields-${tff}.mp4`);
    // 축소와 원래 크기 둘 다 검사(축소가 없을 때에도 필드를 섞으면 안 됨).
    for (const width of [160, 320]) {
      await renderChainPreview(p, { start: 0, count: N, output: out, maxWidth: width });
      const v = (await inspect(out)).video[0];
      assert.equal((await frameInterlace(out)).interlaced, false);
      const height = width * H / W, rgb = await rgbFrame(out), sample = (x) => rgb[(Math.floor(height / 2) * width + Math.round(x * width / W)) * 3];
      assert.ok(sample(tff ? 96 : 192) > 245, `첫 필드 흰 막대: ${sample(tff ? 96 : 192)}`);
      assert.ok(sample(tff ? 192 : 96) < 5, `반대 필드의 옆 막대 잔상: ${sample(tff ? 192 : 96)}`);
      assert.equal((await decodeFrames(out, v, 0, N + 2)).frames.length, N);
    }
    const lossless = path.join(dir, `fields-${tff}-lossless.mkv`);
    await renderChainPreview(p, { start: 0, count: N, output: lossless, lossless: true });
    const v = (await inspect(lossless)).video[0];
    const frames = (await decodeFrames(lossless, v, 0, N)).frames;
    const source = (await decodeFrames(file, (await inspect(file)).video[0], 0, N)).frames;
    assert.ok(frames.every((b, i) => b.equals(source[i])), '보관용 처리 프레임·두 필드는 변경 없음');
    assert.equal(await sha256File(file), sha);
  }
});

test('보정 재생 캔버스는 저해상도 원본 프록시 크기로 다시 축소하지 않음', () => {
  const text = fs.readFileSync(new URL('../app/public/restore.js', import.meta.url), 'utf8');
  const body = text.slice(text.indexOf('function drawRec('), text.indexOf('// ---------------------------------------------------------------- 재생용 보정 미리보기 영상'));
  const source = { readyState: 2, videoWidth: 640, videoHeight: 360, currentTime: 0 };
  const pv = { readyState: 2, videoWidth: 1280, videoHeight: 720 };
  let drawn;
  const canvas = { width: 640, height: 360, getContext: () => ({ drawImage: (...args) => { drawn = args; } }) };
  const viewer = { clientWidth: 668, clientHeight: 376, style: { aspectRatio: '16/9' } };
  const env = { srcVideo: source, pvVideo: pv, devicePixelRatio: 1, effectsOn: () => true, heavyFx: () => true, pvFollow: () => '', setRecLive() {}, $: (id) => ({ recVideo: canvas, pviewer: viewer, viewer })[id] };
  vm.runInNewContext(`${body}; drawRec();`, env);
  assert.equal(canvas.width, 1280);
  assert.equal(canvas.height, 720);
  assert.equal(drawn[0], pv);
  // 소스 전환으로 해상도가 바뀌어도 30틱을 기다리지 않고 즉시 반영.
  pv.videoWidth = 960; pv.videoHeight = 540;
  vm.runInNewContext('drawRec();', env);
  assert.equal(canvas.width, 960);
  assert.equal(canvas.height, 540);
});

test('복구 원본 재생 API: HDR은 표시 전용 SDR로 몰래 변환하지 않고 명시적으로 거부', async () => {
  const { file, sha } = await fixture('hdr', { hdr: true });
  assert.equal((await inspect(file)).video[0].hdr, true);
  const { createRestoreService } = await import('../app/lib/restore_api.mjs');
  const handle = createRestoreService({ workDir: path.join(dir, 'hdr-api') });
  const server = http.createServer(async (req, res) => { if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const opened = await fetch(`${base}/api/restore/new`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file }) });
    assert.equal(opened.status, 200);
    await opened.json();
    const r = await fetch(`${base}/api/restore/video`);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).code, 'HDR_UNSUPPORTED');
    assert.ok(!fs.existsSync(path.join(dir, 'hdr-api', 'restore-video')));
    assert.equal(await sha256File(file), sha);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await handle.close();
  }
});

// D-100: 브라우저가 그대로 재생하는 원본(H.264 8bit 4:2:0 · progressive · limited · 1280폭 이하)은 복구 원본 재생에서 다시 인코딩하지 않는다.
// 예전에는 8분 1280×720 MP4도 처음부터 다시 만들어 바로 재생되지 않았다. 변환이 필요한 원본(10bit·full range·인터레이스·큰 폭)은 예전처럼 변환한다.
test('복구 원본 재생 API: 표시 변환이 같은 결과인 원본은 원본 바이트 그대로(Range), 필요한 원본만 변환', async () => {
  const mp4 = path.join(dir, 'playable.mp4');
  const made = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-c:a', 'aac', '-shortest', mp4]);
  assert.equal(made.code, 0, made.stderr);
  const sha = await sha256File(mp4);
  const { file: conv } = await fixture('needs_display', { range: 'pc' });
  const { createRestoreService } = await import('../app/lib/restore_api.mjs');
  const work = path.join(dir, 'identity-api');
  const handle = createRestoreService({ workDir: work });
  const server = http.createServer(async (req, res) => { if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const open = async (f) => { const r = await fetch(`${base}/api/restore/new`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: f }) }); assert.equal(r.status, 200); await r.json(); };
  try {
    await open(mp4);
    const t0 = performance.now();
    const whole = await fetch(`${base}/api/restore/video`);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('accept-ranges'), 'bytes', '다 만든 파일처럼 바로 Range 재생');
    assert.ok(Buffer.from(await whole.arrayBuffer()).equals(fs.readFileSync(mp4)), '원본 바이트 그대로');
    const part = await fetch(`${base}/api/restore/video`, { headers: { Range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    assert.ok(!fs.existsSync(path.join(work, 'restore-video')) || !fs.readdirSync(path.join(work, 'restore-video')).length, '다시 인코딩하지 않음');
    console.log(`  원본 그대로 재생 응답: ${Math.round(performance.now() - t0)}ms`);
    // full range 10bit는 표시 변환이 값을 바꾸므로 예전처럼 변환한 표시 영상
    await open(conv);
    const c = await fetch(`${base}/api/restore/video`);
    assert.equal(c.status, 200);
    await c.arrayBuffer();
    assert.ok(fs.readdirSync(path.join(work, 'restore-video')).some((f) => f.endsWith('.mp4')), '필요한 원본은 변환');
    assert.equal(await sha256File(mp4), sha);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await handle.close();
  }
});
