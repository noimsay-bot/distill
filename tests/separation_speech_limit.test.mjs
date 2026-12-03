// 분리 말하는 동안 한계(D-122): 말 구간은 min(분리 한계, speech_db)까지만, 쉼은 분리 한계까지 깎는다. 엔진 없이 — 엔진 출력 자리에
// "약한 자음(ㅅ·ㅎ 마찰음)까지 잡음으로 잘못 지운" 가짜 결과를 넣어, 그 잘못이 결과에서 얼마나 깎이는지 잰다.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applySeparation, audioProcessor, validateAudioParams } from '../engine/audio.mjs';
import { SR, speechLikeV2, steadyNoise } from '../engine/fixtures.mjs';

const speech = speechLikeV2(12, { seed: 31, pause: [0.9, 1.3] });
const nz = steadyNoise(12, { level: 0.02, hum: 0, seed: 4 });
const noisy = Float32Array.from(speech.x, (v, i) => v + nz[i]);
const at = (t) => Math.round(t * SR);
// 가짜 엔진 결과: 깨끗한 말소리, 그런데 마찰음은 지움(학습형 분리가 합성 ㅅ·ㅎ를 −29~−44dB 지운 D-073 관찰을 흉내)
const d = Float32Array.from(speech.x);
for (const [a, b] of speech.marks.fricatives) d.fill(0, at(a), at(b));
const pw = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return s / Math.max(1, b - a); };
const lossDb = (y, [a, b]) => 10 * Math.log10(pw(y, at(a), at(b)) / pw(noisy, at(a), at(b)));
const median = (v) => [...v].sort((p, q) => p - q)[Math.floor(v.length / 2)];
// 쉼: 낱말 끝 + 0.3초 ~ 다음 낱말 − 0.2초(말 구간 앞뒤 여유 밖)
const pauses = speech.marks.words.slice(0, -1).map((w, i) => [w[1] + 0.3, speech.marks.words[i + 1][0] - 0.2]).filter(([a, b]) => b - a > 0.2);

test('SEP-SPEECH 말하는 동안 한계: 잘못 지운 자음은 한계만큼만, 쉼은 분리 한계까지, 이득 ≤ 1', () => {
  assert.ok(speech.marks.fricatives.length >= 3 && pauses.length >= 3, '시험 자료 부족');
  const old = applySeparation(noisy, d, SR, { mode: 'mask', strength: 80 }); // 한계 40dB 하나
  const sp = applySeparation(noisy, d, SR, { mode: 'mask', strength: 80, speechDb: 15 });
  const fOld = median(speech.marks.fricatives.map((r) => lossDb(old.y, r)));
  const fNew = median(speech.marks.fricatives.map((r) => lossDb(sp.y, r)));
  assert.ok(fOld < -30, `예전 방식 마찰음 손실 ${fOld.toFixed(1)}dB`);
  assert.ok(fNew > -16.5 && fNew < -12, `말하는 동안 한계 15dB인데 마찰음 손실 ${fNew.toFixed(1)}dB`);
  const pOld = median(pauses.map((r) => lossDb(old.y, r))), pNew = median(pauses.map((r) => lossDb(sp.y, r)));
  assert.ok(pNew < -38.5, `쉼 잡음이 덜 줄음 ${pNew.toFixed(1)}dB`);
  assert.ok(Math.abs(pNew - pOld) < 1.5, `쉼 감쇠가 달라짐 ${pOld.toFixed(1)} → ${pNew.toFixed(1)}dB`);
  assert.ok(sp.stats.max_gain <= 1);
  assert.equal(sp.stats.speech_limit_db, 15);
  assert.ok(sp.stats.speech_sec > 2 && sp.stats.pause_sec > 1, JSON.stringify(sp.stats));
  // 원본보다 커지는 표본 구간 없음(마스크는 줄이기만): 50ms마다 에너지 비교
  for (let i = 0; i + 2400 <= noisy.length; i += 2400) assert.ok(pw(sp.y, i, i + 2400) <= pw(noisy, i, i + 2400) * 1.02 + 1e-12, `${i / SR}초 커짐`);
});

test('SEP-SPEECH 말 구간이라도 잡음 높이 칸은 분리 한계까지(실제 인터뷰는 대부분이 말 구간)', () => {
  // 전체를 말 구간으로 둔 잡음만 + 엔진이 다 지움 → 칸 대부분이 잡음 바닥 높이라 거의 다 att(40dB)까지. 예전(시간만 나눔)은 −15dB에 그쳤다
  const keep = { frames: 1200, hopS: 480, keep: new Uint8Array(1200).fill(1) };
  for (const noise of [nz, Float32Array.from({ length: 12 * SR }, (_, i) => 0.02 * Math.sin(i * 12.9898) * Math.cos(i * 0.0071))]) {
    const r = applySeparation(noise, new Float32Array(noise.length), SR, { mode: 'mask', strength: 80, speechDb: 15, keep });
    const loss = 10 * Math.log10(pw(r.y, 0, noise.length) / pw(noise, 0, noise.length));
    assert.ok(loss < -30, `말 구간 잡음 감쇠 ${loss.toFixed(1)}dB`);
    assert.ok(r.stats.speech_cells_protected_pct < 5, `보호 칸 ${r.stats.speech_cells_protected_pct}%`);
  }
  // 디지털 무음(0) 뒤 잡음: 바닥이 0에 갇히지 않음
  const z = new Float32Array(nz.length); z.set(nz.subarray(4 * SR), 4 * SR);
  const rz = applySeparation(z, new Float32Array(z.length), SR, { mode: 'mask', strength: 80, speechDb: 15, keep });
  const lz = 10 * Math.log10(pw(rz.y, 6 * SR, 12 * SR) / pw(z, 6 * SR, 12 * SR));
  assert.ok(lz < -30, `무음 뒤 잡음 감쇠 ${lz.toFixed(1)}dB`);
});

test('SEP-SPEECH 값 없음·분리 한계 이상·direct 방식 → 예전 결과와 표본 동일, 범위 밖 거부, 보고서 기록', () => {
  const old = applySeparation(noisy, d, SR, { mode: 'mask', strength: 80 });
  for (const speechDb of [null, 40, 50]) {
    const r = applySeparation(noisy, d, SR, { mode: 'mask', strength: 80, speechDb });
    assert.ok(r.y.every((v, i) => v === old.y[i]), `speechDb ${speechDb}`);
    assert.equal(r.stats.speech_limit_db, undefined);
  }
  const dOld = applySeparation(noisy, d, SR, { mode: 'direct', strength: 80 });
  const dNew = applySeparation(noisy, d, SR, { mode: 'direct', strength: 80, speechDb: 10 });
  assert.ok(dNew.y.every((v, i) => v === dOld.y[i]));
  assert.throws(() => validateAudioParams({ separation: { engine: 'dfn3', strength: 80, speech_db: 60 } }), (e) => e.code === 'BAD_PARAM');
  assert.throws(() => validateAudioParams({ separation: { engine: 'dfn3', strength: 80, speech_db: -1 } }), (e) => e.code === 'BAD_PARAM');
  const p = audioProcessor(SR, { algorithm: 'nrs-spectral-attenuation-2', strength: 0, separation: { engine: 'dfn3', strength: 80, mode: 'mask', speech_db: 15 } }, { separations: [{ d, info: {} }] });
  p.channel(0, noisy);
  const f = p.finish();
  assert.equal(f.stats.separation.speech_limit_db, 15);
  assert.match(f.pipeline.join(' '), /말하는 동안 15dB/);
});
