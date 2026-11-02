import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { exposureCurve, exposureDelta } from '../engine/exposure_stability.mjs';
import { pixelFormat, planesOf, validateExposureParams } from '../engine/exposure.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect, videoTimestamps } from '../engine/media_io.mjs';
import { addSource, createProject, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrames, matteImage, newChainStats, prepareFixedExposure, previewChainFrame, processChainFrame, videoChainSetup } from '../engine/video_render.mjs';
import { createFramePreview } from '../engine/frame_preview.mjs';
import { renderChainPreview } from '../engine/chain_preview.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-exposure-stable-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const W = 160, H = 96, N = 50, f = pixelFormat('yuv420p', W, H, 'tv');
async function fixture(vfr = false) {
  const file = path.join(dir, vfr ? 'vfr.mkv' : 'source.mkv'), raw = file + '.yuv';
  const frames = Array.from({ length: N }, (_, n) => {
    const b = Buffer.alloc(f.frameSize), p = planesOf(b, f); p.y.fill(30); p.u.fill(128); p.v.fill(128);
    for (let y = 16; y < 82; y++) for (let x = 25; x < 88; x++) p.y[y * W + x] = (n < 25 ? 85 : 150) + Math.round(7 * Math.sin(x * 0.2) + 3 * Math.cos(y * 0.3));
    for (let y = 8; y < 42; y++) for (let x = 12; x < 44; x++) { p.u[y * f.cw + x] = n % 2 ? 112 : 116; p.v[y * f.cw + x] = 151; }
    for (let y = 45; y < 49; y++) for (let x = 52; x < 56; x++) p.y[y * W + x] = 16;
    return b;
  });
  fs.writeFileSync(raw, Buffer.concat(frames));
  const filters = `setparams=range=limited:color_trc=bt709:colorspace=bt709:color_primaries=bt709${vfr ? ",settb=1/1000,setpts='N*40+if(gte(N,25),200,0)'" : ''}`;
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${W}x${H}`, '-framerate', '25', '-i', raw, '-vf', filters, '-fps_mode', 'passthrough', '-c:v', 'ffv1', file]);
  assert.equal(r.code, 0, r.stderr);
  const p = createProject('stable exposure'); await addSource(p, file);
  p.masks.push({ id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.35, cy: 0.5, rx: 0.18, ry: 0.36 }, { frame: N - 1, cx: 0.75, cy: 0.4, rx: 0.13, ry: 0.2 }] });
  Object.assign(p.clips[0].filters.find((x) => x.id === 'masked_exposure'), { enabled: true, mask_id: 'face1', params: { algorithm: 'nrs-masked-exposure-3', ev: 0.7, relight: 80, skin_mask: 100, feather: 8, expand: 5, shading: 50, highlight: 60, mix: 100, region_mode: 'fixed', reference_frame: 0, adaptation_sec: 1 } });
  return { p, file };
}

test('고정 노출 곡선: 작은 측정 잡음 무시, 큰 밝기 변화는 연속·최대 0.5EV/초, 기준 EV·음수 EV 유지', () => {
  const p = { ev: 1, reference_frame: 0, adaptation_sec: 1.5 };
  const steady = exposureCurve(Array.from({ length: 41 }, (_, i) => ({ n: i * 10, t: i * 0.5, level: 0.1 * (1 + (i % 2 ? 0.02 : -0.02)) })), 0.1, p);
  assert.ok(steady.every((x) => x.delta === 0));
  const curve = exposureCurve(Array.from({ length: 41 }, (_, i) => ({ n: i * 10, t: i * 0.5, level: i < 20 ? 0.1 : 0.7 })), 0.1, p);
  assert.equal(exposureDelta(curve, 0), 0);
  assert.ok(exposureDelta(curve, 400) < -0.7);
  for (let i = 1; i < curve.length; i++) assert.ok(Math.abs(curve[i].delta - curve[i - 1].delta) <= 0.5 * (curve[i].t - curve[i - 1].t) + 1e-9);
  assert.ok(exposureCurve(curve.map((s) => ({ ...s, level: 0.3 })), 0.1, { ...p, ev: -1 }).every((x) => x.delta === 0));
  assert.throws(() => validateExposureParams({ adaptation_sec: 0 }), { code: 'BAD_PARAM' });
});

test('실제 엔진: 고정 위치·모양·매트, 마스크 밖/검정 불변, 정지·재생·최종 렌더 일치, 캐시/역순 탐색·원본 SHA 보존', async () => {
  const { p, file } = await fixture(), sha = await sha256File(file), info = await inspect(file);
  const chain = await videoChainSetup(p, p.clips[0], info, { strict: true });
  const fixed = chain.steps.exposure.fixed, mask = fixed.fixedMask, a = Float32Array.from(mask.a);
  assert.ok(fixed.curve.at(-1).delta < 0);
  const newReference = await prepareFixedExposure(file, info.video[0], f, p.masks[0], { ...p.clips[0].filters[1].params, region_frame: 0, reference_frame: 25 }, N, 'bt709');
  assert.equal(newReference.fixedMask.x0, mask.x0, '밝기 기준을 바꿔도 화면 영역 위치는 그대로');
  assert.equal(newReference.fixedMask.y0, mask.y0);
  assert.equal(exposureDelta(newReference.curve, 25), 0, '새 기준 프레임에서도 입력 EV 유지');
  const src = (await decodeFrames(file, info.video[0], 0, N)).frames;
  let matte;
  for (const n of [0, 24, 25, 49]) {
    const out = processChainFrame(chain, [src[n]], 0, n, newChainStats(chain));
    assert.deepEqual(mask.a, a);
    const y = planesOf(out, f).y, oy = planesOf(src[n], f).y;
    for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
      const x = X - mask.x0, j = Y - mask.y0, al = x >= 0 && j >= 0 && x < mask.w && j < mask.h ? mask.a[j * mask.w + x] : 0;
      if (!al || oy[Y * W + X] === 16) assert.equal(y[Y * W + X], oy[Y * W + X]);
    }
    const m = matteImage(p, p.clips[0], n, f, src[n], 'face1', mask);
    if (matte) assert.ok(m.equals(matte)); else matte = m;
    assert.ok(out.equals((await previewChainFrame(p, n, { info })).out), `정지 ${n}`);
  }
  const projectFile = path.join(dir, 'p.json'); saveProject(p, projectFile);
  const q = loadProject(projectFile); assert.deepEqual(q.clips, p.clips);
  const out = path.join(dir, 'render.mkv'); const report = await renderProject(q, out);
  assert.ok(report.pipeline.some((s) => s.includes('exposure-stability-1')));
  const rendered = (await decodeFrames(out, (await inspect(out)).video[0], 0, N)).frames;
  assert.equal(rendered.length, N);
  for (const n of [0, 25, 49]) assert.ok(rendered[n].equals((await previewChainFrame(p, n, { info })).out));
  const cache = createFramePreview();
  try {
    const x = await cache.render(p, 49, { info, matte: 'face1' });
    const y = await cache.render(p, 0, { info, matte: 'face1' });
    assert.ok(x.images.matte.equals(y.images.matte));
    assert.ok((await cache.render(p, 49, { info, matte: 'face1' })).images.processed.equals(x.images.processed));
  } finally { cache.reset({ clearCache: true }); }
  assert.equal(await sha256File(file), sha);
});

test('VFR 고정 노출: 실제 표시 시각으로 적응, 프레임 PTS 보존, 분석 취소·잘못된 기준 거부', async () => {
  const { p, file } = await fixture(true), info = await inspect(file), v = info.video[0];
  assert.equal(v.vfr, true);
  const fixed = await prepareFixedExposure(file, v, f, p.masks[0], p.clips[0].filters[1].params, N, 'bt709');
  const pts = await videoTimestamps(file);
  for (const s of fixed.curve) assert.equal(s.t, pts[s.n] - pts[0]);
  const out = path.join(dir, 'vfr-out.mkv'); await renderProject(p, out);
  assert.deepEqual((await videoTimestamps(out)).map((x) => Math.round(x * 1000)), pts.map((x) => Math.round(x * 1000)));
  await assert.rejects(prepareFixedExposure(file, v, f, p.masks[0], { reference_frame: N }, N, 'bt709'), { code: 'BAD_PARAM' });
  for (const params of [{ reference_frame: -1 }, { region_frame: N }, { adaptation_sec: 0 }]) await assert.rejects(prepareFixedExposure(file, v, f, p.masks[0], params, N, 'bt709'), { code: 'BAD_PARAM' });
  const ac = new AbortController(); ac.abort();
  await assert.rejects(prepareFixedExposure(file, v, f, p.masks[0], { ev: 1 }, N, 'bt709', { signal: ac.signal }), { code: 'CANCELLED' });
});

test('10bit full range·비정방형 픽셀: 최종 FFV1과 무손실 재생 시험본의 색 범위·SAR·처리 바이트 보존', async () => {
  const base = await fixture();
  const file = path.join(dir, 'full10.mkv');
  const made = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', base.file, '-vf', 'scale=in_range=tv:out_range=pc,format=yuv420p10le,setsar=4/3,setparams=range=full', '-c:v', 'ffv1', '-color_range', 'pc', file]);
  assert.equal(made.code, 0, made.stderr);
  const p = createProject('full10'); await addSource(p, file);
  p.masks = structuredClone(base.p.masks);
  p.clips[0].filters = structuredClone(base.p.clips[0].filters);
  const info = await inspect(file);
  assert.equal(info.video[0].color_range, 'pc');
  const out = path.join(dir, 'full10-out.mkv'); await renderProject(p, out);
  const output = await inspect(out);
  assert.equal(output.video[0].color_range, 'pc');
  assert.equal(output.video[0].sample_aspect_ratio, '4:3');
  for (const n of [0, 25, 49]) assert.ok((await decodeFrames(out, output.video[0], n, 1)).frames[0].equals((await previewChainFrame(p, n, { info })).out), `full10 ${n}`);
  const pv = path.join(dir, 'full10-pv.mkv');
  await renderChainPreview(p, { start: 5, count: 3, output: pv, lossless: true });
  const pi = await inspect(pv);
  assert.equal(pi.video[0].color_range, 'pc');
  assert.equal(pi.video[0].sample_aspect_ratio, '4:3');
  assert.ok((await decodeFrames(pv, pi.video[0], 0, 1)).frames[0].equals((await previewChainFrame(p, 5, { info })).out));
});
