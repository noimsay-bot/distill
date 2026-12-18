// 복구 화면 API 종단 시험 (M0 게이트: 파일 1개 열기 → 원본 확인 → 비파괴 프로젝트 저장/재열기 → 미리듣기 → 렌더)
// 화면(restore.html)이 부르는 것과 같은 HTTP 경로를 실제 서버 핸들러로 호출한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createRestoreService } from '../app/lib/restore_api.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { requireTool, run } from '../engine/tools.mjs';

async function makeP2LikeShot(ctx) {
  const dir = path.join(ctx.dir, 'p2like');
  fs.mkdirSync(dir, { recursive: true });
  const ff = requireTool('ffmpeg');
  const parts = [];
  for (const [i, t] of [[0, 0], [1, 1]]) {
    const v = path.join(dir, `V${i}.mxf`);
    await run(ff, ['-v', 'error', '-y', '-ss', String(t), '-t', '1', '-i', ctx.files.video422, '-map', '0:v', '-c:v', 'copy', v]);
    const a = [0, 1].map((ch) => path.join(dir, `A${i}${ch}.wav`));
    for (const [ch, f] of a.entries()) await run(ff, ['-v', 'error', '-y', '-ss', String(t), '-t', '1', '-i', ctx.files.stereo, '-af', `pan=mono|c0=c${ch}`, '-c:a', 'pcm_s16le', f]);
    parts.push({ v, a });
  }
  // 카메라 프록시 흉내(H.264 + 소리): 길이가 같은 것과 다른 것
  const prox = path.join(dir, 'P0.MOV'), proxBad = path.join(dir, 'P0_short.MOV');
  await run(ff, ['-v', 'error', '-y', '-i', parts[0].v, '-i', parts[0].a[0], '-map', '0:v', '-map', '1:a', '-vf', 'scale=320:-2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', prox]);
  await run(ff, ['-v', 'error', '-y', '-t', '0.4', '-i', prox, '-c', 'copy', proxBad]);
  // 조각 프레임 수 = 실제 영상 패킷 수(실제 P2 클립 XML의 Duration과 같다 — 묶음 검증이 이 값과 대조한다)
  const packets = async (f) => parseInt((await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', f])).stdout, 10);
  for (const p of parts) p.frames = await packets(p.v);
  return {
    p2shot: { id: 'p2shot', label: 'P2SHOT', source: 'p2', video: parts.map((p) => ({ file: p.v, frames: p.frames })), channels: [0, 1].map((ch) => ({ role: `ch${ch + 1}`, inputs: parts.map((p) => p.a[ch]) })) },
    fileshot: { id: 'fileshot', label: 'FILE', source: 'file', video: [{ file: ctx.files.video, frames: 299 }], channels: [] },
    // 한 조각 P2 클립(대부분의 클립): 영상 원본을 그대로 쓰고 음성만 합친다
    p2one: { id: 'p2one', label: 'P2ONE', source: 'p2', seconds: parts[0].frames / (30000 / 1001), frames: parts[0].frames, video: [{ file: parts[0].v, frames: parts[0].frames }], channels: [0, 1].map((ch) => ({ role: ch ? 'ambient' : 'voice', inputs: [parts[0].a[ch]] })), proxy: prox },
    p2bad: { id: 'p2bad', label: 'P2BAD', source: 'p2', seconds: parts[1].frames / (30000 / 1001), frames: parts[1].frames, video: [{ file: parts[1].v, frames: parts[1].frames }], channels: [0, 1].map((ch) => ({ role: ch ? 'ambient' : 'voice', inputs: [parts[1].a[ch]] })), proxy: proxBad },
  };
}

let ctx, server, base, shots, handle;
before(async () => {
  ctx = await makeContext();
  // 빈 샷 흉내: P2처럼 영상만 있는 조각 2개 + 채널별 모노 음성(조각마다)
  shots = await makeP2LikeShot(ctx);
  handle = createRestoreService({ workDir: path.join(ctx.dir, 'work'), getShot: (n) => shots[n] || null });
  server = http.createServer(async (req, res) => {
    if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end();
  });
  // 쉬는 연결을 기본 5초에 닫으면 전체 시험 부하에서 fetch가 막 닫힌 연결을 다시 써 ECONNRESET이 난다(시험 서버만)
  server.keepAliveTimeout = 120000;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  await handle?.close(); // 미리보기 작업자·디코더(ffmpeg)를 닫아야 시험 폴더를 지울 수 있다(Windows)
  if (ctx) cleanupContext(ctx);
});

async function call(p, body) {
  const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = r.headers.get('content-type')?.includes('json') ? await r.json() : await r.arrayBuffer();
  return { status: r.status, body: j };
}
// 렌더 대기(D-099): 예전 고정 300회 × 100ms(약 30~50초)는 전체 병렬 시험의 CPU 부하에서 정상 진행 중인 렌더를 '안 끝남'으로 판정했다
// (research/qa-followup-2026-10-27/m3-latency-*.json: 부하 없음 20.4초, 8스레드 부하 57.1초 — 진행률은 계속 오르고 가장 긴 무변화 10.8초).
// 이제 작업 상태(phase·stage·progress)가 60초 동안 바뀌지 않으면 정지로 실패, 전체 상한 10분. 실패 메시지에 마지막 상태를 남긴다
async function waitJob({ stallMs = 60000, maxMs = 600000 } = {}) {
  const t0 = Date.now();
  let last = null, changed = t0, job = null;
  for (;;) {
    job = (await call('/api/restore/state')).body.job;
    if (job?.finished) return job;
    const sig = JSON.stringify([job?.phase, job?.stage, job?.progress]);
    if (sig !== last) { last = sig; changed = Date.now(); }
    if (Date.now() - changed > stallMs) throw new Error(`렌더 정지: ${stallMs / 1000}초 동안 상태 변화 없음 ${sig}`);
    if (Date.now() - t0 > maxMs) throw new Error(`렌더가 ${maxMs / 1000}초 안에 끝나지 않음 ${sig}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// 전체 시험 부하에서도 분석이 진행 중이면 기다린다. 렌더와 같은 정지 기준과 전체 상한을 둔다.
async function waitStabilization() {
  const start = Date.now();
  let changed = start, last;
  for (;;) {
    const state = (await call('/api/restore/state')).body;
    if (state.stabJob?.finished) return state;
    const progress = state.stabJob?.progress;
    if (last !== progress) { last = progress; changed = Date.now(); }
    if (Date.now() - changed > 60000 || Date.now() - start > 600000)
      throw new Error('흔들림 분석 대기 한도 초과 ' + JSON.stringify(state.stabJob));
    await new Promise(r => setTimeout(r, 100));
  }
}

test('흔들림 API: 비활성 기본값 → 비동기 분석 → 설정·경로·미리보기 → 저장/재열기', async () => {
  const src = ctx.files.video422, before = await sha256File(src);
  const opened = await call('/api/restore/new', { path: src });
  assert.equal(opened.status, 200);
  assert.equal((await call('/api/restore/filter', { id: 'stabilize', enabled: true })).body.code, 'STAB_ANALYSIS_REQUIRED');
  const { clipEpoch, videoRevision } = opened.body;
  for (const target of [{ clipEpoch: clipEpoch - 1 }, { clipEpoch, videoRevision: videoRevision + 1 }]) {
    const stale = await call('/api/restore/filter', { ...target, id: 'stabilize', params: { max_crop: 15 } });
    assert.equal(stale.body.code, 'STALE');
  }
  const current = (await call('/api/restore/state')).body;
  assert.equal(current.videoRevision, videoRevision);
  assert.equal(current.project.clips[0].filters.find(f => f.id === 'stabilize').params.max_crop, 8);
  const auto = await call('/api/restore/auto', { tool: 'stab' });
  assert.equal(auto.status, 200);
  assert.equal(auto.body.analysis_started, true);
  let state;
  state = await waitStabilization();
  assert.equal(state.stabJob?.ok, true, JSON.stringify(state.stabJob));
  const a = state.project.clips[0].filters.find((f) => f.id === 'stabilize').params.analysis;
  assert.equal(a.source_sha256, before);
  const s = (await call('/api/restore/auto', { tool: 'stab' })).body.suggestion;
  assert.ok(s.params.smoothing > 0 && s.params.max_crop > 0);
  const enabled = await call('/api/restore/filter', { id: 'stabilize', enabled: true, params: s.params });
  assert.equal(enabled.status, 200);
  const plan = await call('/api/restore/stab/plan', {});
  assert.equal(plan.status, 200);
  assert.ok(plan.body.points.length > 0 && plan.body.crop_pct <= s.params.max_crop + .01);
  // 재생하면서 바로 그리는 값(D-131) = 렌더와 같은 계획, 가벼운 응답에는 큰 분석 배열이 없다
  const live = await fetch(`${base}/api/restore/stab-live`), head = JSON.parse(live.headers.get('x-stab')), corr = new Float32Array(await live.arrayBuffer());
  assert.equal(live.status, 200);
  const { stabPlan } = await import('../engine/video_render.mjs');
  const st0 = (await call('/api/restore/state')).body.project, f0 = st0.clips[0].filters.find((f) => f.id === 'stabilize'), want = stabPlan(f0.params.analysis, f0.params, st0.masks.find((m) => m.id === 'head1'), f0.params.analysis.width, f0.params.analysis.height);
  const step = want.units === 'field' ? 2 : 1;
  assert.equal(head.frames * 4, corr.length);
  assert.equal(head.zoom, want.zoom);
  for (let i = 0; i < head.frames; i++) for (let k = 0; k < 4; k++) assert.equal(corr[i * 4 + k], Math.fround(want.corr[i * step][k]));
  assert.ok(f0.params.analysis.motion.length > 0);
  const slim = await (await fetch(`${base}/api/restore/state?light=1`)).json();
  assert.equal(slim.project.clips[0].filters.find((f) => f.id === 'stabilize').params.analysis.motion, undefined);
  const frame = await call('/api/restore/frame', { frame: 5 });
  assert.equal(frame.status, 200);
  assert.ok(frame.body.frame.steps.some((x) => x.startsWith('nrs-stabilize-4'))); // 새 프로젝트 기본 = v4(D-096 — 예전 v2·v3 프로젝트는 그대로)
  const pf = path.join(ctx.dir, 'stab-project.json');
  assert.equal((await call('/api/restore/save', { file: pf })).status, 200);
  assert.equal((await call('/api/restore/open', { file: pf })).status, 200);
  assert.equal((await call('/api/restore/state')).body.project.clips[0].filters.find((f) => f.id === 'stabilize').params.analysis.motion.length, a.motion.length);
  const old = JSON.parse(fs.readFileSync(pf, 'utf8'));
  old.clips[0].filters.find((f) => f.id === 'stabilize').params.analysis.version = 1;
  fs.writeFileSync(pf, JSON.stringify(old));
  assert.equal((await call('/api/restore/open', { file: pf })).status, 200);
  assert.equal((await call('/api/restore/filter', { id: 'stabilize', enabled: true })).body.code, 'STAB_ANALYSIS_REQUIRED');
  assert.equal((await call('/api/restore/auto', { tool: 'stab' })).body.analysis_started, true);
  state = await waitStabilization();
  assert.equal(state.stabJob?.ok, true, JSON.stringify(state.stabJob));
  assert.equal(state.project.clips[0].filters.find((f) => f.id === 'stabilize').params.analysis.version, 2);
  const out = path.join(ctx.dir, 'stab-tff.mkv');
  assert.equal((await call('/api/restore/render', { output: out })).status, 200);
  const job = await waitJob();
  assert.equal(job.ok, true, JSON.stringify(job.error));
  assert.equal(job.report.frame_check.output, 60);
  assert.deepEqual(job.report.frame_check.interlace_output, { interlaced: true, top_field_first: true });
  assert.equal(await sha256File(src), before);
  assert.equal((await call('/api/restore/stab/analyze', {})).status, 200);
  const cancelled = await call('/api/restore/stab/cancel', {});
  assert.equal(cancelled.body.stabJob.finished, true);
  assert.equal(cancelled.body.stabJob.error.code, 'CANCELLED');
});

test('VFR 원본도 화면 API에서 흔들림 분석을 시작한다', async () => {
  const src = path.join(ctx.dir, 'api-vfr.mp4');
  const made = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=25:duration=1', '-vf', "settb=1/1000,setpts='N*40+if(gte(N,8),80,0)'", '-fps_mode', 'passthrough', '-c:v', 'libx264', '-crf', '0', '-an', src]);
  assert.equal(made.code, 0, made.stderr);
  const original = await sha256File(src);
  const opened = await call('/api/restore/new', { path: src });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.info.video[0].vfr, true);
  const started = await call('/api/restore/stab/analyze', {});
  assert.equal(started.status, 200, JSON.stringify(started.body));
  let state;
  state = await waitStabilization();
  assert.equal(state.stabJob?.ok, true, JSON.stringify(state.stabJob));
  assert.equal(await sha256File(src), original);
});

test('M0-gui 열기 → 메타데이터 → 저장 → 재열기(SHA-256 확인)', async (t) => {
  const src = ctx.files.video;
  const before = await sha256File(src);
  const ins = await call('/api/restore/inspect', { path: src });
  assert.equal(ins.status, 200);
  assert.equal(ins.body.info.video[0].fps_num, 30000);

  const created = await call('/api/restore/new', { path: src });
  assert.equal(created.status, 200);
  const s = created.body.project.sources[0];
  assert.equal(s.sha256, before);
  assert.equal(created.body.dirty, true);
  assert.ok(created.body.project.clips[0].filters.every((f) => !f.enabled), '효과가 기본으로 켜져 있음');

  // 상대 경로 거부, 확장자 검사, 원본 경로로 저장 거부
  assert.equal((await call('/api/restore/save', { file: 'rel.json' })).body.code, 'BAD_PARAM');
  assert.equal((await call('/api/restore/save', { file: path.join(ctx.dir, 'x.txt') })).body.code, 'BAD_PARAM');

  const pf = path.join(ctx.dir, 'gui_project.json');
  const saved = await call('/api/restore/save', { file: pf });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.dirty, false);
  assert.ok(fs.existsSync(pf));

  const opened = await call('/api/restore/open', { file: pf });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.validation.ok, true);
  assert.equal(opened.body.project.sources[0].sha256, before);
  assert.equal(await sha256File(src), before, '원본이 바뀜');
  t.diagnostic(JSON.stringify({ sha256: before.slice(0, 16), saved: path.basename(pf) }));
});

test('M2-gui 마스크·키프레임 → 프레임 미리보기 → .mkv 렌더', async (t) => {
  const src = ctx.files.video422;
  const before = await sha256File(src);
  await call('/api/restore/new', { path: src });
  // 마스크 없이도 프레임은 원본으로 보여 준다
  const f0 = await call('/api/restore/frame', { frame: 0 });
  assert.equal(f0.status, 200, JSON.stringify(f0.body));
  assert.equal(f0.body.frame.applied, false);
  const png = await call('/api/restore/image/orig');
  assert.equal(Buffer.from(png.body).toString('latin1', 1, 4), 'PNG');

  const k0 = { frame: 0, cx: 0.3, cy: 0.5, rx: 0.1, ry: 0.2, angle: 0 };
  assert.equal((await call('/api/restore/mask', { type: 'ellipse', keyframes: [k0, { ...k0, frame: 40, cx: 0.7 }] })).status, 200);
  // 잘못된 마스크 요청(같은 프레임 두 개)은 거부되고 기존 마스크는 그대로
  const bad = await call('/api/restore/mask', { type: 'ellipse', keyframes: [k0, { ...k0 }] });
  assert.equal(bad.body.code, 'BAD_MASK');
  const st = (await call('/api/restore/state')).body;
  assert.equal(st.project.masks[0].keyframes.length, 2, '잘못된 요청이 기존 마스크를 지움');
  // 범위 밖 값 거부
  assert.equal((await call('/api/restore/filter', { id: 'masked_exposure', params: { ev: 9 } })).body.code, 'BAD_PARAM');
  assert.equal((await call('/api/restore/filter', { id: 'masked_exposure', enabled: true, params: { ev: 1, feather: 6 } })).status, 200);

  const f20 = await call('/api/restore/frame', { frame: 20 });
  assert.equal(f20.body.frame.applied, true);
  assert.ok(f20.body.frame.stats.exposure.mask_px > 0);
  assert.equal(f20.body.frame.files, undefined);
  assert.equal((await call('/api/restore/frame', { frame: 99999 })).body.code, 'BAD_PARAM');

  // .mov는 거부(무손실 .mkv만), .mkv는 성공
  await call('/api/restore/render', { output: path.join(ctx.dir, 'm2.mov') });
  assert.equal((await waitJob()).error?.code, 'UNSUPPORTED_OUTPUT');
  const out = path.join(ctx.dir, 'm2.mkv');
  await call('/api/restore/render', { output: out });
  const job = await waitJob();
  assert.equal(job.ok, true, JSON.stringify(job.error));
  assert.equal(job.report.frame_check.output, job.report.frame_check.decoded);
  assert.equal(await sha256File(src), before);
  t.diagnostic(JSON.stringify({ frames: job.report.frame_check, mask_px_frame20: f20.body.frame.stats.exposure.mask_px }));
});

test('M3-gui WB 영역 마스크·회색 지점·노이즈 → 렌더', async (t) => {
  const src = ctx.files.video422;
  const before = await sha256File(src);
  await call('/api/restore/new', { path: src });
  const k = { frame: 0, cx: 0.3, cy: 0.5, rx: 0.1, ry: 0.2, angle: 0 };
  // 영역 마스크를 그리면 WB 영역이 생기고, 지우면 함께 없어진다
  await call('/api/restore/mask', { id: 'wb1', type: 'ellipse', keyframes: [k] });
  await call('/api/restore/mask', { id: 'wb2', type: 'ellipse', keyframes: [{ ...k, cx: 0.7 }] });
  let st = (await call('/api/restore/state')).body;
  assert.deepEqual(st.project.clips[0].filters.find((f) => f.id === 'white_balance').params.regions.map((r) => r.mask_id), ['wb1', 'wb2']);
  assert.equal((await call('/api/restore/mask', { id: 'zz', type: 'ellipse', keyframes: [k] })).body.code, 'BAD_PARAM');
  await call('/api/restore/mask', { id: 'wb2', remove: true });
  st = (await call('/api/restore/state')).body;
  assert.deepEqual(st.project.clips[0].filters.find((f) => f.id === 'white_balance').params.regions.map((r) => r.mask_id), ['wb1']);

  // 회색 지점 제안(값만 돌려주고 프로젝트는 바꾸지 않는다)
  const n = await call('/api/restore/neutral', { frame: 5, x: 0.5, y: 0.5 });
  assert.equal(n.status, 200, JSON.stringify(n.body));
  assert.ok(Number.isFinite(n.body.suggestion.temperature) && Number.isFinite(n.body.suggestion.tint));
  const regions = st.project.clips[0].filters.find((f) => f.id === 'white_balance').params.regions;
  regions[0].temperature = -30;
  assert.equal((await call('/api/restore/filter', { id: 'white_balance', enabled: true, params: { regions, temperature: 15 } })).status, 200);
  assert.equal((await call('/api/restore/filter', { id: 'white_balance', params: { temperature: 300 } })).body.code, 'BAD_PARAM');
  assert.equal((await call('/api/restore/filter', { id: 'video_denoise', params: { temporal_radius: 5 } })).body.code, 'BAD_PARAM');
  assert.equal((await call('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 50, chroma: 40, spatial: 20, temporal_radius: 1 } })).status, 200);

  const fr = await call('/api/restore/frame', { frame: 10 });
  assert.equal(fr.body.frame.applied, true);
  assert.equal(fr.body.frame.steps.length, 2, JSON.stringify(fr.body.frame.steps)); // 노이즈, WB v3(전역 + 영역을 한 번에, D-078)
  assert.ok(fr.body.frame.steps[1].includes('global(t=15 m=0) region=wb1(total t=-30'), fr.body.frame.steps[1]);
  const out = path.join(ctx.dir, 'm3gui.mkv');
  await call('/api/restore/render', { output: out });
  const job = await waitJob();
  assert.equal(job.ok, true, JSON.stringify(job.error));
  assert.equal(job.report.frame_check.output, job.report.frame_check.decoded);
  assert.equal(await sha256File(src), before);
  // 작업 구간만(D-107): 프레임 [10, 25) — 화면 설정(프로젝트)은 그대로, 보고서에 구간
  assert.equal((await call('/api/restore/render', { output: path.join(ctx.dir, 'm3bad.mkv'), range: { in: 5, out: 5 } })).body.code, 'BAD_RANGE');
  await call('/api/restore/render', { output: path.join(ctx.dir, 'm3part.mkv'), range: { in: 10, out: 25 } });
  const pj = await waitJob();
  assert.equal(pj.ok, true, JSON.stringify(pj.error));
  assert.equal(pj.report.frame_check.output, 15);
  assert.deepEqual(pj.report.range_frames, { in: 10, out_exclusive: 25, full: false });
  assert.equal((await call('/api/restore/state')).body.project?.clips[0].in_frame ?? 0, 0);
  t.diagnostic(JSON.stringify({ suggestion: n.body.suggestion.temperature, steps: fr.body.frame.steps.map((s) => s.split(' ')[0]) }));
});

test('FC-gui 타임라인 개요·스코프·매트·색상 키·라우드니스', async (t) => {
  const src = ctx.files.video422;
  await call('/api/restore/new', { path: src });
  const ov = await call('/api/restore/overview', {});
  assert.equal(ov.status, 200, JSON.stringify(ov.body));
  assert.ok(ov.body.overview.peaks.length > 100);
  assert.ok(ov.body.overview.thumbs.length > 0);
  assert.equal(ov.body.overview.thumbs[0].file, undefined, '내부 경로가 화면에 노출됨');
  const th = await call('/api/restore/thumb/0');
  assert.equal(th.status, 200);

  await call('/api/restore/mask', { id: 'wb1', type: 'polygon', keyframes: [{ frame: 0, points: [[0, 0], [1, 0], [1, 1], [0, 1]] }] });
  const ck = await call('/api/restore/colorkey', { frame: 3, x: 0.5, y: 0.5 });
  assert.equal(ck.status, 200, JSON.stringify(ck.body));
  assert.equal(ck.body.suggestion.enabled, true);
  const regions = (await call('/api/restore/state')).body.project.clips[0].filters.find((f) => f.id === 'white_balance').params.regions;
  regions[0].key = { ...ck.body.suggestion, frame: undefined, x: undefined, y: undefined };
  regions[0].temperature = 20;
  assert.equal((await call('/api/restore/filter', { id: 'white_balance', enabled: true, params: { regions } })).status, 200);
  regions[0].key.hue = 999;
  assert.equal((await call('/api/restore/filter', { id: 'white_balance', params: { regions } })).body.code, 'BAD_PARAM');

  const fr = await call('/api/restore/frame', { frame: 3, matte: 'wb1' });
  assert.equal(fr.status, 200, JSON.stringify(fr.body));
  assert.equal(fr.body.frame.matte, 'wb1');
  // 스코프는 화면이 스코프 탭을 볼 때만 계산한다(D-085) — 프레임 응답에는 없고 /api/restore/scope로 받는다
  assert.equal(fr.body.frame.scopes, undefined);
  for (const [s, kind] of [['orig', 'waveform'], ['processed', 'vectorscope'], ['orig', 'parade'], ['processed', 'histogram']]) {
    const sc = await call('/api/restore/scope', { src: s, kind });
    assert.equal(sc.status, 200, JSON.stringify(sc.body));
    assert.ok(sc.body.summary.samples > 0);
  }
  for (const k of ['matte', 'orig_waveform', 'processed_vectorscope', 'orig_parade', 'processed_histogram']) {
    const img = await call(`/api/restore/image/${k}`);
    assert.equal(img.status, 200, k);
    assert.equal(Buffer.from(img.body).toString('latin1', 1, 4), 'PNG', k);
  }
  const pv = await call('/api/restore/preview', { start: 0, duration: 2 });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.ok(Number.isFinite(pv.body.preview.loudness.orig.integrated_lufs));
  t.diagnostic(JSON.stringify({ thumbs: ov.body.overview.thumbs.length, key_hue: ck.body.suggestion.hue, loud: pv.body.preview.loudness.orig.integrated_lufs }));
});

test('BIN-shot 빈 샷 → 복구 작업(P2 묶음: 영상 스트림 복사 + 채널 합침, 원본 출처 SHA-256)', async (t) => {
  const r = await call('/api/restore/new-shot', { name: 'p2shot' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const src = r.body.project.sources[0];
  assert.ok(r.body.working_copy?.note.includes('P2 묶음'), JSON.stringify(r.body.working_copy));
  assert.equal(src.origin.length, 2 + 4, '원본 파일(영상 2 + 음성 2채널×2조각) 출처 기록');
  for (const o of src.origin) assert.equal(o.sha256, await sha256File(o.path));
  // 같은 샷을 다시 열면 복구 목록에 새로 쌓지 않고 그 항목을 연다
  const n = r.body.workspace.items.length;
  const again = await call('/api/restore/new-shot', { name: 'p2shot' });
  assert.equal(again.body.reopened, true);
  assert.equal(again.body.workspace.items.length, n, '같은 샷이 복구 목록에 두 번 쌓임');
  assert.equal(r.body.info.audio[0].channels, 2, '채널이 한 스트림으로 합쳐지지 않음');
  assert.equal(r.body.info.video[0].codec, (await (await import('../engine/media_io.mjs')).inspect(shots.p2shot.video[0].file)).video[0].codec, '영상이 재인코딩됨');
  // 묶음 음성 채널 1 = 원본 조각 1·2 채널 1을 이은 것(샘플 동일)
  const { decodePcm } = await import('../engine/pcm.mjs');
  const w = await decodePcm(src.path), a0 = await decodePcm(shots.p2shot.channels[0].inputs[0]), a1 = await decodePcm(shots.p2shot.channels[0].inputs[1]);
  const n0 = a0.channels[0].length;
  assert.ok(a0.channels[0].every((v, i) => v === w.channels[0][i]) && a1.channels[0].every((v, i) => v === w.channels[0][n0 + i]), '음성 샘플이 원본과 다름');
  // 한 조각 일반 파일은 묶지 않고 원본 그대로
  const f = await call('/api/restore/new-shot', { name: 'fileshot' });
  assert.equal(f.body.project.sources[0].path, path.resolve(ctx.files.video));
  assert.equal(f.body.working_copy, null);
  assert.equal((await call('/api/restore/new-shot', { name: 'nope' })).body.code, 'NO_SHOT');
  t.diagnostic(JSON.stringify({ note: r.body.working_copy.note, origin: src.origin.length }));
});

test('P2-direct 한 조각 P2: 영상 원본 그대로(복사 없음) + 음성 작업 WAV → 미리듣기·렌더·원본 확인', async (t) => {
  const s = shots.p2one;
  const before = await Promise.all([s.video[0].file, ...s.channels.map((c) => c.inputs[0])].map(sha256File));
  const r = await call('/api/restore/new-shot', { name: 'p2one' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const src = r.body.project.sources[0];
  assert.equal(src.path, path.resolve(s.video[0].file), '영상은 카드 원본 그대로여야 함');
  assert.match(src.audio.path, /p2one\.audio\.wav$/);
  assert.match(r.body.working_copy.note, /복사 없음/);
  assert.equal(r.body.info.audio[0].channels, 2);
  assert.equal(r.body.info.video[0].codec, (await (await import('../engine/media_io.mjs')).inspect(s.video[0].file)).video[0].codec);
  assert.equal(src.origin.length, 3);
  // D-097: 카메라 프록시는 기록만 유지. 복구 A/B 재생은 고화질 원본으로 변환한다(색/대비 기준 일치).
  assert.equal(src.display_proxy, path.resolve(s.proxy));
  const vr = await fetch(base + '/api/restore/video');
  assert.equal(vr.status, 200);
  const playback = Buffer.from(await vr.arrayBuffer());
  assert.ok(!playback.equals(fs.readFileSync(s.proxy)), '카메라 프록시를 보정 비교 기준으로 그대로 보냄');
  const range = await fetch(base + '/api/restore/video', { headers: { Range: 'bytes=0-99' } });
  assert.equal(range.status, 206);
  assert.equal(Number(range.headers.get('content-range').split('/')[1]), playback.length);
  assert.ok(Buffer.from(await range.arrayBuffer()).equals(playback.subarray(0, 100)));
  // 음성 WAV 채널 = 원본 채널 파일(샘플 동일)
  const { decodePcm } = await import('../engine/pcm.mjs');
  const w = await decodePcm(src.audio.path);
  for (const ch of [0, 1]) {
    const a = await decodePcm(s.channels[ch].inputs[0]);
    assert.ok(a.channels[0].every((v, i) => v === w.channels[ch][i]), `채널 ${ch + 1} 샘플이 다름`);
  }
  // 미리듣기·렌더(음성 복구, 영상은 원본 MXF에서 스트림 복사)
  await call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 30 } });
  assert.equal((await call('/api/restore/preview', { start: 0, duration: 0.8 })).status, 200);
  const out = path.join(ctx.dir, 'p2one_restored.mov');
  assert.equal((await call('/api/restore/render', { output: out })).status, 200);
  const job = await waitJob();
  assert.equal(job.ok, true, JSON.stringify(job.error));
  assert.ok(job.report.sources.every((x) => x.unchanged));
  const oi = await (await import('../engine/media_io.mjs')).inspect(out);
  assert.equal(oi.audio[0].channels, 2);
  assert.equal(oi.video[0].codec, r.body.info.video[0].codec, '영상이 재인코딩됨');
  // 영상 효과만 켠 렌더(.mkv FFV1): 음성은 작업 WAV에서 그대로 복사된다
  await call('/api/restore/filter', { id: 'audio_restore', enabled: false });
  await call('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 20 } });
  const mkv = path.join(ctx.dir, 'p2one_dn.mkv');
  assert.equal((await call('/api/restore/render', { output: mkv })).status, 200);
  const job2 = await waitJob();
  assert.equal(job2.ok, true, JSON.stringify(job2.error));
  const mi = await (await import('../engine/media_io.mjs')).inspect(mkv);
  assert.equal(mi.audio[0]?.channels, 2, '영상 효과 렌더에 음성이 빠짐');
  const ma = await decodePcm(mkv);
  assert.ok(w.channels[1].slice(0, 4800).every((v, i) => Math.abs(v - ma.channels[1][i]) < 1e-6), '영상 효과 렌더의 음성이 원본 채널과 다름');
  // 다시 열면(빼고 다시 넣기) 음성 WAV를 다시 쓴다
  await call('/api/restore/remove', { index: r.body.workspace.active });
  const again = await call('/api/restore/new-shot', { name: 'p2one' });
  assert.match(again.body.working_copy.note, /다시 씀/);
  // 작업 음성 파일이 바뀌면 원본 확인에서 잡아낸다
  fs.appendFileSync(src.audio.path, Buffer.alloc(4));
  const v = await call('/api/restore/validate', {});
  assert.ok(v.body.validation.issues.some((i) => i.code === 'SOURCE_CHANGED'), JSON.stringify(v.body.validation));
  assert.deepEqual(await Promise.all([s.video[0].file, ...s.channels.map((c) => c.inputs[0])].map(sha256File)), before, '원본이 바뀜');
  await call('/api/restore/remove', { index: again.body.workspace.active });
  t.diagnostic(r.body.working_copy.note);
});

test('MXF-out 정제본 출력용 복구 결과(D-148): 작업 폴더에 편집 타임라인과 같은 형식 · 같은 설정은 재사용 · 다른 설정은 다른 파일 · 연결 가능', async () => {
  const s = shots.p2one;
  const { linkRestored } = await import('../app/lib/restored_clip.mjs');
  const { inspect } = await import('../engine/media_io.mjs');
  const r = await call('/api/restore/new-shot', { name: 'p2one' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const outDir = path.join(ctx.dir, 'work', 'restore-out');
  // 켠 복구 효과가 없으면 거부(원본과 같은 결과 — 편집 타임라인에서 출력)
  assert.equal((await call('/api/restore/render', { intermediate: true })).body.code, 'NOTHING_TO_RESTORE');
  await call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 30, highpass_hz: 80, channels: [0, 1], noise_profile: { start_sec: 0.1, end_sec: 0.6 } } });
  // 음성만 · 전체 → .mov(영상 스트림 복사), 사용자 경로 없이
  assert.equal((await call('/api/restore/render', { intermediate: true, output: 'C:\\무시\\x.mov', removed: true })).status, 200);
  const j1 = await waitJob();
  assert.equal(j1.ok, true, JSON.stringify(j1.error));
  assert.ok(j1.output.startsWith(outDir + path.sep), j1.output);
  assert.match(j1.output, /\.mov$/);
  assert.equal(j1.removedOutput, undefined, '중간 결과에는 제거된 성분 파일을 만들지 않음');
  assert.equal((await inspect(j1.output)).video[0].codec, r.body.info.video[0].codec, '영상이 재인코딩됨');
  const link = await linkRestored(s, j1.output, { ffprobe: requireTool('ffprobe'), restoreSrcDir: path.join(ctx.dir, 'work', 'restore-src') });
  assert.equal(link.has_video, true);
  assert.deepEqual(link.effects, ['audio_restore']);
  // 같은 설정 → 같은 파일(재사용 — 방금 쓴 시험 원본이면 엔진이 재사용 대신 다시 렌더하지만 결과는 같다)
  const sha0 = await sha256File(j1.output);
  await call('/api/restore/render', { intermediate: true });
  const j2 = await waitJob();
  assert.equal(j2.ok, true, JSON.stringify(j2.error));
  assert.equal(j2.output, j1.output);
  assert.equal(await sha256File(j2.output), sha0);
  // 구간만(영상 효과 없음) → 음성 .wav(영상은 원본 그대로 씀), 이름이 다름
  await call('/api/restore/render', { intermediate: true, range: { in: 3, out: 20 } });
  const j3 = await waitJob();
  assert.equal(j3.ok, true, JSON.stringify(j3.error));
  assert.match(j3.output, /\.wav$/);
  assert.notEqual(j3.output.replace(/\.wav$/, ''), j1.output.replace(/\.mov$/, ''));
  const l3 = await linkRestored(s, j3.output, { ffprobe: requireTool('ffprobe'), restoreSrcDir: path.join(ctx.dir, 'work', 'restore-src') });
  assert.deepEqual(l3.range, { in: 3, out: 20 });
  // 설정을 바꾸면 다른 파일 — 이미 연결한 예전 결과는 그대로(덮어쓰지 않음)
  const sha1 = sha0;
  await call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 60, highpass_hz: 120, channels: [0, 1], noise_profile: { start_sec: 0.1, end_sec: 0.6 } } });
  await call('/api/restore/render', { intermediate: true });
  const j4 = await waitJob();
  assert.notEqual(j4.output, j1.output);
  assert.equal(await sha256File(j1.output), sha1, '예전 결과 파일이 바뀜');
  // 영상 효과 → 무손실 .mkv
  await call('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 40, chroma: 30, temporal_radius: 1 } });
  await call('/api/restore/render', { intermediate: true });
  const j5 = await waitJob();
  assert.equal(j5.ok, true, JSON.stringify(j5.error));
  assert.match(j5.output, /\.mkv$/);
  await call('/api/restore/filter', { id: 'video_denoise', enabled: false });
  await call('/api/restore/remove', { index: r.body.workspace.active });
});

test('P2-direct 길이가 다른 카메라 프록시는 화면 표시에 쓰지 않는다', async () => {
  const r = await call('/api/restore/new-shot', { name: 'p2bad' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.project.sources[0].display_proxy, undefined);
  await call('/api/restore/remove', { index: r.body.workspace.active });
});

test('AUTO-gui 자동 복구 제안 API(측정만 — 프로젝트는 바꾸지 않음)', async () => {
  await call('/api/restore/new', { path: ctx.files.video422 });
  const before = JSON.stringify((await call('/api/restore/state')).body.project.clips[0].filters);
  for (const tool of ['audio', 'expo', 'dn', 'wb']) {
    const r = await call('/api/restore/auto', { tool, frame: 3 });
    assert.equal(r.status, 200, `${tool}: ${JSON.stringify(r.body)}`);
    // WB v3(새 프로젝트 기본, D-078): 무채색 근거가 없으면 값 없이 이유만(화면 평균 대체 없음)
    if (tool === 'wb' && !r.body.suggestion.params) assert.ok(r.body.suggestion.warnings.some((w) => w.code === 'WB_NO_EVIDENCE'), JSON.stringify(r.body.suggestion));
    // 노이즈 v2 자동(D-080): 잡음이 없는 합성 화면이면 값 없이 '필요 없음'(예전엔 최소 강도 10을 제안)
    else if (tool === 'dn' && !r.body.suggestion.params) assert.ok(r.body.suggestion.warnings.some((w) => ['LOW_NOISE', 'DN_NO_EVIDENCE'].includes(w.code)), JSON.stringify(r.body.suggestion));
    else assert.ok(r.body.suggestion.params && r.body.suggestion.explain, tool);
  }
  assert.equal(JSON.stringify((await call('/api/restore/state')).body.project.clips[0].filters), before, '제안만 했는데 설정이 바뀜');
  assert.equal((await call('/api/restore/auto', { tool: 'zz' })).body.code, 'BAD_PARAM');
});

test('M1-gui 설정 → 미리듣기(A/B 3종) → 렌더 → 원본 불변', async (t) => {
  const src = ctx.files.noisy;
  const before = await sha256File(src);
  await call('/api/restore/new', { path: src });

  // 미구현 효과는 켤 수 없다
  // 영상 없는 원본에는 영상 효과를 켤 수 없다
  for (const id of ['masked_exposure', 'white_balance', 'video_denoise']) assert.equal((await call('/api/restore/filter', { id, enabled: true })).body.code, 'NO_VIDEO');
  assert.equal((await call('/api/restore/filter', { id: 'nope', enabled: true })).body.code, 'BAD_PARAM');
  // 범위 밖 값은 거부되고 상태는 그대로
  assert.equal((await call('/api/restore/filter', { id: 'audio_restore', params: { strength: 150 } })).body.code, 'BAD_PARAM');
  assert.equal((await call('/api/restore/state')).body.project.clips[0].filters[0].params.strength, 0);

  // D-128: 새로 연 파일은 '처리할 채널'이 비어 있다 → 음성 복구를 켜고 값을 넣어도 채널을 고르기 전에는 원본 그대로(미리듣기 비활성)
  assert.deepEqual((await call('/api/restore/state')).body.project.clips[0].filters[0].params.channels, []);
  const idle = await call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 50, noise_profile: { start_sec: 0.2, end_sec: 1.3 } } });
  assert.equal(idle.status, 200);
  const pv0 = await call('/api/restore/preview', { start: 0, duration: 2 });
  assert.equal(pv0.status, 200, JSON.stringify(pv0.body));
  assert.equal(pv0.body.preview.active, false, '채널을 고르지 않았는데 음성 복구가 적용됨');

  const set = await call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 50, highpass_hz: 80, noise_profile: { start_sec: 0.2, end_sec: 1.3 }, channels: [0] } });
  assert.equal(set.status, 200);
  assert.equal(set.body.project.clips[0].filters[0].enabled, true);

  const pv = await call('/api/restore/preview', { start: 0, duration: 6 });
  // 이어 듣기의 다음 창(D-131)은 지금 듣는 미리듣기를 바꾸지 않고 따로 받는다
  const wavOf = async (q) => Buffer.from(await (await fetch(`${base}/api/restore/audio/orig${q}`)).arrayBuffer());
  const now0 = await wavOf(''), nx = await call('/api/restore/preview', { start: 6, duration: 2, quick: true, next: true });
  assert.equal(nx.status, 200);
  assert.ok(Math.abs(nx.body.preview.start - 6) < 0.001 && nx.body.project === undefined);
  assert.ok((await wavOf('')).equals(now0));
  assert.ok((await wavOf('?next')).length < now0.length);
  assert.equal((await call('/api/restore/state')).body.preview.made_at, pv.body.preview.made_at);
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.equal(pv.body.preview.active, true);
  assert.equal(pv.body.preview.files, undefined, '내부 경로가 화면에 노출됨');
  for (const k of ['orig', 'processed', 'removed']) {
    const a = await call(`/api/restore/audio/${k}`);
    assert.equal(a.status, 200);
    assert.equal(Buffer.from(a.body).toString('ascii', 0, 4), 'RIFF');
    assert.equal(a.body.byteLength, 44 + 6 * 48000 * 4);
  }

  const out = path.join(ctx.dir, 'gui_out.wav');
  const r = await call('/api/restore/render', { output: out, removed: true });
  assert.equal(r.status, 200);
  const job = await waitJob();
  assert.equal(job.ok, true, JSON.stringify(job.error));
  assert.ok(fs.existsSync(out));
  assert.ok(fs.existsSync(job.reportPath));
  assert.ok(fs.existsSync(job.removedOutput));
  assert.ok(job.report.sources.every((s) => s.unchanged));
  assert.equal(await sha256File(src), before);

  // 같은 원본·같은 설정으로 같은 출력에 다시 렌더 → 검증된 기존 결과 재사용(D-089, 출력 SHA-256 확인)
  await call('/api/restore/render', { output: out });
  const same = await waitJob();
  assert.equal(same.ok, true, JSON.stringify(same.error));
  assert.ok(same.report.reused);
  // 설정이 바뀌면 재사용하지 않고, 덮어쓰기 없이 거부
  const cur = (await call('/api/restore/state')).body.project.clips[0].filters.find((f) => f.id === 'audio_restore').params;
  await call('/api/restore/filter', { id: 'audio_restore', params: { strength: (cur.strength || 0) === 30 ? 31 : 30 } });
  await call('/api/restore/render', { output: out });
  const again = await waitJob();
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'OUTPUT_EXISTS');
  t.diagnostic(JSON.stringify({ pipeline: job.report.pipeline, output: path.basename(out) }));
});

// 구간별 강도 키프레임: 화면 API로 저장·검사 → 미리듣기·렌더 보고서에 반영, 자동 복구 값은 강도 하나(키프레임 지움은 화면이 함께 보냄)
test('SWITCH-gui 프레임 미리보기 중 파일 전환: 이전 파일 결과는 버리고(취소·STALE) 새 파일 화면만, 작업자·디코더 정리 뒤 정상', async (t) => {
  const a = path.join(ctx.dir, 'switch_a.mov'), b = path.join(ctx.dir, 'switch_b.mov');
  fs.copyFileSync(ctx.files.video, a);
  fs.copyFileSync(ctx.files.video422, b);
  const shaA = await sha256File(a), shaB = await sha256File(b);
  const added = await call('/api/restore/add', { paths: [a, b] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const items = added.body.workspace.items, ia = items.findIndex((x) => path.resolve(x.path) === path.resolve(a)), ib = items.findIndex((x) => path.resolve(x.path) === path.resolve(b));
  assert.ok(ia >= 0 && ib >= 0);
  if (added.body.workspace.active !== ia) await call('/api/restore/select', { index: ia });
  // 첫 파일을 무겁게(인물 기준 학습 + 노이즈 반경 2) — 전환 순간에 아직 처리 중이도록
  await call('/api/restore/mask', { id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.3 }] });
  await call('/api/restore/filter', { id: 'masked_exposure', enabled: true, params: { ev: 1, feather: 10, skin_mask: 60, assume_transfer: 'bt709' } });
  await call('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 40, chroma: 30, temporal_radius: 2 } });
  const before = (await call('/api/restore/perf')).body.preview?.client?.cancelled ?? 0;
  const pending = call('/api/restore/frame', { frame: 150 });
  await new Promise((r) => setTimeout(r, 30));
  const sw = await call('/api/restore/select', { index: ib });
  assert.equal(sw.status, 200, JSON.stringify(sw.body));
  const old = await pending;
  // 이전 파일 요청: 취소(CANCELLED)·전환 뒤 도착(STALE)이면 400, 전환 전에 끝났으면 200 — 어느 쪽이든 화면 상태에 남지 않는다
  if (old.status !== 200) assert.ok(['CANCELLED', 'STALE'].includes(old.body.code), JSON.stringify(old.body));
  const st = (await call('/api/restore/state')).body;
  assert.equal(path.resolve(st.project.sources[0].path), path.resolve(b));
  assert.equal(st.frame, null, '이전 파일의 프레임이 새 파일 화면에 남으면 안 됨');
  assert.equal((await call('/api/restore/image/processed')).status, 404, '이전 파일 그림을 내보내면 안 됨');
  // 새 파일 미리보기는 정상(작업자 재사용 또는 새로 시작)
  const fr = await call('/api/restore/frame', { frame: 3 });
  assert.equal(fr.status, 200, JSON.stringify(fr.body));
  assert.equal(fr.body.frame.width, 320);
  assert.equal(path.resolve(fr.body.project.sources[0].path), path.resolve(b));
  assert.equal(fr.body.frame.applied, false, '새 파일에는 이전 파일의 효과가 없다');
  const perf = (await call('/api/restore/perf')).body;
  // 원본 불변
  assert.equal(await sha256File(a), shaA);
  assert.equal(await sha256File(b), shaB);
  t.diagnostic(JSON.stringify({ old_status: old.status, old_code: old.body.code, cancelled: (perf.preview?.client?.cancelled ?? 0) - before, session: perf.preview?.worker?.session ?? null }));
});

test('SKF-gui 강도 키프레임 저장 → 미리듣기 → 렌더 보고서, 잘못된 값 거부', async () => {
  const src = ctx.files.noisy;
  const before = await sha256File(src);
  await call('/api/restore/new', { path: src });
  assert.equal((await call('/api/restore/filter', { id: 'audio_restore', params: { strength_keyframes: [{ time_sec: 1, strength: 120 }] } })).body.code, 'BAD_PARAM');
  const kf = [{ time_sec: 2, strength: 0 }, { time_sec: 4, strength: 70 }];
  const set = await call('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 0, strength_keyframes: kf, noise_profile: { start_sec: 0.2, end_sec: 1.3 }, channels: [0] } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.project.clips[0].filters[0].params.strength_keyframes, kf);
  // 강도 슬라이더가 0이어도 키프레임이 있으면 켜진 효과
  const pv = await call('/api/restore/preview', { start: 3, duration: 3 });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.equal(pv.body.preview.active, true);
  const out = path.join(ctx.dir, 'skf_out.wav');
  assert.equal((await call('/api/restore/render', { output: out })).status, 200);
  const job = await waitJob();
  assert.equal(job.ok, true, JSON.stringify(job.error));
  assert.match(job.report.pipeline.join(' | '), /strength 키프레임 ×2 \(2s:0 4s:70/);
  assert.equal(await sha256File(src), before);
  // 지우기
  const clr = await call('/api/restore/filter', { id: 'audio_restore', params: { strength_keyframes: [] } });
  assert.deepEqual(clr.body.project.clips[0].filters[0].params.strength_keyframes, []);
});
