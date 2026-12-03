// 출력 이득(D-121): 맨 끝에서 채널 전체에 넓은 대역 이득 하나 — 소리를 만들지 않는다(표본 = 입력 × 이득).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audioProcessor, validateAudioParams } from '../engine/audio.mjs';
import { SR, speechLikeV2 } from '../engine/fixtures.mjs';
import { measureLoudness } from '../engine/loudness.mjs';

const run = (x, params) => { const p = audioProcessor(SR, { algorithm: 'nrs-spectral-attenuation-2', strength: 0, wet: 100, ...params }); const y = p.channel(0, x); return { y, ...p.finish() }; };
const quiet = () => { const s = speechLikeV2(4); const x = s.samples ?? s.x ?? s; let pk = 0; for (const v of x) pk = Math.max(pk, Math.abs(v)); return Float32Array.from(x, (v) => (0.05 * v) / pk); }; // 봉우리 −26dBFS

test('OUT-GAIN 표본 = 입력 × 이득, 0이면 그대로, 범위 밖 거부', () => {
  const x = quiet();
  const r = run(x, { out_gain_db: 12 });
  const g = 10 ** (12 / 20);
  let maxErr = 0;
  for (let i = 0; i < x.length; i++) maxErr = Math.max(maxErr, Math.abs(r.y[i] - x[i] * g));
  assert.ok(maxErr < 1e-6, `차 ${maxErr}`);
  assert.equal(r.stats.out_gain.gain_db, 12);
  assert.match(r.pipeline.join(" "), /out_gain=\+12dB/);
  const d = measureLoudness([r.y], SR).integrated_lufs - measureLoudness([x], SR).integrated_lufs;
  assert.ok(Math.abs(d - 12) < 0.15, `LUFS 차 ${d}`);
  const z = run(x, { out_gain_db: 0 });
  assert.ok(z.y === x || z.y.every((v, i) => v === x[i]));
  const dn = run(x, { out_gain_db: -6 });
  assert.ok(Math.abs(dn.y[1000] - x[1000] * 10 ** (-6 / 20)) < 1e-7);
  assert.throws(() => validateAudioParams({ out_gain_db: 30 }), (e) => e.code === 'BAD_PARAM');
  assert.throws(() => validateAudioParams({ out_gain_db: -30 }), (e) => e.code === 'BAD_PARAM');
});

test('OUT-GAIN 봉우리 제한을 켜면 이득 뒤 봉우리가 상한 아래', () => {
  const x = quiet();
  const free = run(x, { out_gain_db: 24 }); // −26 + 24 = −2dBFS
  let pk = 0; for (const v of free.y) pk = Math.max(pk, Math.abs(v));
  assert.ok(pk > 10 ** (-6 / 20));
  const r = run(x, { out_gain_db: 24, limit_db: -6 });
  pk = 0; for (const v of r.y) pk = Math.max(pk, Math.abs(v));
  assert.ok(pk <= 10 ** (-6 / 20) * 1.001, `봉우리 ${20 * Math.log10(pk)}`);
  assert.ok(r.stats.out_gain.limited_samples > 0);
  assert.ok(r.y.every((v, i) => Math.abs(v) <= Math.abs(free.y[i]) + 1e-7)); // 제한은 줄이기만
});
