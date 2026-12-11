// 소리 나누기(D-145): 음성·지속 잡음·울림·나머지 네 몫의 크기만 고른다. 엔진(DeepFilterNet3) 없이 — 엔진 출력 자리에 정답 말소리나
// 일부러 틀린 결과(아무것도 말소리로 보지 않음)를 넣어, 나누기와 말소리 보호가 어떻게 동작하는지 잰다. 합성 신호(실제 말소리 아님).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyStems, audioProcessor, separationChannels, stemsActive, needsFullContext, validateAudioParams } from '../engine/audio.mjs';
import { SR, speechLikeV2, steadyNoise } from '../engine/fixtures.mjs';

const speech = speechLikeV2(10, { seed: 41, pause: [0.5, 0.9] });
const nz = steadyNoise(10, { level: 0.01, hum: 0.01, seed: 5 });
const noisy = Float32Array.from(speech.x, (v, i) => v + nz[i]);
const at = (t) => Math.round(t * SR);
const pw = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return s / Math.max(1, b - a); };
const db = (v) => 10 * Math.log10(v + 1e-30);
const median = (v) => [...v].sort((p, q) => p - q)[Math.floor(v.length / 2)];
const words = speech.marks.words;
// 쉼: 낱말 끝 + 0.35초 ~ 다음 낱말 − 0.2초(말 구간 앞뒤 여유 밖)
const pauses = words.slice(0, -1).map((w, i) => [w[1] + 0.35, words[i + 1][0] - 0.2]).filter(([a, b]) => b - a > 0.1);
const voiced = speech.marks.voiced;
const lossDb = (y, x, [a, b]) => db(pw(y, at(a), at(b))) - db(pw(x, at(a), at(b)));

test('STEMS-1 켜짐 판단: 모두 100(또는 없음)이면 꺼짐, 처리 채널·전체 문맥에 들어감', () => {
  assert.equal(stemsActive({}), false);
  assert.equal(stemsActive({ stems: { voice: 100, noise: 100, reverb: 100, other: 100 } }), false);
  assert.equal(stemsActive({ stems: { noise: 0 } }), true);
  const params = { channels: [1], channel_params: [null, { stems: { noise: 10 } }] };
  assert.deepEqual(separationChannels(params, 2), [1]); // 엔진을 돌릴 채널
  assert.equal(needsFullContext(params), true);
  assert.deepEqual(separationChannels({ channels: [0], channel_params: [{ stems: { noise: 10 } }] , wet: 0 }, 1), []); // 원음 혼합 0% = 처리 안 함
});

test('STEMS-2 모두 100이면 원본과 같고, 무음은 무음, 이득은 1을 넘지 않음', () => {
  const r = applyStems(noisy, speech.x, SR, {});
  let maxErr = 0;
  for (let i = 0; i < noisy.length; i++) maxErr = Math.max(maxErr, Math.abs(r.y[i] - noisy[i]));
  assert.ok(maxErr < 1e-5, `모두 100인데 원본과 다름 ${maxErr}`);
  const z = new Float32Array(SR * 2);
  const s = applyStems(z, z, SR, { voice: 0, noise: 0, reverb: 0, other: 0 });
  assert.ok(s.y.every((v) => v === 0), '무음에서 소리가 생김');
  const k = applyStems(noisy, speech.x, SR, { voice: 100, noise: 0, reverb: 0, other: 0 });
  assert.ok(k.stats.max_gain <= 1);
  // 50ms마다 원본보다 커지지 않음(깎기만)
  for (let i = 0; i + 2400 <= noisy.length; i += 2400) assert.ok(pw(k.y, i, i + 2400) <= pw(noisy, i, i + 2400) * 1.02 + 1e-12, `${i / SR}초 커짐`);
});

test('STEMS-3 지속 잡음 0: 쉼의 잡음은 크게 줄고 말소리는 그대로', () => {
  assert.ok(pauses.length >= 3, '시험 자료 부족');
  const r = applyStems(noisy, speech.x, SR, { noise: 0 });
  const p = median(pauses.map((q) => lossDb(r.y, noisy, q)));
  const v = median(voiced.map((q) => lossDb(r.y, noisy, q)));
  assert.ok(p < -12, `쉼 잡음 ${p.toFixed(1)}dB`);
  assert.ok(v > -1, `말소리 ${v.toFixed(1)}dB`);
  assert.ok(r.stats.share_pct.noise > 1 && r.stats.share_pct.voice > 50, JSON.stringify(r.stats.share_pct));
  // 다른 몫만 0이면 지속 잡음은 거의 그대로(지속 잡음은 '나머지'가 아님)
  const o = applyStems(noisy, speech.x, SR, { other: 0 });
  assert.ok(median(pauses.map((q) => lossDb(o.y, noisy, q))) > p + 6, '나머지 0이 지속 잡음까지 지움');
});

test('STEMS-4 말소리 보호: 엔진이 말을 전혀 못 잡아도 또렷한 말소리 칸은 지우지 않음', () => {
  const miss = new Float32Array(noisy.length); // 엔진이 모두 잡음으로 봄
  const r = applyStems(noisy, miss, SR, { voice: 100, noise: 0, reverb: 0, other: 0 });
  const v = median(voiced.map((q) => lossDb(r.y, noisy, q)));
  const p = median(pauses.map((q) => lossDb(r.y, noisy, q)));
  assert.ok(v > -4, `보호했는데 말소리 ${v.toFixed(1)}dB`);
  assert.ok(p < -12, `쉼 ${p.toFixed(1)}dB`);
  assert.ok(r.stats.protected_pct > 5, `보호 칸 ${r.stats.protected_pct}%`);
});

test('STEMS-5 울림 0: 말끝 뒤 울림 꼬리가 줄고 말소리 몸통은 거의 그대로', () => {
  // 지수로 줄어드는 잡음 임펄스 응답(RT60 0.6초) — 합성 방 울림. 엔진 출력 자리 = 울림 없는 말소리
  const rt = 0.6, L = Math.round(0.8 * SR), ir = new Float32Array(L);
  let s = 7;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  for (let i = 1; i < L; i++) ir[i] = 0.12 * rnd() * Math.exp((-3 * Math.LN10 * i) / (rt * SR));
  ir[0] = 1;
  const wetx = new Float32Array(speech.x.length);
  const nzLow = steadyNoise(10, { level: 0.001, hum: 0, seed: 9 });
  // 짧게 끊어 합성(블록 길쌈) — 시험 시간이 길어지지 않게 64표본마다 임펄스 응답의 64번째 값만 쓰는 근사
  for (let i = 0; i < speech.x.length; i++) {
    const v = speech.x[i];
    if (v === 0) continue;
    for (let k = 0; k < L && i + k < wetx.length; k += 64) wetx[i + k] += v * ir[k] * (k ? 8 : 1);
  }
  for (let i = 0; i < wetx.length; i++) wetx[i] += nzLow[i];
  const r = applyStems(wetx, speech.x, SR, { reverb: 0 }, { rt60: rt });
  const tails = words.map((w) => [w[1] + 0.08, w[1] + 0.3]);
  const t = median(tails.map((q) => lossDb(r.y, wetx, q)));
  const v = median(voiced.map((q) => lossDb(r.y, wetx, q)));
  assert.ok(t < -4, `울림 꼬리 ${t.toFixed(1)}dB`);
  assert.ok(v > -2, `말소리 ${v.toFixed(1)}dB`);
  assert.ok(r.stats.share_pct.reverb > 1, JSON.stringify(r.stats.share_pct));
});

test('STEMS-6 값 검사: 범위·모르는 키·분리와 함께 켜기 거부, 채널별 값으로 받음', () => {
  assert.throws(() => validateAudioParams({ stems: { noise: 120 } }), /stems.noise/);
  assert.throws(() => validateAudioParams({ stems: { wind: 10 } }), /모르는 값/);
  assert.throws(() => validateAudioParams({ stems: [] }), /형식/);
  assert.throws(() => validateAudioParams({ stems: { noise: 0 }, separation: { engine: 'dfn3', strength: 80 } }), /함께 켤 수 없습니다/);
  validateAudioParams({ channel_params: [{ stems: { voice: 100, noise: 10, reverb: 30, other: 30 } }] });
});

test('STEMS-7 처리기: 엔진 결과가 없으면 거부(대신 처리 안 함), 있으면 결과·보고서', () => {
  const params = { algorithm: 'nrs-spectral-attenuation-2', strength: 0, channels: [0], channel_params: [{ stems: { voice: 100, noise: 0, reverb: 30, other: 30 } }] };
  assert.throws(() => audioProcessor(SR, params).channel(0, noisy), (e) => e.code === 'SEPARATION_NOT_PREPARED');
  const proc = audioProcessor(SR, params, { separations: [{ d: speech.x, info: { engine: 'dfn3', fake: true } }] });
  const y = proc.channel(0, noisy);
  const fin = proc.finish();
  assert.equal(y.length, noisy.length);
  const st = JSON.stringify(fin);
  assert.ok(/stems=음성 100·지속 잡음 0·울림 30·나머지 30%/.test(fin.pipeline.join(' ')), fin.pipeline.join(' '));
  assert.ok(st.includes('"share_pct"'), st.slice(0, 300));
  // 분리와 함께(채널 값과 공통 값이 합쳐져) 켜면 거부
  const both = { ...params, separation: { engine: 'dfn3', strength: 80 } };
  assert.throws(() => audioProcessor(SR, both, { separations: [{ d: speech.x, info: {} }] }).channel(0, noisy), /함께 켤 수 없습니다/);
});
