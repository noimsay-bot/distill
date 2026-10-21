// 인물 모양 마스크·채움광(D-063), 말 사이 게이트(D-064), 짧은 튀는 소리 낮추기(D-065)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clickSuppress, processAudio, speechGate } from '../engine/audio.mjs';
import { pixelFormat, planesOf, processFrame, rasterizeMask, refineSkinMask, newExposureStats } from '../engine/exposure.mjs';
import { SR, speechLike, steadyNoise } from '../engine/fixtures.mjs';

const rms = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return 10 * Math.log10(s / (b - a) + 1e-30); };

// ---------------------------------------------------------------- 영상
// 160×120 4:2:0 8bit: 배경(파랑 기운), 가운데 얼굴(피부색 타원, 왼쪽 절반은 그늘), 그 위 머리카락(어두운 무채색)
function faceFrame() {
  const f = pixelFormat('yuv420p', 160, 120, 'tv');
  const buf = Buffer.alloc(f.frameSize), p = planesOf(buf, f);
  const inFace = (x, y) => ((x - 80) / 26) ** 2 + ((y - 64) / 34) ** 2 <= 1;
  const inHair = (x, y) => !inFace(x, y) && ((x - 80) / 30) ** 2 + ((y - 50) / 34) ** 2 <= 1 && y < 50;
  for (let y = 0; y < 120; y++) for (let x = 0; x < 160; x++) {
    let Y = 120; // 배경
    if (inHair(x, y)) Y = 40;
    if (inFace(x, y)) Y = x < 80 ? 55 : 95; // 그늘진 왼쪽 · 밝은 오른쪽
    p.y[y * 160 + x] = Y + ((x * 7 + y * 13) % 5); // 약간의 결
  }
  for (let y = 0; y < 60; y++) for (let x = 0; x < 80; x++) {
    const X = x * 2 + 1, Yy = y * 2 + 1;
    const skin = inFace(X, Yy), hair = inHair(X, Yy);
    p.u[y * 80 + x] = skin ? 112 : hair ? 128 : 150; // 피부: Cb 낮음
    p.v[y * 80 + x] = skin ? 150 : hair ? 128 : 118; // 피부: Cr 높음
  }
  return { f, buf, inFace, inHair };
}
const prior = () => rasterizeMask('ellipse', { cx: 0.5, cy: 0.5, rx: 0.3, ry: 0.42, angle: 0 }, 160, 120, { feather: 10, expand: 0 });

test('SKIN 인물 모양 마스크: 피부는 남고 머리카락·배경은 빠진다, 원래 영역보다 넓어지지 않는다', () => {
  const { f, buf, inFace, inHair } = faceFrame();
  const m = prior(), r = refineSkinMask(m, buf, f, 100);
  let face = 0, nf = 0, other = 0, no = 0;
  for (let j = 0; j < m.h; j++) for (let i = 0; i < m.w; i++) {
    const k = j * m.w + i, X = m.x0 + i, Y = m.y0 + j;
    assert.ok(r.a[k] <= m.a[k] + 1e-6, '원래 영역보다 커짐');
    if (m.a[k] < 0.99) continue;
    if (inFace(X, Y) && ((X - 80) / 26) ** 2 + ((Y - 64) / 34) ** 2 < 0.6) { face += r.a[k]; nf++; }
    else if (!inFace(X, Y) && (inHair(X, Y) || true) && ((X - 80) / 26) ** 2 + ((Y - 64) / 34) ** 2 > 1.6) { other += r.a[k]; no++; }
  }
  assert.ok(face / nf > 0.85, `얼굴 안 평균 alpha ${(face / nf).toFixed(2)}`);
  assert.ok(other / no < 0.25, `얼굴 밖(영역 안) 평균 alpha ${(other / no).toFixed(2)}`);
  assert.equal(refineSkinMask(m, buf, f, 0), m, '0이면 그대로');
});

test('RELIGHT 채움광: 그늘진 곳을 밝은 곳보다 더 올린다, 0이면 예전과 같은 결과, 마스크 밖·검정은 그대로', () => {
  const { f, buf } = faceFrame();
  const m = prior();
  const color = { transfer: 'bt709', colorSpace: 'bt709' };
  const base = { ev: 1, feather: 10 };
  const flat = processFrame(buf, f, m, base, newExposureStats(), color);
  const flat0 = processFrame(buf, f, m, { ...base, relight: 0 }, newExposureStats(), color);
  assert.ok(flat.equals(flat0), 'relight 0이 결과를 바꿈');
  const fill = processFrame(buf, f, m, { ...base, relight: 100 }, newExposureStats(), color);
  const s = planesOf(buf, f), a = planesOf(flat, f), b = planesOf(fill, f);
  const at = (pl, x, y) => pl.y[y * 160 + x];
  // 그늘(왼쪽 x=65)과 밝은 쪽(x=95), 같은 높이 y=64
  const liftFlatDark = at(a, 65, 64) - at(s, 65, 64), liftFillDark = at(b, 65, 64) - at(s, 65, 64);
  const liftFillBright = at(b, 95, 64) - at(s, 95, 64), liftFlatBright = at(a, 95, 64) - at(s, 95, 64);
  assert.ok(liftFillDark >= liftFlatDark, `그늘 올림 ${liftFlatDark} → ${liftFillDark}`);
  assert.ok(liftFillDark / liftFillBright > (liftFlatDark / liftFlatBright) * 1.2, `그늘:밝은 곳 올림 비 ${(liftFlatDark / liftFlatBright).toFixed(2)} → ${(liftFillDark / liftFillBright).toFixed(2)}`);
  assert.ok(liftFillBright < liftFlatBright, `밝은 곳 올림 ${liftFlatBright} → ${liftFillBright}`);
  // 마스크 밖은 비트 동일
  for (const [x, y] of [[2, 2], [158, 118], [5, 60]]) assert.equal(at(b, x, y), at(s, x, y));
  // 검정은 검정
  const blk = Buffer.from(buf), pb = planesOf(blk, f);
  pb.y.fill(16);
  const o = planesOf(processFrame(blk, f, m, { ...base, relight: 100 }, newExposureStats(), color), f);
  assert.ok(o.y.every((v) => v === 16), '검정이 밝아짐');
});

// ---------------------------------------------------------------- 음성
// 말소리 + 낮은 잡음 + 말 사이에 '탁'(4ms 넓은 대역 펄스) 몇 개
function speechWithKnocks() {
  const { x: sp, syllables } = speechLike(6);
  const nz = steadyNoise(6, { level: 0.002, hum: 0 });
  const x = Float32Array.from(sp, (v, i) => v + nz[i]);
  const gaps = [];
  for (let k = 1; k < syllables.length; k++) if (syllables[k][0] - syllables[k - 1][1] > 0.6) gaps.push((syllables[k - 1][1] + syllables[k][0]) / 2);
  gaps.unshift(0.7); // 처음 쉼
  const knock = (t, amp) => { const i0 = Math.round(t * SR); for (let i = 0; i < Math.round(0.004 * SR); i++) x[i0 + i] += amp * Math.exp(-i / (0.0008 * SR)) * (((i * 7919) % 13) / 6.5 - 1); };
  for (const t of gaps) knock(t, 0.3);
  return { x, gaps, syllables };
}

test('GATE 말 사이 소리는 줄고 말소리는 그대로, 0이면 그대로, 무음은 무음', () => {
  const { x, gaps, syllables } = speechWithKnocks();
  const g = speechGate(x, SR, 100);
  for (const t of gaps) {
    const a = Math.round(t * SR) - 200, b = a + Math.round(0.006 * SR);
    assert.ok(rms(x, a, b) - rms(g.y, a, b) > 12, `${t.toFixed(2)}초 소리 감쇠 ${(rms(x, a, b) - rms(g.y, a, b)).toFixed(1)}dB`);
  }
  for (const [s0, s1] of syllables.slice(0, 6)) {
    const a = Math.round(s0 * SR), b = Math.round(s1 * SR);
    assert.ok(Math.abs(rms(x, a, b) - rms(g.y, a, b)) < 0.5, `음절 ${s0.toFixed(2)}초 ${(rms(x, a, b) - rms(g.y, a, b)).toFixed(2)}dB`);
  }
  assert.ok(g.y.every((v, i) => Math.abs(v) <= Math.abs(x[i]) + 1e-7), '증폭됨');
  const z = speechGate(new Float32Array(SR * 2), SR, 100);
  assert.ok(z.y.every((v) => v === 0));
  const base = { algorithm: 'nrs-spectral-attenuation-2', strength: 30, wet: 100 };
  const p0 = processAudio([x], SR, base).channels[0], p1 = processAudio([x], SR, { ...base, gate: 0, declick: 0 }).channels[0];
  assert.ok(p0.every((v, i) => v === p1[i]), 'gate·declick 0이 결과를 바꿈');
});

test('DECLICK 짧게 튀는 소리는 낮추고(메우지 않음), 말 시작의 긴 자음 같은 소리는 그대로', () => {
  const { x: sp, syllables } = speechLike(6);
  const x = Float32Array.from(sp);
  // 모음 한가운데 3ms 펄스(튀는 소리)
  const [s0, s1] = syllables.find(([a, b]) => b - a > 0.3);
  const tc = (s0 + s1) / 2, ic = Math.round(tc * SR);
  for (let i = 0; i < Math.round(0.003 * SR); i++) x[ic + i] += 0.25 * (((i * 31) % 7) / 3.5 - 1);
  // 다음 음절 시작에 25ms 마찰 소리(자음 '스' 흉내)
  const nx = syllables.find(([a]) => a > s1 + 0.2);
  const io = Math.round((nx[0] - 0.025) * SR);
  for (let i = 0; i < Math.round(0.025 * SR); i++) x[io + i] += 0.05 * (((i * 7919) % 17) / 8.5 - 1);
  const r = clickSuppress(x, SR, 100);
  assert.ok(r.stats.clicks >= 1, JSON.stringify(r.stats));
  const a = ic, b = ic + Math.round(0.003 * SR);
  assert.ok(rms(x, a, b) - rms(r.y, a, b) > 6, `튀는 소리 ${(rms(x, a, b) - rms(r.y, a, b)).toFixed(1)}dB`);
  const c = io, d = io + Math.round(0.025 * SR);
  assert.ok(Math.abs(rms(x, c, d) - rms(r.y, c, d)) < 0.5, `자음 ${(rms(x, c, d) - rms(r.y, c, d)).toFixed(2)}dB`);
  // 그 밖의 샘플은 1.5kHz 분리·합치기만 — 원래와 거의 같다
  let maxd = 0;
  for (let i = 0; i < Math.round(1 * SR); i++) maxd = Math.max(maxd, Math.abs(r.y[i] - x[i]));
  assert.ok(maxd < 1e-5, `손대지 않은 곳 차이 ${maxd}`);
  const z = clickSuppress(new Float32Array(SR), SR, 100);
  assert.ok(z.y.every((v) => v === 0));
});

test('ANCHOR 미리 배운 모델(D-069): 같은 기준이면 누가 처리해도 같은 마스크, 두 기준 사이는 가중 평균, 채움광 기준 고정', async () => {
  const { fitPersonModels, relightBase } = await import('../engine/exposure.mjs');
  const { f, buf } = faceFrame();
  const m = prior();
  const models = fitPersonModels(m, buf, f);
  assert.ok(models?.fg && models?.bg);
  const a1 = refineSkinMask(m, buf, f, 100, [{ w: 1, models }]), a2 = refineSkinMask(m, buf, f, 100, [{ w: 1, models: structuredClone(models) }]);
  assert.deepEqual(Array.from(a1.a), Array.from(a2.a), '같은 기준인데 결과가 다름(작업자마다 달라짐)');
  // 두 기준 가중: 같은 모델 둘을 반반 → 하나와 같음
  const half = refineSkinMask(m, buf, f, 100, [{ w: 0.5, models }, { w: 0.5, models }]);
  assert.ok(half.a.every((v, i) => Math.abs(v - a1.a[i]) < 1e-6));
  // 채움광 기준을 넘기면 그 값을 쓴다(프레임 중앙값 대신)
  const color = { transfer: 'bt709', colorSpace: 'bt709' };
  const { bref } = relightBase(buf, f, a1, 'bt709');
  const own = processFrame(buf, f, a1, { ev: 1, relight: 100 }, newExposureStats(), color);
  const same = processFrame(buf, f, a1, { ev: 1, relight: 100 }, newExposureStats(), { ...color, bref });
  assert.ok(own.equals(same), '같은 기준값인데 결과가 다름');
  const other = processFrame(buf, f, a1, { ev: 1, relight: 100 }, newExposureStats(), { ...color, bref: bref * 2 });
  assert.ok(!own.equals(other), '넘긴 기준값을 쓰지 않음');
});
