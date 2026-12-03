// 결함 구간 다른 채널로 대체(D-123)·구간 낮추기(D-124). 합성 자료(실제 말소리 아님): CH1 = 핀 마이크(깨끗 + 결함), CH2 = 카메라 마이크(늦고 작고 극성 반대·잡음)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { processAudio, validateAudioParams } from '../engine/audio.mjs';
import { SR, speechLikeV2 } from '../engine/fixtures.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { writeWavF32 } from '../engine/preview.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { alignChannels, detectDefects, substituteChannel } from '../engine/substitute.mjs';

const LAG = 37, DUR = 12;
const rnd = (() => { let s = 99; return () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32) * 2 - 1; })();
const speech = speechLikeV2(DUR, { seed: 41, pause: [0.4, 0.9] });
const n = speech.x.length;
const ch1 = Float32Array.from(speech.x, (v) => v + 0.002 * rnd());
const ch2 = new Float32Array(n);
let lp = 0;
for (let i = 0; i < n; i++) { const s = i - LAG >= 0 ? speech.x[i - LAG] : 0; lp = 0.5 * lp + 0.5 * s; ch2[i] = -0.4 * lp + 0.008 * rnd(); }
const at = (t) => Math.round(t * SR);
// 끊김은 실제 말소리 한가운데(0.3초 넘는 낱말의 가운데 0.2초)에 — 말이 없는 곳이면 대체해도 확인할 것이 없다
const word = speech.marks.words.find(([s, e]) => e - s > 0.3 && s > 1.5 && e < 4.5) || speech.marks.words.find(([s, e]) => e - s > 0.3);
const dm = (word[0] + word[1]) / 2;
const DEFECTS = { dropout: [Math.round((dm - 0.1) * 100) / 100, Math.round((dm + 0.1) * 100) / 100], burst: [5.0, 5.15], crackle: [8.0, 8.3], hit: [10.0, 10.12] };
const bad = Float32Array.from(ch1);
bad.fill(0, at(DEFECTS.dropout[0]), at(DEFECTS.dropout[1]));
for (let i = at(5.0); i < at(5.15); i++) bad[i] += 0.25 * rnd();
for (let i = at(8.0); i < at(8.3); i += Math.round(0.007 * SR)) bad[i] += 0.6;
for (let i = at(10.0); i < at(10.12); i++) { const t = (i - at(10.0)) / SR; bad[i] += 0.5 * Math.sin(2 * Math.PI * 60 * t) * Math.exp(-t / 0.04); }
const pw = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return s / Math.max(1, b - a); };
const dB = (v) => 10 * Math.log10(v + 1e-30);
let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-subst-')); });
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test('SUBST 시간 차·극성을 찾는다', () => {
  const a = alignChannels(bad, ch2, SR);
  assert.ok(Math.abs(a.lag - LAG) <= 1, `시간 차 ${a.lag}`);
  assert.equal(a.polarity, -1);
  assert.ok(a.correlation > 0.5, `상관 ${a.correlation}`);
});

test('SUBST 결함 찾기: 끊김·튐·지직거림·부딪힘을 찾고 헛것은 적다', () => {
  const { ranges } = detectDefects(bad, ch2, SR);
  const hit = (s, e) => ranges.some((r) => r.start_sec < e && r.end_sec > s);
  for (const [k, [s, e]] of Object.entries(DEFECTS)) assert.ok(hit(s, e), `${k} ${s}~${e}초를 못 찾음: ${JSON.stringify(ranges)}`);
  const extra = ranges.filter((r) => !Object.values(DEFECTS).some(([s, e]) => r.start_sec < e + 0.05 && r.end_sec > s - 0.05));
  assert.ok(extra.length <= 1, `헛것 ${JSON.stringify(extra)}`);
  const drop = ranges.find((r) => r.start_sec < DEFECTS.dropout[1] && r.end_sec > DEFECTS.dropout[0]);
  assert.equal(drop.kind, 'dropout');
  // 깨끗한 CH1이면 거의 안 찾는다
  assert.ok(detectDefects(ch1, ch2, SR).ranges.length <= 1);
});

test('SUBST 대체: 구간 밖 표본 그대로, 구간 안은 맞춘 CH2(끊긴 말이 돌아옴), 소리를 만들지 않음', () => {
  const ranges = Object.values(DEFECTS).map(([s, e]) => ({ start_sec: s - 0.02, end_sec: e + 0.02 }));
  const r = substituteChannel(bad, ch2, SR, { from_channel: 1, ranges });
  const half = Math.round(0.01 * SR);
  const inside = (i) => ranges.some((q) => i >= at(q.start_sec) - half && i < at(q.end_sec) + half);
  for (let i = 0; i < n; i++) if (!inside(i)) assert.equal(r.y[i], bad[i], `${i / SR}초 바뀜`);
  // 끊김 구간: 원래 말소리와 비슷한 크기·모양(잔차가 말소리보다 6dB 이상 작음)
  const [a, b] = [at(DEFECTS.dropout[0] + 0.02), at(DEFECTS.dropout[1] - 0.02)];
  let err = 0; for (let i = a; i < b; i++) err += (r.y[i] - speech.x[i]) ** 2;
  if (pw(speech.x, a, b) > 1e-6) assert.ok(dB(err / (b - a)) < dB(pw(speech.x, a, b)) - 6, `끊김 잔차 ${dB(err / (b - a)).toFixed(1)} / 말 ${dB(pw(speech.x, a, b)).toFixed(1)}dB`);
  // 튐 구간: 튄 소리가 사라짐(원래 말소리 크기 근처)
  const [c, d] = [at(5.02), at(5.13)];
  assert.ok(dB(pw(r.y, c, d)) < dB(pw(bad, c, d)) - 6);
  assert.equal(r.stats.from_channel, 2);
  assert.ok(Math.abs(r.stats.lag_ms - (LAG / SR) * 1000) < 0.05);
  assert.equal(r.stats.polarity, -1);
  // 대체한 곳 크기 ≤ 주는 채널을 맞춘 크기 근처 — 원래 말소리보다 크게 만들지 않음(±3dB)
  if (pw(speech.x, a, b) > 1e-6) assert.ok(Math.abs(dB(pw(r.y, a, b)) - dB(pw(speech.x, a, b))) < 3);
});

test('SUBST 렌더 = processAudio(같은 표본), 주는 채널 그대로, 보고서·파이프라인 기록, 잘못된 값 거부', async () => {
  const wav = path.join(dir, 'two.wav');
  writeWavF32(wav, [bad, ch2], SR);
  const ranges = [{ start_sec: DEFECTS.dropout[0] - 0.02, end_sec: DEFECTS.dropout[1] + 0.02 }, { start_sec: 4.98, end_sec: 5.17 }];
  const params = { algorithm: 'nrs-spectral-attenuation-2', strength: 30, channels: [0], channel_params: [{ substitute: { from_channel: 1, ranges } }, null] };
  const p = createProject('subst');
  await addSource(p, wav);
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  Object.assign(f, { enabled: true, params: { ...f.params, ...params } });
  const out = path.join(dir, 'out.wav');
  const rep = await renderProject(p, out, { reportPath: path.join(dir, 'out.json'), overwrite: true });
  const got = (await decodePcm(out, {})).channels;
  const src = (await decodePcm(wav, {})).channels;
  const want = processAudio(src, SR, params);
  let maxd = 0; for (let i = 0; i < n; i++) maxd = Math.max(maxd, Math.abs(got[0][i] - want.channels[0][i]));
  assert.ok(maxd < 1e-6, `렌더와 다름 ${maxd}`);
  assert.ok(got[1].every((v, i) => v === src[1][i]), '주는 채널이 바뀜');
  const pipe = JSON.stringify(rep.audio?.pipeline ?? rep.audio_pipeline ?? rep);
  assert.match(pipe, /substitute ← CH2 ×2/);
  assert.throws(() => processAudio([bad, ch2], SR, { channels: [0], channel_params: [{ substitute: { from_channel: 5, ranges } }, null] }), (e) => e.code === 'BAD_PARAM');
  assert.throws(() => validateAudioParams({ substitute: { from_channel: 1, ranges: [{ start_sec: 2, end_sec: 1 }] } }), (e) => e.code === 'BAD_PARAM');
  assert.throws(() => validateAudioParams({ duck: { ranges: [], depth_db: 80 } }), (e) => e.code === 'BAD_PARAM');
});

test('SPEAKERS 크기 차가 분명하면 큰 쪽을 낮출 후보로, 비슷하면 확신도 낮음(D-124)', async () => {
  const { suggestSpeakers } = await import('../engine/speakers.mjs');
  const a = speechLikeV2(6, { seed: 7, pause: [0.4, 0.9] }).x, b = speechLikeV2(6, { seed: 8, pause: [0.4, 0.9] }).x;
  const join = (ga, gb) => { const y = new Float32Array(a.length * 2 + b.length); y.set(a.map((v) => v * ga), 0); y.set(b.map((v) => v * gb), a.length); y.set(a.map((v) => v * ga), a.length + b.length); return y; };
  const loud = suggestSpeakers(join(1, 0.2), SR);
  assert.notEqual(loud.confidence, 'low', JSON.stringify(loud.speakers));
  const t0 = 6, t1 = 12; // 가운데(작은 목소리)는 낮출 후보에 거의 들지 않음
  const wrong = loud.ranges.filter((r) => r.start_sec > t0 + 0.3 && r.end_sec < t1 - 0.3);
  assert.ok(wrong.length === 0, `작은 목소리를 낮출 후보로: ${JSON.stringify(wrong)}`);
  const same = suggestSpeakers(join(1, 1), SR);
  assert.equal(same.confidence, 'low', JSON.stringify(same.speakers));
});

test('DUCK 지정 구간만 depth만큼 낮춤, 밖은 그대로, 레벨링은 그 구간을 말소리로 재지 않음', () => {
  const x = speech.x;
  const base = { algorithm: 'nrs-spectral-attenuation-2', strength: 0 };
  const r = processAudio([x], SR, { ...base, duck: { ranges: [{ start_sec: 4, end_sec: 7 }], depth_db: 20 } });
  const y = r.channels[0];
  for (let i = 0; i < at(3.9); i += 7) assert.equal(y[i], x[i]);
  const d = dB(pw(y, at(4.1), at(6.9))) - dB(pw(x, at(4.1), at(6.9)));
  assert.ok(Math.abs(d + 20) < 0.1, `낮춘 양 ${d}`);
  assert.equal(r.stats.duck.depth_db, 20);
  // 레벨링: 낮출 구간 안 말소리가 아주 크더라도(×8) 그 밖 말소리의 이득이 끌려 내려가지 않음
  const loud = Float32Array.from(x, (v, i) => (i >= at(4) && i < at(7) ? 8 * v : v));
  const lvA = processAudio([loud], SR, { ...base, level: 100, duck: { ranges: [{ start_sec: 4, end_sec: 7 }], depth_db: 30 } }).channels[0];
  const lvB = processAudio([x], SR, { ...base, level: 100 }).channels[0];
  const near = dB(pw(lvA, at(7.6), at(8.6))) - dB(pw(lvB, at(7.6), at(8.6)));
  assert.ok(Math.abs(near) < 2, `낮출 구간 뒤 말소리 이득 차 ${near.toFixed(1)}dB`);
});
