// 음성 복구 구간별 강도(strength_keyframes): 원본 시각 기준 키프레임, 사이는 직선 보간.
// STFT 프레임마다 그 시각의 강도로 감쇠 한도를 정한다 — 이득 ≤ 1(증폭 없음)은 그대로, 키프레임이 없으면 예전과 같은 결과.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUDIO_ALGORITHM_V2, isAudioActive, processAudio, strengthCurve, validateAudioParams } from '../engine/audio.mjs';
import { SR, speechLike, steadyNoise } from '../engine/fixtures.mjs';

const sec = 6;
const noise = steadyNoise(sec, { level: 0.05, seed: 7 });
const { x: speech } = speechLike(sec, { silenceHead: 0.1 });
const noisy = Float32Array.from(speech, (v, i) => v + noise[i]);
const rms = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / (b - a)); };
const maxDiff = (a, b, from = 0, to = a.length) => { let d = 0; for (let i = from; i < to; i++) d = Math.max(d, Math.abs(a[i] - b[i])); return d; };
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const np = { start_sec: 0.2, end_sec: 1.0 };

for (const algorithm of [undefined, AUDIO_ALGORITHM_V2]) {
  const name = algorithm ? 'v2' : 'v1';
  const base = { ...(algorithm && { algorithm }), noise_profile: np, release_ms: 50, attack_ms: 20 };

  test(`SKF-${name} 같은 값 하나뿐인 키프레임 = 고정 강도와 샘플 동일`, () => {
    const fixed = processAudio([noisy], SR, { ...base, strength: 60 }).channels[0];
    const one = processAudio([noisy], SR, { ...base, strength: 0, strength_keyframes: [{ time_sec: 2, strength: 60 }] }).channels[0];
    const flat = processAudio([noisy], SR, { ...base, strength: 10, strength_keyframes: [{ time_sec: 0, strength: 60 }, { time_sec: 5, strength: 60 }] }).channels[0];
    assert.ok(same(fixed, one), '키프레임 하나(60)가 고정 강도 60과 다름');
    assert.ok(same(fixed, flat), '같은 값 두 키프레임이 고정 강도와 다름(키프레임이 있으면 strength 값은 쓰지 않는다)');
  });

  test(`SKF-${name} 0 → 80: 앞 구간은 원음 그대로, 뒤 구간은 강도 80과 같은 감쇠, 사이는 점점`, () => {
    // 0~2초 강도 0, 2~3초 0→80, 3초부터 80
    const kf = [{ time_sec: 2, strength: 0 }, { time_sec: 3, strength: 80 }];
    const r = processAudio([noisy], SR, { ...base, strength: 0, strength_keyframes: kf });
    const y = r.channels[0];
    const full = processAudio([noisy], SR, { ...base, strength: 80 }).channels[0];
    // 강도 0 구간(창·평활이 닿지 않는 1.8초까지)은 원음과 거의 같다(이득 1 → 재구성 오차만)
    assert.ok(maxDiff(y, noisy, 0, Math.round(1.8 * SR)) < 1e-4, `강도 0 구간이 바뀜 ${maxDiff(y, noisy, 0, Math.round(1.8 * SR))}`);
    // 3.3초 뒤는 강도 80 고정 처리와 같은 잡음 수준(±0.5dB)
    const tail = [Math.round(3.3 * SR), sec * SR];
    const dB = (v) => 20 * Math.log10(v);
    assert.ok(Math.abs(dB(rms(y, ...tail)) - dB(rms(full, ...tail))) < 0.5, `뒤 구간 ${dB(rms(y, ...tail)).toFixed(2)} vs 고정 ${dB(rms(full, ...tail)).toFixed(2)}dB`);
    assert.ok(rms(y, ...tail) < rms(noisy, ...tail) * 0.8, '뒤 구간이 줄지 않음');
    // 증폭 없음, 보고서에 키프레임 표시
    assert.ok(r.stats.max_gain <= 1 + 1e-6);
    assert.equal(r.stats.keyframed, true);
    assert.equal(r.stats.att_db, 24); // 최대 강도 80 → 24dB
    assert.match(r.pipeline.join(' | '), /strength 키프레임 ×2 \(2s:0 3s:80/);
  });

  test(`SKF-${name} 무음 → 무음, 모두 0이면 처리 없음`, () => {
    const silent = new Float32Array(sec * SR);
    const r = processAudio([silent], SR, { ...base, noise_profile: null, strength: 0, strength_keyframes: [{ time_sec: 1, strength: 100 }, { time_sec: 4, strength: 30 }] });
    assert.ok(r.channels[0].every((v) => v === 0), '무음에서 소리가 생김');
    const off = processAudio([noisy], SR, { ...base, strength: 50, strength_keyframes: [{ time_sec: 1, strength: 0 }, { time_sec: 4, strength: 0 }] });
    assert.ok(maxDiff(off.channels[0], noisy) < 1e-6, '모두 0인데 바뀜');
  });
}

test('SKF 미리듣기 구간(clipStartSec)에서도 같은 원본 시각에 같은 강도', () => {
  const kf = [{ time_sec: 10, strength: 0 }, { time_sec: 20, strength: 100 }];
  const whole = strengthCurve(kf, SR, 0), part = strengthCurve(kf, SR, 12);
  assert.equal(whole.strengthAt(15 * SR), 50);
  assert.equal(part.strengthAt(3 * SR), 50, '12초에서 시작한 구간의 3초 = 원본 15초');
  assert.equal(part.strengthAt(-5 * SR), 0);
  assert.equal(whole.strengthAt(30 * SR), 100);
  assert.equal(whole.strengthMax, 100);
  assert.deepEqual(strengthCurve([], SR), {});
  // 순서가 섞여 있어도 시각 순서로
  assert.equal(strengthCurve([{ time_sec: 2, strength: 80 }, { time_sec: 0, strength: 0 }], SR).strengthAt(SR), 40);
});

test('SKF 채널별 키프레임·켜짐 판정·값 검사', () => {
  const r = processAudio([noisy, noisy], SR, { strength: 0, noise_profile: np, channel_params: [null, { strength_keyframes: [{ time_sec: 0, strength: 70 }] }] });
  assert.ok(same(r.channels[0], noisy), '키프레임이 없는 CH1이 바뀜');
  const ref = processAudio([noisy], SR, { strength: 70, noise_profile: np });
  assert.ok(same(r.channels[1], ref.channels[0]), 'CH2 채널별 키프레임이 적용되지 않음');
  assert.equal(isAudioActive({ enabled: true, params: { strength: 0, strength_keyframes: [{ time_sec: 1, strength: 40 }] } }), true);
  assert.equal(isAudioActive({ enabled: true, params: { strength: 40, strength_keyframes: [{ time_sec: 1, strength: 0 }] } }), false, '키프레임이 모두 0이면 꺼짐(strength 값은 안 씀)');
  const code = (p) => { try { validateAudioParams(p); return 'OK'; } catch (e) { return e.code; } };
  assert.equal(code({ strength_keyframes: [{ time_sec: 1, strength: 50 }] }), 'OK');
  assert.equal(code({ strength_keyframes: [{ time_sec: 1, strength: 150 }] }), 'BAD_PARAM');
  assert.equal(code({ strength_keyframes: [{ time_sec: -1, strength: 50 }] }), 'BAD_PARAM');
  assert.equal(code({ strength_keyframes: [{ time_sec: 1 }] }), 'BAD_PARAM');
  assert.equal(code({ strength_keyframes: [{ time_sec: 1, strength: 10 }, { time_sec: 1, strength: 20 }] }), 'BAD_PARAM');
  assert.equal(code({ strength_keyframes: {} }), 'BAD_PARAM');
  assert.equal(code({ channel_params: [{ strength_keyframes: [{ time_sec: 1, strength: 50 }] }] }), 'OK');
});
