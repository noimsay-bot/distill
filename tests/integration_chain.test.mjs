// 통합 시험(D-079): 음성 복구 + 영상 네 효과(노이즈·WB·인물 노출·흔들림)를 함께 켰을 때 좌표·조합·시간축·미리보기 = 렌더.
// 합성 시험 자료(정답을 아는 그림·소리)만 쓴다 — 실제 화질·음질 판정이 아니다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { audioProcessor } from '../engine/audio.mjs';
import { autoAudio } from '../engine/auto.mjs';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect, videoTimestamps } from '../engine/media_io.mjs';
import { writeWavF32 } from '../engine/preview.mjs';
import { addSource, createProject, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { analyzeShake, warpFrame } from '../engine/stabilize.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { comboSummary, measureWbReference, newChainStats, previewChainFrame, processChainFrame, videoChainSetup } from '../engine/video_render.mjs';
import { wbV3Plan } from '../engine/whitebalance_v3.mjs';
import { faceYcc } from './face_fixture.mjs';

const W = 320, H = 240, N = 30, SR = 48000, MARKERS = [3, 15, 27];
const F8 = pixelFormat('yuv420p', W, H, 'tv');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-integ-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const ff = () => requireTool('ffmpeg');

// 카메라 흔들림(걷기 오르내림 흉내, 정수 px) — 화면 속 세상은 그대로, 프레임이 움직인다
const shake = (n) => [Math.round(2 * Math.sin(n * 0.7)), Math.round(3 * Math.sin(n * 1.3))];
// 세상 좌표 그림: 합성 얼굴 + 아래 왼쪽 작은 글씨·옷감 같은 2px 체크 무늬
function world(x, y, n) {
  if (x >= 20 && x < 100 && y >= 175 && y < 225) return [(((x >> 1) + (y >> 1)) & 1 ? 0.72 : 0.28) + (((Math.sin(x * 7.1 + y * 3.3 + n) * 999) % 1) - 0.5) * 0.02, 0, 0];
  return faceYcc(x, y, { seed: n + 1 });
}
function frameAt(n) {
  const [sx, sy] = shake(n), buf = Buffer.alloc(F8.frameSize), p = planesOf(buf, F8);
  const px = (x, y) => {
    // 표시(마커) 프레임: 프레임 좌표 오른쪽 위 밝은 사각형 — 소리 딸깍과 같은 시각
    if (MARKERS.includes(n) && x >= 240 && x < 300 && y >= 20 && y < 80) return [0.95, 0, 0];
    return world(x - sx, y - sy, n);
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) p.y[y * W + x] = Math.round(Math.max(0, Math.min(1, px(x, y)[0])) * F8.yScale + F8.yBlack);
  for (let cy = 0; cy < F8.ch; cy++) for (let cx = 0; cx < F8.cw; cx++) { const [, cb, cr] = px(cx * 2, cy * 2); p.u[cy * F8.cw + cx] = Math.round(cb * F8.cScale + F8.cZero); p.v[cy * F8.cw + cx] = Math.round(cr * F8.cScale + F8.cZero); }
  return buf;
}
// 2채널 음성: CH1 300Hz, CH2 700Hz(채널 순서 확인용) + 약한 잡음, 표시 프레임 시각에 2ms 딸깍
function audioFor(pts, a0, len) {
  const ch = [new Float32Array(len), new Float32Array(len)];
  let s = 12345;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5);
  for (let i = 0; i < len; i++) { const t = i / SR; ch[0][i] = 0.1 * Math.sin(2 * Math.PI * 300 * t) + 0.006 * rnd(); ch[1][i] = 0.1 * Math.sin(2 * Math.PI * 700 * t) + 0.006 * rnd(); }
  for (const m of MARKERS) { const i0 = Math.round((pts[m] - a0) * SR); for (let k = 0; k < 96; k++) { const v = (k % 2 ? -0.6 : 0.6) * Math.exp(-k / 30); ch[0][i0 + k] += v; ch[1][i0 + k] += v; } }
  return ch;
}
// 원본 만들기: FFV1 + PCM. vfr: 프레임 8부터 80ms 건너뜀, offset: 첫 프레임·첫 음성 샘플 시각(초)
async function makeSource(name, { vfr = false, offset = 0 } = {}) {
  const raw = path.join(dir, `${name}.yuv`), vid = path.join(dir, `${name}_v.mkv`), out = path.join(dir, `${name}.mkv`);
  fs.writeFileSync(raw, Buffer.concat(Array.from({ length: N }, (_, n) => frameAt(n))));
  const setpts = vfr || offset ? ['-vf', `settb=1/1000,setpts='${Math.round(offset * 1000)}+N*40${vfr ? '+if(gte(N,8),80,0)' : ''}'`, '-fps_mode', 'passthrough'] : [];
  let r = await run(ff(), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-framerate', '25', '-i', raw, ...setpts, '-c:v', 'ffv1', vid]);
  assert.equal(r.code, 0, r.stderr);
  const pts = await videoTimestamps(vid), a0 = pts[0], len = Math.round((pts.at(-1) + 0.04 - a0) * SR);
  const araw = path.join(dir, `${name}.f32`), ach = audioFor(pts, a0, len), il = new Float32Array(len * 2);
  for (let i = 0; i < len; i++) { il[2 * i] = ach[0][i]; il[2 * i + 1] = ach[1][i]; }
  fs.writeFileSync(araw, Buffer.from(il.buffer));
  r = await run(ff(), ['-v', 'error', '-y', '-copyts', '-i', vid, '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-i', araw, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'pcm_s16le', '-filter:a', `asetpts=PTS+${a0.toFixed(6)}/TB`, '-avoid_negative_ts', 'disabled', out]);
  assert.equal(r.code, 0, r.stderr);
  [raw, vid, araw].forEach((x) => fs.rmSync(x, { force: true }));
  const got = await videoTimestamps(out);
  assert.deepEqual(got.map((t) => Math.round(t * 1000)), pts.map((t) => Math.round(t * 1000)), '원본 만들기: 프레임 시각');
  return { file: out, pts, a0, len };
}

const faceKf = (n) => { const [sx, sy] = shake(n); return { frame: n, cx: (160 + sx) / W, cy: (120 + sy) / H, rx: 50 / W, ry: 66 / H, angle: 0 }; };
const headKf = (n) => { const [sx, sy] = shake(n); return { frame: n, cx: (160 + sx) / W, cy: (64 + sy) / H, rx: 54 / W, ry: 26 / H, angle: 0 }; };
// 다섯 효과(on에 없는 것은 끔)
async function project(src, on = ['audio', 'dn', 'wb', 'expo', 'stab'], tweak = null) {
  const p = createProject('integ');
  const s = await addSource(p, src.file);
  p.masks.push({ id: 'face1', type: 'ellipse', keyframes: Array.from({ length: N }, (_, n) => faceKf(n)), lost_ranges: [[22, 23]] });
  p.masks.push({ id: 'head1', type: 'ellipse', keyframes: Array.from({ length: N }, (_, n) => headKf(n)) });
  const fx = (id) => p.clips[0].filters.find((x) => x.id === id);
  if (on.includes('audio')) Object.assign(fx('audio_restore'), { enabled: true, params: { ...fx('audio_restore').params, algorithm: 'nrs-spectral-attenuation-2', highpass_hz: 80, strength: 30, wet: 100 } });
  if (on.includes('dn')) Object.assign(fx('video_denoise'), { enabled: true, params: { algorithm: 'nrs-temporal-spatial-2', strength: 40, chroma: 40, spatial: 20, temporal_radius: 1, mix: 100 } });
  if (on.includes('wb')) Object.assign(fx('white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-3', temperature: -12, tint: 4, assume_color: 'bt709', regions: [], person: { enabled: true, temperature: 6, tint: 0, mix: 100, feather: 30, expand: 20, tracking: 'shared' } } });
  if (on.includes('expo')) Object.assign(fx('masked_exposure'), { enabled: true, mask_id: 'face1', params: { ...fx('masked_exposure').params, algorithm: 'nrs-masked-exposure-3', ev: 0.8, relight: 50, skin_mask: 100, shading: 50, highlight: 50, feather: 20, expand: 20, mix: 100, assume_transfer: 'bt709' } });
  if (on.includes('stab')) {
    const meta = await inspect(src.file);
    const a = src.analysis ??= await analyzeShake(src.file, meta.video[0]);
    Object.assign(fx('stabilize'), { enabled: true, params: { ...fx('stabilize').params, smoothing: 1, max_crop: 8, vertical: 50, analysis: { ...a, source_sha256: s.sha256 } } });
  }
  tweak?.(p, fx);
  return p;
}
async function rawVideo(file, pixFmt = 'yuv420p') {
  const r = await run(ff(), ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', pixFmt, 'pipe:1'], { binary: true });
  assert.equal(r.code, 0, r.stderr);
  return Array.from({ length: r.stdout.length / F8.frameSize }, (_, i) => r.stdout.subarray(i * F8.frameSize, (i + 1) * F8.frameSize));
}
async function rawAudio(file) {
  const r = await run(ff(), ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], { binary: true });
  assert.equal(r.code, 0, r.stderr);
  const v = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4), n = v.length / 2;
  return [Float32Array.from({ length: n }, (_, i) => v[2 * i]), Float32Array.from({ length: n }, (_, i) => v[2 * i + 1])];
}
const audioStart = async (file) => Number((await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=start_time', '-of', 'csv=p=0', file])).stdout.trim());
const markerFrames = (frames) => frames.map((b, i) => { const y = planesOf(b, F8).y; let s = 0, c = 0; for (let Y = 30; Y < 70; Y++) for (let X = 250; X < 290; X++) { s += y[Y * W + X]; c++; } return (s / c - F8.yBlack) / F8.yScale > 0.8 ? i : -1; }).filter((i) => i >= 0);
// 딸깍 시작 = 원본·출력에서 같은 방법(처음 |x| > 0.3)
const clickAt = (x, from) => { for (let i = Math.max(0, from); i < x.length; i++) if (Math.abs(x[i]) > 0.3) return i; return -1; };
const tone = (x, hz) => { let re = 0, im = 0; for (let i = 0; i < x.length; i++) { const a = (2 * Math.PI * hz * i) / SR; re += x[i] * Math.cos(a); im += x[i] * Math.sin(a); } return Math.hypot(re, im) / x.length; };
const lap = (buf, x0, y0, x1, y1) => { const y = planesOf(buf, F8).y; let s = 0; for (let Y = y0 + 1; Y < y1 - 1; Y++) for (let X = x0 + 1; X < x1 - 1; X++) { const c = y[Y * W + X]; s += Math.abs(4 * c - y[Y * W + X - 1] - y[Y * W + X + 1] - y[(Y - 1) * W + X] - y[(Y + 1) * W + X]); } return s; };

let cfr, vfr;
before(async () => {
  cfr = await makeSource('cfr');
  vfr = await makeSource('vfr', { vfr: true, offset: 1.5 });
});

// ---------------------------------------------------------------- A. 좌표
test('INTEG 좌표: 흔들림을 켜도 마스크·인물 기준은 원본 좌표 — 결과 = 원본 좌표 색 보정 뒤 흔들림 변환 한 번(재표본 1회), 기준 카드 측정도 원본 픽셀', async () => {
  const info = await inspect(cfr.file);
  const all = await project(cfr, ['dn', 'wb', 'expo', 'stab']), color = await project(cfr, ['dn', 'wb', 'expo']);
  const cA = await videoChainSetup(all, all.clips[0], info, { strict: true }), cC = await videoChainSetup(color, color.clips[0], info, { strict: true });
  assert.ok(cA.steps.stabilize.plan.crop_pct > 0, '흔들림 보정이 실제로 크롭·이동을 함');
  const frames = Array.from({ length: 3 }, (_, k) => frameAt(10 + k));
  const a = processChainFrame(cA, frames, 1, 11, newChainStats(cA));
  const c = warpFrame(processChainFrame(cC, frames, 1, 11, newChainStats(cC)), F8, cA.steps.stabilize.plan, 11, { interlaced: false });
  assert.ok(a.equals(c), '네 효과 결과 ≠ (원본 좌표 색 보정 → 흔들림 변환)');
  // 미리보기 분할 비교의 원본(orig_geom)은 같은 변환만 한 원본
  const pv = await previewChainFrame(all, 11, { info });
  assert.ok(pv.out.equals(a), '미리보기 처리 ≠ 렌더 처리(같은 프레임)');
  // 기준 카드: 흔들림 켬/끔과 관계없이 같은 원본 픽셀을 잰다
  const box = [0.05, 0.05, 0.1, 0.1];
  const m1 = await measureWbReference(all, 11, box, { info }), m0 = await measureWbReference(await project(cfr, ['wb']), 11, box, { info });
  assert.deepEqual([m1.ok, m1.n_valid, m1.needed], [m0.ok, m0.n_valid, m0.needed]);
});

// ---------------------------------------------------------------- B. 영상 조합
test('INTEG 조합: WB+노출 새 잘림을 단계별·얼굴/화면별로 나눠 알림(값은 그대로), 노이즈+노출 증폭 알림, 노이즈+흔들림 움직임 알림', async () => {
  const info = await inspect(cfr.file);
  const frames = Array.from({ length: 3 }, (_, k) => frameAt(4 + k));
  const strong = await project(cfr, ['wb', 'expo'], (p, fx) => { fx('white_balance').params.temperature = 60; fx('masked_exposure').params.ev = 2.5; fx('masked_exposure').params.highlight = 0; });
  const cs = await videoChainSetup(strong, strong.clips[0], info, { strict: true }), st = newChainStats(cs);
  processChainFrame(cs, frames, 1, 5, st);
  const sum = comboSummary(st.combo), w = (await import('../engine/video_render.mjs')).chainWarnings(cs, st);
  t_log('강한 WB+노출', sum);
  assert.ok(sum.face.new_clipped_pct > 1, `얼굴 새 잘림 ${sum.face.new_clipped_pct}`);
  assert.ok(sum.face.new_clipped_pct >= sum.face.new_clipped_after_wb_pct);
  const cw = w.find((x) => x.code === 'COMBINED_NEW_CLIP');
  assert.ok(cw && /WB 단계에서/.test(cw.message) && /노출 단계에서/.test(cw.message) && /자동으로 바꾸지 않았습니다/.test(cw.message), cw?.message);
  assert.equal(strong.clips[0].filters.find((x) => x.id === 'masked_exposure').params.ev, 2.5, '조합 검사가 설정을 바꾸면 안 됨');
  // 보통 값: 새 잘림 알림 없음
  const mild = await project(cfr, ['wb', 'expo']);
  const cm = await videoChainSetup(mild, mild.clips[0], info, { strict: true }), sm = newChainStats(cm);
  processChainFrame(cm, frames, 1, 5, sm);
  t_log('보통 WB+노출', comboSummary(sm.combo));
  assert.ok(!(await import('../engine/video_render.mjs')).chainWarnings(cm, sm).some((x) => x.code === 'COMBINED_NEW_CLIP'));
  // 노출 채도 −60: 얼굴이 창백해짐(채도 = 크로마/밝기) 알림, 일괄 채도 보정은 하지 않음
  const pale = await project(cfr, ['expo'], (p, fx) => { fx('masked_exposure').params.saturation = -60; });
  const cp = await videoChainSetup(pale, pale.clips[0], info, { strict: true }), sp = newChainStats(cp);
  processChainFrame(cp, frames, 1, 5, sp);
  assert.ok(comboSummary(sp.combo).face.chroma_ratio < 0.8);
  assert.ok((await import('../engine/video_render.mjs')).chainWarnings(cp, sp).some((x) => x.code === 'FACE_COLOR_SHIFT'));
  // 노이즈 + 노출 +1.5스톱: 남은 잡음 증폭 알림(노이즈 강도는 그대로)
  const dx = await project(cfr, ['dn', 'expo'], (p, fx) => { fx('masked_exposure').params.ev = 1.5; });
  const cd = await videoChainSetup(dx, dx.clips[0], info, { strict: true }), sd = newChainStats(cd);
  processChainFrame(cd, frames, 1, 5, sd);
  const nw = (await import('../engine/video_render.mjs')).chainWarnings(cd, sd).find((x) => x.code === 'NOISE_AMPLIFIED');
  assert.ok(nw && /노이즈 감소 뒤/.test(nw.message), nw?.message);
  assert.equal(dx.clips[0].filters.find((x) => x.id === 'video_denoise').params.strength, 40);
  // 노이즈(시간축) + 흔들림 분석: 움직임 정렬이 없다는 사실과 어긋나는 프레임 수를 알림
  const ds = await project(cfr, ['dn', 'stab']);
  const cds = await videoChainSetup(ds, ds.clips[0], info, { strict: true });
  const mw = cds.warnings.find((x) => x.code === 'DENOISE_CAMERA_MOTION');
  assert.ok(mw && /움직임 정렬 없이/.test(mw.message), JSON.stringify(cds.warnings));
});

test('INTEG 노이즈+흔들림 디테일: 같은 흔들림 변환을 한 원본과 비교(크롭 안 한 원본과 비교하지 않음) — 글씨·옷감 무늬 에너지 유지, 노이즈 단독보다 덜 깎지 않음', async () => {
  const info = await inspect(cfr.file);
  const both = await project(cfr, ['dn', 'stab']), dnOnly = await project(cfr, ['dn']), stOnly = await project(cfr, ['stab']);
  const [cb, cd, cs] = await Promise.all([both, dnOnly, stOnly].map((p) => videoChainSetup(p, p.clips[0], info, { strict: true })));
  const ratios = [];
  for (const n of [6, 12, 18]) {
    const frames = [frameAt(n - 1), frameAt(n), frameAt(n + 1)];
    const ref = processChainFrame(cs, frames, 1, n, newChainStats(cs)); // 원본 + 같은 흔들림 변환
    const out = processChainFrame(cb, frames, 1, n, newChainStats(cb));
    const [sx, sy] = shake(n);
    // 무늬 자리(세상 좌표 20~100, 175~225)는 흔들림 변환 뒤에도 거의 같은 곳 — 가장자리 8px 안쪽만
    const box = [28, 183, 92, 217];
    ratios.push(lap(out, ...box) / lap(ref, ...box));
    const dno = processChainFrame(cd, frames, 1, n, newChainStats(cd)), orig = frames[1];
    const r0 = lap(dno, 20 + sx + 8, 175 + sy + 8, 100 + sx - 8, 225 + sy - 8) / lap(orig, 20 + sx + 8, 175 + sy + 8, 100 + sx - 8, 225 + sy - 8);
    assert.ok(ratios.at(-1) >= r0 - 0.15, `프레임 ${n}: 흔들림과 함께 ${ratios.at(-1)} vs 노이즈만 ${r0}`);
  }
  t_log('무늬 디테일 비(노이즈+흔들림 ÷ 같은 변환의 원본)', ratios.map((r) => r.toFixed(3)));
  assert.ok(Math.min(...ratios) >= 0.7, `디테일 비 ${ratios}`);
});

test('INTEG 인물 노출 × 인물 우선 WB: 같은 인물 기준(색 모델·유실 구간) 공유, 범위·강도는 각자, 예전 설정은 프레임마다(재현)', async () => {
  const info = await inspect(cfr.file);
  const p = await project(cfr, ['wb', 'expo']);
  const c = await videoChainSetup(p, p.clips[0], info, { strict: true });
  const wbItem = c.steps.wb.items.find((s) => s.kind === 'v3');
  assert.equal(wbItem.anchorSource, 'masked_exposure');
  assert.equal(wbItem.personAnchors, c.steps.exposure.anchors, '노출 기준을 그대로 공유');
  assert.notEqual(wbItem.plan.person.feather, undefined);
  // 노출이 꺼져 있으면 WB가 같은 방식으로 따로 만든다
  const w = await project(cfr, ['wb']);
  const cw = await videoChainSetup(w, w.clips[0], info, { strict: true });
  assert.equal(cw.steps.wb.items[0].anchorSource, 'white_balance');
  assert.ok(cw.steps.wb.items[0].personAnchors.list.length > 0);
  // 예전 설정(tracking 없음) = 프레임마다(D-078 그대로)
  assert.equal(wbV3Plan({ algorithm: 'nrs-white-balance-3', person: { enabled: true, temperature: 5 } }).person.shared, false);
  // 유실 구간(22~23): 노출·WB 인물 둘 다 그 구간에서 꺼진다(다른 사람·배경으로 튀지 않음)
  const frames = [frameAt(22)];
  const only = await project(cfr, ['wb', 'expo'], (q, fx) => { fx('white_balance').params.person.enabled = false; });
  const co = await videoChainSetup(only, only.clips[0], info, { strict: true });
  const x1 = processChainFrame(c, frames, 0, 22, newChainStats(c)), x0 = processChainFrame(co, frames, 0, 22, newChainStats(co));
  const off = await project(cfr, ['wb'], (q, fx) => { fx('white_balance').params.person.enabled = false; });
  const cf = await videoChainSetup(off, off.clips[0], info, { strict: true });
  assert.ok(x1.equals(x0) && x0.equals(processChainFrame(cf, frames, 0, 22, newChainStats(cf))), '유실 구간에서 인물 보정이 남음');
});

// ---------------------------------------------------------------- C. 다섯 효과 전체(실제 렌더 경로)
async function fullCheck(t, src, name) {
  const before = await sha256File(src.file);
  const p = await project(src);
  const pf = path.join(dir, `${name}.json`);
  saveProject(p, pf);
  const q = loadProject(pf);
  assert.deepEqual(q.clips[0].filters, JSON.parse(JSON.stringify(p.clips[0].filters)), '저장·재열기 설정');
  assert.deepEqual(q.masks, JSON.parse(JSON.stringify(p.masks)));
  const out = path.join(dir, `${name}_out.mkv`);
  const t0 = performance.now();
  const rep = await renderProject(q, out);
  const ms = Math.round(performance.now() - t0);
  // 각 효과가 실제로 적용됐는지
  const pl = rep.pipeline.join(' | ');
  for (const k of ['highpass 80Hz', 'nrs-spectral-attenuation-2', 'nrs-temporal-spatial-2', 'nrs-white-balance-3', 'tracking=shared:masked_exposure', 'nrs-masked-exposure-3', 'nrs-stabilize-4', 'audio:processed']) assert.ok(pl.includes(k), `${k} 없음: ${pl}`);
  assert.equal(rep.video_stats.denoise.frames, N);
  assert.ok(rep.video_stats.exposure.mask_px > 0 && rep.video_stats.exposure.lost_frames >= 2);
  assert.ok(/crop=[1-9]/.test(pl), '흔들림 크롭 0');
  assert.equal(await sha256File(src.file), before, '원본 SHA-256');
  assert.ok(rep.sources.every((s) => s.unchanged));
  // 프레임 수·순서·표시 시각
  assert.equal(rep.frame_check.output, N);
  const outPts = await videoTimestamps(out);
  assert.deepEqual(outPts.map((x) => Math.round(x * 1000)), src.pts.map((x) => Math.round(x * 1000)), '프레임 표시 시각');
  const frames = await rawVideo(out);
  assert.equal(frames.length, N);
  assert.deepEqual(markerFrames(frames), MARKERS, '표시 프레임 순서·위치');
  // 미리보기 = 렌더(같은 프레임 바이트)
  const info = await inspect(src.file);
  for (const n of [3, 15, 22, 27]) assert.ok((await previewChainFrame(q, n, { info })).out.equals(frames[n]), `${name} 프레임 ${n}: 미리보기 ≠ 렌더`);
  // 음성: 시작 시각·샘플 수·채널 순서, 표시 프레임과 딸깍의 시각(시작·중간·끝)
  const fa = rep.frame_check.audio;
  assert.equal(fa.samples_output, src.len);
  assert.ok(Math.abs((await audioStart(out)) - src.a0) <= 0.000501, `음성 시작 ${await audioStart(out)} vs ${src.a0}`);
  const [o0, o1] = await rawAudio(out), [s0, s1] = await rawAudio(src.file);
  assert.ok(tone(o0, 300) > 5 * tone(o0, 700) && tone(o1, 700) > 5 * tone(o1, 300), '채널 순서');
  const sync = MARKERS.map((m) => {
    const exp = Math.round((src.pts[m] - src.a0) * SR), so = clickAt(s0, exp - 200), oo = clickAt(o0, exp - 200);
    const av = (fa.output_start_seconds + oo / SR) - outPts[m]; // 출력 안에서 딸깍 시각 − 표시 프레임 시각
    return { frame: m, src_click: so, out_click: oo, av_ms: Math.round(av * 1e5) / 100 };
  });
  t.diagnostic(`${name}: ${JSON.stringify({ render_ms: ms, sync, audio: fa, combo: rep.video_combo, warnings: rep.warnings.map((w) => w.code) })}`);
  for (const s of sync) {
    assert.ok(Math.abs(s.out_click - s.src_click) <= 2, `${name} 프레임 ${s.frame}: 딸깍 위치 ${s.src_click} → ${s.out_click}`);
    assert.ok(Math.abs(s.av_ms) <= 1, `${name} 프레임 ${s.frame}: 소리-그림 차 ${s.av_ms}ms`);
  }
  return { q, out, frames, o0, o1, rep };
}

test('INTEG 다섯 효과 전체(CFR, 0 시작): 실제 렌더 경로 — 모든 효과 적용, 원본 SHA-256, 프레임·PTS·순서, 음성 시작·샘플·채널 순서, 시작·중간·끝 동기, 미리보기 = 렌더, 병렬 = 단일, 저장·재열기', async (t) => {
  const r = await fullCheck(t, cfr, 'cfr');
  const prev = process.env.NRS_THREADS;
  process.env.NRS_THREADS = '1';
  try {
    const out1 = path.join(dir, 'cfr_single.mkv');
    await renderProject(r.q, out1);
    const single = await rawVideo(out1), [a0, a1] = await rawAudio(out1);
    single.forEach((b, i) => assert.ok(b.equals(r.frames[i]), `프레임 ${i}: 병렬 ≠ 단일`));
    assert.ok(a0.every((v, i) => v === r.o0[i]) && a1.every((v, i) => v === r.o1[i]), '음성: 병렬 ≠ 단일');
  } finally { if (prev === undefined) delete process.env.NRS_THREADS; else process.env.NRS_THREADS = prev; }
});

test('INTEG 다섯 효과 전체(VFR + 첫 프레임 1.5초): 원래 시각 경로 — 예전 TIMESTAMP_UNSUPPORTED, 이제 프레임 PTS·음성 시작 시각 그대로', async (t) => {
  const r = await fullCheck(t, vfr, 'vfr');
  assert.ok(r.rep.pipeline.some((x) => x.includes('audio:processed at source audio start 1.5')), r.rep.pipeline.join(' | '));
});

test('INTEG 지원하지 않는 시간축은 음성 처리 전에 거부(VFR 부분 구간 · 1ms로 구분 안 되는 PTS)', async () => {
  const p = await project(vfr, ['audio', 'dn']);
  p.clips[0].in_frame = 2;
  await assert.rejects(renderProject(p, path.join(dir, 'part.mkv')), (e) => ['NOT_IMPLEMENTED', 'TIMESTAMP_UNSUPPORTED'].includes(e.code));
  // 0.3ms 간격 두 프레임(MP4 시간 단위 1/10000)
  const mp4 = path.join(dir, 'dup.mp4');
  const r = await run(ff(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=25:duration=0.4', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:duration=0.5', '-vf', "settb=1/10000,setpts='N*400-if(eq(N,5),397,0)'", '-fps_mode', 'passthrough', '-video_track_timescale', '10000', '-c:v', 'libx264', '-crf', '0', '-c:a', 'aac', mp4]);
  assert.equal(r.code, 0, r.stderr);
  const q = createProject('dup');
  await addSource(q, mp4);
  Object.assign(q.clips[0].filters.find((x) => x.id === 'audio_restore'), { enabled: true });
  q.clips[0].filters.find((x) => x.id === 'audio_restore').params.highpass_hz = 80;
  Object.assign(q.clips[0].filters.find((x) => x.id === 'video_denoise'), { enabled: true, params: { strength: 40, chroma: 40, spatial: 20, temporal_radius: 1, mix: 100 } });
  const t0 = performance.now();
  await assert.rejects(renderProject(q, path.join(dir, 'dup_out.mkv')), { code: 'TIMESTAMP_UNSUPPORTED' });
  assert.ok(!fs.readdirSync(dir).some((x) => x.startsWith('.dup_out')), '임시 파일이 남음');
  t_log('거부까지', `${Math.round(performance.now() - t0)}ms`);
});

test('INTEG 인터레이스 4:2:0(TFF) + 네 영상 효과 + 음성: 필드 순서·프레임 수 유지', async (t) => {
  const v = path.join(dir, 'il.mp4');
  const r = await run(ff(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=60000/1001:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-vf', 'crop=288:224:16+12*sin(t*9):8+6*cos(t*7),tinterlace=interleave_top,setfield=tff,format=yuv420p', '-c:v', 'libx264', '-flags', '+ildct+ilme', '-x264opts', 'tff=1', '-c:a', 'pcm_s16le', '-f', 'mov', v]);
  assert.equal(r.code, 0, r.stderr);
  const p = createProject('il');
  const s = await addSource(p, v), meta = await inspect(v);
  const fx = (id) => p.clips[0].filters.find((x) => x.id === id);
  p.masks.push({ id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.25, angle: 0 }] });
  Object.assign(fx('audio_restore'), { enabled: true }); fx('audio_restore').params.highpass_hz = 80;
  Object.assign(fx('video_denoise'), { enabled: true, params: { strength: 40, chroma: 40, spatial: 20, temporal_radius: 1, mix: 100 } });
  Object.assign(fx('white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-3', temperature: -10, tint: 0, assume_color: 'bt709', regions: [] } });
  Object.assign(fx('masked_exposure'), { enabled: true, mask_id: 'face1', params: { ...fx('masked_exposure').params, ev: 0.5, feather: 10, assume_transfer: 'bt709' } });
  const { frameInterlace } = await import('../engine/video_render.mjs');
  const il = await frameInterlace(v);
  const a = await analyzeShake(v, meta.video[0], { interlaced: il.interlaced, tff: il.top_field_first });
  Object.assign(fx('stabilize'), { enabled: true, params: { ...fx('stabilize').params, max_crop: 8, heads_absent: true, analysis: { ...a, source_sha256: s.sha256 } } });
  const rep = await renderProject(p, path.join(dir, 'il_out.mkv'));
  assert.deepEqual(rep.frame_check.interlace_output, rep.frame_check.interlace_source);
  assert.equal(rep.frame_check.output, rep.frame_check.decoded);
  assert.ok(rep.pipeline.some((x) => x.includes('units=field')));
  assert.ok(rep.sources.every((x) => x.unchanged));
  t.diagnostic(JSON.stringify({ frames: rep.frame_check.output, interlace: rep.frame_check.interlace_output, audio: rep.frame_check.audio ?? null }));
});

// ---------------------------------------------------------------- D. 음성 안의 겹친 처리
test('INTEG 음성 과처리: 분리 뒤 강한 감쇠 겹침 알림, 레벨링으로 말 사이 잡음이 커지면 알림, 분리가 켜져 있으면 자동 제안이 억제를 겹쳐 올리지 않음(설정은 그대로)', async () => {
  const { speechLikeV2, steadyNoise } = await import('../engine/fixtures.mjs');
  const sp = speechLikeV2(6, { seed: 3 }), nz = steadyNoise(6, { level: 0.02, hum: 0 });
  const nzx = nz.x ?? nz, x = Float32Array.from(sp.x, (v, i) => v + nzx[i]);
  // 분리 결과(시험용 가짜: 원본의 절반 — 경고 논리만 확인)
  const sep = { d: Float32Array.from(x, (v) => 0.5 * v), info: { engine: 'test' } };
  const base = { algorithm: 'nrs-spectral-attenuation-2', wet: 100, strength: 60, separation: { engine: 'dfn3', mode: 'mask', strength: 60 } };
  const pr = audioProcessor(SR, base, { separations: [sep] });
  pr.channel(0, x);
  const w1 = pr.finish().warnings;
  assert.ok(w1.some((w) => w.code === 'AUDIO_STACKED_SUPPRESSION'), JSON.stringify(w1));
  const pr2 = audioProcessor(SR, { ...base, strength: 20 }, { separations: [sep] });
  pr2.channel(0, x);
  assert.ok(!pr2.finish().warnings.some((w) => w.code === 'AUDIO_STACKED_SUPPRESSION'));
  // 레벨링: 작은 말소리를 크게 → 말 사이도 같은 이득
  const quiet = Float32Array.from(x, (v) => 0.1 * v);
  const pl = audioProcessor(SR, { algorithm: 'nrs-spectral-attenuation-2', wet: 100, strength: 0, level: 100, level_target_db: -20 });
  pl.channel(0, quiet);
  const res = pl.finish();
  t_log('레벨링 말 사이 변화', res.stats.pause);
  assert.ok(res.stats.pause.pause_change_db > 1 && res.warnings.some((w) => w.code === 'AUDIO_PAUSE_NOISE_RAISED'), JSON.stringify(res.stats.pause));
  // 자동 제안
  const wav = path.join(dir, 'auto.wav');
  writeWavF32(wav, [x], SR);
  const src = { path: wav, metadata: { has_audio: true, duration: 6 } };
  const plain = await autoAudio(src), withSep = await autoAudio(src, { current: base });
  assert.ok(withSep.params.strength <= Math.max(10, Math.round(plain.params.strength * 0.5)) + 1 && withSep.params.gate == null && withSep.params.declick == null, JSON.stringify({ plain: plain.params, withSep: withSep.params }));
  assert.match(withSep.explain, /음성 분리가 켜져 있어/);
  assert.equal(base.strength, 60, '자동 제안이 지금 설정을 바꾸면 안 됨');
});

function t_log(k, v) { console.log(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`); }
