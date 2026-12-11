// 소리 나누기(D-145·D-146): 음성·웅웅거림(톤)·지속 잡음·울림·저음 잡음·튀는 소리·나머지 일곱 몫, 값 −100~+100(0 그대로, −100 지움, +100 두 배).
// 엔진(DeepFilterNet3) 없이 — 엔진 출력 자리에 정답 말소리나 일부러 틀린 결과(아무것도 말소리로 보지 않음)를 넣어, 나누기와 말소리 보호가
// 어떻게 동작하는지 잰다. 합성 신호(실제 말소리 아님).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyStems, audioProcessor, separationChannels, soundLevels, stemsActive, needsFullContext, validateAudioParams } from '../engine/audio.mjs';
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
const ALL_OFF = { tonal: -100, noise: -100, reverb: -100, low: -100, transient: -100, other: -100 };
const lowpass = (x, hz) => { const a = Math.exp((-2 * Math.PI * hz) / SR), y = new Float32Array(x.length); let s = 0; for (let i = 0; i < x.length; i++) { s = a * s + (1 - a) * x[i]; y[i] = s; } return y; };

test('SND-1 켜짐 판단: 모두 0(또는 없음)이면 꺼짐, 예전 stems(0~100%)는 v = L − 100으로 읽음, 처리 채널·전체 문맥', () => {
  assert.equal(stemsActive({}), false);
  assert.equal(stemsActive({ sounds: { voice: 0, noise: 0 } }), false);
  assert.equal(stemsActive({ sounds: { noise: -80 } }), true);
  assert.equal(stemsActive({ sounds: { voice: 20 } }), true); // 키우기만 해도 켜짐
  assert.equal(stemsActive({ stems: { voice: 100, noise: 100, reverb: 100, other: 100 } }), false);
  assert.deepEqual(soundLevels({ stems: { noise: 10, reverb: 30 } }), { voice: 0, tonal: -90, noise: -90, reverb: -70, low: 0, transient: 0, other: 0 });
  const params = { channels: [1], channel_params: [null, { sounds: { noise: -90 } }] };
  assert.deepEqual(separationChannels(params, 2), [1]); // 엔진을 돌릴 채널
  assert.equal(needsFullContext(params), true);
  assert.deepEqual(separationChannels({ channels: [0], channel_params: [{ sounds: { noise: -90 } }], wet: 0 }, 1), []); // 원음 혼합 0% = 처리 안 함
});

test('SND-2 모두 0이면 원본과 같고, 무음은 무음, 줄이기만 하면 이득 ≤ 1, 음성 +100이면 말소리만 약 +6dB', () => {
  const r = applyStems(noisy, speech.x, SR, {});
  let maxErr = 0;
  for (let i = 0; i < noisy.length; i++) maxErr = Math.max(maxErr, Math.abs(r.y[i] - noisy[i]));
  assert.ok(maxErr < 1e-5, `모두 0인데 원본과 다름 ${maxErr}`);
  const z = new Float32Array(SR * 2);
  assert.ok(applyStems(z, z, SR, { voice: 100, ...ALL_OFF }).y.every((v) => v === 0), '무음에서 소리가 생김');
  const k = applyStems(noisy, speech.x, SR, ALL_OFF);
  assert.ok(k.stats.max_gain <= 1);
  for (let i = 0; i + 2400 <= noisy.length; i += 2400) assert.ok(pw(k.y, i, i + 2400) <= pw(noisy, i, i + 2400) * 1.02 + 1e-12, `${i / SR}초 커짐`);
  const up = applyStems(noisy, speech.x, SR, { voice: 100 });
  assert.ok(up.stats.max_gain <= 2 + 1e-9, `배율 ${up.stats.max_gain}`);
  const v = median(voiced.map((q) => lossDb(up.y, noisy, q))), p = median(pauses.map((q) => lossDb(up.y, noisy, q)));
  assert.ok(v > 4 && v < 6.1, `말소리 ${v.toFixed(1)}dB`);
  assert.ok(p < 1, `쉼(잡음)까지 커짐 ${p.toFixed(1)}dB`);
});

test('SND-3 웅웅거림·지속 잡음 −100: 쉼의 잡음은 크게 줄고 말소리는 그대로. 나머지만 −100이면 지속 잡음은 남음', () => {
  assert.ok(pauses.length >= 3, '시험 자료 부족');
  const r = applyStems(noisy, speech.x, SR, { tonal: -100, noise: -100 });
  const p = median(pauses.map((q) => lossDb(r.y, noisy, q)));
  const v = median(voiced.map((q) => lossDb(r.y, noisy, q)));
  assert.ok(p < -12, `쉼 잡음 ${p.toFixed(1)}dB`);
  assert.ok(v > -1, `말소리 ${v.toFixed(1)}dB`);
  assert.ok(r.stats.share_pct.noise + r.stats.share_pct.tonal > 1 && r.stats.share_pct.voice > 50, JSON.stringify(r.stats.share_pct));
  const o = applyStems(noisy, speech.x, SR, { other: -100 });
  assert.ok(median(pauses.map((q) => lossDb(o.y, noisy, q))) > p + 6, '나머지 −100이 지속 잡음까지 지움');
});

test('SND-4 웅웅거림(톤)과 지속 잡음을 가름: 1kHz 윙 소리는 톤으로, 넓은 대역 잡음은 지속 잡음으로', () => {
  const n = SR * 6, x = new Float32Array(n), b = steadyNoise(6, { level: 0.01, hum: 0, seed: 3 });
  for (let i = 0; i < n; i++) x[i] = b[i] + 0.02 * Math.sin((2 * Math.PI * 1000 * i) / SR);
  const z = new Float32Array(n); // 말소리 없음
  const a = applyStems(x, z, SR, {}, { analyzeOnly: true }).stats;
  assert.ok(a.share_pct.tonal > 40 && a.share_pct.noise > 1, JSON.stringify(a.share_pct));
  const plain = applyStems(b, z, SR, {}, { analyzeOnly: true }).stats;
  assert.ok(plain.share_pct.tonal < 10, `톤 없는 잡음을 톤으로 ${plain.share_pct.tonal}%`);
  // 톤만 지우면 1kHz는 크게 줄고 넓은 잡음은 남는다
  const t = applyStems(x, z, SR, { tonal: -100 }).y;
  const left = db(pw(t, SR, n - SR)), orig = db(pw(x, SR, n - SR)), base = db(pw(b, SR, n - SR));
  assert.ok(left < orig - 6, `톤 −100인데 ${(left - orig).toFixed(1)}dB`);
  assert.ok(left > base - 4, `넓은 잡음까지 지움 ${(left - base).toFixed(1)}dB`);
});

test('SND-5 말소리 보호: 엔진이 말을 전혀 못 잡아도 또렷한 말소리 칸은 지우지 않음', () => {
  const miss = new Float32Array(noisy.length); // 엔진이 모두 잡음으로 봄
  const r = applyStems(noisy, miss, SR, ALL_OFF);
  const v = median(voiced.map((q) => lossDb(r.y, noisy, q)));
  const p = median(pauses.map((q) => lossDb(r.y, noisy, q)));
  assert.ok(v > -4, `보호했는데 말소리 ${v.toFixed(1)}dB`);
  assert.ok(p < -12, `쉼 ${p.toFixed(1)}dB`);
  assert.ok(r.stats.protected_pct > 5, `보호 칸 ${r.stats.protected_pct}%`);
});

test('SND-6 울림 −100: 말끝 뒤 울림 꼬리가 줄고 말소리 몸통은 거의 그대로', () => {
  // 지수로 줄어드는 잡음 임펄스 응답(RT60 0.6초) — 합성 방 울림. 엔진 출력 자리 = 울림 없는 말소리
  const rt = 0.6, L = Math.round(0.8 * SR), ir = new Float32Array(L);
  let s = 7;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  for (let i = 1; i < L; i++) ir[i] = 0.12 * rnd() * Math.exp((-3 * Math.LN10 * i) / (rt * SR));
  ir[0] = 1;
  const wetx = new Float32Array(speech.x.length);
  const nzLow = steadyNoise(10, { level: 0.001, hum: 0, seed: 9 });
  // 짧게 끊어 합성 — 시험 시간이 길어지지 않게 64표본마다 임펄스 응답의 64번째 값만 쓰는 근사
  for (let i = 0; i < speech.x.length; i++) {
    const v = speech.x[i];
    if (v === 0) continue;
    for (let k = 0; k < L && i + k < wetx.length; k += 64) wetx[i + k] += v * ir[k] * (k ? 8 : 1);
  }
  for (let i = 0; i < wetx.length; i++) wetx[i] += nzLow[i];
  const r = applyStems(wetx, speech.x, SR, { reverb: -100 }, { rt60: rt });
  const tails = words.map((w) => [w[1] + 0.08, w[1] + 0.3]);
  const t = median(tails.map((q) => lossDb(r.y, wetx, q)));
  const v = median(voiced.map((q) => lossDb(r.y, wetx, q)));
  assert.ok(t < -4, `울림 꼬리 ${t.toFixed(1)}dB`);
  assert.ok(v > -2, `말소리 ${v.toFixed(1)}dB`);
  assert.ok(r.stats.share_pct.reverb > 1, JSON.stringify(r.stats.share_pct));
});

test('SND-7 저음 잡음(바람 같은 출렁이는 저역)과 튀는 소리(딸깍)를 찾고 따로 지움', () => {
  const n = SR * 6, z = new Float32Array(n);
  let s = 99;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  // 바람: 저역으로 거의 모인 출렁이는 잡음(한 극 저역 통과 세 번 = 120Hz 위로 −18dB/옥타브). 위쪽 꼬리가 크면 말소리 보호가 지킨다(D-146 한계)
  const w = lowpass(lowpass(lowpass(Float32Array.from({ length: n }, rnd), 120), 120), 120);
  const x = new Float32Array(n), base = steadyNoise(6, { level: 0.002, hum: 0, seed: 4 });
  for (let i = 0; i < n; i++) x[i] = base[i] + 8 * w[i] * (0.6 + 0.4 * Math.sin((2 * Math.PI * 0.7 * i) / SR)) ** 2; // 출렁이는 바람
  const a = applyStems(x, z, SR, {}, { analyzeOnly: true }).stats;
  assert.ok(a.share_pct.voice < 10, `바람을 말소리로 지킴 ${a.share_pct.voice}%`);
  assert.ok(a.share_pct.low > 50, `저음 몫 ${a.share_pct.low}% ${JSON.stringify(a.share_pct)}`);
  // 바람의 잦아드는 부분은 울림으로, 바닥 부분은 지속 잡음으로도 나뉜다(D-146 한계) — 저음만 지우면 일부, 셋 다 지우면 대부분
  const lowDb = (lv) => { const y = applyStems(x, z, SR, lv).y; return db(pw(lowpass(lowpass(y, 150), 150), SR, n - SR)) - db(pw(lowpass(lowpass(x, 150), 150), SR, n - SR)); };
  const l1 = lowDb({ low: -100 }), l3 = lowDb({ low: -100, reverb: -100, noise: -100 });
  assert.ok(l1 < -4, `저음 −100인데 저역 ${l1.toFixed(1)}dB`);
  assert.ok(l3 < -15, `저음·울림·지속 잡음 −100인데 저역 ${l3.toFixed(1)}dB`);
  // 딸깍(2ms, 넓은 대역)을 조용한 잡음 위에 — 바람과 따로(바람 에너지에 견주면 몫이 0%로 반올림됨)
  const c = Float32Array.from(base), clicks = [];
  for (let t = 0.7; t < 5.5; t += 0.83) { const i0 = at(t); clicks.push(i0); for (let j = 0; j < 96; j++) c[i0 + j] += 0.3 * Math.exp(-j / 12) * (j % 2 ? -1 : 1); }
  const ca = applyStems(c, z, SR, {}, { analyzeOnly: true }).stats;
  assert.ok(ca.share_pct.transient > 20, `튀는 소리 몫 ${ca.share_pct.transient}% ${JSON.stringify(ca.share_pct)}`);
  const tr = applyStems(c, z, SR, { transient: -100 }).y;
  const ck = median(clicks.map((i0) => db(pw(tr, i0, i0 + 96)) - db(pw(c, i0, i0 + 96))));
  assert.ok(ck < -3, `딸깍 ${ck.toFixed(1)}dB`);
});

test('SND-8 값 검사: 범위·모르는 키·예전 형식과 함께·분리와 함께 켜기 거부', () => {
  assert.throws(() => validateAudioParams({ sounds: { noise: -120 } }), /sounds.noise/);
  assert.throws(() => validateAudioParams({ sounds: { voice: 101 } }), /sounds.voice/);
  assert.throws(() => validateAudioParams({ sounds: { wind: 10 } }), /모르는 값/);
  assert.throws(() => validateAudioParams({ sounds: [] }), /형식/);
  assert.throws(() => validateAudioParams({ sounds: { noise: -10 }, stems: { noise: 10 } }), /함께 쓸 수 없습니다/);
  assert.throws(() => validateAudioParams({ sounds: { noise: -90 }, separation: { engine: 'dfn3', strength: 80 } }), /함께 켤 수 없습니다/);
  assert.throws(() => validateAudioParams({ stems: { noise: 0 }, separation: { engine: 'dfn3', strength: 80 } }), /함께 켤 수 없습니다/);
  validateAudioParams({ channel_params: [{ sounds: { voice: 30, tonal: -90, noise: -80, reverb: -70, low: -80, transient: -50, other: -50 } }] });
  validateAudioParams({ channel_params: [{ stems: { voice: 100, noise: 10, reverb: 30, other: 30 } }] }); // 예전 형식도 받음
});

test('SND-9 처리기: 엔진 결과가 없으면 거부(대신 처리 안 함), 있으면 결과·보고서, 예전 stems도 같은 처리', () => {
  const params = { algorithm: 'nrs-spectral-attenuation-2', strength: 0, channels: [0], channel_params: [{ sounds: { voice: 20, noise: -100, reverb: -70 } }] };
  assert.throws(() => audioProcessor(SR, params).channel(0, noisy), (e) => e.code === 'SEPARATION_NOT_PREPARED');
  const proc = audioProcessor(SR, params, { separations: [{ d: speech.x, info: { engine: 'dfn3', fake: true } }] });
  const y = proc.channel(0, noisy);
  const fin = proc.finish();
  assert.equal(y.length, noisy.length);
  assert.ok(/소리 나누기 음성 \+20·지속 잡음 -100·울림 -70 \(몫 음성 /.test(fin.pipeline.join(' ')), fin.pipeline.join(' '));
  // 예전 stems { noise: 10 } = 새 값 웅웅거림·지속 잡음 −90과 같은 결과
  const legacy = { ...params, channel_params: [{ stems: { noise: 10 } }] }, now = { ...params, channel_params: [{ sounds: { tonal: -90, noise: -90 } }] };
  const sep = [{ d: speech.x, info: {} }];
  const yl = audioProcessor(SR, legacy, { separations: sep }).channel(0, noisy), yn = audioProcessor(SR, now, { separations: sep }).channel(0, noisy);
  let diff = 0;
  for (let i = 0; i < yl.length; i++) diff = Math.max(diff, Math.abs(yl[i] - yn[i]));
  assert.ok(diff < 1e-6, `예전 형식 결과가 다름 ${diff}`);
  const both = { ...params, separation: { engine: 'dfn3', strength: 80 } };
  assert.throws(() => audioProcessor(SR, both, { separations: sep }).channel(0, noisy), /함께 켤 수 없습니다/);
});
