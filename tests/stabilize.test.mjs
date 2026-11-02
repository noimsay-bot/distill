import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect, videoTimestamps } from '../engine/media_io.mjs';
import { addSource, createProject, defaultFilters, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { analyzeShake, planStabilization, refineSimilarity, warpFrame } from '../engine/stabilize.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrame, frameInterlace, newChainStats, processChainFrame, videoChainSetup } from '../engine/video_render.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-stab-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('VFR 흔들림 렌더: 프레임별 PTS·순서·음성 패킷·원본 SHA 보존', async (t) => {
  const input = path.join(dir, 'vfr.mkv'), output = path.join(dir, 'vfr-out.mkv');
  const made = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=25:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:duration=1.1', '-vf', "settb=1/1000,setpts='N*40+if(gte(N,8),80,0)'", '-fps_mode', 'passthrough', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', input]);
  assert.equal(made.code, 0, made.stderr);
  const pts = await videoTimestamps(input);
  assert.equal((await inspect(input)).video[0].vfr, true, '같은 r/avg FPS 헤더의 MKV VFR 감지');
  assert.ok(new Set(pts.slice(1).map((p, i) => Math.round((p - pts[i]) * 1000))).size > 1);
  // 실제 inspect도 VFR로 판별하는 MP4 입력을 만든다. FFV1 fixture는 프레임 순서 확인용 무손실 원본.
  const mp4 = path.join(dir, 'vfr.mp4');
  const encoded = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', input, '-c:v', 'libx264', '-crf', '0', '-fps_mode', 'passthrough', '-c:a', 'aac', mp4]);
  assert.equal(encoded.code, 0, encoded.stderr);
  const p = createProject('VFR MP4'), s = await addSource(p, mp4), meta = await inspect(mp4);
  assert.equal(meta.video[0].vfr, true);
  const a = await analyzeShake(mp4, meta.video[0]);
  a.source_sha256 = s.sha256;
  const fx = p.clips[0].filters.find((x) => x.id === 'stabilize');
  fx.enabled = true; fx.params.analysis = a;
  const chain = await videoChainSetup(p, p.clips[0], meta, { strict: true });
  const report = await renderProject(p, output);
  assert.equal((await inspect(output)).video[0].vfr, true, 'FFV1 출력 재열기에서도 VFR 유지');
  const reopened = createProject('VFR FFV1 재수입');
  await addSource(reopened, output);
  assert.equal(reopened.clips[0].out_frame_exclusive, a.motion.length, '음성 길이×평균FPS가 아닌 실제 프레임 수로 재수입');
  const raw = async (file) => {
    const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', meta.video[0].pix_fmt, 'pipe:1'], { binary: true });
    assert.equal(r.code, 0, r.stderr); return r.stdout;
  };
  const [source, rendered] = await Promise.all([raw(mp4), raw(output)]), size = chain.f.frameSize;
  assert.equal(rendered.length, source.length);
  for (let n = 0; n < a.motion.length; n++) {
    const original = source.subarray(n * size, (n + 1) * size);
    const expected = processChainFrame(chain, [original], 0, n, newChainStats(chain));
    assert.deepEqual(rendered.subarray(n * size, (n + 1) * size), expected, `VFR 프레임 ${n} 순서/신호`);
  }
  const preview = await decodeFrame(mp4, meta.video[0], 10);
  assert.deepEqual(preview.buf, source.subarray(10 * size, 11 * size));
  assert.equal(report.frame_check.timestamps.frames, a.motion.length);
  assert.ok(report.frame_check.timestamps.audio_packets_verified > 0);
  assert.equal(await sha256File(mp4), s.sha256);
  const audioFx = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  audioFx.enabled = true; audioFx.params.highpass_hz = 80;
  // D-079: VFR + 처리된 음성도 원래 시각 경로로 지원(예전에는 TIMESTAMP_UNSUPPORTED) — 프레임 PTS 그대로, 음성 시작 시각·샘플 수 그대로
  const withAudio = await renderProject(p, path.join(dir, 'vfr-audio.mkv'));
  assert.equal(withAudio.frame_check.timestamps.frames, a.motion.length);
  assert.ok(withAudio.frame_check.timestamps.max_error_seconds <= 0.000501);
  assert.equal(withAudio.frame_check.audio.samples_output, withAudio.frame_check.audio.samples_source);
  assert.ok(withAudio.frame_check.audio.start_error_seconds <= 0.000501);
  t.diagnostic(JSON.stringify(report.frame_check.timestamps));
});

test('흔들림 정밀 정합: 소수점 이동, 크롭 한도, 원본 항등, 필드 분리', () => {
  const w = 320, h = 180, a = new Float32Array(w * h), b = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
    a[y * w + x] = 120 + 30 * Math.sin(x * .17 + y * .11) + 20 * Math.cos(x * .31 - y * .23) + 10 * Math.sin(x * .04 * y * .07);
  const dx = 1.35, dy = -.7;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const X = x - dx, Y = y - dy, ix = Math.max(0, Math.min(w - 2, Math.floor(X))), iy = Math.max(0, Math.min(h - 2, Math.floor(Y)));
    const fx = Math.max(0, Math.min(1, X - ix)), fy = Math.max(0, Math.min(1, Y - iy));
    b[y * w + x] = (a[iy * w + ix] * (1 - fx) + a[iy * w + ix + 1] * fx) * (1 - fy) +
      (a[(iy + 1) * w + ix] * (1 - fx) + a[(iy + 1) * w + ix + 1] * fx) * fy;
  }
  const fit = refineSimilarity(a, b, w, h, { tx: 1, ty: -1, rot: 0, lscale: 0 });
  assert.ok(Math.hypot(fit.tx - dx, fit.ty - dy) < .05);
  const f = pixelFormat('yuv422p10le', 32, 16, 'tv'), buf = Buffer.alloc(f.frameSize), planes = planesOf(buf, f);
  for (let y = 0; y < 16; y++) planes.y.fill(y % 2 ? 800 : 100, y * 32, (y + 1) * 32);
  planes.u.fill(512); planes.v.fill(512);
  const identity = { zoom: 1, corr: [[0, 0, 0, 0], [0, 0, 0, 0]], units: 'field' };
  assert.equal(warpFrame(buf, f, identity, 0, { interlaced: true }), buf);
  assert.throws(() => warpFrame(buf, f, identity, 1, { interlaced: true }), { code: 'STAB_ANALYSIS_STALE' });
  const moved = warpFrame(buf, f, { ...identity, zoom: 1.1, corr: [[0, 2, 0, 0], [0, -2, 0, 0]] }, 0, { interlaced: true, tff: true });
  const out = planesOf(moved, f);
  for (let y = 0; y < 16; y++) assert.equal(out.y[y * 32 + 16], y % 2 ? 800 : 100, '서로 다른 필드 줄이 섞임');
  const motion = Array.from({ length: 90 }, (_, i) => i ? [i % 2 ? 15 : -15, 5, 0, 0, 0] : [0, 0, 0, 0, 1]);
  const plan = planStabilization({ units: 'frame', width: 320, height: 180, fps_num: 30000, fps_den: 1001, motion }, { max_crop: 3, smoothing: 2 });
  assert.ok(plan.crop_pct <= 3.01, `크롭 ${plan.crop_pct}%`);
});

test('이전 프로젝트는 흔들림 효과 OFF로 재열기', () => {
  const p = createProject('older');
  p.clips.push({ id: 'empty', source_id: 'src1', filters: defaultFilters() });
  p.sources.push({ id: 'src1', path: path.join(dir, 'missing.mov'), sha256: '0' });
  const file = path.join(dir, 'old.json');
  saveProject(p, file);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  old.clips[0].filters = old.clips[0].filters.filter((f) => f.id !== 'stabilize');
  fs.writeFileSync(file, JSON.stringify(old));
  const loaded = loadProject(file);
  assert.equal(loaded.clips[0].filters.find((f) => f.id === 'stabilize').enabled, false);
});

test('서로 무관한 두 정지 장면 사이에서 흔들림 경로를 끊는다', async () => {
  const W = 320, H = 180, N = 24, f = pixelFormat('yuv422p10le', W, H, 'tv');
  const raw = path.join(dir, 'scene-cut.yuv'), input = path.join(dir, 'scene-cut.mkv');
  const frame = (seed) => {
    const b = Buffer.alloc(f.frameSize), p = planesOf(b, f);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let v = Math.imul(x + 100, 73856093) ^ Math.imul(y + 100, 19349663) ^ Math.imul(seed, 83492791);
      v ^= v >>> 13;
      v = Math.imul(v, 0x5bd1e995);
      v ^= v >>> 15;
      p.y[y * W + x] = 120 + 3 * (v & 255);
    }
    p.u.fill(512); p.v.fill(512);
    return b;
  };
  const a = frame(100), b = frame(900);
  fs.writeFileSync(raw, Buffer.concat(Array.from({ length: N }, (_, i) => i < N / 2 ? a : b)));
  const encoded = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${W}x${H}`, '-framerate', '30000/1001', '-i', raw, '-c:v', 'ffv1', input]);
  assert.equal(encoded.code, 0, encoded.stderr);
  const analysis = await analyzeShake(input, (await inspect(input)).video[0]);
  assert.deepEqual(analysis.motion.flatMap((m, i) => m[4] ? [i] : []), [0, N / 2]);
  assert.equal(planStabilization(analysis, { max_crop: 8 }).segments, 2);
});

test('합성 질감 영상 → 분석 → 미리보기 체인 → FFV1 렌더: 프레임·원본 SHA 유지', async (t) => {
  const W = 320, H = 180, N = 24, f = pixelFormat('yuv422p10le', W, H, 'tv');
  const raw = path.join(dir, 'shake.yuv'), input = path.join(dir, 'shake.mkv'), output = path.join(dir, 'stabilized.mkv');
  const offsets = Array.from({ length: N }, (_, i) => [Math.round(.4 * i + 3 * Math.sin(i * 1.3)), Math.round(2 * Math.sin(i * 1.7))]);
  const hash = (x, y) => { let v = Math.imul(x + 100, 73856093) ^ Math.imul(y + 100, 19349663); v ^= v >>> 13; return v & 255; };
  const frames = offsets.map(([ox, oy], n) => {
    const b = Buffer.alloc(f.frameSize), p = planesOf(b, f);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const subjectX = 45 + 2 * n;
      p.y[y * W + x] = x >= subjectX && x < subjectX + 95 && y >= 45 && y < 105
        ? 120 + 3 * hash(x - subjectX + 700, y + 900)
        : 120 + 3 * hash(x + ox, y + oy);
    }
    p.u.fill(512); p.v.fill(512);
    return b;
  });
  fs.writeFileSync(raw, Buffer.concat(frames));
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${W}x${H}`, '-framerate', '30000/1001', '-i', raw, '-c:v', 'ffv1', input]);
  assert.equal(r.code, 0, r.stderr);
  const project = createProject('stabilization');
  const src = await addSource(project, input), originalHash = await sha256File(input);
  const clip = project.clips[0], filter = clip.filters.find((x) => x.id === 'stabilize');
  assert.equal(filter.enabled, false);
  const info = await inspect(input), v = info.video[0], il = await frameInterlace(input);
  const analysis = await analyzeShake(input, v, { totalFrames: N, interlaced: il.interlaced, tff: il.top_field_first });
  analysis.source_sha256 = src.sha256;
  assert.equal(analysis.motion.length, N);
  assert.ok(analysis.motion.filter((m) => m[4]).length <= 2, `분석이 장면 전환으로 끊김: ${JSON.stringify(analysis.motion.slice(0, 5))}`);
  let error = 0;
  for (let i = 1; i < N; i++) {
    error += (analysis.motion[i][0] + offsets[i][0] - offsets[i - 1][0]) ** 2 +
      (analysis.motion[i][1] + offsets[i][1] - offsets[i - 1][1]) ** 2;
  }
  const rms = Math.sqrt(error / (N - 1));
  assert.ok(rms < .6, `분석 오차 ${rms.toFixed(3)}px`);
  // 이 시험은 v3 + 헤드룸 보호 켬(D-081 '확인 불가 = 머리가 맨 위' 처리)을 확인한다 — 새 프로젝트 기본은 v4·보호 꺼짐(D-096)이라 명시한다(v4는 tests/headroom_v4.test.mjs)
  filter.params.algorithm = 'nrs-stabilize-3'; filter.params.headroom_protect = true;
  filter.params.analysis = { ...analysis, version: 1 }; filter.params.max_crop = 8; filter.enabled = true;
  await assert.rejects(videoChainSetup(project, clip, info, { strict: true }), { code: 'STAB_ANALYSIS_STALE' });
  filter.params.analysis = analysis;
  const chain = await videoChainSetup(project, clip, info, { strict: true });
  assert.ok(chain.steps.stabilize);
  const expected = processChainFrame(chain, [frames[10]], 0, 10, newChainStats(chain));
  const report = await renderProject(project, output);
  const actual = await decodeFrame(output, (await inspect(output)).video[0], 10);
  assert.deepEqual(actual.buf, expected);
  const afterAnalysis = await analyzeShake(output, (await inspect(output)).video[0]);
  const jitter = (a) => {
    let sum = 0;
    for (let i = 2; i < a.motion.length; i++) if (!a.motion[i][4] && !a.motion[i - 1][4])
      sum += (a.motion[i][0] - a.motion[i - 1][0]) ** 2 + (a.motion[i][1] - a.motion[i - 1][1]) ** 2;
    return Math.sqrt(sum / (a.motion.length - 2));
  };
  const jd = (a, d) => { let sum = 0; for (let i = 2; i < a.motion.length; i++) if (!a.motion[i][4] && !a.motion[i - 1][4]) sum += (a.motion[i][d] - a.motion[i - 1][d]) ** 2; return Math.sqrt(sum / (a.motion.length - 2)); };
  t.diagnostic(JSON.stringify({ jx: [jd(analysis, 0), jd(afterAnalysis, 0)], jy: [jd(analysis, 1), jd(afterAnalysis, 1)], hr: { ...chain.steps.stabilize.plan.headroom, limited_ranges: undefined }, zoom: chain.steps.stabilize.plan.zoom }));
  // D-081: v3 + 헤드룸 보호 켬에서 이 화면은 얼굴 검출 정보가 없어 모든 프레임이 '확인 불가 = 머리가 맨 위'다.
  // 예전에는 0.002 × 높이 허용치(180p 0.36px)만큼 위를 깎으며 세로도 조금 보정해 전체 잔여 흔들림 0.73배로 통과했다 — 그 깎임이 결함이었다.
  // 이제 세로는 보정하지 않고(크롭 창을 위에 붙임, 출력 세로 움직임 = 원본 × 확대) 가로만 보정한다. 인물 없음으로 바꿔 통과시키지 않는다
  const plan = chain.steps.stabilize.plan;
  assert.ok(plan.headroom.unknown === N && plan.headroom.worst_margin_px >= -1e-6, JSON.stringify(plan.headroom));
  assert.ok(jd(afterAnalysis, 0) < jd(analysis, 0) * .25, `가로 잔여 흔들림 ${jd(afterAnalysis, 0)} vs ${jd(analysis, 0)}`);
  assert.ok(jd(afterAnalysis, 1) <= jd(analysis, 1) * plan.zoom * 1.01, `세로 흔들림이 확대 이상으로 늘어남 ${jd(afterAnalysis, 1)} vs ${jd(analysis, 1)}`);
  assert.equal(report.frame_check.output, N);
  assert.deepEqual(await frameInterlace(output), il);
  assert.equal(await sha256File(input), originalHash);
  t.diagnostic(JSON.stringify({ analysis_rms_px: rms, jitter_before_px: jitter(analysis), jitter_after_px: jitter(afterAnalysis), crop_pct: chain.steps.stabilize.plan.crop_pct, frames: N, source_unchanged: true }));
});
