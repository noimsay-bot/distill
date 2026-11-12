// 2026-11-11 목표 재정의(D-093~D-097) 회귀 시험 — 합성 자료(실제 화질·청취 검증이 아님)
//  흔들림 v4(헤드룸 보호 기본 끔 · 걷기 판정) / 인물 노출 v4(클립 고정) / 화이트밸런스 자동 추정 / 분리 자음 보호 · 음성 자동 제안
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { applySeparation, validateAudioParams } from '../engine/audio.mjs';
import { autoAudio, autoExposure, autoWb } from '../engine/auto.mjs';
import { EXPOSURE_ALGORITHM_V4, buildStaticPerson, newExposureStats, pixelFormat, planesOf, processFrame, rasterizeMask, relightEv, staticFrameList, TRANSFER_CURVES, validateExposureParams } from '../engine/exposure.mjs';
import { speechLikeV3, steadyNoise } from '../engine/fixtures.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { writeWavF32 as writeWav } from '../engine/preview.mjs';
import { addSource, createProject, defaultFilters, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { detectWalking, suggestStab } from '../engine/stabilize.mjs';
import { STAB_ALGORITHM_V4, planStabilizationV2, validateStabParamsV2 } from '../engine/stabilize_v2.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrames, newChainStats, previewChainFrame, processChainFrame, staticPerson, videoChainSetup } from '../engine/video_render.mjs';
import { estimateIlluminant, wbProposal, wbSamples } from '../engine/wb_auto.mjs';
import { neutralFromRgb, resolveColor, WB_ALGORITHM_V3 } from '../engine/whitebalance.mjs';
import { blockTotal } from '../engine/whitebalance_v3.mjs';

import { H, W, frameBuf } from './face_fixture.mjs';

// ---------------------------------------------------------------- 흔들림 v4
const SW = 1920, SH = 1080, FPS = 30;
function walkMotion(n, { bob = 9, stepHz = 1.9, side = 2, seed = 3 } = {}) {
  let s = seed;
  const r = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
  const pos = Array.from({ length: n }, (_, i) => { const t = i / FPS; return [1.2 * i + side * Math.sin(2 * Math.PI * 0.9 * t) + r(), bob * Math.sin(2 * Math.PI * stepHz * t) + r()]; });
  return pos.map((p, i) => (i ? [p[0] - pos[i - 1][0], p[1] - pos[i - 1][1], 0, 0, 0] : [0, 0, 0, 0, 1]));
}
const analysis = (motion, extra = {}) => ({ version: 2, units: 'frame', interlaced: false, width: SW, height: SH, fps_num: FPS, fps_den: 1, motion, ...extra });
const cum = (motion, d) => { let a = 0; return motion.map((m, i) => (i && !m[4] ? (a += m[d]) : (a = 0))); };
function residual(motion, plan, d, half = 7) {
  const c = cum(motion, d), out = c.map((v, i) => v - plan.corr[i][d]);
  let e = 0, k = 0;
  for (let i = half; i < out.length - half; i++) { let m = 0; for (let j = i - half; j <= i + half; j++) m += out[j]; e += (out[i] - m / (2 * half + 1)) ** 2; k++; }
  return Math.sqrt(e / k);
}
// 머리가 화면 위쪽(얼굴 상자 위 = 높이 14%)에 있는 인물 — 예전 기본(헤드룸 보호 켬)에서는 세로 보정이 막히던 경우
const headsTop = (n) => ({ detector: 'test', step: 5, samples: Array.from({ length: Math.ceil(n / 5) }, (_, k) => ({ n: k * 5, boxes: [[0.42, 0.14, 0.16, 0.26]] })) });

test('STAB4 새 프로젝트 기본: v4 · 헤드룸 보호 끔 — 머리가 위쪽에 있어도 걷기 세로 떨림을 줄인다(v3 기본은 못 줄임), 옵션을 켜면 머리 위 여백 유지', () => {
  const st = defaultFilters().find((x) => x.id === 'stabilize');
  assert.equal(st.params.algorithm, STAB_ALGORITHM_V4);
  assert.equal(st.params.headroom_protect, false);
  validateStabParamsV2({ algorithm: STAB_ALGORITHM_V4 });
  const motion = walkMotion(300), a = analysis(motion, { heads: headsTop(300) });
  const P = { mode: 'smooth', smoothing: 3, max_crop: 12, vertical: 100, auto_intent: true };
  const v4 = planStabilizationV2(a, { ...P, algorithm: STAB_ALGORITHM_V4 });
  const v3 = planStabilizationV2(a, { ...P, algorithm: 'nrs-stabilize-3' }); // 값이 없으면 예전처럼 헤드룸 보호 켬(재현)
  const on = planStabilizationV2(a, { ...P, algorithm: STAB_ALGORITHM_V4, headroom_protect: true });
  const orig = residual(motion, { corr: motion.map(() => [0, 0, 0, 0]) }, 1), r4 = residual(motion, v4, 1), r3 = residual(motion, v3, 1), rOn = residual(motion, on, 1);
  console.log(`세로 빠른 떨림 RMS(px): 원본 ${orig.toFixed(2)} → v4 기본(헤드룸 끔) ${r4.toFixed(2)} / v3 기본(헤드룸 켬) ${r3.toFixed(2)} / v4 + 헤드룸 옵션 ${rOn.toFixed(2)}`);
  assert.equal(v4.headroom.protect, false);
  assert.equal(v3.headroom.protect, true);
  assert.ok(r4 < 0.35 * orig, `v4 세로 ${r4} (원본 ${orig})`);
  assert.ok(r3 > 2 * r4, `v3 기본은 헤드룸 때문에 더 남는다: ${r3} vs ${r4}`);
  // 옵션을 켠 v4 = v3와 같은 계획(헤드룸 위반 0)
  assert.equal(on.headroom.protect, true);
  assert.equal(on.headroom.violations, 0);
  assert.equal(on.headroom.lost_units, 0);
  assert.deepEqual(on.corr, v3.corr);
});

test('STAB4 걷기 판정: 걸음 주기의 세로 되풀이 → 걷기(평활 3초·세로 100·크롭 15%까지), 삼각대 떨림·한 방향 틸트는 걷기 아님', () => {
  const w = detectWalking(analysis(walkMotion(300)));
  assert.equal(w.walking, true);
  assert.ok(Math.abs(w.step_hz - 1.9) < 0.25, `걸음 주기 ${w.step_hz}`);
  const sg = suggestStab(analysis(walkMotion(300)));
  assert.equal(sg.measured.walking, true);
  assert.equal(sg.params.smoothing, 3);
  assert.equal(sg.params.vertical, 100);
  assert.equal(sg.measured.crop_cap_pct, 15);
  assert.ok(sg.params.max_crop <= 15);
  // 삼각대 위 미세 떨림(무작위 ±0.3px)
  let s = 5;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
  const tripod = Array.from({ length: 300 }, (_, i) => (i ? [0.6 * rnd(), 0.6 * rnd(), 0, 0, 0] : [0, 0, 0, 0, 1]));
  assert.equal(detectWalking(analysis(tripod)).walking, false);
  // 한 방향 틸트(프레임당 6px 아래로) + 작은 무작위
  const tilt = Array.from({ length: 300 }, (_, i) => (i ? [rnd(), 6 + rnd(), 0, 0, 0] : [0, 0, 0, 0, 1]));
  assert.equal(detectWalking(analysis(tilt)).walking, false);
  assert.equal(suggestStab(analysis(tripod)).measured.crop_cap_pct, 10);
  // 걷다 멈춘 클립(앞 40%만 걷기)도 걷기로
  const half = walkMotion(300).map((m, i) => (i < 120 ? m : [0.4 * rnd(), 0.4 * rnd(), 0, 0, 0]));
  assert.equal(detectWalking(analysis(half)).walking, true);
});

// ---------------------------------------------------------------- 인물 노출 v4(클립 고정)
const F8 = pixelFormat('yuv420p', W, H, 'tv');
const MASK = { id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.5, rx: 50 / W, ry: 66 / H, angle: 0 }] };
const P4 = { algorithm: EXPOSURE_ALGORITHM_V4, ev: 1, relight: 70, skin_mask: 100, feather: 24, expand: 28, mix: 100, shading: 50, highlight: 50, shadows: 0, midtones: 0, contrast: 0, saturation: 0 };
const COLOR = { transfer: 'bt709', colorSpace: 'bt709' };
const alphaAt = (m, x, y) => { const i = x - m.x0, j = y - m.y0; return i >= 0 && j >= 0 && i < m.w && j < m.h ? m.a[j * m.w + i] : 0; };
const yAt = (buf, f, x, y) => (planesOf(buf, f).y[y * f.width + x] - f.yBlack) / f.yScale;

let dir, video;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-goals-'));
  // 인터뷰 흉내 28프레임: 얼굴은 제자리, 잡음(seed)만 프레임마다 다르다. 프레임 13 하나만 고개를 크게 돌림(dx 14)
  const raw = path.join(dir, 'face.yuv');
  const fd = fs.openSync(raw, 'w');
  for (let n = 0; n < 28; n++) fs.writeSync(fd, frameBuf(F8, { dx: n === 13 ? 14 : 0, seed: n }));
  fs.closeSync(fd);
  video = path.join(dir, 'face.mkv');
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-framerate', '25', '-i', raw, '-c:v', 'ffv1', '-color_trc', 'bt709', '-color_primaries', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', video]);
  assert.equal(r.code, 0, r.stderr);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function expoProject(params = P4) {
  const p = createProject('goals');
  await addSource(p, video);
  p.masks.push(structuredClone(MASK));
  const ex = p.clips[0].filters.find((x) => x.id === 'masked_exposure');
  Object.assign(ex, { enabled: true, mask_id: 'face1', params: { ...ex.params, ...params, assume_transfer: 'bt709' } });
  return p;
}

test('EXPO4 고정 매트: 대표 프레임 목록, 픽셀별 중앙값(한 프레임의 큰 움직임은 남지 않음), 그린 영역을 넘지 않음, 얼굴은 남고 머리카락·배경은 빠짐', () => {
  assert.equal(defaultFilters().find((x) => x.id === 'masked_exposure').params.algorithm, EXPOSURE_ALGORITHM_V4);
  validateExposureParams(P4);
  assert.deepEqual(staticFrameList(28), [2, 6, 10, 14, 18, 22, 26]);
  assert.deepEqual(staticFrameList(3), [0, 1, 2]);
  assert.deepEqual(staticFrameList(0), [0]);
  const still = [0, 1, 2, 3, 4, 5].map((n) => frameBuf(F8, { dx: (n % 3) - 1, seed: n }));
  const base = buildStaticPerson(still, F8, MASK, 0, P4, 'bt709');
  const moved = buildStaticPerson([...still, frameBuf(F8, { dx: 14, seed: 99 })], F8, MASK, 0, P4, 'bt709');
  assert.equal(base.samples, 6);
  let diff = 0, n = 0;
  for (let k = 0; k < base.m.a.length; k++) { diff += Math.abs(base.m.a[k] - moved.m.a[k]); n++; }
  assert.ok(diff / n < 0.01, `한 프레임이 크게 움직여도 고정 매트 평균 차 ${(diff / n).toFixed(4)}`);
  const geom = rasterizeMask('ellipse', MASK.keyframes[0], W, H, { feather: P4.feather, expand: P4.expand });
  for (let k = 0; k < geom.a.length; k++) assert.ok(base.m.a[k] <= geom.a[k] + 1e-6 && base.m.a[k] >= 0);
  for (const [name, [x, y]] of Object.entries({ eyeL: [144, 108], mouth: [160, 148], cheek: [140, 125], shade: [192, 120] })) assert.ok(alphaAt(base.m, x, y) >= 0.8, `${name} ${alphaAt(base.m, x, y)}`);
  for (const [name, [x, y]] of Object.entries({ hairTop: [160, 46], bgWarm: [92, 120], bgCool: [228, 120] })) assert.ok(alphaAt(base.m, x, y) < 0.3, `${name} ${alphaAt(base.m, x, y)}`);
  assert.ok(base.B && base.bref > 0);
});

test('EXPO4 적용: 모든 프레임에 같은 매트·같은 이득 지도 — 같은 원본 픽셀은 프레임이 달라도 같은 결과, 매트 밖은 원본 그대로, 중립은 바이트 동일', () => {
  const bufs = [0, 1, 2, 3, 4].map((n) => frameBuf(F8, { seed: n }));
  const st = buildStaticPerson(bufs, F8, MASK, 0, P4, 'bt709'), evAt = relightEv(P4, st.B, st.bref, 'bt709');
  const outs = bufs.map((b) => processFrame(b, F8, st.m, P4, newExposureStats(), { ...COLOR, evAt }));
  // 밝아짐(그늘 면이 밝은 면보다 더 — 채움광)
  const lit = [130, 120], shade = [195, 120];
  const gain = (pt) => yAt(outs[0], F8, ...pt) / yAt(bufs[0], F8, ...pt);
  assert.ok(gain(lit) > 1.15 && gain(shade) > gain(lit), `밝은 면 ×${gain(lit).toFixed(2)}, 그늘 면 ×${gain(shade).toFixed(2)}`);
  // 프레임 사이: 원본 코드값이 같은 픽셀은 출력 코드값도 같다(프레임마다 바뀌는 계산이 없음)
  const p0 = planesOf(bufs[0], F8), p1 = planesOf(bufs[3], F8), o0 = planesOf(outs[0], F8), o1 = planesOf(outs[3], F8);
  let same = 0;
  for (let k = 0; k < p0.y.length; k++) if (p0.y[k] === p1.y[k]) { same++; assert.equal(o0.y[k], o1.y[k], `루마 ${k}`); }
  assert.ok(same > 1000);
  // 매트 밖은 원본 그대로
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (alphaAt(st.m, x, y) === 0) assert.equal(o0.y[y * W + x], p0.y[y * W + x]);
  assert.ok(processFrame(bufs[0], F8, st.m, { ...P4, ev: 0 }, newExposureStats(), { ...COLOR, evAt: null }).equals(bufs[0]), '중립');
  assert.ok(processFrame(bufs[0], F8, st.m, { ...P4, mix: 0 }, newExposureStats(), { ...COLOR, evAt }).equals(bufs[0]), '혼합 0');
});

test('EXPO4 렌더 = 미리보기, 병렬 = 단일, 보정량 프레임 간 출렁임 v4 < v3, 프레임 수·원본 SHA-256, 저장·재열기', async () => {
  const p = await expoProject();
  const pf = path.join(dir, 'p4.json');
  saveProject(p, pf);
  const q = loadProject(pf);
  assert.equal(q.clips[0].filters.find((x) => x.id === 'masked_exposure').params.algorithm, EXPOSURE_ALGORITHM_V4);
  const before0 = await sha256File(video);
  const out = path.join(dir, 'out4.mkv');
  const rep = await renderProject(q, out, {});
  assert.equal(await sha256File(video), before0);
  assert.equal(rep.frame_check.output, 28);
  assert.ok(rep.pipeline.some((s) => s.includes('nrs-masked-exposure-4') && s.includes('static=7frames')), JSON.stringify(rep.pipeline));
  const info = await inspect(video), v = info.video[0], oinfo = await inspect(out);
  const all = await decodeFrames(out, oinfo.video[0], 0, 28), src = await decodeFrames(video, v, 0, 28);
  for (const n of [0, 5, 13, 27]) {
    const pv = await previewChainFrame(q, n, { info });
    assert.ok(pv.out.equals(all.frames[n]), `프레임 ${n}: 미리보기 ≠ 렌더`);
  }
  const prev = process.env.NRS_THREADS;
  process.env.NRS_THREADS = '1';
  try {
    const out1 = path.join(dir, 'out4s.mkv');
    await renderProject(q, out1, {});
    const single = await decodeFrames(out1, oinfo.video[0], 0, 28);
    single.frames.forEach((bf, i) => assert.ok(bf.equals(all.frames[i]), `프레임 ${i}: 병렬 ≠ 단일`));
  } finally { if (prev === undefined) delete process.env.NRS_THREADS; else process.env.NRS_THREADS = prev; }
  // v3(프레임마다 계산)와 비교: 인물이 제자리인 클립에서 얼굴 가운데 영역의 보정량(출력 − 원본) 프레임 간 변화
  const p3 = await expoProject({ ...P4, algorithm: 'nrs-masked-exposure-3' });
  const out3 = path.join(dir, 'out3.mkv');
  await renderProject(p3, out3, {});
  const all3 = await decodeFrames(out3, (await inspect(out3)).video[0], 0, 28);
  const flick = (frames) => {
    let s = 0, k = 0;
    const d = frames.map((bf, n) => { const o = planesOf(bf, F8).y, i = planesOf(src.frames[n], F8).y; let t = 0, c = 0; for (let y = 95; y < 145; y += 2) for (let x = 135; x < 185; x += 2) { t += o[y * W + x] - i[y * W + x]; c++; } return t / c; });
    for (let n = 1; n < d.length; n++) if (n !== 13 && n !== 14) { s += Math.abs(d[n] - d[n - 1]); k++; }
    return s / k;
  };
  const f4 = flick(all.frames), f3 = flick(all3.frames);
  console.log(`얼굴 보정량 프레임 간 변화(8bit 코드 평균): v4 ${f4.toFixed(3)} / v3 ${f3.toFixed(3)}`);
  assert.ok(f4 <= f3 + 1e-9, `v4 ${f4} > v3 ${f3}`);
});

test('EXPO4 캐시: 매트·밑밝기는 노출 값과 무관하게 한 번만 디코드(슬라이더를 움직여도 다시 디코드하지 않음), 마스크가 바뀌면 다시', async () => {
  const info = await inspect(video), v = info.video[0];
  const store = new Map();
  let decodes = 0;
  const opt = { decode: async (m) => { decodes++; const { frames } = await decodeFrames(video, v, m, 1); return { buf: frames[0] }; }, memo: { key: (m) => `f${m}`, get: (k) => store.get(k), set: (k, a) => store.set(k, a) } };
  const a = await staticPerson(video, v, F8, MASK, P4, 28, 'bt709', opt);
  assert.equal(decodes, 7);
  const b = await staticPerson(video, v, F8, MASK, { ...P4, ev: 0.5 }, 28, 'bt709', opt);
  assert.equal(decodes, 7);
  assert.strictEqual(a.m, b.m);
  assert.notDeepEqual(Array.from(a.evAt.slice(0, 50)), Array.from(b.evAt.slice(0, 50)));
  await staticPerson(video, v, F8, MASK, { ...P4, feather: 10 }, 28, 'bt709', opt);
  assert.equal(decodes, 14);
});

test('EXPO4 자동 복구: 얼굴 검출 없이도(시험) 대표 프레임 세 장의 가운데 값으로 v4 제안, 마스크가 없으면 타원 제안', async () => {
  const p = await expoProject({ ...P4, ev: 0 });
  const info = await inspect(video);
  const r = await autoExposure(p, info, 0, { mask: p.masks[0], transferParams: { assume_transfer: 'bt709' }, detect: false });
  assert.equal(r.params.algorithm, EXPOSURE_ALGORITHM_V4);
  assert.equal(r.proposed_mask, null);
  assert.equal(r.measured.measured_frames.length, 3);
  assert.deepEqual(r.measured.static_frames, staticFrameList(28));
  assert.ok(r.params.ev > 0 && r.params.ev <= 1.5, `ev ${r.params.ev}`);
  assert.match(r.explain, /클립 고정/);
  p.masks.length = 0;
  const r2 = await autoExposure(p, info, 0, { mask: null, transferParams: { assume_transfer: 'bt709' }, detect: false });
  assert.equal(r2.proposed_mask.type, 'ellipse');
});

// ---------------------------------------------------------------- 화이트밸런스 자동 추정
const WW = 320, WH = 180, c709 = TRANSFER_CURVES.bt709, kr = 0.2126, kb = 0.0722, kg = 1 - kr - kb;
const WCOLOR = resolveColor({ color_space: 'bt709', color_transfer: 'bt709' }, { algorithm: WB_ALGORITHM_V3 });
const FW = pixelFormat('yuv422p10le', WW, WH, 'tv');
// 장면: 회색 바닥(반사율 0.2) · 밝은 회색 벽(0.6, 오른쪽 위) · 진한 노란 벽(유색, 왼쪽 30%) · 피부 패치
function castScene(light, { gray = true } = {}) {
  const buf = Buffer.alloc(FW.frameSize), p = planesOf(buf, FW);
  const px = (x, y) => {
    const u = x / WW, v = y / WH;
    let refl = gray ? [0.2, 0.2, 0.2] : [0.15, 0.4, 0.12];
    if (gray && v < 0.35 && u > 0.5) refl = [0.6, 0.6, 0.6];
    if (u < 0.3) refl = [0.55, 0.45, 0.15];
    if (u > 0.35 && u < 0.5 && v > 0.45 && v < 0.9) refl = [0.45, 0.3, 0.22];
    const n = ((Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1) * 0.004;
    return refl.map((r, i) => Math.max(0, r * light[i] * 0.9 + n));
  };
  const enc = ([R, G, B]) => { const [r, g, b] = [R, G, B].map((L) => c709.oetf(Math.min(1, L))); const Y = kr * r + kg * g + kb * b; return [Y, (b - Y) / (2 * (1 - kb)), (r - Y) / (2 * (1 - kr))]; };
  for (let y = 0; y < WH; y++) for (let x = 0; x < WW; x++) p.y[y * WW + x] = Math.round(enc(px(x, y))[0] * FW.yScale + FW.yBlack);
  for (let y = 0; y < WH; y++) for (let cx = 0; cx < FW.cw; cx++) { const a = enc(px(2 * cx, y)), b = enc(px(2 * cx + 1, y)); p.u[y * FW.cw + cx] = Math.round(((a[1] + b[1]) / 2) * FW.cScale + FW.cZero); p.v[y * FW.cw + cx] = Math.round(((a[2] + b[2]) / 2) * FW.cScale + FW.cZero); }
  return buf;
}
const skinOf = (light) => ({ lr: Math.log2((0.45 * light[0]) / (0.3 * light[1])), lb: Math.log2((0.22 * light[2]) / (0.3 * light[1])) });

test('WBA 심한 색 치우침: 채도 낮은 후보가 없어도(예전엔 근거 없음) 조명색을 재고, 약한 치우침은 예전 후보 방식 그대로, 유색 벽을 조명으로 보지 않음', () => {
  for (const [name, light, method] of [['중립', [1, 1, 1], 'neutral-candidates'], ['약한 노랑', [1.15, 1, 0.85], 'neutral-candidates'], ['심한 노랑', [1.6, 1, 0.5], 'color-cluster'], ['심한 파랑', [0.6, 1, 1.7], 'color-cluster']]) {
    const S = wbSamples([castScene(light)], FW, WCOLOR), est = estimateIlluminant(S, { skin: skinOf(light) });
    const truth = neutralFromRgb({ r: light[0], g: light[1], b: light[2] });
    assert.ok(est.ok, name);
    assert.equal(est.method, method, name);
    assert.ok(Math.abs(est.needed.temperature - truth.temperature) < 4 && Math.abs(est.needed.tint - truth.tint) < 4, `${name}: ${JSON.stringify(est.needed)} vs ${JSON.stringify(truth)}`);
    assert.ok(!est.warnings.some((w) => w.code === 'WB_SKIN_MISMATCH'), name);
    // 예전 조건(지금 화면에서 채도 < 0.04인 후보 3% 이상)으로는 심한 치우침에서 값이 없었다
    if (name === '심한 노랑') assert.ok(est.measured.neutral_candidates_pct < 3, `${name} 후보 ${est.measured.neutral_candidates_pct}%`);
  }
});

test('WBA 제안: 치우침이 클수록 더 많이 고치고(남기는 색 기운 30% → 15%), 신뢰도에 따라 강도 100·85·60, 적용 뒤 회색 면의 색 기운이 크게 줄어듦', () => {
  const mild = wbProposal(estimateIlluminant(wbSamples([castScene([1.15, 1, 0.85])], FW, WCOLOR)), 0);
  const strong = wbProposal(estimateIlluminant(wbSamples([castScene([1.6, 1, 0.5])], FW, WCOLOR)), 0);
  assert.ok(mild.keep > strong.keep && Math.abs(strong.keep - 0.15) < 1e-9, `${mild.keep} ${strong.keep}`);
  assert.equal(mild.params.strength, 100);
  assert.equal(strong.params.strength, 85);
  const applied = blockTotal(strong.params), need = strong.params.reference.needed;
  assert.ok(Math.abs(applied.temperature / need.temperature - 0.85 * 0.85) < 0.01, `적용 비율 ${applied.temperature / need.temperature}`);
  assert.deepEqual(Object.keys(strong.params).sort(), ['look', 'reference', 'strength']); // 프로젝트에 그대로 넣을 수 있는 전역 블록
});

test('WBA 안전: 무채색 면이 없으면(초록 바닥 + 노란 벽) 낮은 신뢰도·약한 강도 또는 값 없음, 피부가 회색·푸른빛이 되는 추정은 낮음으로, 너무 어두우면 값 없음', () => {
  const S = wbSamples([castScene([1, 1, 1], { gray: false })], FW, WCOLOR), est = estimateIlluminant(S, { skin: skinOf([1, 1, 1]) });
  if (est.ok) { assert.equal(est.confidence, 'low'); assert.equal(wbProposal(est, 0).params.strength, 60); } else assert.equal(est.warnings[0].code, 'WB_NO_EVIDENCE');
  // 피부 봉우리는 후보에서 빠진다
  const S2 = wbSamples([castScene([1.6, 1, 0.5])], FW, WCOLOR), e2 = estimateIlluminant(S2, { skin: skinOf([1.6, 1, 0.5]) });
  assert.ok(e2.measured.peaks.some((p) => p.skin && p.score === 0), JSON.stringify(e2.measured.peaks));
  // 틀린 추정(피부색 자체를 조명으로 본 경우)을 흉내: 피부가 보정 뒤 붉지 않으면 낮음 + 경고
  const e3 = estimateIlluminant(S2, { skin: { lr: 0.68, lb: -1.0 } });
  assert.ok(e3.confidence === 'low' && e3.warnings.some((w) => w.code === 'WB_SKIN_MISMATCH'), JSON.stringify(e3.warnings));
  const dark = estimateIlluminant({ lr: [0], lb: [0], Y: [0.3], cell: [0], chroma: [0], total: 1000 });
  assert.equal(dark.ok, false);
});

test('WBA 자동 복구(전역): 대표 프레임에서 재어 프로젝트에 바로 넣을 수 있는 값 — 렌더한 회색 벽의 크로마가 원본보다 훨씬 작다', async () => {
  const raw = path.join(dir, 'cast.yuv'), cast = path.join(dir, 'cast.mkv');
  fs.writeFileSync(raw, Buffer.concat(Array.from({ length: 8 }, () => castScene([1.6, 1, 0.5]))));
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv422p10le', '-s', `${WW}x${WH}`, '-framerate', '25', '-i', raw, '-c:v', 'ffv1', '-color_trc', 'bt709', '-color_primaries', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', cast]);
  assert.equal(r.code, 0, r.stderr);
  const p = createProject('cast');
  await addSource(p, cast);
  const info = await inspect(cast), wb = p.clips[0].filters.find((x) => x.id === 'white_balance');
  wb.params.assume_color = 'bt709'; // FFV1/MKV는 전송 특성 표기를 남기지 않는다(D-009) — 사용자가 고른 것으로
  const sg = await autoWb(p, info, 0, wb.params);
  assert.ok(sg.params, JSON.stringify(sg));
  assert.equal(sg.measured.method, 'color-cluster');
  Object.assign(wb, { enabled: true, params: { ...wb.params, ...sg.params } });
  const chain = await videoChainSetup(p, p.clips[0], info, { strict: true });
  const { frames } = await decodeFrames(cast, info.video[0], 3, 1);
  const out = processChainFrame(chain, frames, 0, 3, newChainStats(chain));
  const chroma = (buf) => { const q = planesOf(buf, FW); let s = 0, k = 0; for (let y = 10; y < 50; y++) for (let cx = 100; cx < 150; cx++) { const i = y * FW.cw + cx; s += Math.hypot((q.u[i] - FW.cZero) / FW.cScale, (q.v[i] - FW.cZero) / FW.cScale); k++; } return s / k; };
  const c0 = chroma(frames[0]), c1 = chroma(out);
  console.log(`밝은 회색 벽 크로마: 원본 ${c0.toFixed(4)} → 자동 적용 ${c1.toFixed(4)}`);
  assert.ok(c1 < 0.4 * c0, `${c1} vs ${c0}`);
});

// ---------------------------------------------------------------- 음성: 분리 자음 보호 · 자동 제안
// 엔진 없이: 엔진 출력 d를 '말소리 몸통만 남기고 고역 자음을 지운' 신호로 흉내 낸다(실제 DFN 동작의 검증이 아님 — 보호 계산만 확인)
function toy(sr = 48000) {
  const n = sr * 3, clean = new Float32Array(n), d = new Float32Array(n);
  let s = 9;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
  const fric = [];
  for (let w = 0; w < 4; w++) {
    const t0 = Math.round((0.4 + 0.6 * w) * sr), fr = Math.round(0.07 * sr), vo = Math.round(0.25 * sr);
    // 마찰음(4~9kHz 대역 잡음 흉내: 고역 통과한 잡음) → 모음(150Hz 배음)
    let prev = 0;
    for (let i = 0; i < fr; i++) { const r = rnd(); clean[t0 + i] = 0.08 * (r - prev); prev = r; }
    fric.push([t0, t0 + fr]);
    for (let i = 0; i < vo; i++) { const t = i / sr; let v = 0; for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * 150 * h * t) / h; clean[t0 + fr + i] = 0.12 * v * Math.min(1, i / 480, (vo - i) / 480); d[t0 + fr + i] = clean[t0 + fr + i]; }
  }
  const x = Float32Array.from(clean, (v) => v + 0.004 * rnd()); // 약한 일정한 잡음
  return { sr, x, d, fric };
}
const energy = (y, rs) => { let e = 0; for (const [a, b] of rs) for (let i = a; i < b; i++) e += y[i] * y[i]; return e; };

test('SEPC 자음 보호: 말 구간의 고역 자음을 원본 쪽으로 되돌리고(이득 ≤ 1), 쉼의 잡음 감쇠는 그대로, 0이면 예전 결과와 샘플 동일', () => {
  const { sr, x, d, fric } = toy();
  const base = applySeparation(x, d, sr, { strength: 80 }), zero = applySeparation(x, d, sr, { strength: 80, consonant: 0 });
  assert.deepEqual(zero.y, base.y);
  assert.equal(base.stats.consonant_protect, undefined);
  const half = applySeparation(x, d, sr, { strength: 80, consonant: 60 }), full = applySeparation(x, d, sr, { strength: 80, consonant: 100 });
  const loss = (r) => 10 * Math.log10(energy(r.y, fric) / energy(x, fric));
  console.log(`마찰음 구간 에너지(원본 대비 dB): 보호 0 ${loss(base).toFixed(1)} / 60 ${loss(half).toFixed(1)} / 100 ${loss(full).toFixed(1)}`);
  assert.ok(loss(base) < -15, `보호 없이 ${loss(base)}`);
  assert.ok(loss(half) > loss(base) + 8 && loss(full) > -1.5 && loss(full) <= 0.05, `${loss(half)} ${loss(full)}`);
  assert.ok(full.stats.max_gain <= 1 + 1e-9 && full.stats.consonant_protected_pct > 0);
  // 쉼(말에서 0.4초 넘게 떨어진 곳): 보호가 감쇠를 바꾸지 않는다
  const pause = [[Math.round(2.75 * sr), Math.round(2.95 * sr)]];
  assert.ok(Math.abs(10 * Math.log10(energy(full.y, pause) / energy(base.y, pause))) < 0.1);
  validateAudioParams({ separation: { engine: 'dfn3', strength: 50, mode: 'mask', consonant_protect: 60 } });
  assert.throws(() => validateAudioParams({ separation: { engine: 'dfn3', strength: 50, consonant_protect: 140 } }), /consonant_protect/);
});

test('AUTOA 음성 자동 제안: 엔진이 있고 잡음이 많을 때만 분리(마스크·자음 보호)를 함께, 감쇠는 절반·게이트 없음 — 엔진이 없으면 예전 제안', async () => {
  const sr = 48000, { x: sp } = speechLikeV3(8), nz = steadyNoise(8, { level: 0.03 }), n0 = nz.x || nz;
  const wav = path.join(dir, 'noisy.wav');
  writeWav(wav, [Float32Array.from(sp, (v, i) => v + n0[i])], sr);
  const p = createProject('a');
  const src = await addSource(p, wav);
  const off = await autoAudio(src, {}), on = await autoAudio(src, { separationAvailable: true });
  assert.ok(off.measured.snr_db < 25, `SNR ${off.measured.snr_db}`);
  assert.equal(off.params.separation, undefined);
  assert.ok(off.params.gate > 0);
  assert.deepEqual({ engine: on.params.separation.engine, mode: on.params.separation.mode, cp: on.params.separation.consonant_protect }, { engine: 'dfn3', mode: 'mask', cp: 60 });
  assert.ok(on.params.separation.strength >= 40 && on.params.separation.strength <= 80);
  assert.ok(on.params.strength <= 50 && on.params.strength === Math.max(10, Math.min(50, Math.round(off.params.strength * 0.5))));
  assert.equal(on.params.gate, undefined);
  assert.match(on.explain, /청취 검증 전/);
  validateAudioParams(on.params);
  // 깨끗한 음성은 엔진이 있어도 분리를 제안하지 않는다
  const cleanWav = path.join(dir, 'clean.wav');
  writeWav(cleanWav, [Float32Array.from(sp, (v, i) => v + 0.002 * n0[i])], sr);
  const src2 = await addSource(createProject('b'), cleanWav);
  const c = await autoAudio(src2, { separationAvailable: true });
  if (c.measured.snr_db >= 25) assert.equal(c.params.separation, undefined);
});
