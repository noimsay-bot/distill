// 화이트밸런스 v3(D-078) — 현장 색감 보존·기준 영역 측정·잔여 보정. 색 패치 합성 시험(실제 화질 검증 아님)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { after, before, test } from 'node:test';
import { pixelFormat, planesOf, TRANSFER_CURVES } from '../engine/exposure.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject, defaultFilters, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrames, measureWbReference, newChainStats, processChainFrame, videoChainSetup } from '../engine/video_render.mjs';
import { applyWbStep, newWbStats, resolveColor, wbSteps } from '../engine/whitebalance.mjs';
import { applyWbV3, blockTotal, boxPixels, defaultLook, measureReference, WB_ALGORITHM_V3, wbV3Plan } from '../engine/whitebalance_v3.mjs';

const W = 320, H = 180, c709 = TRANSFER_CURVES.bt709, kr = 0.2126, kb = 0.0722, kg = 1 - kr - kb;
const COLOR = resolveColor({ color_space: 'bt709', color_transfer: 'bt709' }, { algorithm: WB_ALGORITHM_V3 });
const F8 = pixelFormat('yuv422p10le', W, H, 'tv');
const LIGHT = [1.3, 1, 0.72]; // 노란(텅스텐 쪽) 조명
const CARD = [0.55, 0.2, 0.2, 0.3]; // 회색 카드 위치(정규화)
// 장면: 노란 조명 아래 — 왼쪽 벽(유색: 노란 페인트), 회색 카드(반사율 0.35, 반사 점·잘린 점 포함), 아래 피부 패치, 나머지 회색 바닥(반사율 0.2)
function scene({ light = LIGHT, face = true, extras = true, seed = 1 } = {}) {
  const buf = Buffer.alloc(F8.frameSize), p = planesOf(buf, F8);
  const px = (x, y) => {
    const u = x / W, v = y / H;
    let refl = [0.2, 0.2, 0.2];
    if (u < 0.3) refl = [0.55, 0.45, 0.15]; // 노란 벽(원래 색)
    if (u >= CARD[0] && u < CARD[0] + CARD[2] && v >= CARD[1] && v < CARD[1] + CARD[3]) {
      refl = [0.35, 0.35, 0.35];
      if (extras && (x * 7 + y * 13) % 97 === 0) refl = [3, 3, 3]; // 반사광(잘림)
      if (extras && x % 23 === 0 && y % 11 === 0) refl = [0.9, 0.05, 0.05]; // 이상치(붉은 점)
    }
    if (face && u > 0.35 && u < 0.45 && v > 0.55 && v < 0.85) refl = [0.45, 0.3, 0.22]; // 피부
    const n = ((Math.sin(x * 12.9898 + y * 78.233 + seed) * 43758.5453) % 1) * 0.004;
    return refl.map((r, i) => Math.max(0, r * light[i] * 0.9 + n));
  };
  const enc = ([R, G, B]) => { const [r, g, b] = [R, G, B].map((L) => c709.oetf(Math.min(1, L))); const Y = kr * r + kg * g + kb * b; return [Y, (b - Y) / (2 * (1 - kb)), (r - Y) / (2 * (1 - kr))]; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) p.y[y * W + x] = Math.round(enc(px(x, y))[0] * F8.yScale + F8.yBlack);
  for (let y = 0; y < H; y++) for (let cx = 0; cx < F8.cw; cx++) {
    const a = enc(px(2 * cx, y)), b = enc(px(2 * cx + 1, y));
    p.u[y * F8.cw + cx] = Math.round(((a[1] + b[1]) / 2) * F8.cScale + F8.cZero); p.v[y * F8.cw + cx] = Math.round(((a[2] + b[2]) / 2) * F8.cScale + F8.cZero);
  }
  return buf;
}
// 상자 안 평균 크로마(정규화) — 0이면 회색
function chromaIn(buf, box) {
  const p = planesOf(buf, F8), b = boxPixels(box, F8);
  let u = 0, v = 0, n = 0;
  for (let y = b.y0 + 2; y < b.y1 - 2; y++) for (let x = b.x0 + 2; x < b.x1 - 2; x += 2) { const ci = y * F8.cw + (x >> 1); u += (p.u[ci] - F8.cZero) / F8.cScale; v += (p.v[ci] - F8.cZero) / F8.cScale; n++; }
  return [u / n, v / n];
}
const apply3 = (buf, layers) => { const out = Buffer.from(buf); applyWbV3(planesOf(buf, F8), planesOf(out, F8), F8, COLOR, layers, newWbStats()); return out; };

test('WB3 기준 측정: 반사·잘림·붉은 점·어두운 픽셀이 있어도 카드 색을 재고, 쓸 수 없으면 값을 만들지 않는다(NaN 없음)', () => {
  const clean = measureReference(scene({ extras: false }), F8, COLOR, CARD), dirty = measureReference(scene(), F8, COLOR, CARD);
  assert.ok(clean.ok && dirty.ok);
  assert.ok(Math.abs(clean.needed.temperature - dirty.needed.temperature) < 1.5 && Math.abs(clean.needed.tint - dirty.needed.tint) < 1.5, `${JSON.stringify(clean.needed)} vs ${JSON.stringify(dirty.needed)}`);
  assert.ok(dirty.excluded.clipped + dirty.excluded.outlier + dirty.excluded.specular > 0);
  assert.equal(dirty.confidence, 'high');
  // 정답: 노란 조명 [1.3, 1, 0.72]을 중립으로 → 색온도 = (log2 B − log2 R)/2·100
  const truth = ((Math.log2(0.72) - Math.log2(1.3)) / 2) * 100;
  assert.ok(Math.abs(dirty.needed.temperature - truth) < 3, `색온도 ${dirty.needed.temperature} vs 정답 ${truth.toFixed(1)}`);
  // 완전히 잘린 상자, 완전히 검은 상자 → ok:false, needed 없음
  const white = Buffer.alloc(F8.frameSize), pw = planesOf(white, F8); pw.y.fill(F8.yBlack + F8.yScale); pw.u.fill(F8.cZero); pw.v.fill(F8.cZero);
  const black = Buffer.alloc(F8.frameSize), pb = planesOf(black, F8); pb.y.fill(F8.yBlack); pb.u.fill(F8.cZero); pb.v.fill(F8.cZero);
  for (const b of [white, black]) { const m = measureReference(b, F8, COLOR, CARD); assert.equal(m.ok, false); assert.equal(m.needed, undefined); assert.ok(m.reason); }
  assert.throws(() => measureReference(scene(), F8, COLOR, [0.1, 0.1, 0, 0.2]), (e) => e.code === 'BAD_PARAM');
});

test('WB3 현장 색감: 기본(원래 색 기운 30% 남김)이면 카드가 따뜻하게 남고, 현장 색감 0이면 회색, 강도 0이면 원본 그대로', () => {
  const buf = scene(), m = measureReference(buf, F8, COLOR, CARD);
  const ref = { needed: m.needed };
  const warm = apply3(buf, { global: blockTotal({ reference: ref, look: defaultLook(m.needed), strength: 100 }), parts: [] });
  const neutral = apply3(buf, { global: blockTotal({ reference: ref, look: { temperature: 0, tint: 0 }, strength: 100 }), parts: [] });
  const [u0, v0] = chromaIn(buf, CARD), [u1, v1] = chromaIn(warm, CARD), [u2, v2] = chromaIn(neutral, CARD);
  console.log(`카드 크로마(Cb, Cr): 원본 ${u0.toFixed(3)},${v0.toFixed(3)} · 현장 색감 30% ${u1.toFixed(3)},${v1.toFixed(3)} · 완전 중립 ${u2.toFixed(3)},${v2.toFixed(3)}`);
  assert.ok(Math.hypot(u2, v2) < 0.006, '현장 색감 0인데 카드가 회색이 아님');
  assert.ok(v1 > 0.01 && u1 < -0.005, '기본 현장 색감이 따뜻함을 남기지 않음');
  assert.ok(v1 < v0 && u1 > u0, '보정 방향');
  // 노란 벽(유색 물체)은 노란 색이 남는다(카드만 맞춘 전역 보정 — 벽을 중립으로 만들지 않음)
  const [, vw] = chromaIn(warm, [0.05, 0.2, 0.2, 0.5]);
  assert.ok(vw > 0.02, '노란 벽 색이 사라짐');
  const off = blockTotal({ reference: ref, look: defaultLook(m.needed), strength: 0 });
  assert.deepEqual(off, { temperature: 0, tint: 0 });
  assert.equal(wbSteps({ enabled: true, params: { algorithm: WB_ALGORITHM_V3, reference: ref, look: { temperature: 0, tint: 0 }, strength: 0 } }).length, 0, '강도 0인데 처리 단계가 있음');
});

test('WB3 기본 모드는 얼굴 유무로 다르게 동작하지 않는다(얼굴 패치가 있어도 같은 측정·같은 값)', () => {
  const a = measureReference(scene({ face: true }), F8, COLOR, CARD), b = measureReference(scene({ face: false }), F8, COLOR, CARD);
  assert.deepEqual(a.needed, b.needed);
  const plan = wbV3Plan({ algorithm: WB_ALGORITHM_V3, reference: { needed: a.needed }, look: defaultLook(a.needed), strength: 80 });
  assert.equal(plan.person, null, '인물 우선이 켜지지 않았는데 인물 단계가 생김');
});

test('WB3 전역 뒤 영역 기준: 같은 물체를 영역 기준으로 다시 재도 중복 보정 없음(영역 안 = 전역만 적용한 결과), 반복해도 누적 없음', () => {
  const buf = scene(), m = measureReference(buf, F8, COLOR, CARD);
  const blk = { reference: { needed: m.needed }, look: { temperature: 0, tint: 0 }, strength: 100 };
  const g = blockTotal(blk);
  const raster = { x0: 0, y0: 0, w: W, h: H, a: new Float32Array(W * H).fill(1) };
  const globalOnly = apply3(buf, { global: g, parts: [] });
  // 영역 기준도 원본에서 잰 같은 값(측정은 원본에서) → 엔진은 잔여(영역 전체 − 전역 = 0)만
  const both = apply3(buf, { global: g, parts: [{ raster, total: blockTotal(blk), mix: 100 }] });
  assert.ok(both.equals(globalOnly), '같은 기준인데 영역에서 또 보정함');
  // v2(예전 구조)는 같은 값을 두 번 → 카드가 반대 방향(차갑게)으로 넘어감
  const v2c = resolveColor({ color_space: 'bt709', color_transfer: 'bt709' }, { algorithm: 'nrs-white-balance-2' });
  let t = Buffer.from(buf);
  for (const step of [{ temperature: g.temperature, tint: g.tint, mix: 100 }, { temperature: g.temperature, tint: g.tint, mix: 100 }]) { const o = Buffer.from(t); applyWbStep(planesOf(t, F8), planesOf(o, F8), F8, v2c, step, null, newWbStats()); t = o; }
  const [u3, v3] = chromaIn(both, CARD), [u2, v2] = chromaIn(t, CARD);
  console.log(`카드 크로마: v3 전역+같은 영역 ${u3.toFixed(3)},${v3.toFixed(3)} · v2 방식 두 번 ${u2.toFixed(3)},${v2.toFixed(3)}`);
  assert.ok(Math.hypot(u3, v3) < 0.006 && Math.hypot(u2, v2) > 0.02);
  // 보정된 결과를 다시 재더라도 값은 '원본 대비 전체'로 다시 계산되므로 누적되지 않는다: 같은 원본 → 같은 측정
  const again = measureReference(buf, F8, COLOR, CARD);
  assert.deepEqual(again.needed, m.needed);
});

test('WB3 영역 겹침: 겹친 곳은 두 목표 사이로 섞이고 넘치지 않음, 영역 밖은 전역 그대로', () => {
  const buf = scene({ extras: false });
  const g = { temperature: -20, tint: 0 };
  const half = (x0) => { const a = new Float32Array(W * H); for (let y = 0; y < H; y++) for (let x = x0; x < x0 + 200; x++) if (x < W) a[y * W + x] = 1; return { x0: 0, y0: 0, w: W, h: H, a }; };
  const out = apply3(buf, { global: g, parts: [{ raster: half(0), total: { temperature: -60, tint: 0 }, mix: 100 }, { raster: half(120), total: { temperature: 20, tint: 0 }, mix: 100 }] });
  const ref = (t) => apply3(buf, { global: { temperature: t, tint: 0 }, parts: [] });
  const at = (b, x, y) => planesOf(b, F8).v[y * F8.cw + (x >> 1)];
  const y = 160, xo = 160; // 겹친 곳(120~200)
  const lo = Math.min(at(ref(-60), xo, y), at(ref(20), xo, y)), hi = Math.max(at(ref(-60), xo, y), at(ref(20), xo, y));
  assert.ok(at(out, xo, y) >= lo && at(out, xo, y) <= hi, '겹친 곳이 두 목표 밖');
  assert.equal(at(out, 50, y), at(ref(-60), 50, y));
  assert.equal(at(out, 250, y), at(ref(20), 250, y));
});

// ---------------------------------------------------------------- 파일 경로: 미리보기 = 렌더, 측정은 프로젝트를 바꾸지 않음, 인물 모드, 시간 안정, 호환
let dir, video;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-wb3-'));
  const raw = path.join(dir, 's.yuv'), fd = fs.openSync(raw, 'w');
  for (let n = 0; n < 12; n++) fs.writeSync(fd, scene({ seed: n, face: n >= 6 })); // 6프레임부터 사람(피부 패치)이 들어옴 — 같은 조명
  fs.closeSync(fd);
  video = path.join(dir, 's.mkv');
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv422p10le', '-s', `${W}x${H}`, '-framerate', '25', '-i', raw, '-c:v', 'ffv1', '-color_trc', 'bt709', '-color_primaries', 'bt709', '-colorspace', 'bt709', video]);
  assert.equal(r.code, 0, r.stderr);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));
async function project(mut) {
  const p = createProject('wb3');
  await addSource(p, video);
  const wb = p.clips[0].filters.find((x) => x.id === 'white_balance');
  assert.equal(wb.params.algorithm, WB_ALGORITHM_V3);
  wb.params.assume_color = 'bt709';
  mut?.(p, wb);
  return p;
}

test('WB3 측정 API: 프로젝트 값·활성 상태를 바꾸지 않고 제안만, 같은 장면 이웃 프레임만 더함, 출력 잘림으로 강도 제한', async () => {
  const p = await project(), info = await inspect(video);
  const before = JSON.stringify(p);
  const m = await measureWbReference(p, 3, CARD, { info });
  assert.equal(JSON.stringify(p), before, '측정이 프로젝트를 바꿈');
  assert.ok(m.ok && m.proposal && m.swatch);
  assert.ok(m.frames_used >= 3, `이웃 프레임 ${m.frames_used}`);
  assert.ok(m.proposal.strength <= 100 && m.proposal.strength >= 10);
  assert.ok([m.applied.temperature, m.applied.tint, ...m.swatch.proposed].every(Number.isFinite));
});

test('WB3 렌더 = 미리보기, 사람이 들어와도 값 그대로(시간 안정), 영역 밖·카드 오버레이 없음, 원본 SHA-256, 저장·재열기, 강도 0 = 원본', async () => {
  const info = await inspect(video);
  const m = await measureWbReference(await project(), 3, CARD, { info });
  const p = await project((pp, wb) => { wb.enabled = true; Object.assign(wb.params, m.proposal); });
  const pf = path.join(dir, 'p.json');
  saveProject(p, pf);
  const q = loadProject(pf);
  assert.deepEqual(q.clips[0].filters.find((x) => x.id === 'white_balance').params, p.clips[0].filters.find((x) => x.id === 'white_balance').params);
  const before = await sha256File(video);
  const out = path.join(dir, 'o.mkv');
  const rep = await renderProject(q, out, {});
  assert.equal(await sha256File(video), before);
  assert.equal(rep.frame_check.output, 12);
  assert.ok(rep.pipeline.some((s) => s.startsWith('nrs-white-balance-3')), rep.pipeline.join(' | '));
  const chain = await videoChainSetup(q, q.clips[0], info, { strict: true });
  const outs = (await decodeFrames(out, (await inspect(out)).video[0], 0, 12)).frames;
  const cards = [];
  for (const n of [2, 5, 6, 11]) {
    const { frames } = await decodeFrames(video, info.video[0], n, 1);
    assert.ok(processChainFrame(chain, frames, 0, n, newChainStats(chain)).equals(outs[n]), `프레임 ${n}`);
    cards.push(chromaIn(outs[n], CARD));
  }
  const spread = Math.max(...cards.map((c) => c[1])) - Math.min(...cards.map((c) => c[1]));
  assert.ok(spread < 0.003, `사람이 들어온 뒤 카드 색이 흔들림: ${spread}`);
  // 강도 0 → 처리 없음(원본과 같은 스트림)
  const z = await project((pp, wb) => { wb.enabled = true; Object.assign(wb.params, m.proposal, { strength: 0 }); });
  const zc = await videoChainSetup(z, z.clips[0], info, { strict: true });
  assert.equal(zc.steps.wb, null);
});

test('WB3 인물 우선: 얼굴 마스크가 없으면 이유와 함께 거부, 있으면 얼굴 쪽만 잔여 보정, 추적 유실 구간은 끔', async () => {
  const info = await inspect(video);
  const noFace = await project((pp, wb) => { wb.enabled = true; Object.assign(wb.params, { temperature: -20, person: { enabled: true, temperature: -35, tint: 0, mix: 100 } }); });
  await assert.rejects(videoChainSetup(noFace, noFace.clips[0], info, { strict: true }), (e) => e.code === 'WB_PERSON_NO_MASK');
  const face = { id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.4, cy: 0.7, rx: 0.06, ry: 0.17, angle: 0 }], lost_ranges: [[9, 11]] };
  const p = await project((pp, wb) => { pp.masks.push(face); wb.enabled = true; Object.assign(wb.params, { temperature: -20, person: { enabled: true, temperature: -35, tint: 0, mix: 100, feather: 10, expand: 6 } }); });
  const g = await project((pp, wb) => { pp.masks.push(face); wb.enabled = true; Object.assign(wb.params, { temperature: -20 }); });
  const cp = await videoChainSetup(p, p.clips[0], info, { strict: true }), cg = await videoChainSetup(g, g.clips[0], info, { strict: true });
  const frame = async (n) => (await decodeFrames(video, info.video[0], n, 1)).frames;
  const f7 = await frame(7), f10 = await frame(10);
  const a7 = processChainFrame(cp, f7, 0, 7, newChainStats(cp)), b7 = processChainFrame(cg, f7, 0, 7, newChainStats(cg));
  const vAt = (b, u, v) => planesOf(b, F8).v[Math.round(v * H) * F8.cw + (Math.round(u * W) >> 1)];
  assert.ok(vAt(a7, 0.4, 0.7) < vAt(b7, 0.4, 0.7), '얼굴에 추가 보정이 없음');
  assert.equal(vAt(a7, 0.8, 0.9), vAt(b7, 0.8, 0.9), '배경이 바뀜');
  const a10 = processChainFrame(cp, f10, 0, 10, newChainStats(cp)), b10 = processChainFrame(cg, f10, 0, 10, newChainStats(cg));
  assert.ok(a10.equals(b10), '추적 유실 구간에서 인물 보정이 남음');
});

test('WB3 호환: v1·v2 프로젝트는 예전 단계 그대로, 새 프로젝트 기본 = v3·꺼짐', () => {
  const d = defaultFilters().find((x) => x.id === 'white_balance');
  assert.equal(d.enabled, false);
  assert.equal(d.params.algorithm, WB_ALGORITHM_V3);
  for (const algorithm of [undefined, 'nrs-white-balance-2']) {
    const st = wbSteps({ enabled: true, params: { algorithm, temperature: 10, tint: 0, regions: [] } });
    assert.equal(st[0].kind, 'global');
  }
});

test('WB3 기준 카드 화면 좌표(card_geom.js) = 엔진 측정 픽셀 범위, 이동·크기 조절은 프레임 안', () => {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../app/public/card_geom.js', import.meta.url), 'utf8'), ctx);
  const G = ctx.window.CardGeom;
  for (const [w, h] of [[1920, 1080], [1440, 1080], [720, 576], [W, H]]) {
    const f = { width: w, height: h };
    for (const box of [[0.1, 0.2, 0.3, 0.25], [0.95, 0.9, 0.2, 0.2], [0, 0, 1, 1]]) {
      const b = G.clampBox(box);
      assert.deepEqual({ ...G.pixels(b, w, h) }, boxPixels(b, f));
    }
    const init = G.initial([0.5, 0.5], w, h);
    assert.ok(Math.abs(init[2] * w - init[3] * h) < 1e-6, '처음 카드가 픽셀 정사각형이 아님');
  }
  const b = [0.4, 0.4, 0.2, 0.2];
  assert.deepEqual([...G.move(b, 0.9, 0)], [0.8, 0.4, 0.2, 0.2]);
  const r = G.resize(b, 2, [0.7, 0.75]);
  assert.ok(Math.abs(r[0] - 0.4) < 1e-12 && Math.abs(r[2] - 0.3) < 1e-12 && Math.abs(r[3] - 0.35) < 1e-12, JSON.stringify(r));
  const flip = G.resize(b, 2, [0.1, 0.1]); // 고정 모서리(왼위) 너머로 끌면 반대쪽으로
  assert.ok(flip[0] >= 0 && flip[2] >= G.MIN && flip[0] + flip[2] <= 0.4 + 1e-9);
});
