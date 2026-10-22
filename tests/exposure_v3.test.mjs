// 인물 노출 v3(D-076) 회귀 시험 — 합성 얼굴 도형(실제 얼굴의 자연스러움 검증이 아님)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { EXPOSURE_ALGORITHM_V3, faceCore, lostFade, newExposureStats, pixelFormat, planesOf, processFrame, rasterizeMask, refineSkinMask, TRANSFER_CURVES, validateMask } from '../engine/exposure.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { anchorsAround, decodeFrames, newChainStats, processChainFrame, videoChainSetup } from '../engine/video_render.mjs';
import { resolveColor, wbSteps } from '../engine/whitebalance.mjs';

import { H, W, frameBuf } from './face_fixture.mjs';

const F8 = pixelFormat('yuv420p', W, H, 'tv');
const MASK = { id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.5, rx: 50 / W, ry: 66 / H, angle: 0 }] };
const P3 = { algorithm: EXPOSURE_ALGORITHM_V3, ev: 1, relight: 70, skin_mask: 100, feather: 24, expand: 28, mix: 100, shading: 50, highlight: 50, shadows: 0, midtones: 0, contrast: 0, saturation: 0 };
const COLOR = { transfer: 'bt709', colorSpace: 'bt709' };
const ras = (p = P3, shape = MASK.keyframes[0]) => rasterizeMask('ellipse', shape, W, H, { feather: p.feather, expand: p.expand });
const alphaAt = (m, x, y) => { const i = x - m.x0, j = y - m.y0; return i >= 0 && j >= 0 && i < m.w && j < m.h ? m.a[j * m.w + i] : 0; };
const yAt = (buf, f, x, y) => (planesOf(buf, f).y[y * f.width + x] - f.yBlack) / f.yScale;

test('EXPO3 선택: 눈·입·수염·그늘진 피부는 얼굴로 남고, 머리카락(v2는 포함)·비슷한 색 배경은 빠진다 — 어두운 피부는 머리카락 구분 한계', () => {
  const rows = {};
  for (const [name, tone] of [['normal', 1], ['dark', 0.45]]) {
    const buf = frameBuf(F8, { tone });
    const core = faceCore('ellipse', MASK.keyframes[0], W, H);
    const v3 = refineSkinMask(ras(), buf, F8, 100, null, { core });
    const v2 = refineSkinMask(ras(), buf, F8, 100);
    const pts = { eyeL: [144, 108], eyeR: [176, 108], mouth: [160, 148], beard: [160, 162], shade: [195, 120] };
    for (const [k, [x, y]] of Object.entries(pts)) {
      assert.ok(alphaAt(v3, x, y) >= 0.8, `${name} ${k} v3 ${alphaAt(v3, x, y).toFixed(2)}`);
      rows[`${name}.${k}`] = [alphaAt(v2, x, y).toFixed(2), alphaAt(v3, x, y).toFixed(2)];
    }
    for (const [k, [x, y]] of Object.entries({ hairTop: [160, 46], hairSide: [118, 64], bgWarm: [92, 120], bgCool: [228, 120] })) {
      rows[`${name}.${k}`] = [alphaAt(v2, x, y).toFixed(2), alphaAt(v3, x, y).toFixed(2)];
      // 어두운 피부 + 검은 머리카락은 밝기로도 가르기 어렵다(한계 — 기록만)
      if (name === 'normal' || k.startsWith('bg')) assert.ok(alphaAt(v3, x, y) < 0.3, `${name} ${k} v3 ${alphaAt(v3, x, y).toFixed(2)}`);
    }
    // 결과가 원래 영역보다 넓어지지 않음
    const r = ras();
    for (let k = 0; k < r.a.length; k++) assert.ok(v3.a[k] <= r.a[k] + 1e-6);
  }
  // 이 합성 얼굴에서 v2도 눈·입은 메웠다(구멍 메우기). v2의 차이는 머리카락: 같은 어두운 무채색이 피부 모델에 섞여 함께 밝혀졌다
  assert.ok(Number(rows['normal.hairTop'][1]) < Number(rows['normal.hairTop'][0]) - 0.5, JSON.stringify(rows));
  console.log('선택 alpha [v2, v3]:', JSON.stringify(rows));
});

test('EXPO3 중립·혼합 0 = 원본 바이트 동일, 검정은 검정, 마스크 밖 원본 그대로(4:2:0 크로마 경계 1블록 밖은 동일)', () => {
  const buf = frameBuf(F8);
  const m = refineSkinMask(ras(), buf, F8, 100, null, { core: faceCore('ellipse', MASK.keyframes[0], W, H) });
  assert.ok(processFrame(buf, F8, m, { ...P3, ev: 0, relight: 0 }, newExposureStats(), COLOR).equals(buf), '중립');
  assert.ok(processFrame(buf, F8, m, { ...P3, mix: 0 }, newExposureStats(), COLOR).equals(buf), '혼합 0');
  const out = processFrame(buf, F8, m, P3, newExposureStats(), COLOR);
  const pi = planesOf(buf, F8), po = planesOf(out, F8);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (alphaAt(m, x, y) === 0) assert.equal(po.y[y * W + x], pi.y[y * W + x], `루마 마스크 밖 (${x},${y})`);
    if (pi.y[y * W + x] === F8.yBlack) assert.equal(po.y[y * W + x], F8.yBlack, '검정');
  }
  // 크로마: 2×2 블록 안에 alpha > 0 픽셀이 하나도 없으면 원본 그대로
  for (let cy = 0; cy < F8.ch; cy++) for (let cx = 0; cx < F8.cw; cx++) {
    let any = false;
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) if (alphaAt(m, cx * 2 + dx, cy * 2 + dy) > 0) any = true;
    if (!any) { assert.equal(po.u[cy * F8.cw + cx], pi.u[cy * F8.cw + cx]); assert.equal(po.v[cy * F8.cw + cx], pi.v[cy * F8.cw + cx]); }
  }
});

test('EXPO3 명암 보존: 높을수록 코 그늘(작은 명암)이 원본 비율에 가깝고, 밝은 면 > 그늘 면 순서 유지', () => {
  const buf = frameBuf(F8);
  const m = refineSkinMask(ras(), buf, F8, 100, null, { core: faceCore('ellipse', MASK.keyframes[0], W, H) });
  const L = (b, x, y) => TRANSFER_CURVES.bt709.inv(Math.max(0, yAt(b, F8, x, y)));
  const ratio = (b) => L(b, 168, 124) / L(b, 156, 124); // 코 그늘 / 옆 볼
  // 명암 보존은 조명이 고른 얼굴에서 잰다(좌우 기울기가 섞이지 않게)
  const flat = frameBuf(F8, { flat: true });
  const mf = refineSkinMask(ras(), flat, F8, 100, null, { core: faceCore('ellipse', MASK.keyframes[0], W, H) });
  const r0 = ratio(flat), res = {};
  for (const sh of [0, 100]) res[sh] = ratio(processFrame(flat, F8, mf, { ...P3, shading: sh }, newExposureStats(), COLOR));
  assert.ok(Math.abs(res[100] - r0) < Math.abs(res[0] - r0) && Math.abs(res[100] - r0) < 0.02, `원본 ${r0.toFixed(3)} 명암보존0 ${res[0].toFixed(3)} 100 ${res[100].toFixed(3)}`);
  console.log(`코 그늘/옆 볼(선형): 원본 ${r0.toFixed(3)} · 명암 보존 0 → ${res[0].toFixed(3)} · 100 → ${res[100].toFixed(3)}`);
  for (const sh of [0, 100]) {
    const out = processFrame(buf, F8, m, { ...P3, shading: sh }, newExposureStats(), COLOR);
    assert.ok(yAt(out, F8, 130, 120) > yAt(out, F8, 195, 120), '밝은 면이 그늘 면보다 밝아야');
    assert.ok(yAt(out, F8, 195, 120) > yAt(buf, F8, 195, 120), '그늘 면이 밝아져야');
  }
});

test('EXPO3 하이라이트 보호: 반사는 잘리지 않고 원본보다 어두워지지 않음(보호 0이면 잘림), 피부 색상각 유지·R′G′B′ 범위 안', () => {
  const buf = frameBuf(F8);
  const m = refineSkinMask(ras(), buf, F8, 100, null, { core: faceCore('ellipse', MASK.keyframes[0], W, H) });
  const sx = 150, sy = 84;
  assert.ok(alphaAt(m, sx, sy) > 0.8);
  const off = processFrame(buf, F8, m, { ...P3, ev: 1.5, highlight: 0 }, newExposureStats(), COLOR), on = processFrame(buf, F8, m, { ...P3, ev: 1.5, highlight: 70 }, newExposureStats(), COLOR);
  assert.ok(yAt(off, F8, sx, sy) >= 0.995, `보호 0 ${yAt(off, F8, sx, sy)}`);
  assert.ok(yAt(on, F8, sx, sy) < 0.99 && yAt(on, F8, sx, sy) >= yAt(buf, F8, sx, sy) - 1 / 219, `보호 70 ${yAt(on, F8, sx, sy)}`);
  // 피부(밝은 면) 색상각: 밝힌 뒤 2° 안, 채도 비(C/Y′) 15% 안
  const pc = (b, x, y) => { const p = planesOf(b, F8), k = (y >> 1) * F8.cw + (x >> 1); return [(p.u[k] - F8.cZero) / F8.cScale, (p.v[k] - F8.cZero) / F8.cScale]; };
  for (const [x, y] of [[132, 120], [190, 118]]) {
    const [cb0, cr0] = pc(buf, x, y), [cb1, cr1] = pc(on, x, y);
    const h0 = Math.atan2(cr0, cb0), h1 = Math.atan2(cr1, cb1);
    assert.ok(Math.abs(h1 - h0) * (180 / Math.PI) < 2, `색상각 ${(h0 * 57.3).toFixed(1)} → ${(h1 * 57.3).toFixed(1)}`);
    const s0 = Math.hypot(cb0, cr0) / yAt(buf, F8, x, y), s1 = Math.hypot(cb1, cr1) / yAt(on, F8, x, y);
    assert.ok(Math.abs(s1 / s0 - 1) < 0.15, `채도 비 ${s0.toFixed(3)} → ${s1.toFixed(3)}`);
  }
});

test('EXPO3 선형 RGB 참값과 비교(피부 패치): Y′ 비율 크로마 경로의 R′G′B′ 오차', () => {
  // 같은 노출을 정확한 선형 RGB(×2^EV)로 했을 때와 엔진(Y′ 곡선 + 크로마 같은 비율)의 차이를 잰다 — 기록용(색 정확도 판단 근거)
  const kr = 0.2126, kb = 0.0722, kg = 1 - kr - kb, c = TRANSFER_CURVES.bt709;
  const toRgb = (y, cb, cr) => { const r = y + 2 * (1 - kr) * cr, b = y + 2 * (1 - kb) * cb; return [r, (y - kr * r - kb * b) / kg, b]; };
  let worst = 0;
  const f1 = pixelFormat('yuv444p', 8, 8, 'pc');
  for (const [y, cb, cr] of [[0.15, -0.05, 0.07], [0.3, -0.07, 0.09], [0.45, -0.06, 0.08], [0.25, -0.03, 0.04]]) {
    const ev = 1, buf = Buffer.alloc(f1.frameSize), p = planesOf(buf, f1);
    p.y.fill(Math.round(y * 255)); p.u.fill(Math.round(cb * 255 + 128)); p.v.fill(Math.round(cr * 255 + 128));
    const yq = p.y[0] / 255, cbq = (p.u[0] - 128) / 255, crq = (p.v[0] - 128) / 255;
    const m = { x0: 0, y0: 0, w: 8, h: 8, a: new Float32Array(64).fill(1) };
    const out = planesOf(processFrame(buf, f1, m, { ev, mix: 100, algorithm: EXPOSURE_ALGORITHM_V3 }, newExposureStats(), COLOR), f1);
    const got = toRgb(out.y[0] / 255, (out.u[0] - 128) / 255, (out.v[0] - 128) / 255);
    const ref = toRgb(yq, cbq, crq).map((v) => c.oetf(Math.min(1, 2 ** ev * c.inv(Math.max(0, v)))));
    worst = Math.max(worst, ...got.map((v, i) => Math.abs(v - ref[i])));
  }
  console.log(`선형 RGB 참값 대비 R′G′B′ 최대 오차 ${(worst * 255).toFixed(1)}/255`);
  assert.ok(worst < 0.03, `오차 ${worst}`); // 기존 D-026 기록(0.010~0.014)과 같은 수준인지 확인용 상한
});

test('EXPO3 추적 유실: 구간 안 보정 0, 앞뒤로 서서히, 잘못된 구간 값 거부', () => {
  const mk = { ...MASK, lost_ranges: [[10, 20]] };
  validateMask(mk);
  assert.equal(lostFade(mk, 15), 0);
  assert.equal(lostFade(mk, 10), 0);
  assert.equal(lostFade(mk, 7), 0.5);
  assert.equal(lostFade(mk, 30), 1);
  assert.throws(() => validateMask({ ...MASK, lost_ranges: [[5, 2]] }), (e) => e.code === 'BAD_MASK');
});

// ---------------------------------------------------------------- 파일 경로(렌더·미리보기·WB 함께)
let dir, video;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-expo3-'));
  // 24프레임: 얼굴이 조금씩 움직이고, 12프레임에서 장면 전환(다른 피부 밝기·위치)
  const raw = path.join(dir, 'face.yuv');
  const fd = fs.openSync(raw, 'w');
  for (let n = 0; n < 24; n++) fs.writeSync(fd, frameBuf(F8, n < 12 ? { dx: n, seed: n } : { dx: -20 + n, tone: 0.6, seed: n }));
  fs.closeSync(fd);
  video = path.join(dir, 'face.mkv');
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-framerate', '25', '-i', raw, '-c:v', 'ffv1', '-color_trc', 'bt709', '-color_primaries', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', video]);
  assert.equal(r.code, 0, r.stderr);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function project(mut) {
  const p = createProject('expo3');
  await addSource(p, video);
  p.masks.push({ ...structuredClone(MASK), keyframes: [{ frame: 0, cx: 0.5, cy: 0.5, rx: 50 / W, ry: 66 / H, angle: 0 }, { frame: 11, cx: (160 + 11) / W, cy: 0.5, rx: 50 / W, ry: 66 / H, angle: 0 }, { frame: 12, cx: (160 - 8) / W, cy: 0.5, rx: 50 / W, ry: 66 / H, angle: 0 }, { frame: 23, cx: (160 + 3) / W, cy: 0.5, rx: 50 / W, ry: 66 / H, angle: 0 }] });
  const ex = p.clips[0].filters.find((x) => x.id === 'masked_exposure');
  Object.assign(ex, { enabled: true, mask_id: 'face1', params: { ...ex.params, ...P3, assume_transfer: 'bt709' } });
  mut?.(p);
  return p;
}
const wbOn = (temp) => (p) => Object.assign(p.clips[0].filters.find((x) => x.id === 'white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-2', temperature: temp, tint: 0, assume_color: 'bt709', regions: [] } });

test('EXPO3 WB를 바꿔도 노출 마스크 면적·윤곽이 같다(분석 = 원본 프레임), v2는 달라진다', async () => {
  const info = await inspect(video), v = info.video[0];
  const { frames } = await decodeFrames(video, v, 5, 1);
  const support = async (algo, temp) => {
    const both = await project((p) => { wbOn(temp)(p); p.clips[0].filters.find((x) => x.id === 'masked_exposure').params.algorithm = algo; });
    const wbOnly = await project((p) => { wbOn(temp)(p); p.clips[0].filters.find((x) => x.id === 'masked_exposure').enabled = false; });
    const cA = await videoChainSetup(both, both.clips[0], info, { strict: true }), cB = await videoChainSetup(wbOnly, wbOnly.clips[0], info, { strict: true });
    const a = planesOf(processChainFrame(cA, frames, 0, 5, newChainStats(cA)), F8).y, b = planesOf(processChainFrame(cB, frames, 0, 5, newChainStats(cB)), F8).y;
    return Uint8Array.from(a, (x, i) => (Math.abs(x - b[i]) > 2 ? 1 : 0));
  };
  const iou = (s, t) => { let i = 0, u = 0; for (let k = 0; k < s.length; k++) { i += s[k] & t[k]; u += s[k] | t[k]; } return i / u; };
  const v3 = iou(await support(EXPOSURE_ALGORITHM_V3, -50), await support(EXPOSURE_ALGORITHM_V3, 50));
  const v2 = iou(await support('nrs-masked-exposure-2', -50), await support('nrs-masked-exposure-2', 50));
  console.log(`노출이 바뀐 영역 IoU(WB −50 vs +50): v3 ${v3.toFixed(3)} / v2 ${v2.toFixed(3)}`);
  assert.ok(v3 >= 0.97, `v3 IoU ${v3}`);
  assert.ok(v3 > v2, `v3 ${v3} ≤ v2 ${v2}`);
});

test('EXPO3 렌더 = 미리보기(같은 기준 프레임), 병렬 = 단일, 프레임 수·원본 SHA-256 그대로, 저장·재열기 값 보존, 장면 전환 뒤 이전 기준 안 씀', async () => {
  const p = await project(wbOn(20));
  const pf = path.join(dir, 'p.json');
  saveProject(p, pf);
  const q = loadProject(pf);
  assert.deepEqual(q.clips[0].filters.find((x) => x.id === 'masked_exposure').params, p.clips[0].filters.find((x) => x.id === 'masked_exposure').params);
  const before = await sha256File(video);
  const out = path.join(dir, 'out.mkv');
  const rep = await renderProject(q, out, {});
  assert.equal(await sha256File(video), before);
  assert.equal(rep.frame_check.output, 24);
  const info = await inspect(video), v = info.video[0];
  const oinfo = await inspect(out);
  const all = await decodeFrames(out, oinfo.video[0], 0, 24);
  const chainR = await videoChainSetup(q, q.clips[0], info, { strict: true });
  for (const n of [3, 11, 12, 20]) {
    const { frames } = await decodeFrames(video, v, n, 1);
    // 미리보기와 같은 준비: 이 프레임 앞뒤 기준 프레임만
    const chainP = await videoChainSetup(q, q.clips[0], info, { strict: false });
    chainP.steps.exposure.anchors = await anchorsAround(video, v, chainP.f, chainP.steps.exposure.mask, chainP.steps.exposure.params, 24, 'bt709', n);
    const a = processChainFrame(chainR, frames, 0, n, newChainStats(chainR)), b = processChainFrame(chainP, frames, 0, n, newChainStats(chainP));
    assert.ok(a.equals(b), `프레임 ${n}: 미리보기 기준과 렌더 기준이 다름`);
    assert.ok(a.equals(all.frames[n]), `프레임 ${n}: 렌더 결과와 다름`);
  }
  const prev = process.env.NRS_THREADS;
  process.env.NRS_THREADS = '1';
  try {
    const out1 = path.join(dir, 'out1.mkv');
    await renderProject(q, out1, {});
    const single = await decodeFrames(out1, oinfo.video[0], 0, 24);
    single.frames.forEach((bf, i) => assert.ok(bf.equals(all.frames[i]), `프레임 ${i}: 병렬 ≠ 단일`));
  } finally { if (prev === undefined) delete process.env.NRS_THREADS; else process.env.NRS_THREADS = prev; }
});
