// 음성 복구 채널별 설정(channel_params): P2 4채널처럼 채널마다 다른 목소리·잡음 → 채널마다 켜고/끄고 따로 설정
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { channelParams, isAudioActive, processAudio, validateAudioParams } from '../engine/audio.mjs';
import { SR, speechLike, steadyNoise } from '../engine/fixtures.mjs';

const sec = 4;
const { x: speech } = speechLike(sec, { silenceHead: 1.2 });
const noiseA = steadyNoise(sec, { level: 0.03, seed: 3 }), noiseB = steadyNoise(sec, { level: 0.08, hum: 0, seed: 5 });
const ch0 = Float32Array.from(speech, (v, i) => v + noiseA[i]);
const ch1 = Float32Array.from(speech, (v, i) => 0.5 * v + noiseB[i]);
const rms = (x, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / (b - a)); };
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const np = { start_sec: 0.2, end_sec: 1.1 }; // 말소리 전(잡음만)

test('CHP 채널별 값은 그 채널에만, 끈 채널은 원본 그대로, 공통 값으로 처리한 것과 같은 결과', () => {
  const base = { algorithm: 'nrs-spectral-attenuation-2', strength: 0 };
  // CH1만 켜고 CH1에만 강도 60
  const r = processAudio([ch0, ch1], SR, { ...base, channels: [0], channel_params: [{ strength: 60, noise_profile: np }] });
  assert.ok(same(r.channels[1], ch1), '끈 채널(CH2)이 바뀜');
  assert.ok(rms(r.channels[0], 0, SR) < rms(ch0, 0, SR) * 0.5, 'CH1 잡음이 줄지 않음');
  // 같은 값을 공통 값으로 준 것과 샘플 단위로 같다
  const ref = processAudio([ch0], SR, { ...base, strength: 60, noise_profile: np });
  assert.ok(same(r.channels[0], ref.channels[0]), '채널별 값 처리 결과가 공통 값 처리와 다름');
  assert.match(r.pipeline.join(' | '), /채널별 \| CH1: .*strength=60/);
  assert.equal(r.stats.channels.length, 1);
  // 두 채널 각자 다른 강도·잡음 샘플
  const r2 = processAudio([ch0, ch1], SR, { ...base, channel_params: [{ strength: 30, noise_profile: np }, { strength: 80, noise_profile: { start_sec: 0.3, end_sec: 1.0 }, highpass_hz: 120 }] });
  const ref1 = processAudio([ch1], SR, { ...base, strength: 80, noise_profile: { start_sec: 0.3, end_sec: 1.0 }, highpass_hz: 120 });
  assert.ok(same(r2.channels[1], ref1.channels[0]), 'CH2 채널별 값이 적용되지 않음');
  assert.ok(!same(r2.channels[0], r2.channels[1]));
  // 채널별 값이 없으면 예전과 같은 한 줄 pipeline
  const old = processAudio([ch0, ch1], SR, { ...base, strength: 40 });
  assert.ok(!old.pipeline.some((s) => s.startsWith('CH')));
  assert.deepEqual(channelParams({ strength: 10, wet: 50, channel_params: [null, { strength: 70 }] }, 1), { strength: 70, wet: 50, channel_params: [null, { strength: 70 }] });
});

test('CHP 켜짐 판정·값 검사', () => {
  assert.equal(isAudioActive({ enabled: true, params: { strength: 0, channel_params: [null, { strength: 50 }] } }), true, '채널별 값만 켠 것도 켜짐');
  assert.equal(isAudioActive({ enabled: true, params: { strength: 0, channels: [0], channel_params: [null, { strength: 50 }] } }), false, '끈 채널의 값은 켜짐이 아님');
  assert.equal(isAudioActive({ enabled: true, params: { strength: 0 } }), false);
  const code = (p) => { try { validateAudioParams(p); return 'OK'; } catch (e) { return e.code; } };
  assert.equal(code({ channel_params: [{ strength: 50 }, null] }), 'OK');
  assert.equal(code({ channel_params: [{ strength: 150 }] }), 'BAD_PARAM');
  assert.equal(code({ channel_params: [{ algorithm: 'x' }] }), 'BAD_PARAM', '알고리즘·채널 선택은 채널별 값이 아님');
  assert.equal(code({ channel_params: [{ noise_profile: { start_sec: 1, end_sec: 1.1 } }] }), 'BAD_PARAM');
  assert.equal(code({ channel_params: 'x' }), 'BAD_PARAM');
});
