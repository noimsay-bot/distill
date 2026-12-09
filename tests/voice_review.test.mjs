// D-139 음성 복구 다시 검토: 녹음된 소리가 없는 채널(마이크 없이 쉬익 소리만)을 처리·대신 넣지 않기, 말 사이 게이트의 미리듣기 = 렌더.
// 기준은 실제 P2 카드(E:, 읽기만)에서 잰 값: 입력 없는 CH3 = 100ms RMS 95% 분위 −68.5dBFS, 크기 변화 0.2~0.6dB, 스펙트럼 평탄도 0.98~0.99.
// 실제 녹음 채널은 평탄도 0.1 이하(짧고 일정한 현장음은 크기 변화가 1dB까지 작음), 전원 험만 든 채널은 평탄도 약 0.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { channelPresence, processAudio } from '../engine/audio.mjs';
import { autoAudio } from '../engine/auto.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { previewAudio } from '../engine/preview.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { emptyCandidates, filesPresence } from '../app/lib/channel_presence.mjs';
import { applyChannelState } from '../app/lib/shotxml.mjs';

const SR = 48000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-vr-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const prng = (seed) => { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); };
const db = (v) => 10 ** (v / 20);
// 흰 잡음(쉬익) — RMS가 level dBFS
const hiss = (sec, level, seed = 1) => { const r = prng(seed), a = db(level) * Math.sqrt(3); return Float32Array.from({ length: Math.round(sec * SR) }, () => a * (r() * 2 - 1)); };
// 전원 험(60Hz와 배음, 일정)
const hum = (sec, level) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => db(level) * (Math.sin((2 * Math.PI * 60 * i) / SR) + 0.3 * Math.sin((2 * Math.PI * 180 * i) / SR)));
// 일정한 넓은 대역 현장음(차 소리 비슷하게 저역이 큰 잡음) — 크기 변화는 작지만 실제 녹음
const rumble = (sec, level, seed = 3) => { const r = prng(seed), x = new Float32Array(Math.round(sec * SR)); let y = 0; for (let i = 0; i < x.length; i++) { y = 0.97 * y + 0.03 * (r() * 2 - 1); x[i] = y; } let s = 0; for (const v of x) s += v * v; const g = db(level) / Math.sqrt(s / x.length); return x.map((v) => v * g); };
// 말소리 비슷한 소리: 150Hz 배음 덩어리가 0.4초 켜지고 0.3초 꺼짐, 덩어리마다 크기가 다름
const voiced = (sec, level, seed = 5) => { const r = prng(seed), x = new Float32Array(Math.round(sec * SR)); let amp = 1; for (let i = 0; i < x.length; i++) { const t = i / SR, ph = t % 0.7; if (i % Math.round(0.7 * SR) === 0) amp = 0.3 + 0.7 * r(); if (ph < 0.4) { const env = Math.sin((Math.PI * ph) / 0.4); let v = 0; for (let h = 1; h <= 8; h++) v += Math.sin(2 * Math.PI * 150 * h * t) / h; x[i] = db(level) * amp * env * v; } } return x; };
const add = (...xs) => { const n = Math.min(...xs.map((x) => x.length)); return Float32Array.from({ length: n }, (_, i) => xs.reduce((s, x) => s + x[i], 0)); };
// 채널들 → WAV(32비트 부동소수점, 렌더도 같은 형식이라 표본을 그대로 비교)
async function wav(name, chans) {
  const n = chans[0].length, raw = new Float32Array(n * chans.length);
  for (let i = 0; i < n; i++) for (let c = 0; c < chans.length; c++) raw[i * chans.length + c] = chans[c][i];
  const rf = path.join(dir, `${name}.f32`), out = path.join(dir, `${name}.wav`);
  fs.writeFileSync(rf, Buffer.from(raw.buffer));
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', String(chans.length), '-i', rf, '-c:a', 'pcm_f32le', out]);
  assert.equal(r.code, 0, r.stderr);
  fs.rmSync(rf);
  return out;
}

test('VR-1 녹음된 소리 판단: 쉬익만 = 입력 없음, 험·일정한 현장음·말소리·작은 녹음은 소리 있음, −70dBFS 아래 = 입력 없음', () => {
  const h = channelPresence(hiss(6, -69), SR);
  assert.equal(h.empty, true); assert.equal(h.reason, 'hiss');
  assert.ok(h.p95_db > -70, `예전 기준(−70dBFS)으로는 소리 있음으로 보던 값 ${h.p95_db}`);
  assert.ok(h.flatness > 0.9 && h.spread_db < 1, JSON.stringify(h));
  const q = channelPresence(hiss(6, -85), SR);
  assert.equal(q.empty, true); assert.equal(q.reason, 'quiet');
  const m = channelPresence(hum(6, -21), SR);
  assert.equal(m.empty, false, `험만 든 채널은 소리 있음(사람이 들어 보고 정함) ${JSON.stringify(m)}`);
  const a = channelPresence(rumble(4, -35), SR);
  assert.equal(a.empty, false, `일정한 현장음 ${JSON.stringify(a)}`);
  assert.ok(a.spread_db < 1.5, '크기 변화만으로는 쉬익과 가를 수 없는 경우');
  const v = channelPresence(add(voiced(6, -30), hiss(6, -60)), SR);
  assert.equal(v.empty, false);
  // 아주 작게 녹음된 말소리(−60dBFS 근처)도 소리 있음
  const w = channelPresence(add(voiced(6, -58), hiss(6, -80)), SR);
  assert.equal(w.empty, false, JSON.stringify(w));
});

test('VR-2 자동 복구(음성): 쉬익만 든 채널은 제안하지 않는다 — 혼자면 NO_INPUT, 같이 고르면 그 채널만 빼고 경고', async () => {
  const file = await wav('auto', [hiss(8, -69, 11), add(voiced(8, -28), hiss(8, -55, 12))]);
  const src = { path: file, metadata: { has_audio: true, duration: 8 } };
  await assert.rejects(autoAudio(src, { channels: [0] }), (e) => e.code === 'NO_INPUT');
  const both = await autoAudio(src, { channels: [0, 1] });
  assert.deepEqual(both.params.channels, [1]);
  assert.ok(both.warnings.some((w) => w.code === 'NO_INPUT_SKIPPED' && w.message.includes('CH1')));
  assert.deepEqual(both.measured.channels, [2]);
  const one = await autoAudio(src, { channels: [1] });
  assert.ok(one.params.strength > 0);
  assert.ok(!one.warnings.some((w) => w.code === 'NO_INPUT_SKIPPED'));
});

test('VR-3 편집 타임라인에서 CH1을 삭제하면: 쉬익만 든 CH3은 대신 넣지 않고 비운다, 소리가 있으면 예전처럼 CH3', async () => {
  const ff = requireTool('ffmpeg');
  const f = { c1: await wav('c1', [add(voiced(4, -30), hiss(4, -60, 21))]), c2: await wav('c2', [rumble(4, -30)]), hissy: await wav('c3h', [hiss(4, -69, 22)]), live: await wav('c3v', [add(voiced(4, -25), hiss(4, -60, 23))]), c4: await wav('c4', [rumble(4, -30, 9)]) };
  const shot = (c3) => ({ channels: [{ role: 'voice', inputs: [f.c1] }, { role: 'ambient', inputs: [f.c2] }, { role: 'voice', inputs: [c3] }, { role: 'ambient', inputs: [f.c4] }] });
  const base = () => ({ voiceFile: null, voiceChannels: [0], ambientChannels: [1] });
  const state = { off: [true, false, false, false], mute: [] };
  // 쉬익만 든 CH3
  let s = shot(f.hissy), plan = base();
  const empty = await emptyCandidates(ff, s, plan, state);
  assert.deepEqual([...empty], [2]);
  applyChannelState(s, plan, state, empty);
  assert.deepEqual(plan.voiceChannels, [], '음성 자리를 비운다');
  assert.deepEqual(plan.ambientChannels, [1]);
  // 예전 동작(판단 없음)은 CH3을 넣었다
  plan = base(); applyChannelState(s, plan, state);
  assert.deepEqual(plan.voiceChannels, [2]);
  // 소리가 있는 CH3은 그대로 대신
  s = shot(f.live); plan = base();
  const e2 = await emptyCandidates(ff, s, plan, state);
  assert.equal(e2.size, 0);
  applyChannelState(s, plan, state, e2);
  assert.deepEqual(plan.voiceChannels, [2]);
  // 대신할 일이 없으면 재지 않는다(아무 채널도 끄지 않음)
  assert.equal((await emptyCandidates(ff, s, base(), { off: [] })).size, 0);
  // 조각 여럿(P2 연결 클립): 하나라도 소리가 있으면 소리 있음
  assert.equal((await filesPresence(ff, [f.hissy, f.live])).empty, false);
  assert.equal((await filesPresence(ff, [f.hissy])).empty, true);
});

test('VR-4 말 사이 게이트: 미리듣기 = 렌더(같은 미디어 시각의 표본), 창 하나만 처리하면 달랐다', async () => {
  // 앞 20초는 조용한 잡음, 뒤 20초는 큰 잡음 + 말소리 덩어리: 창(뒤쪽)만 보면 말소리 판단 바닥이 클립 전체와 다르다
  const n = 40 * SR, x = new Float32Array(n), r = prng(31);
  const sp = voiced(40, -26, 32);
  for (let i = 0; i < n; i++) x[i] = (i < 20 * SR ? db(-62) : db(-38)) * Math.sqrt(3) * (r() * 2 - 1) + (i >= 4 * SR ? sp[i] : 0);
  const file = await wav('gate', [x]);
  const p = createProject('vr');
  await addSource(p, file);
  const af = p.clips[0].filters.find((f) => f.id === 'audio_restore');
  Object.assign(af, { enabled: true, params: { ...af.params, gate: 50 } });
  const pv = await previewAudio(p, { start: 30, duration: 6, outDir: path.join(dir, 'pv') });
  assert.equal(pv.context.full_clip, true, '게이트를 켜면 클립 전체를 처리');
  const out = path.join(dir, 'gate_out.wav');
  await renderProject(p, out);
  const ro = (await decodePcm(out)).channels[0], q = (await decodePcm(pv.files.processed)).channels[0];
  const off = Math.round(pv.start * SR);
  let md = 0;
  for (let k = 0; k < q.length; k++) md = Math.max(md, Math.abs(q[k] - ro[off + k]));
  assert.ok(md <= 2 ** -22, `같은 시각 표본 차 ${md}`);
  // 예전 방식(창 앞뒤 2초 문맥만 처리)은 렌더와 달랐다 — 이 시험이 그 차이를 잡는다는 확인
  const a = 28 * SR, b = 38 * SR;
  const w = processAudio([x.subarray(a, b)], SR, { gate: 50 }, { clipStartSec: 28 }).channels[0];
  let worst = 0;
  for (let i = 30 * SR; i + 4800 <= 36 * SR; i += 4800) {
    let e1 = 0, e2 = 0;
    for (let j = i; j < i + 4800; j++) { e1 += w[j - a] ** 2; e2 += ro[j] ** 2; }
    worst = Math.max(worst, Math.abs(10 * Math.log10((e1 + 1e-20) / (e2 + 1e-20))));
  }
  assert.ok(worst > 3, `창만 처리한 결과와 렌더의 0.1초 창 차이 최대 ${worst.toFixed(1)}dB`);
});
