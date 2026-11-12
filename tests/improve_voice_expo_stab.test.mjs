// 2026-10-21 실제 P2 시험 뒤 개선: 톤성 잡음 억제(D-060), 인물 노출 자동 제안(D-061), 흔들림 세로 강화(D-062)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { processAudio, tonalSuppress } from '../engine/audio.mjs';
import { SR, speechLike, steadyNoise } from '../engine/fixtures.mjs';
import { planStabilization, suggestStab } from '../engine/stabilize.mjs';

// 한 주파수의 크기(괴르첼) — dB
function toneDb(x, hz, a = 0, b = x.length) {
  const w = (2 * Math.PI * hz) / SR;
  let re = 0, im = 0;
  for (let i = a; i < b; i++) { re += x[i] * Math.cos(w * i); im -= x[i] * Math.sin(w * i); }
  return 20 * Math.log10(Math.hypot(re, im) / (b - a) + 1e-20);
}
const rmsDb = (x, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return 10 * Math.log10(s / (b - a) + 1e-30); };

// 6초: 처음 1.5초 잡음만, 뒤에 말소리. 잡음 = 지속 잡음 + 장비 소음 톤(445Hz·779Hz·6920Hz, 실제 P2 0152N8에서 본 주파수)
function noisyWithTones() {
  const { x: sp } = speechLike(6);
  const nz = steadyNoise(6, { level: 0.004, hum: 0 });
  const x = new Float32Array(sp.length);
  for (let i = 0; i < x.length; i++) x[i] = sp[i] + nz[i] + 0.01 * Math.sin((2 * Math.PI * 445 * i) / SR) + 0.004 * Math.sin((2 * Math.PI * 779 * i) / SR) + 0.002 * Math.sin((2 * Math.PI * 6920 * i) / SR);
  return x;
}
const base = { algorithm: 'nrs-spectral-attenuation-2', strength: 42, wet: 100, speech_protect: 50, noise_profile: { start_sec: 0.2, end_sec: 1.4 } };

test('TONAL 장비 소음 톤을 찾아 깎는다 — 없을 때보다 톤이 15dB 넘게 더 줄고, 톤 밖 잡음·말소리는 거의 그대로', () => {
  const x = noisyWithTones();
  const off = processAudio([x], SR, base).channels[0];
  const r = processAudio([x], SR, { ...base, tonal_suppress: 100 });
  const on = r.channels[0];
  const peaks = r.stats.tonal.peaks.map((p) => p.hz);
  for (const hz of [445, 779, 6920]) {
    assert.ok(peaks.some((p) => Math.abs(p - hz) < 8), `${hz}Hz 봉우리를 찾지 못함: ${peaks}`);
    const d = toneDb(off, hz) - toneDb(on, hz);
    assert.ok(d > 15, `${hz}Hz 추가 감쇠 ${d.toFixed(1)}dB`);
  }
  // 말소리 구간 전체 에너지는 1.5dB 안에서만 달라진다(톤만 뺐으므로)
  const a = Math.round(1.6 * SR);
  assert.ok(Math.abs(rmsDb(off, a) - rmsDb(on, a)) < 1.5, `말소리 구간 ${rmsDb(off, a).toFixed(2)} → ${rmsDb(on, a).toFixed(2)}`);
  assert.ok(r.pipeline.some((s) => /tonal=100 \(4[45]\dHz/.test(s)), r.pipeline.join(' | '));
});

test('TONAL 안전: 0이면 예전과 샘플 동일, 봉우리 없는 잡음이면 손대지 않음, v1은 무시, 무음은 무음, 증폭 없음', () => {
  const x = noisyWithTones();
  const a = processAudio([x], SR, base).channels[0], b = processAudio([x], SR, { ...base, tonal_suppress: 0 }).channels[0];
  assert.ok(a.every((v, i) => v === b[i]), 'tonal_suppress 0이 출력을 바꿈');
  const v1 = { ...base, algorithm: 'nrs-spectral-attenuation-1' };
  const c = processAudio([x], SR, v1).channels[0], d = processAudio([x], SR, { ...v1, tonal_suppress: 100 }).channels[0];
  assert.ok(c.every((v, i) => v === d[i]), 'v1에서 tonal이 동작함(재현성)');
  // 봉우리 없는 넓은 대역 잡음 → 그대로 돌려준다
  const white = steadyNoise(3, { level: 0.01, hum: 0, seed: 3 });
  const t = tonalSuppress(white, SR, [0, SR], 1);
  assert.equal(t.peaks.length, 0, JSON.stringify(t.peaks));
  assert.equal(t.y, white);
  // 무음 → 무음
  const z = tonalSuppress(new Float32Array(SR * 2), SR, [0, SR], 1);
  assert.ok(z.y.every((v) => v === 0));
  // 톤 하나: 결과 에너지 ≤ 입력(이득 ≤ 1), 톤은 깎임
  const tone = Float32Array.from({ length: SR * 2 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 1000 * i) / SR) + 0.001 * Math.sin(i * 1.7));
  const tt = tonalSuppress(tone, SR, [0, SR], 1);
  assert.ok(rmsDb(tt.y) <= rmsDb(tone) + 1e-6);
  assert.ok(toneDb(tone, 1000) - toneDb(tt.y, 1000) > 20, `1kHz ${(toneDb(tone, 1000) - toneDb(tt.y, 1000)).toFixed(1)}dB`);
});

// 걸음 흔들림: 세로 2Hz 출렁임(±14px) + 가로 약한 흔들림 + 느린 패닝, 필드 단위 아님
function walkAnalysis(seconds = 8) {
  const rate = 30000 / 1001, n = Math.round(seconds * rate);
  const motion = [];
  let px = 0, py = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const x = 3 * t * 10 + 4 * Math.sin(2 * Math.PI * 1.1 * t), y = 14 * Math.sin(2 * Math.PI * 2 * t) + 5 * Math.sin(2 * Math.PI * 0.7 * t);
    motion.push([i ? x - px : 0, i ? y - py : 0, 0, 0, i === 0 ? 1 : 0]);
    px = x; py = y;
  }
  return { version: 2, units: 'frame', interlaced: false, width: 1440, height: 1080, fps_num: 30000, fps_den: 1001, motion };
}
function residual(a, corr) {
  let x = 0, y = 0;
  const P = a.motion.map((m, i) => { x += i ? m[0] : 0; y += i ? m[1] : 0; return [x - corr[i][0], y - corr[i][1]]; });
  const half = 8;
  let sx = 0, sy = 0, k = 0;
  for (let i = half; i < P.length - half; i++) { let mx = 0, my = 0; for (let j = i - half; j <= i + half; j++) { mx += P[j][0]; my += P[j][1]; } mx /= 2 * half + 1; my /= 2 * half + 1; sx += (P[i][0] - mx) ** 2; sy += (P[i][1] - my) ** 2; k++; }
  return { x: Math.sqrt(sx / k), y: Math.sqrt(sy / k) };
}

test('VSTAB 세로 강화: 0이면 예전과 같은 보정, 크롭이 빠듯하면 세로 떨림이 더 많이 줄고 가로는 크게 나빠지지 않는다', () => {
  const a = walkAnalysis();
  const p0 = planStabilization(a, { smoothing: 1.5, max_crop: 3 });
  const p00 = planStabilization(a, { smoothing: 1.5, max_crop: 3, vertical: 0 });
  assert.deepEqual(p00.corr, p0.corr, 'vertical 0이 예전 결과를 바꿈');
  const p80 = planStabilization(a, { smoothing: 1.5, max_crop: 3, vertical: 80 });
  const r0 = residual(a, p0.corr), r80 = residual(a, p80.corr);
  assert.ok(r80.y < r0.y * 0.85, `세로 떨림 ${r0.y.toFixed(2)} → ${r80.y.toFixed(2)}`);
  assert.ok(r80.x < r0.x + 1, `가로 떨림 ${r0.x.toFixed(2)} → ${r80.x.toFixed(2)}`);
  assert.ok(p80.zoom <= 1 / (1 - 0.03) + 1e-9, '크롭 한도를 넘음');
});

test('VSTAB 자동 제안: 위아래가 더 흔들리면 vertical 80, 크롭은 10%까지, 넘치면 표시', () => {
  const s = suggestStab(walkAnalysis());
  assert.equal(s.params.vertical, s.measured.walking ? 100 : 80); // D-094: 걷기로 판정되면 100
  assert.equal(s.measured.vertical_dominant, true);
  assert.ok(s.params.max_crop >= 3 && s.params.max_crop <= s.measured.crop_cap_pct);
  // 가로만 흔들리면 40
  const h = walkAnalysis();
  h.motion = h.motion.map(([dx, dy, r, l, c]) => [dy, dx / 10, r, l, c]);
  assert.equal(suggestStab(h).params.vertical, 40);
  // 아주 큰 세로 움직임 → 10%에서 멈추고 표시
  const big = walkAnalysis();
  big.motion = big.motion.map(([dx, dy, r, l, c]) => [dx, dy * 6, r, l, c]);
  const sb = suggestStab(big);
  assert.equal(sb.params.max_crop, sb.measured.crop_cap_pct); // 걷기 15%, 아니면 10%(D-094)
  assert.equal(sb.measured.crop_capped, true);
});

test('EXPO 자동 노출(v3, D-076): 피부 밝은 면 기준·최대 +1.5, 영역은 폭의 30% 넓히고 20%로 부드럽게, 인물 모양·명암 보존·하이라이트 보호', async () => {
  const { cleanupContext, makeContext } = await import('../engine/checks.mjs');
  const { inspect } = await import('../engine/media_io.mjs');
  const { addSource, createProject } = await import('../engine/project_store.mjs');
  const { autoExposure } = await import('../engine/auto.mjs');
  const ctx = await makeContext();
  try {
    const p = createProject('ex');
    await addSource(p, ctx.files.video422);
    const info = await inspect(ctx.files.video422);
    const mask = { id: 'face1', type: 'ellipse', keyframes: [{ frame: 5, cx: 0.5, cy: 0.45, rx: 0.1, ry: 0.2, angle: 0 }] };
    const s = await autoExposure(p, info, 5, { mask });
    const maskW = 0.2 * info.video[0].width;
    assert.ok(Math.abs(s.params.feather - maskW * 0.2) <= 2, `feather ${s.params.feather} (마스크 폭 ${maskW})`);
    assert.ok(Math.abs(s.params.expand - maskW * 0.3) <= 2, `expand ${s.params.expand}`);
    assert.equal(s.params.algorithm, 'nrs-masked-exposure-4'); // D-095: 자동 제안은 클립 고정
    assert.equal(s.params.skin_mask, 100);
    assert.equal(s.params.shading, 50);
    assert.ok(s.params.ev >= -0.5 && s.params.ev <= 1.5);
    assert.ok(s.params.ev > 0 ? s.params.relight >= 30 && s.params.relight <= 90 : s.params.relight === 0);
    assert.ok(Number.isFinite(s.measured.skin_lit_pct) && Number.isFinite(s.measured.skin_shade_pct));
  } finally { cleanupContext(ctx); }
});
