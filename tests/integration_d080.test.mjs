// D-080 회귀 시험: ① 음성 중간 시간 공백(동기) ② 노이즈 v2 움직임 정렬·디테일 보호 ③ 의도한 틸트 × 헤드룸 ④ 조합 검사 프레임별 ⑤ 실제 음성 분리 + 영상 네 효과.
// 합성 시험 자료(정답을 아는 그림·소리)만 쓴다 — 실제 화질·음질 판정이 아니다. 분리 엔진(app/bin, git 제외)이 없으면 ⑤는 건너뛰고 이유를 남긴다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { alignedNoise, autoDenoise, madSigma } from '../engine/auto.mjs';
import { blockMotion, denoiseFrame, newDenoiseStats } from '../engine/denoise.mjs';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { SR, speechLikeV2, steadyNoise } from '../engine/fixtures.mjs';
import { sha256File } from '../engine/hash.mjs';
import { audioTimeline, inspect, videoTimestamps } from '../engine/media_io.mjs';
import { previewAudio } from '../engine/preview.mjs';
import { addSource, createProject, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject, verifyProcessedAudio } from '../engine/render.mjs';
import { findDeepFilter } from '../engine/separation.mjs';
import { analyzeShake } from '../engine/stabilize.mjs';
import { headroomPair, planStabilizationV2 } from '../engine/stabilize_v2.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { chainWarnings, comboSummary, newChainStats, previewChainFrame, processChainFrame, videoChainSetup } from '../engine/video_render.mjs';
import { faceYcc } from './face_fixture.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-d080-'));
process.env.NRS_SEPARATION_CACHE = path.join(dir, 'sepcache');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const ff = () => requireTool('ffmpeg');
const log = (k, v) => console.log(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);

// ---------------------------------------------------------------- ① 음성 시간 공백
async function lavfi(name, af, { video = 3.2, audio = 3, codec = 'pcm_s16le', ext = 'mkv' } = {}) {
  const out = path.join(dir, `${name}.${ext}`);
  const r = await run(ff(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=64x48:rate=25:duration=${video}`, '-f', 'lavfi', '-i', `sine=frequency=300:sample_rate=48000:duration=${audio}`, ...(af ? ['-af', af] : []), '-c:v', 'ffv1', '-c:a', codec, out]);
  assert.equal(r.code, 0, r.stderr);
  return out;
}
const fiveFx = (p, { audio = true } = {}) => {
  const fx = (id) => p.clips[0].filters.find((x) => x.id === id);
  if (audio) { Object.assign(fx('audio_restore'), { enabled: true }); fx('audio_restore').params.highpass_hz = 80; }
  Object.assign(fx('video_denoise'), { enabled: true, params: { algorithm: 'nrs-temporal-spatial-2', strength: 40, chroma: 40, spatial: 20, temporal_radius: 1, mix: 100 } });
  Object.assign(fx('white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-3', temperature: -10, tint: 0, assume_color: 'bt709', regions: [] } });
};

test('D080 음성 공백: 원본 음성 시간축 검사(공백·겹침·AAC priming 오탐 없음) — 공백 입력은 음성 처리 전에 거부, 영상만은 원본 음성 복사로 렌더, 출력 검사도 중간 공백을 잡음', async () => {
  const gap = await lavfi('gap', "asetpts='PTS+if(gte(T,1),0.2/TB,0)'");
  const tl = await audioTimeline(gap);
  log('공백 원본 시간축', { start: tl.start, end: tl.end, samples: tl.samples, issues: tl.issues });
  assert.equal(tl.samples, 144000);
  assert.ok(Math.abs(tl.end - 3.2) < 0.002, `원본 음성 끝 ${tl.end}`);
  assert.equal(tl.issues[0].kind, 'gap');
  assert.ok(Math.abs(tl.issues[0].size_ms - 200) < 2 && Math.abs(tl.issues[0].at - 1) < 0.03);
  // 겹침·역행
  const ov = await lavfi('overlap', "asetpts='PTS-if(gte(T,1),0.1/TB,0)'");
  assert.ok((await audioTimeline(ov)).issues.some((i) => i.kind === 'overlap' || i.kind === 'backward'));
  // 압축 음성(AAC, priming·skip_samples)과 컨테이너 1ms 반올림은 공백이 아니다
  const aac = await lavfi('aac', null, { codec: 'aac', ext: 'mp4' });
  assert.equal((await audioTimeline(aac)).issue_count, 0);
  const late = await lavfi('late', 'asetpts=PTS+0.3/TB');
  const ltl = await audioTimeline(late);
  assert.equal(ltl.issue_count, 0);
  assert.ok(Math.abs(ltl.start - 0.3) < 0.002);

  // 음성 + 영상 효과: 예전에는 성공(출력 음성 끝 3.0초, 공백 뒤 소리가 200ms 앞당겨짐) → 이제 음성 처리 전에 거부
  const p = createProject('gap'); await addSource(p, gap); fiveFx(p);
  const t0 = performance.now();
  await assert.rejects(renderProject(p, path.join(dir, 'gap_out.mkv')), (e) => e.code === 'AUDIO_TIMELINE_UNSUPPORTED' && /1\.00\d초/.test(e.message) && /200\.\d+ms/.test(e.message));
  log('거부까지', `${Math.round(performance.now() - t0)}ms`);
  assert.ok(!fs.readdirSync(dir).some((x) => x.startsWith('.gap_out')), '임시 파일이 남음');
  // 음성만(.wav)도 같은 이유로 거부
  const pa = createProject('gapwav'); await addSource(pa, gap);
  Object.assign(pa.clips[0].filters.find((x) => x.id === 'audio_restore'), { enabled: true }); pa.clips[0].filters.find((x) => x.id === 'audio_restore').params.highpass_hz = 80;
  await assert.rejects(renderProject(pa, path.join(dir, 'gap.wav')), { code: 'AUDIO_TIMELINE_UNSUPPORTED' });
  // 영상 효과만: 원본 음성 패킷 복사(공백 그대로) — 출력 음성 끝이 원본과 같다
  const pv = createProject('gapv'); await addSource(pv, gap); fiveFx(pv, { audio: false });
  const rep = await renderProject(pv, path.join(dir, 'gap_video.mkv'));
  const otl = await audioTimeline(path.join(dir, 'gap_video.mkv'));
  assert.ok(Math.abs(otl.end - tl.end) < 0.002 && otl.issues[0].kind === 'gap', JSON.stringify(otl));
  assert.ok(rep.frame_check.timestamps.audio_packets_verified > 0);
  // 출력 검사: 시작 시각·샘플 수가 같아도 중간 공백이 사라진(또는 생긴) 출력은 통과하지 않는다
  const flat = await lavfi('flat', null);
  const flatTl = await audioTimeline(flat);
  await assert.rejects(verifyProcessedAudio(gap, { start: flatTl.start, frames: flatTl.samples, channels: 1, sampleRate: 48000, timeline: flatTl }), { code: 'AUDIO_SYNC_MISMATCH' });
  await assert.rejects(verifyProcessedAudio(flat, { start: tl.start, frames: tl.samples, channels: 1, sampleRate: 48000, timeline: tl }), { code: 'AUDIO_SYNC_MISMATCH' });
  // 음성 시작 0.3초(영상 0초) + 다섯 효과: 원래 시각 경로로 성공, 음성 시작·끝 그대로
  const pl = createProject('late'); await addSource(pl, late); fiveFx(pl);
  const rl = await renderProject(pl, path.join(dir, 'late_out.mkv'));
  log('음성 0.3초 시작', rl.frame_check.audio);
  assert.ok(rl.frame_check.audio.start_error_seconds <= 0.000501 && rl.frame_check.audio.end_error_seconds <= 0.000501 && Math.abs(rl.frame_check.audio.output_start_seconds - 0.3) < 0.002);
});

// ---------------------------------------------------------------- ② 노이즈 v2
const F444 = pixelFormat('yuv444p', 64, 16, 'tv');
const bar = (x0, y = 40) => { const b = Buffer.alloc(F444.frameSize), p = planesOf(b, F444); p.y.fill(32); p.u.fill(128); p.v.fill(128); for (let r = 0; r < 16; r++) for (let x = x0; x < x0 + 4; x++) p.y[r * 64 + x] = y; return b; };
test('D080 노이즈 재현: 잡음 없는 저대비 물체(32/40, 4px씩 이동, 강도 100) — v1은 예전 그대로(40→36, 배경 33), v2는 물체·배경 그대로', () => {
  const P = { strength: 100, chroma: 0, spatial: 0, temporal_radius: 1, mix: 100 };
  const v1 = planesOf(denoiseFrame([bar(16), bar(20), bar(24)], 1, F444, P), F444).y;
  assert.deepEqual([v1[8 * 64 + 21], v1[8 * 64 + 17], v1[8 * 64 + 25]], [36, 33, 33], 'v1 재현성(예전 프로젝트)');
  const st = newDenoiseStats();
  const v2 = planesOf(denoiseFrame([bar(16), bar(20), bar(24)], 1, F444, { ...P, algorithm: 'nrs-temporal-spatial-2' }, {}, st), F444).y;
  for (let x = 0; x < 64; x++) assert.equal(v2[8 * 64 + x], x >= 20 && x < 24 ? 40 : 32, `x=${x}`);
  assert.ok(st.blocks_aligned > 0 && st.px_temporal > 0, '정렬된 이웃을 실제로 썼다');
});

// 깨끗한 기준 영상 + 잡음(시험 전용): 저대비 이동 물체, 움직이는 질감(팬), 가림, 플래시
const W = 160, H = 96, F420 = pixelFormat('yuv420p', W, H, 'tv');
let seed = 3;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-9, rnd()))) * Math.cos(2 * Math.PI * rnd());
function scene(n, { pan = 0, objStep = 4, flash = false, occluder = false } = {}) {
  const b = Buffer.alloc(F420.frameSize), p = planesOf(b, F420), ox = n * pan;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const X = x + ox;
    let Y = 100 + 5 * Math.sin(X * 0.8) * Math.sin(y * 0.6) + 3 * Math.sin(X * 0.21 + y * 0.33); // 피부결·직물 같은 저대비 질감
    if (y >= 60 && y < 76 && ((X >> 1) + (y >> 1)) % 2) Y += 50; // 작은 글씨 같은 무늬
    const o = 30 + n * objStep;
    if (x >= o && x < o + 6 && y >= 10 && y < 50) Y += 8; // 저대비 이동 물체
    if (occluder && n >= 2 && x >= 100 && x < 130 && y >= 10 && y < 40) Y = 40; // 현재 프레임부터 가림
    p.y[y * W + x] = Math.round(flash ? Y + 60 : Y);
  }
  for (let y = 0; y < F420.ch; y++) for (let x = 0; x < F420.cw; x++) { p.u[y * F420.cw + x] = (2 * x + ox) % 60 < 30 ? 110 : 146; p.v[y * F420.cw + x] = 128; }
  return b;
}
const addNoise = (b, s) => { const o = Buffer.from(b), p = planesOf(o, F420); for (const k of ['y', 'u', 'v']) for (let i = 0; i < p[k].length; i++) p[k][i] = Math.max(0, Math.min(255, Math.round(p[k][i] + s * gauss() * (k === 'y' ? 1 : 0.6)))); return o; };
const rmse = (a, b, key, pick = () => true) => { const A = planesOf(a, F420)[key], B = planesOf(b, F420)[key]; let s = 0, c = 0; for (let i = 0; i < A.length; i++) if (pick(i)) { s += (A[i] - B[i]) ** 2; c++; } return Math.sqrt(s / c); };
const objContrast = (b, n, step = 4) => { const y = planesOf(b, F420).y, o = 30 + n * step; let a = 0, c = 0, g = 0, d = 0; for (let r = 14; r < 46; r++) { for (let x = o + 1; x < o + 5; x++) { a += y[r * W + x]; c++; } for (const x of [o - 10, o + 14]) { g += y[r * W + x]; d++; } } return a / c - g / d; };

test('D080 노이즈 v2 중간 강도(잡음 σ2, 강도 60): 잡음은 줄고 저대비 이동 물체 대비·질감은 유지, 잔상 없음, 팬 중에도 정렬해 씀, 가림·플래시 참조는 제외', () => {
  const cases = [];
  for (const [name, opt] of [['정지', { pan: 0 }], ['팬 3px', { pan: 3 }], ['가림', { pan: 0, occluder: true }]]) {
    const clean = [0, 1, 2, 3, 4].map((n) => scene(n, opt)), noisy = clean.map((b) => addNoise(b, 2));
    const P = { strength: 60, chroma: 60, spatial: 20, temporal_radius: 2, mix: 100 };
    const st = newDenoiseStats();
    const v2 = denoiseFrame(noisy, 2, F420, { ...P, algorithm: 'nrs-temporal-spatial-2' }, {}, st), v1 = denoiseFrame(noisy, 2, F420, P);
    const flat = (i) => { const y = (i / W) | 0; return y >= 80; };
    const r = { name, noisyY: rmse(noisy[2], clean[2], 'y'), v1Y: rmse(v1, clean[2], 'y'), v2Y: rmse(v2, clean[2], 'y'), v2Flat: rmse(v2, clean[2], 'y', flat), noisyFlat: rmse(noisy[2], clean[2], 'y', flat), contrast: { clean: objContrast(clean[2], 2), v1: objContrast(v1, 2), v2: objContrast(v2, 2) }, aligned: `${st.blocks_aligned}/${st.blocks}` };
    cases.push(r);
    assert.ok(r.v2Y < r.noisyY * 0.9, `${name}: v2가 잡음을 거의 줄이지 못함 ${r.v2Y} vs ${r.noisyY}`);
    assert.ok(r.contrast.v2 > 7, `${name}: 저대비 물체 대비 ${r.contrast.v2}/8`);
    if (opt.occluder) {
      const occ = (i) => { const x = i % W, y = (i / W) | 0; return x >= 104 && x < 126 && y >= 14 && y < 36; };
      assert.ok(rmse(v2, clean[2], 'y', occ) < 2.5, `가림 영역 오차 ${rmse(v2, clean[2], 'y', occ)} — 가리기 전 배경이 섞임`);
    }
  }
  log('노이즈 v1/v2(σ2 강도 60)', cases.map((c) => ({ ...c, noisyY: c.noisyY.toFixed(2), v1Y: c.v1Y.toFixed(2), v2Y: c.v2Y.toFixed(2), contrast: Object.fromEntries(Object.entries(c.contrast).map(([k, v]) => [k, v.toFixed(2)])) })));
  // 플래시 프레임은 장면 전환으로 보고 그 너머까지 안 씀
  const fl = [0, 1, 2, 3, 4].map((n) => addNoise(scene(n, { flash: n === 3 }), 2)), st = newDenoiseStats();
  denoiseFrame(fl, 2, F420, { algorithm: 'nrs-temporal-spatial-2', strength: 60, chroma: 60, spatial: 0, temporal_radius: 2, mix: 100 }, {}, st);
  assert.equal(st.neighbors_cut, 1);
  // 큰 움직임(범위 32px 밖)·화면 밖 참조는 정렬하지 않음 → 그 블록은 현재 프레임만
  const a = scene(0), b = scene(0, { pan: 0 }), shifted = Buffer.from(b), ps = planesOf(shifted, F420), pa = planesOf(a, F420);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) ps.y[y * W + x] = pa.y[y * W + Math.min(W - 1, x + 50)];
  const m = blockMotion(pa.y, ps.y, W, H);
  let far = 0; for (let k = 0; k < m.bw * m.bh; k++) if (m.mv[2 * k] !== 0x7fff && Math.abs(m.mv[2 * k]) > 34) far++;
  assert.equal(far, 0, '탐색 범위 밖 움직임을 정렬했다고 봄');
  // 인터레이스: 세로 이동은 2줄 단위(같은 필드)
  const mi = blockMotion(pa.y, planesOf(scene(1, { pan: 3 }), F420).y, W, H, { evenY: true });
  for (let k = 0; k < mi.bw * mi.bh; k++) if (mi.mv[2 * k] !== 0x7fff) assert.equal(Math.abs(mi.mv[2 * k + 1] % 2), 0);
});

test('D080 노이즈 v2 색 경계 보호 + 10bit 4:2:2 범위 유지 + 자동 추정(움직임·조명 변화를 잡음으로 세지 않음, 잡음 없으면 제안 없음)', async () => {
  // 색 경계: 휘도 경계와 같은 자리의 저대비 색 경계(Cb 124/134 — v1 색 범위 σ보다 작음)가 공간 필터로 번지지 않음
  const cedge = () => { const o = Buffer.alloc(F420.frameSize), p = planesOf(o, F420); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) p.y[y * W + x] = x < 80 ? 90 : 110; for (let y = 0; y < F420.ch; y++) for (let x = 0; x < F420.cw; x++) { p.u[y * F420.cw + x] = x < 40 ? 124 : 134; p.v[y * F420.cw + x] = 128; } return o; };
  const ce = cedge(), cn = [0, 1, 2].map(() => addNoise(ce, 1));
  const P = { strength: 40, chroma: 100, spatial: 100, temporal_radius: 0, mix: 100 };
  const step = (b) => { const u = planesOf(b, F420).u; let s = 0; for (let y = 2; y < F420.ch - 2; y++) s += u[y * F420.cw + 40] - u[y * F420.cw + 39]; return s / (F420.ch - 4); };
  const e0 = step(ce), e1 = step(denoiseFrame(cn, 1, F420, P)), e2 = step(denoiseFrame(cn, 1, F420, { ...P, algorithm: 'nrs-temporal-spatial-2' }));
  log('색 경계 높이(기준/v1/v2, Cb 코드)', [e0, e1.toFixed(2), e2.toFixed(2)]);
  assert.ok(e2 > e1 && Math.abs(e2 - e0) <= 0.3, `v2 색 경계 ${e2} / v1 ${e1} / 기준 ${e0}`);
  // 10bit 4:2:2: 값 범위·NaN
  const f10 = pixelFormat('yuv422p10le', 64, 32, 'tv'), mk = (o) => { const b = Buffer.alloc(f10.frameSize), p = planesOf(b, f10); for (let i = 0; i < p.y.length; i++) p.y[i] = 64 + ((i * 37 + o * 11) % 876); p.u.fill(512); p.v.fill(512); return b; };
  const o10 = planesOf(denoiseFrame([mk(0), mk(1), mk(2)], 1, f10, { algorithm: 'nrs-temporal-spatial-2', strength: 50, chroma: 50, spatial: 30, temporal_radius: 1, mix: 100 }), f10);
  assert.ok(o10.y.every((v) => Number.isInteger(v) && v >= 0 && v <= 1023));
  // 자동 추정: 알고 있는 잡음 σ2(8bit)에 팬 3px + 전체 밝기 +6 → 같은 자리 차이는 크게, 정렬 추정은 가깝게
  const a = addNoise(scene(0, { pan: 3 }), 2), b0 = addNoise(scene(1, { pan: 3 }), 2), b = Buffer.from(b0), pb = planesOf(b, F420);
  for (let i = 0; i < pb.y.length; i++) pb.y[i] = Math.min(255, pb.y[i] + 6);
  const truth = 2 / F420.yScale, est = alignedNoise(a, b, F420).sy, naive = madSigma(planesOf(a, F420).y, pb.y, F420.yScale);
  log('잡음 σ 추정(참값/정렬/같은 자리)', [truth.toFixed(4), est.toFixed(4), naive.toFixed(4)]);
  assert.ok(Math.abs(est - truth) / truth < 0.3, `정렬 추정 ${est} vs 참값 ${truth}`);
  assert.ok(Math.abs(naive - truth) / truth > Math.abs(est - truth) / truth, '같은 자리 차이보다 정확하지 않음');
  // 잡음 없는 영상 → 제안 없음(예전: 최소 강도 10)
  const raw = path.join(dir, 'clean.yuv'), mkv = path.join(dir, 'clean.mkv');
  fs.writeFileSync(raw, Buffer.concat([0, 1, 2, 3].map((n) => scene(n, { pan: 2 }))));
  assert.equal((await run(ff(), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-framerate', '25', '-i', raw, '-c:v', 'ffv1', mkv])).code, 0);
  const p = createProject('clean'); await addSource(p, mkv);
  const s = await autoDenoise(p, await inspect(mkv), 1);
  assert.equal(s.params, null);
  assert.ok(s.warnings.some((w) => w.code === 'LOW_NOISE'));
});

// ---------------------------------------------------------------- ③ 의도한 틸트 × 헤드룸
const SW = 1920, SH = 1080;
const tiltAnalysis = (fn) => { const m = [[0, 0, 0, 0, 1]]; for (let n = 1; n < 300; n++) m.push(fn(n)); return { version: 2, units: 'frame', interlaced: false, width: SW, height: SH, fps_num: 30, fps_den: 1, motion: m }; };
const tiltTop = (n) => ({ top: Math.max(0, Math.min(450, 450 - (n - 60) * 3.75)), xs: [-100, 100] });
const finalCheck = (pl, ranges, dim) => {
  let worst = Infinity;
  pl.corr.forEach((c, i) => { const hp = headroomPair(c, pl.zoom, pl.heads[i], SW, SH); if (hp) worst = Math.min(worst, hp.out - hp.orig); });
  const spans = ranges.map(([a, b]) => { const v = pl.corr.slice(a, b + 1).map((c) => c[dim]); return Math.max(...v) - Math.min(...v); });
  const edge = ranges.flatMap(([a, b]) => [Math.abs(pl.corr[a][dim] - pl.corr[a - 1][dim]), Math.abs(pl.corr[b + 1][dim] - pl.corr[b][dim])]);
  return { worst, span: Math.max(...spans), edge: Math.max(...edge) };
};
test('D080 틸트 × 헤드룸 재현: 자동 틸트 제외 53~185 — v2는 예전 그대로 세로 보정이 −27→−55px로 변함, v3는 구간 안 상수(고정 크롭)·헤드룸 유지·경계 튐 없음', () => {
  const a = tiltAnalysis((n) => [0, n >= 60 && n < 180 ? 35 : 8 * Math.cos(n * 0.6), 0, 0, 0]);
  const P = { max_crop: 12, vertical: 80, auto_intent: true };
  const v2 = planStabilizationV2(a, { ...P, algorithm: 'nrs-stabilize-2' }, { manualTop: tiltTop });
  const ex = v2.excluded.auto.find((r) => r[2] === 'tilt');
  assert.deepEqual(ex.slice(0, 2), [53, 185]);
  const c2 = finalCheck(v2, [ex], 1);
  assert.ok(c2.span > 25, `v2 재현(예전 결과): 제외 구간 세로 보정 변화 ${c2.span}`);
  const v3 = planStabilizationV2(a, { ...P, algorithm: 'nrs-stabilize-3' }, { manualTop: tiltTop });
  const c3 = finalCheck(v3, [v3.excluded.auto.find((r) => r[2] === 'tilt')], 1);
  log('틸트 제외 구간(최종 변환)', { v2: c2, v3: c3, v3_fixed: v3.headroom.fixed_runs, zoom: v3.zoom });
  assert.ok(c3.span < 1e-6, `v3 제외 구간 세로 보정 변화 ${c3.span}px`);
  // D-081: 예전 −0.0021(높이 0.2% = 2.16px 손실 허용)이 아니라 계산 오차(1e-6px)만 — v3는 실제 헤드룸 손실을 허용하지 않는다
  assert.ok(c3.worst * SH >= -1e-6, `헤드룸 ${c3.worst * SH}px`);
  assert.ok(c3.edge < 1, `경계 튐 ${c3.edge}px`);
  assert.equal(v3.headroom.violations, 0);
});

test('D080 v3 수동 제외 + 움직이는 머리, 팬 + 헤드룸, 회전·크기 보정으로 고정 위치가 불가능하면 그 구간 보정 포기, 검출 실패·원본부터 잘린 머리', () => {
  // 수동 제외 100~160 (모든 성분) + 머리가 구간 안에서 아래→위로
  const walk = tiltAnalysis((n) => [3 * Math.sin(n * 0.9), 8 * Math.cos(n * 0.6), 0.002 * Math.sin(n * 0.5), 0, 0]);
  const head = (n) => ({ top: 300 - Math.max(0, Math.min(60, n - 100)) * 4, xs: [-150, 150] });
  const m3 = planStabilizationV2(walk, { algorithm: 'nrs-stabilize-3', max_crop: 10, vertical: 80, exclude_ranges: [[100, 160]] }, { manualTop: head });
  const cm = finalCheck(m3, [[100, 160]], 1);
  for (const d of [0, 2, 3]) assert.ok(m3.corr.slice(100, 161).every((c) => Math.abs(c[d]) < 1e-9), `수동 제외 성분 ${d}이 0이 아님`);
  assert.ok(cm.span < 1e-6 && cm.worst * SH >= -1e-6 && cm.edge < 1, JSON.stringify(cm));
  // 팬(가로 이동 연속) + 헤드룸: 팬 구간 가로 보정은 0, 헤드룸 유지
  const pan = tiltAnalysis((n) => [n >= 80 && n < 160 ? 30 : 3 * Math.sin(n), 6 * Math.cos(n * 0.7), 0, 0, 0]);
  const pp = planStabilizationV2(pan, { algorithm: 'nrs-stabilize-3', max_crop: 10, vertical: 80 }, { manualTop: () => ({ top: 120, xs: [-200, 200] }) });
  const pr = pp.excluded.auto.find((r) => r[2] === 'pan');
  assert.ok(pr && pp.corr.slice(pr[0], pr[1] + 1).every((c) => Math.abs(c[0]) < 1e-9 && Math.abs(c[2]) < 1e-9));
  assert.ok(finalCheck(pp, [pr], 1).worst * SH >= -1e-6);
  // 틸트 구간에 크기 떨림이 있어 상수 세로 위치가 가장자리 밖이 되는 경우: 그 구간 다른 성분 보정을 0으로(원본 쪽으로 후퇴), 세로는 상수, 헤드룸 유지
  const tz = tiltAnalysis((n) => [0, n >= 60 && n < 180 ? 35 : 8 * Math.cos(n * 0.6), 0, 0.01 * Math.sin(n * 1.1), 0]);
  const pz = planStabilizationV2(tz, { algorithm: 'nrs-stabilize-3', max_crop: 6, vertical: 80 }, { manualTop: tiltTop });
  const rz = pz.excluded.auto.find((r) => r[2] === 'tilt');
  const cz = finalCheck(pz, [rz], 1);
  log('틸트 + 크기 떨림(크롭 6%)', { fixed: pz.headroom.fixed_runs, check: cz, violations: pz.headroom.violations });
  assert.ok(cz.span < 1e-6 && cz.worst * SH >= -1e-6 && pz.headroom.violations === 0, JSON.stringify(cz));
  // 검출 실패(머리 정보 없음 = 맨 위로 봄)·원본부터 잘린 머리(top < 0): 위 가장자리를 더 자르지 않음
  const un = planStabilizationV2(tiltAnalysis((n) => [0, n >= 60 && n < 180 ? 35 : 8 * Math.cos(n * 0.6), 0, 0, 0]), { algorithm: 'nrs-stabilize-3', max_crop: 12, vertical: 80 }, { manualTop: (n) => (n % 2 ? null : { top: -40, xs: [-100, 100] }) });
  assert.ok(un.corr.every((c, i) => { const hp = headroomPair(c, un.zoom, un.heads[i], SW, SH); return !hp || (hp.out - hp.orig) * SH >= -1e-6; }));
  assert.ok(finalCheck(un, [un.excluded.auto.find((r) => r[2] === 'tilt')], 1).span < 1e-6);
});

// ---------------------------------------------------------------- ④ 조합 검사: 프레임별·채널별·인물 WB만
test('D080 조합 검사: 짧은 얼굴 과노출을 프레임별로 찾음(평균에 묻히지 않음), 채널별 새 잘림, 인물 우선 WB만 켜도 얼굴 통계', async () => {
  const FW = 320, FH = 240, f = pixelFormat('yuv420p', FW, FH, 'tv'), N = 30;
  const frame = (n) => { const b = Buffer.alloc(f.frameSize), p = planesOf(b, f), tone = n === 12 || n === 13 ? 2.2 : 1; for (let y = 0; y < FH; y++) for (let x = 0; x < FW; x++) p.y[y * FW + x] = Math.round(Math.max(0, Math.min(1, faceYcc(x, y, { tone, seed: n })[0])) * f.yScale + f.yBlack); for (let y = 0; y < f.ch; y++) for (let x = 0; x < f.cw; x++) { const [, cb, cr] = faceYcc(2 * x, 2 * y, { tone }); p.u[y * f.cw + x] = Math.round(cb * f.cScale + f.cZero); p.v[y * f.cw + x] = Math.round(cr * f.cScale + f.cZero); } return b; };
  const raw = path.join(dir, 'face.yuv'), mkv = path.join(dir, 'face.mkv');
  fs.writeFileSync(raw, Buffer.concat(Array.from({ length: N }, (_, n) => frame(n))));
  assert.equal((await run(ff(), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${FW}x${FH}`, '-framerate', '25', '-i', raw, '-c:v', 'ffv1', mkv])).code, 0);
  const p = createProject('combo'); await addSource(p, mkv);
  p.masks.push({ id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.5, rx: 50 / FW, ry: 66 / FH, angle: 0 }] });
  const fx = (id) => p.clips[0].filters.find((x) => x.id === id);
  Object.assign(fx('masked_exposure'), { enabled: true, mask_id: 'face1', params: { ...fx('masked_exposure').params, ev: 0.6, highlight: 0, feather: 10, assume_transfer: 'bt709' } });
  const rep = await renderProject(p, path.join(dir, 'combo.mkv'));
  log('조합 프레임별', rep.video_combo.frames);
  assert.ok(rep.video_combo.frames.problem_ranges.some((r) => r[0] <= 12 && r[1] >= 13), JSON.stringify(rep.video_combo.frames));
  assert.ok([12, 13].includes(rep.video_combo.frames.worst_face_frame));
  assert.ok(rep.warnings.some((w) => ['COMBINED_NEW_CLIP', 'COMBINED_NEW_CLIP_FRAMES'].includes(w.code) && /12/.test(w.message)), rep.warnings.map((w) => w.code).join(','));
  // 인물 우선 WB만: 얼굴 통계가 나온다(노출 마스크 대신 WB 인물 영역)
  const q = createProject('wbface'); await addSource(q, mkv);
  q.masks.push(structuredClone(p.masks[0]));
  Object.assign(q.clips[0].filters.find((x) => x.id === 'white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-3', temperature: 0, tint: 0, assume_color: 'bt709', regions: [], person: { enabled: true, temperature: 20, tint: 0, mix: 100, feather: 30, expand: 20, tracking: 'shared' } } });
  const info = await inspect(mkv), c = await videoChainSetup(q, q.clips[0], info, { strict: true }), st = newChainStats(c);
  processChainFrame(c, [frame(5)], 0, 5, st);
  assert.ok(comboSummary(st.combo).face?.px_sampled > 0, '인물 WB만 켰을 때 얼굴 통계 없음');
  // 채널별: R이 원본부터 잘린 픽셀에서 B가 새로 잘리면 새 잘림으로 센다(픽셀 전체를 빼지 않음)
  const one = pixelFormat('yuv444p', 8, 8, 'pc'), ob = Buffer.alloc(one.frameSize), op = planesOf(ob, one);
  op.y.fill(200); op.u.fill(140); op.v.fill(250); // R′ ≥ 1(원본 잘림), B′ < 1
  // 차갑게(−100) 하면 B′가 새로 잘린다 — 실제 체인(WB 한 단계)으로 확인
  const wq = createProject('ch'); const rawq = path.join(dir, 'ch.yuv'), mq = path.join(dir, 'ch.mkv');
  fs.writeFileSync(rawq, ob);
  assert.equal((await run(ff(), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-color_range', 'pc', '-s', '8x8', '-framerate', '25', '-i', rawq, '-c:v', 'ffv1', mq])).code, 0);
  await addSource(wq, mq);
  Object.assign(wq.clips[0].filters.find((x) => x.id === 'white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-3', temperature: -100, tint: 0, assume_color: 'bt709', regions: [] } });
  const iq = await inspect(mq), cq = await videoChainSetup(wq, wq.clips[0], iq, { strict: true }), sq = newChainStats(cq);
  processChainFrame(cq, [ob], 0, 0, sq);
  const sumq = comboSummary(sq.combo);
  log('채널별 새 잘림(R 원본 잘림 + B 새로 잘림)', sumq);
  assert.ok(sumq.src_clipped_pct === 100 && sumq.new_clipped_pct === 100, JSON.stringify(sumq));
});

// ---------------------------------------------------------------- ⑤ 실제 음성 분리 + 영상 네 효과
const DFN = findDeepFilter();
const needDfn = DFN ? false : 'DeepFilterNet3 실행 파일 없음(app/bin/deep-filter.exe, git 제외) — 실제 분리 통합 시험 미실행';
const VW = 320, VH = 240, VN = 75, VF = pixelFormat('yuv420p', VW, VH, 'tv');
const shake = (n) => [Math.round(2 * Math.sin(n * 0.7)), Math.round(3 * Math.sin(n * 1.3))];
function vframe(n) {
  const [sx, sy] = shake(n), b = Buffer.alloc(VF.frameSize), p = planesOf(b, VF);
  const px = (x, y) => { const X = x - sx, Y = y - sy; if (X >= 20 && X < 100 && Y >= 175 && Y < 225) return [(((X >> 1) + (Y >> 1)) & 1 ? 0.72 : 0.28), 0, 0]; return faceYcc(X, Y, { seed: n + 1 }); };
  for (let y = 0; y < VH; y++) for (let x = 0; x < VW; x++) p.y[y * VW + x] = Math.round(Math.max(0, Math.min(1, px(x, y)[0] + 0.012 * Math.sin(x * 12.9 + y * 78.2 + n * 3.1))) * VF.yScale + VF.yBlack);
  for (let y = 0; y < VF.ch; y++) for (let x = 0; x < VF.cw; x++) { const [, cb, cr] = px(2 * x, 2 * y); p.u[y * VF.cw + x] = Math.round(cb * VF.cScale + VF.cZero); p.v[y * VF.cw + x] = Math.round(cr * VF.cScale + VF.cZero); }
  return b;
}
let speech;
async function avSource(name, { vfr = false, vOff = 0, aOff = 0, sr = 48000 } = {}) {
  const raw = path.join(dir, `${name}.yuv`), vid = path.join(dir, `${name}_v.mkv`), out = path.join(dir, `${name}.mkv`);
  fs.writeFileSync(raw, Buffer.concat(Array.from({ length: VN }, (_, n) => vframe(n))));
  const setpts = vfr || vOff ? ['-vf', `settb=1/1000,setpts='${Math.round(vOff * 1000)}+N*40${vfr ? '+if(gte(N,20),40,0)' : ''}'`, '-fps_mode', 'passthrough'] : [];
  assert.equal((await run(ff(), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${VW}x${VH}`, '-framerate', '25', '-i', raw, ...setpts, '-c:v', 'ffv1', vid])).code, 0);
  const pts = await videoTimestamps(vid), a0 = pts[0] + aOff;
  // 음성: CH1 = 말 같은 소리 + 정상 잡음, CH2 = 다른 소리(처리하지 않을 채널) — 48kHz로 만들고 필요하면 원하는 샘플레이트로
  speech ??= speechLikeV2(3.2, { seed: 9, start: 0.1 });
  const nz = steadyNoise(3.2, { level: 0.015, hum: 0 });
  const len = Math.round(3.2 * SR), il = new Float32Array(len * 2);
  for (let i = 0; i < len; i++) { il[2 * i] = speech.x[i] + nz[i]; il[2 * i + 1] = 0.05 * Math.sin((2 * Math.PI * 523 * i) / SR); }
  const araw = path.join(dir, `${name}.f32`);
  fs.writeFileSync(araw, Buffer.from(il.buffer));
  assert.equal((await run(ff(), ['-v', 'error', '-y', '-copyts', '-i', vid, '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-i', araw, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'pcm_s16le', '-filter:a', `${sr !== SR ? `aresample=${sr},` : ''}asetpts=PTS+${a0.toFixed(6)}/TB`, '-avoid_negative_ts', 'disabled', out])).code, 0);
  [raw, vid, araw].forEach((x) => fs.rmSync(x, { force: true }));
  return { file: out, pts, a0 };
}
async function allFive(src, off = []) {
  const p = createProject('sep5');
  const s = await addSource(p, src.file);
  p.masks.push({ id: 'face1', type: 'ellipse', keyframes: Array.from({ length: VN }, (_, n) => { const [sx, sy] = shake(n); return { frame: n, cx: (160 + sx) / VW, cy: (120 + sy) / VH, rx: 50 / VW, ry: 66 / VH, angle: 0 }; }) });
  const fx = (id) => p.clips[0].filters.find((x) => x.id === id);
  if (!off.includes('audio')) Object.assign(fx('audio_restore'), { enabled: true, params: { ...fx('audio_restore').params, algorithm: 'nrs-spectral-attenuation-2', channels: [0], strength: 0, wet: 100, separation: { engine: 'dfn3', mode: 'mask', strength: 80 }, dereverb: 30, gate: 40, level: 40 } });
  if (!off.includes('dn')) Object.assign(fx('video_denoise'), { enabled: true, params: { algorithm: 'nrs-temporal-spatial-2', strength: 50, chroma: 40, spatial: 20, temporal_radius: 1, mix: 100 } });
  if (!off.includes('wb')) Object.assign(fx('white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-3', temperature: -10, tint: 3, assume_color: 'bt709', regions: [], person: { enabled: true, temperature: 5, tint: 0, mix: 100, feather: 30, expand: 20, tracking: 'shared' } } });
  if (!off.includes('expo')) Object.assign(fx('masked_exposure'), { enabled: true, mask_id: 'face1', params: { ...fx('masked_exposure').params, algorithm: 'nrs-masked-exposure-3', ev: 0.6, relight: 50, skin_mask: 100, shading: 50, highlight: 50, feather: 20, expand: 20, mix: 100, assume_transfer: 'bt709' } });
  if (!off.includes('stab')) {
    src.analysis ??= await analyzeShake(src.file, (await inspect(src.file)).video[0]);
    Object.assign(fx('stabilize'), { enabled: true, params: { ...fx('stabilize').params, max_crop: 8, heads_absent: true, analysis: { ...src.analysis, source_sha256: s.sha256 } } });
  }
  return p;
}
async function rawAudio(file) {
  const r = await run(ff(), ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], { binary: true });
  const v = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4), n = v.length / 2;
  return [Float32Array.from({ length: n }, (_, i) => v[2 * i]), Float32Array.from({ length: n }, (_, i) => v[2 * i + 1])];
}
// 처리 전후 대응: 말 구간 창마다 원본과 출력의 상호상관 최대 위치(샘플) — 딸깍이 아니라 실제 말소리로
function lagIn(a, b, s0, s1, L = 480) {
  let best = 0, bv = -Infinity;
  for (let lag = -L; lag <= L; lag++) { let s = 0; for (let i = Math.max(s0, L); i < Math.min(s1, a.length - L); i += 2) s += a[i] * b[i + lag]; if (s > bv) { bv = s; best = lag; } }
  return best;
}
async function rawVideo(file) {
  const r = await run(ff(), ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'], { binary: true });
  return Array.from({ length: r.stdout.length / VF.frameSize }, (_, i) => r.stdout.subarray(i * VF.frameSize, (i + 1) * VF.frameSize));
}
async function checkFive(t, src, name, { off = [] } = {}) {
  const before = await sha256File(src.file);
  const p = await allFive(src, off);
  const out = path.join(dir, `${name}_out.mkv`);
  const t0 = performance.now();
  const rep = await renderProject(p, out);
  const ms = Math.round(performance.now() - t0);
  const pl = rep.pipeline.join(' | ');
  const want = { audio: 'separation', dn: 'nrs-temporal-spatial-2', wb: 'nrs-white-balance-3', expo: 'nrs-masked-exposure-3', stab: 'nrs-stabilize-4' }; // 새 프로젝트 기본 흔들림 = v4(D-094)
  for (const [k, s] of Object.entries(want)) assert.equal(pl.includes(s) || (k === 'audio' && !!rep.separation), !off.includes(k), `${name}: ${k} 단계 ${off.includes(k) ? '남음' : '없음'} — ${pl}`);
  assert.equal(await sha256File(src.file), before);
  const outPts = await videoTimestamps(out);
  assert.deepEqual(outPts.map((x) => Math.round(x * 1000)), src.pts.map((x) => Math.round(x * 1000)));
  assert.equal(rep.frame_check.output, VN);
  let sync = null;
  if (!off.includes('audio')) {
    const runInfo = rep.separation.runs;
    assert.equal(runInfo.length, 1);
    assert.equal(runInfo[0].channel, 1, '선택한 채널(CH1)만 분리');
    assert.ok(runInfo[0].sha256 && runInfo[0].version && runInfo[0].engine === 'dfn3');
    const fa = rep.frame_check.audio;
    assert.ok(fa.start_error_seconds <= fa.tolerance_seconds && fa.end_error_seconds <= fa.tolerance_seconds && fa.output_timeline_issues === 0 && fa.samples_output === fa.samples_source);
    const [s0, s1] = await rawAudio(src.file), [o0, o1] = await rawAudio(out);
    assert.ok(o1.every((v, i) => v === s1[i]), 'CH2(처리 안 함)가 원본과 다름');
    const sr = (await inspect(src.file)).audio[0].sample_rate, n = s0.length;
    const lags = [[0.15, 0.9], [1.2, 1.9], [2.3, 3.0]].map(([a, b]) => lagIn(s0, o0, Math.round(a * sr), Math.round(b * sr)));
    // 말 구간 에너지(시작·끝 손상 확인용 진단): 원본(잡음 섞인 입력) 대비
    const seg = (x, a, b) => { let s = 0; for (let i = Math.round(a * sr); i < Math.min(n, Math.round(b * sr)); i++) s += x[i] * x[i]; return s; };
    const ratio = (rs) => { let a = 0, b = 0; for (const [p0, p1] of rs) { a += seg(s0, p0, p1); b += seg(o0, p0, p1); } return Math.round(100 * 10 * Math.log10((b + 1e-20) / (a + 1e-20))) / 100; };
    const mk = speech.marks;
    sync = { lags_samples: lags, av_start_error_s: fa.start_error_seconds, av_end_error_s: fa.end_error_seconds, sep: runInfo[0], energy_db: { fricatives: ratio(mk.fricatives), word_tails: ratio(mk.tails), voiced: ratio(mk.voiced), bursts: ratio(mk.bursts) } };
    for (const l of lags) assert.ok(Math.abs(l) <= 1, `${name}: 말소리 지연 ${lags}`);
  }
  t.diagnostic(`${name}: ${JSON.stringify({ render_ms: ms, sync, combo: rep.video_combo && { new: rep.video_combo.new_clipped_pct, face: rep.video_combo.face?.new_clipped_pct, worst: rep.video_combo.frames?.worst_new_clipped_pct }, dn: rep.video_stats?.denoise && { aligned: rep.video_stats.denoise.blocks_aligned, blocks: rep.video_stats.denoise.blocks, px_temporal: rep.video_stats.denoise.px_temporal }, warnings: rep.warnings.map((w) => w.code) })}`);
  return { p, out, rep };
}

test('D080 실제 음성 분리 + 영상 네 효과(CFR): 분리 실행 기록·선택 채널만·말소리 지연 0·음성 시각·프레임 PTS·원본 SHA-256, 미리보기 = 출력(영상·음성), 병렬 = 단일, 하나씩 끔, 저장·재열기', { skip: needDfn }, async (t) => {
  const src = await avSource('sep_cfr');
  const r = await checkFive(t, src, 'sep_cfr');
  // 분리만 / 분리 + 후처리(같은 엔진 결과, 처리 순서 확인)
  const info = await inspect(src.file);
  const pv = await previewAudio(r.p, { start: 0, duration: 3, outDir: path.join(dir, 'pva') });
  assert.ok(pv.pipeline.join(' ').includes('separation') || pv.stats?.separation, JSON.stringify(pv.pipeline));
  const pvx = (await import('../engine/pcm.mjs')).decodePcm;
  const pa = await pvx(pv.files.processed), [o0] = await rawAudio(r.out);
  let md = 0; for (let i = 0; i < pa.channels[0].length; i++) md = Math.max(md, Math.abs(pa.channels[0][i] - o0[i]));
  assert.ok(md <= 2 ** -22, `미리듣기 ≠ 출력 음성(최대 차 ${md})`); // 출력은 24bit PCM — 양자화 차이만
  const frames = await rawVideo(r.out);
  for (const n of [3, 37, 70]) assert.ok((await previewChainFrame(r.p, n, { info })).out.equals(frames[n]), `프레임 ${n}: 미리보기 ≠ 출력`);
  const prev = process.env.NRS_THREADS;
  process.env.NRS_THREADS = '1';
  try {
    const single = await renderProject(r.p, path.join(dir, 'sep_single.mkv'));
    const sf = await rawVideo(path.join(dir, 'sep_single.mkv')), [so0, so1] = await rawAudio(path.join(dir, 'sep_single.mkv')), [ro0, ro1] = await rawAudio(r.out);
    sf.forEach((b, i) => assert.ok(b.equals(frames[i]), `프레임 ${i}: 병렬 ≠ 단일`));
    assert.ok(so0.every((v, i) => v === ro0[i]) && so1.every((v, i) => v === ro1[i]), '음성 병렬 ≠ 단일');
    assert.equal(single.separation.runs[0].cache, 'hit', '같은 입력은 같은 분리 결과(캐시)');
  } finally { if (prev === undefined) delete process.env.NRS_THREADS; else process.env.NRS_THREADS = prev; }
  for (const k of ['audio', 'dn', 'wb', 'expo', 'stab']) await checkFive(t, src, `sep_off_${k}`, { off: [k] });
  // 저장·재열기·예전 프로젝트 호환(algorithm 없는 노이즈 = v1, nrs-stabilize-2 = v2 그대로)
  const pf = path.join(dir, 'sep.json');
  saveProject(r.p, pf);
  const q = loadProject(pf);
  assert.deepEqual(q.clips[0].filters, JSON.parse(JSON.stringify(r.p.clips[0].filters)));
  const old = structuredClone(q);
  delete old.clips[0].filters.find((x) => x.id === 'video_denoise').params.algorithm;
  old.clips[0].filters.find((x) => x.id === 'stabilize').params.algorithm = 'nrs-stabilize-2';
  const oc = await videoChainSetup(old, old.clips[0], info, { strict: true });
  const { chainPipeline } = await import('../engine/video_render.mjs');
  const opl = chainPipeline(oc).join(' | ');
  assert.ok(opl.includes('nrs-temporal-spatial-1') && opl.includes('nrs-stabilize-2'), opl);
});

test('D080 실제 음성 분리 + 영상 네 효과(VFR, 영상 1.5초·음성 1.8초 시작, 44.1kHz 리샘플): 시각·지연 그대로 / 공백 음성은 분리 전에 거부 / 취소 뒤 임시 파일 없음', { skip: needDfn }, async (t) => {
  const src = await avSource('sep_vfr', { vfr: true, vOff: 1.5, aOff: 0.3, sr: 44100 });
  const r = await checkFive(t, src, 'sep_vfr');
  assert.ok(Math.abs(r.rep.frame_check.audio.output_start_seconds - (src.a0)) <= 0.000501);
  assert.ok(r.rep.separation.runs[0].resampled, '44.1kHz → 48kHz → 44.1kHz 리샘플 기록');
  // 공백 음성 + 분리: 분리 엔진을 부르기 전에 거부
  const gap = path.join(dir, 'sep_gap.mkv');
  assert.equal((await run(ff(), ['-v', 'error', '-y', '-i', src.file, '-map', '0:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'pcm_s16le', '-af', "asetpts='PTS+if(gte(T,2.5),0.2/TB,0)'", gap])).code, 0);
  const pg = await allFive({ file: gap, analysis: src.analysis });
  const cacheBefore = fs.existsSync(process.env.NRS_SEPARATION_CACHE) ? fs.readdirSync(process.env.NRS_SEPARATION_CACHE).length : 0;
  await assert.rejects(renderProject(pg, path.join(dir, 'sep_gap_out.mkv')), { code: 'AUDIO_TIMELINE_UNSUPPORTED' });
  assert.equal(fs.existsSync(process.env.NRS_SEPARATION_CACHE) ? fs.readdirSync(process.env.NRS_SEPARATION_CACHE).length : 0, cacheBefore, '거부 전에 분리를 실행함');
  // 취소: 렌더 중 취소 → CANCELLED, 부분·임시 파일 없음
  const ac = new AbortController();
  const pc = await allFive(src);
  pc.clips[0].filters.find((x) => x.id === 'audio_restore').params.separation.strength = 79; // 캐시 밖(새 입력은 아님 — 분리 결과 캐시는 입력 기준이라 같음)
  setTimeout(() => ac.abort(), 300);
  await assert.rejects(renderProject(pc, path.join(dir, 'cancel.mkv'), { signal: ac.signal }), { code: 'CANCELLED' });
  assert.ok(!fs.readdirSync(dir).some((x) => x.startsWith('.cancel') || x === 'cancel.mkv'), `남은 파일: ${fs.readdirSync(dir).filter((x) => x.includes('cancel'))}`);
});
