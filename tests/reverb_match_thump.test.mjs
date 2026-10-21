// 울림 줄이기(D-066), 마이크 쿵 줄이기(D-067), 음성 톤 맞추기(D-068)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { dereverb, estimateRt60, processAudio, thumpSuppress } from '../engine/audio.mjs';
import { matchCurve, prepareMatch, speechLtas } from '../engine/audio_match.mjs';
import { SR, speechLike } from '../engine/fixtures.mjs';
import { requireTool, run } from '../engine/tools.mjs';

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-rmt-')); });
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const rms = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return 10 * Math.log10(s / Math.max(1, b - a) + 1e-30); };
const prng = (seed) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

// 지수로 줄어드는 잡음 임펄스 응답(RT60) — 방 울림 흉내. 직접음 1 + 꼬리
function reverberate(x, rt60) {
  const L = Math.round(rt60 * 1.2 * SR), h = new Float32Array(L), rnd = prng(5), k = (3 * Math.LN10) / rt60;
  h[0] = 1;
  for (let i = Math.round(0.005 * SR); i < L; i++) h[i] = 0.35 * (rnd() * 2 - 1) * Math.exp(-k * (i / SR));
  const y = new Float32Array(x.length);
  // 간단한 직접 합성곱(짧은 신호) — 꼬리는 32표본마다 묶어 빠르게
  for (let i = 0; i < x.length; i++) { if (!x[i]) continue; const v = x[i]; y[i] += v; for (let j = Math.round(0.005 * SR); j < L && i + j < x.length; j += 8) y[i + j] += 8 * v * h[j]; }
  return y;
}

test('DEREVERB 녹음에서 RT60을 재고, 말 끝 울림 꼬리를 줄이며 말소리는 크게 줄이지 않는다', () => {
  const { x: dry, syllables } = speechLike(6);
  const wet = reverberate(dry, 0.7);
  const est = estimateRt60(wet, SR);
  assert.ok(est.rt60 >= 0.35 && est.rt60 <= 1.1, `RT60 ${est.rt60}`);
  const r = dereverb(wet, SR, 100);
  // 음절 끝 뒤 60~200ms(울림 꼬리)와 음절 안
  let tail0 = 0, tail1 = 0, syl0 = 0, syl1 = 0, n = 0;
  for (let k = 0; k < syllables.length - 1; k++) {
    const [a, b] = syllables[k], next = syllables[k + 1][0];
    if (next - b < 0.18) continue;
    const t0 = Math.round((b + 0.05) * SR), t1 = Math.round((b + 0.15) * SR);
    tail0 += rms(wet, t0, t1); tail1 += rms(r.y, t0, t1);
    syl0 += rms(wet, Math.round(a * SR), Math.round(b * SR)); syl1 += rms(r.y, Math.round(a * SR), Math.round(b * SR));
    n++;
  }
  assert.ok(n >= 3, `쉼 ${n}개`);
  assert.ok((tail0 - tail1) / n > 4, `울림 꼬리 감소 ${((tail0 - tail1) / n).toFixed(1)}dB`);
  assert.ok((syl0 - syl1) / n < 3, `말소리 감소 ${((syl0 - syl1) / n).toFixed(1)}dB`);
  assert.equal(r.stats.rt60_estimated, true);
  assert.ok(rms(r.y, 0, r.y.length) <= rms(wet, 0, wet.length) + 0.01, '전체 에너지 증가');
  assert.equal(dereverb(wet, SR, 0).y, wet);
});

test('THUMP 낮고 큰 쿵은 줄이고 말소리는 그대로, 0이면 그대로', () => {
  const { x: sp, syllables } = speechLike(6);
  const x = Float32Array.from(sp);
  // 말 없는 곳과 말하는 중에 쿵(60Hz·90Hz 감쇠, 80ms, 큼)
  const hits = [0.8, (syllables[3][0] + syllables[3][1]) / 2];
  for (const t of hits) { const i0 = Math.round(t * SR); for (let i = 0; i < Math.round(0.08 * SR); i++) { const e = Math.exp(-i / (0.02 * SR)); x[i0 + i] += 0.6 * e * (Math.sin((2 * Math.PI * 60 * i) / SR) + 0.5 * Math.sin((2 * Math.PI * 90 * i) / SR)); } }
  const r = thumpSuppress(x, SR, 100);
  assert.ok(r.stats.thumps >= 2, JSON.stringify(r.stats));
  for (const t of hits) { const a = Math.round(t * SR), b = a + Math.round(0.04 * SR); assert.ok(rms(x, a, b) - rms(r.y, a, b) > 8, `${t}초 쿵 ${(rms(x, a, b) - rms(r.y, a, b)).toFixed(1)}dB`); }
  // 쿵과 겹치지 않은 음절은 그대로
  for (const [a, b] of syllables.slice(5, 9)) { const i = Math.round(a * SR), j = Math.round(b * SR); assert.ok(Math.abs(rms(x, i, j) - rms(r.y, i, j)) < 0.3, `음절 ${a.toFixed(2)}`); }
  assert.equal(thumpSuppress(x, SR, 0).y, x);
  const p0 = processAudio([x], SR, { algorithm: 'nrs-spectral-attenuation-2', strength: 20 }).channels[0];
  const p1 = processAudio([x], SR, { algorithm: 'nrs-spectral-attenuation-2', strength: 20, thump: 0, dereverb: 0 }).channels[0];
  assert.ok(p0.every((v, i) => v === p1[i]), 'thump·dereverb 0이 결과를 바꿈');
});

// 실제 말처럼 넓은 대역: 합성 말소리(배음 12개 — 2.4kHz 위가 비어 있음)에 음절 안에서만 숨·자음 같은 잡음을 섞는다
function voiced(sec, seed) {
  const { x, syllables } = speechLike(sec, { seed });
  const rnd = prng(seed + 1);
  for (const [a, b] of syllables) for (let i = Math.round(a * SR); i < Math.round(b * SR) && i < x.length; i++) x[i] += 0.03 * Math.sin((Math.PI * (i - a * SR)) / ((b - a) * SR)) * (rnd() * 2 - 1);
  return x;
}
// 고역을 깎고 작게 녹음된 "다시 읽은 문장" 흉내: 1차 저역통과(1.5kHz) 섞음 + 0.5배(고역 약 −13dB — EQ 한도 ±12dB 근처)
function dull(x) {
  const y = new Float32Array(x.length), a = Math.exp((-2 * Math.PI * 1500) / SR);
  let s = 0;
  for (let i = 0; i < x.length; i++) { s = (1 - a) * x[i] + a * s; y[i] = 0.5 * (0.45 * x[i] + 0.55 * s); }
  return y;
}
async function wav(file, x) {
  const raw = `${file}.f32`;
  fs.writeFileSync(raw, Buffer.from(x.buffer));
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', raw, '-c:a', 'pcm_f32le', file]);
  fs.rmSync(raw);
  assert.equal(r.code, 0, r.stderr);
  return file;
}

test('MATCH 다시 읽은 문장의 음색·크기를 기준에 맞춘다 — 맞춘 뒤 스펙트럼 차이·음량 차이가 작다', async () => {
  const ref = voiced(8, 7), clean = voiced(6, 21), tgt = dull(clean);
  const R = speechLtas(ref, SR), T0 = speechLtas(tgt, SR);
  const before = Array.from(R.db, (v, k) => v - T0.db[k]);
  const refFile = await wav(path.join(dir, 'ref.wav'), ref), tgtFile = await wav(path.join(dir, 'tgt.wav'), tgt);
  const params = { algorithm: 'nrs-spectral-attenuation-2', strength: 0, match: { ref_path: refFile, ref_channel: 0, amount: 100, level: true } };
  const matchRefs = await prepareMatch(params, tgtFile, { channels: 1 });
  assert.ok(matchRefs[0] && Number.isFinite(matchRefs[0].level_db), JSON.stringify(matchRefs[0]?.level_db));
  const out = processAudio([tgt], SR, params, { matchRefs });
  assert.ok(out.pipeline.some((s) => /match=100/.test(s)), out.pipeline.join(' | '));
  const T1 = speechLtas(out.channels[0], SR);
  // 200Hz~6kHz 점에서 기준과의 차이(평균 절댓값)
  const band = (arr) => { let s = 0, n = 0; arr.forEach((v, k) => { const hz = 40 * Math.pow(500, k / 119); if (hz >= 200 && hz <= 6000) { s += Math.abs(v); n++; } }); return s / n; };
  const after = Array.from(R.db, (v, k) => v - T1.db[k]);
  assert.ok(band(before) > 4, `맞추기 전 차이 ${band(before).toFixed(1)}dB`);
  // 다른 문장이라 원래부터 있는 차이(같은 녹음 조건의 두 문장) 근처까지 줄어야 한다
  const C = speechLtas(clean, SR), inherent = band(Array.from(R.db, (v, k) => v - C.db[k]));
  assert.ok(band(after) < inherent + 1.5, `맞춘 뒤 차이 ${band(before).toFixed(1)} → ${band(after).toFixed(1)}dB (같은 조건 두 문장 차이 ${inherent.toFixed(1)}dB)`);
  assert.ok(Math.abs(R.speech_power_db - T1.speech_power_db) < 1.5, `음량 차이 ${(R.speech_power_db - T1.speech_power_db).toFixed(2)}dB`);
  // 강도 0이나 준비 없이 켜면
  assert.throws(() => processAudio([tgt], SR, params), (e) => e.code === 'MATCH_NOT_PREPARED');
  const c0 = matchCurve(R, T0, 0);
  assert.ok(c0.curve.every((v) => v === 0) && c0.level_db === 0);
  await assert.rejects(prepareMatch({ ...params, match: { ...params.match, ref_path: path.join(dir, 'none.wav') } }, tgtFile, { channels: 1 }), (e) => e.code === 'MATCH_REF_MISSING');
});

test('NEAR_SILENT 자동 복구(음성): 가장 큰 소리도 −70dBFS 아래인 채널은 제안하지 않는다(D-072)', async () => {
  const { autoAudio } = await import('../engine/auto.mjs');
  const rnd = prng(9);
  const quiet = Float32Array.from({ length: SR * 4 }, () => 0.00018 * (rnd() * 2 - 1)); // 약 −80dBFS(무음 판정 −90보다 크고 거의 무음 −70보다 작음)
  const file = await wav(path.join(dir, 'quiet.wav'), quiet);
  const src = { path: file, metadata: { has_audio: true, duration: 4 } };
  await assert.rejects(autoAudio(src), (e) => e.code === 'NEAR_SILENT');
  // 말소리가 있는 채널은 그대로 제안
  const rn = prng(4), loudX = voiced(4, 3).map((v) => v + 0.002 * (rn() * 2 - 1)); // 실제 녹음처럼 낮은 잡음 바닥
  const loud = await wav(path.join(dir, 'loud.wav'), loudX);
  const s = await autoAudio({ path: loud, metadata: { has_audio: true, duration: 4 } });
  assert.ok(s.params.strength > 0);
});
