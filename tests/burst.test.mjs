// D-140 잡소리 구간 낮추기: 핀 마이크 지직거림·건드림·옷 스침을 사람이 고른 구간에서만, 한 채널의 앞뒤 소리를 천장으로 낮춘다.
// 생성 없음(이득 ≤ 1)·구간 밖 원본 그대로·목소리 몸통 대역 그대로·미리듣기 = 렌더. 후보 찾기는 제안만.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { burstSuppress, findBursts, makeFft, needsFullContext, processAudio, validateAudioParams } from '../engine/audio.mjs';
import { autoBursts } from '../engine/bursts.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { previewAudio } from '../engine/preview.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const SR = 48000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-bu-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const prng = (seed) => { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); };
const db = (v) => 10 ** (v / 20);
// 말소리 비슷한 소리: 150Hz 배음(3kHz까지) 덩어리 0.4초 켜짐·0.3초 꺼짐
const voiced = (sec, level) => { const x = new Float32Array(Math.round(sec * SR)); for (let i = 0; i < x.length; i++) { const t = i / SR, ph = t % 0.7; if (ph < 0.4) { const env = Math.sin((Math.PI * ph) / 0.4); let v = 0; for (let h = 1; h <= 20; h++) v += Math.sin(2 * Math.PI * 150 * h * t) / h; x[i] = db(level) * env * v; } } return x; };
const hiss = (n, level, seed) => { const r = prng(seed), a = db(level) * Math.sqrt(3); return Float32Array.from({ length: n }, () => a * (r() * 2 - 1)); };
// 시험 신호: 말소리 + 바닥 잡음, 4.00~4.08초(crackles) 고역 지직거림(흰 잡음을 두 번 차분 → 높은 대역), 7.00초 저역 쿵(60Hz, 40ms 감쇠, 봉우리 약 −4dBFS)
function scene(sec = 10, crackles = [4]) {
  const n = sec * SR, x = voiced(sec, -26), fl = hiss(n, -62, 7);
  for (let i = 0; i < n; i++) x[i] += fl[i];
  const cr = hiss(n, -12, 9);
  for (const c of crackles) for (let i = c * SR; i < (c + 0.08) * SR; i++) x[i] += (cr[i] - 2 * cr[i - 1] + cr[i - 2]) * 0.5;
  for (let i = 7 * SR; i < 7.25 * SR; i++) { const t = (i - 7 * SR) / SR; x[i] += 0.6 * Math.exp(-t / 0.04) * Math.sin(2 * Math.PI * 60 * t); }
  return x;
}
// 구간 [a, b)초의 대역 에너지(dB)
const fft = makeFft(2048);
function bandDb(x, a, b, lo, hi) {
  let e = 0;
  for (let o = Math.round(a * SR); o + 2048 <= Math.round(b * SR); o += 1024) {
    const re = new Float64Array(2048), im = new Float64Array(2048);
    for (let i = 0; i < 2048; i++) re[i] = x[o + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 2048));
    fft(re, im, false);
    for (let k = 1; k < 1024; k++) { const f = (k * SR) / 2048; if (f >= lo && f < hi) e += re[k] ** 2 + im[k] ** 2; }
  }
  return 10 * Math.log10(e + 1e-20);
}

test('BU-1 고른 구간의 고역 지직거림만 낮추고, 목소리 몸통·구간 밖은 그대로(이득 ≤ 1)', () => {
  const x = scene();
  const a = Math.round(3.99 * SR), b = Math.round(4.09 * SR);
  const { y, stats } = burstSuppress(x, SR, [[a, b]]);
  assert.equal(stats.ranges, 1); assert.equal(stats.skipped, 0);
  const cutHi = bandDb(x, 3.97, 4.11, 4000, 20000) - bandDb(y, 3.97, 4.11, 4000, 20000);
  assert.ok(cutHi >= 15, `고역 −${cutHi.toFixed(1)}dB`);
  const dMid = Math.abs(bandDb(x, 3.97, 4.11, 300, 1500) - bandDb(y, 3.97, 4.11, 300, 1500));
  assert.ok(dMid < 0.5, `목소리 몸통 변화 ${dMid.toFixed(2)}dB`);
  // 구간 밖(경사 10ms + 프레임 반 512표본 너머)은 표본까지 같다
  const o0 = a - 480 - 512, o1 = b + 480 + 512;
  for (let i = 0; i < x.length; i++) if (i < o0 || i >= o1) assert.equal(y[i], x[i], `구간 밖 표본 ${i}`);
  // 어느 대역도 커지지 않는다(생성 없음)
  for (const [lo, hi] of [[20, 250], [250, 2000], [2000, 6000], [6000, 20000]]) assert.ok(bandDb(y, 3.9, 4.2, lo, hi) <= bandDb(x, 3.9, 4.2, lo, hi) + 0.1, `${lo}~${hi}Hz 커짐`);
  // 저역 쿵도 고르면 250Hz 아래만 낮춘다
  const t = burstSuppress(x, SR, [[Math.round(6.99 * SR), Math.round(7.2 * SR)]]);
  const cutLo = bandDb(x, 6.98, 7.22, 20, 200) - bandDb(t.y, 6.98, 7.22, 20, 200);
  assert.ok(cutLo >= 8, `저역 −${cutLo.toFixed(1)}dB`);
  // 최대 깊이 = depthDb, 깊이 0은 그대로
  const shallow = burstSuppress(x, SR, [[a, b]], { depthDb: 6 });
  const cut6 = bandDb(x, 3.97, 4.11, 4000, 20000) - bandDb(shallow.y, 3.97, 4.11, 4000, 20000);
  assert.ok(cut6 <= 6.5 && cut6 > 3, `최대 6dB → ${cut6.toFixed(1)}dB`);
  assert.equal(burstSuppress(x, SR, [[a, b]], { depthDb: 0 }).y, x);
});

test('BU-2 구간이 없거나 버퍼 밖이면 그대로, 주변 소리가 모자라면 건드리지 않음', () => {
  const x = scene(3);
  assert.equal(burstSuppress(x, SR, []).y, x);
  assert.equal(burstSuppress(x, SR, [[x.length + 10, x.length + 500]]).y, x);
  // 버퍼 전체를 덮는 구간: 앞뒤 기준이 없다 → 건너뜀
  const r = burstSuppress(x, SR, [[0, x.length]]);
  assert.equal(r.stats.skipped, 1); assert.equal(r.stats.ranges, 0);
  for (let i = 0; i < x.length; i += 997) assert.equal(r.y[i], x[i]);
});

test('BU-3 후보 찾기: 고역 지직거림·저역 쿵을 찾고, 말소리만 있는 곳은 제안하지 않음(제안만)', () => {
  const x = scene();
  const r = findBursts(x, SR, { clipStartSec: 0 });
  const hit = (t, kinds) => r.ranges.find((q) => q.start_sec <= t && q.end_sec >= t && kinds.includes(q.kind));
  assert.ok(hit(4.04, ['high', 'both']), `4.04초 지직거림 ${JSON.stringify(r.ranges)}`);
  assert.ok(hit(7.01, ['low', 'both']), `7.01초 쿵 ${JSON.stringify(r.ranges)}`);
  assert.equal(r.ranges.length, 2, `말소리 덩어리는 제안하지 않음 ${JSON.stringify(r.ranges)}`);
  for (const q of r.ranges) assert.ok(q.end_sec - q.start_sec < 0.45 && q.rise_db > 20);
  // 클립 시작 시각만큼 밀린다
  const s = findBursts(x, SR, { clipStartSec: 100 });
  assert.ok(Math.abs(s.ranges[0].start_sec - 100 - r.ranges[0].start_sec) < 1e-6);
  assert.deepEqual(findBursts(voiced(5, -26), SR).ranges, []);
});

test('BU-7 후보 찾기 꼬리 잇기: 큰 지직거림 뒤 0.1초 안의 약한 고역 솟음은 같은 구간에, 따로 떨어진 약한 솟음은 제안하지 않음(D-140 3차)', () => {
  const x = scene(10, [4]);
  const cr = hiss(x.length, -12, 9);
  const add = (a, b, g) => { for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) x[i] += (cr[i] - 2 * cr[i - 1] + cr[i - 2]) * 0.5 * g; };
  add(4.17, 4.23, db(-38)); // 큰 지직거림(4.00~4.08) 뒤 90ms 쉬고 다시 이어지는 약한 꼬리(기준 20dB에 못 미침)
  add(2.1, 2.16, db(-38)); // 같은 크기지만 이웃한 덩어리가 없음
  const r = findBursts(x, SR);
  const main = r.ranges.find((q) => q.start_sec <= 4.04 && q.end_sec >= 4.04);
  assert.ok(main && main.end_sec >= 4.23, `꼬리까지 덮음 ${JSON.stringify(r.ranges)}`);
  assert.ok(main.end_sec - main.start_sec < 0.45);
  assert.ok(!r.ranges.some((q) => q.start_sec < 2.2 && q.end_sec > 2.05), `떨어진 약한 솟음은 제안하지 않음 ${JSON.stringify(r.ranges)}`);
  assert.equal(r.ranges.length, 2, JSON.stringify(r.ranges)); // 4.0초 지직거림(꼬리 포함) + 7.0초 쿵
});

test('BU-8 말 없음 구간: 말 사이의 스침은 바닥 소리까지, 말 있는 구간과 합쳐지면 말 없음으로 보지 않음, 20Hz 아래 쿵도 낮춤, 말소리 위에 켜도 목소리는 그대로(D-140 4·5차)', () => {
  // 말소리 4.2~4.6초, 쉼 4.6~4.9초에 목소리 대역(300~2000Hz) 스침과 아주 낮은 쿵(8Hz 반 주기)
  const x = scene(10, []);
  // 스침: 흰 잡음을 이동 평균 두 개의 차(약 0.5~4kHz)로 — 주기가 없는 잡음(목소리로 보이지 않음)
  { const h = hiss(x.length, -14, 13), ma = (i, k) => { let v = 0; for (let j = 0; j < k; j++) v += h[i - j]; return v / k; }; for (let i = Math.round(4.65 * SR); i < Math.round(4.85 * SR); i++) x[i] += ma(i, 12) - ma(i, 100); }
  for (let i = Math.round(4.66 * SR); i < Math.round(4.72 * SR); i++) x[i] += 0.3 * Math.sin((Math.PI * (i - 4.66 * SR)) / (0.06 * SR));
  const a = Math.round(4.64 * SR), b = Math.round(4.86 * SR);
  const plain = burstSuppress(x, SR, [[a, b]]), quiet = burstSuppress(x, SR, [[a, b, true]]);
  assert.equal(quiet.stats.quiet, 1); assert.equal(plain.stats.quiet, 0);
  const body = (y) => bandDb(y, 4.66, 4.84, 300, 2000), deep = (y) => bandDb(y, 4.64, 4.76, 0, 60);
  const cutPlain = body(x) - body(plain.y), cutQuiet = body(x) - body(quiet.y);
  // 5차: 목소리처럼 보이는 프레임(다섯 중 둘 이상 점수 0.5)은 보호하므로 잡음 스침도 일부는 보통 천장 — 말소리 보호가 먼저
  assert.ok(cutQuiet >= 6 && cutQuiet > cutPlain + 3, `몸통: 말 없음 −${cutQuiet.toFixed(1)}dB, 보통 −${cutPlain.toFixed(1)}dB`);
  assert.ok(deep(x) - deep(plain.y) >= 10, `20Hz 아래 쿵 −${(deep(x) - deep(plain.y)).toFixed(1)}dB`);
  // 어느 대역도 커지지 않고, 구간 밖은 표본까지 같다
  for (const [lo, hi] of [[0, 250], [250, 2000], [2000, 20000]]) assert.ok(bandDb(quiet.y, 4.5, 5.0, lo, hi) <= bandDb(x, 4.5, 5.0, lo, hi) + 0.1);
  for (let i = 0; i < x.length; i += 7) if (i < a - 480 - 512 || i >= b + 480 + 512) assert.equal(quiet.y[i], x[i]);
  // 말 없음 구간과 그냥 구간이 붙으면(합쳐지면) 말 없음으로 보지 않는다 — 말소리를 바닥까지 낮추지 않게
  const mixed = burstSuppress(x, SR, [[a, b, true], [b + 100, b + 4800, false]]);
  assert.equal(mixed.stats.quiet, 0);
  assert.throws(() => validateAudioParams({ burst: { ranges: [{ start_sec: 1, end_sec: 1.2, quiet: 'yes' }] } }), /quiet/);
  validateAudioParams({ burst: { ranges: [{ start_sec: 1, end_sec: 1.2, quiet: true }] } });
  const out = processAudio([x], SR, { burst: { ranges: [{ start_sec: 4.64, end_sec: 4.86, quiet: true }] } });
  assert.ok(out.pipeline.some((s) => s.includes('말 없음 1')), out.pipeline.join(' / '));
  // D-140 5차: 말소리 위에 잘못 켜도 목소리 프레임은 보통 천장 — 목소리 대역(100~2000Hz)이 보통과 1dB 안(4차는 바닥까지 낮춰 말소리가 지워졌다)
  const sa = Math.round(4.25 * SR), sb = Math.round(4.55 * SR);
  const onSpeechQ = burstSuppress(x, SR, [[sa, sb, true]]), onSpeechP = burstSuppress(x, SR, [[sa, sb]]);
  const voice = (y) => bandDb(y, 4.27, 4.53, 100, 2000);
  assert.ok(Math.abs(voice(onSpeechQ.y) - voice(onSpeechP.y)) < 1, `말소리 위 말 없음: 보통 대비 ${(voice(onSpeechP.y) - voice(onSpeechQ.y)).toFixed(2)}dB`);
  assert.ok(onSpeechQ.stats.quiet_voiced_frames > 0.8 * onSpeechQ.stats.quiet_frames, JSON.stringify(onSpeechQ.stats));
  // 목소리 기본음 아래(70Hz 아래)를 바닥까지 낮추는 것은 기본음(150Hz)·배음을 건드리지 않는다(그것을 끈 것과 0.2dB 안)
  const noSub = burstSuppress(x, SR, [[sa, sb]], { subHz: 1 });
  for (const [lo, hi] of [[140, 160], [290, 310], [100, 2000]]) assert.ok(Math.abs(bandDb(noSub.y, 4.27, 4.53, lo, hi) - bandDb(onSpeechP.y, 4.27, 4.53, lo, hi)) < 0.2, `${lo}~${hi}Hz`);
});

test('BU-4 값 검사·전체 문맥 판단·처리 순서 기록', () => {
  assert.throws(() => validateAudioParams({ burst: { ranges: [{ start_sec: 1, end_sec: 12 }] } }), /10초/);
  assert.throws(() => validateAudioParams({ burst: { ranges: [], from_hz: 100 } }), /from_hz/);
  assert.throws(() => validateAudioParams({ burst: { ranges: [{ start_sec: 2, end_sec: 1 }] } }), /burst/);
  assert.throws(() => validateAudioParams({ burst: { ranges: [], mid: 'yes' } }), /mid/);
  validateAudioParams({ burst: { ranges: [{ start_sec: 1, end_sec: 1.1, auto: true, kind: 'high', rise_db: 30 }], depth_db: 30, from_hz: 2000 } });
  assert.equal(needsFullContext({ burst: { ranges: [{ start_sec: 1, end_sec: 1.2 }] } }), false);
  assert.equal(needsFullContext({ burst: { ranges: [{ start_sec: 1, end_sec: 3 }] } }), true, '1.5초 넘는 구간은 창 경계를 넘을 수 있다');
  const x = scene(6);
  const out = processAudio([x], SR, { burst: { ranges: [{ start_sec: 3.99, end_sec: 4.09 }] } });
  assert.ok(out.pipeline.some((s) => s.includes('burst=40dB 2000Hz↑·몸통 (1구간')), out.pipeline.join(' / '));
  assert.ok(out.stats.burst.cut_db_max > 5);
  // 채널별 값으로도(다른 채널은 원본 그대로)
  const two = processAudio([x, x], SR, { channels: [0, 1], channel_params: [{ burst: { ranges: [{ start_sec: 3.99, end_sec: 4.09 }] } }, null] });
  assert.notDeepEqual(two.channels[0], x);
  assert.deepEqual(two.channels[1], x);
});

test('BU-5 미리듣기 = 렌더(같은 미디어 시각의 표본), 창 처리로 충분', async () => {
  const x = scene(30, [4, 21]); // 뒤쪽에도 지직거림 하나 더
  const n = x.length, raw = Buffer.from(x.buffer);
  const rf = path.join(dir, 'b.f32'), file = path.join(dir, 'b.wav');
  fs.writeFileSync(rf, raw);
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', rf, '-c:a', 'pcm_f32le', file]);
  assert.equal(r.code, 0, r.stderr);
  const p = createProject('bu');
  await addSource(p, file);
  const af = p.clips[0].filters.find((f) => f.id === 'audio_restore');
  Object.assign(af, { enabled: true, params: { ...af.params, burst: { ranges: [{ start_sec: 3.99, end_sec: 4.09 }, { start_sec: 20.99, end_sec: 21.09, auto: true }] } } });
  const pv = await previewAudio(p, { start: 19, duration: 4, outDir: path.join(dir, 'pv') });
  assert.ok(!pv.context?.full_clip, '짧은 구간은 창만 처리');
  const out = path.join(dir, 'b_out.wav');
  await renderProject(p, out);
  const ro = (await decodePcm(out)).channels[0], q = (await decodePcm(pv.files.processed)).channels[0];
  assert.equal(ro.length, n);
  const off = Math.round(pv.start * SR);
  let md = 0;
  for (let k = 0; k < q.length; k++) md = Math.max(md, Math.abs(q[k] - ro[off + k]));
  assert.ok(md <= 2 ** -20, `같은 시각 표본 차 ${md}`);
  // 두 번째 지직거림이 실제로 줄었다
  assert.ok(bandDb(x, 20.97, 21.11, 4000, 20000) - bandDb(ro, 20.97, 21.11, 4000, 20000) >= 15);
  // 후보 찾기(원본 채널 하나만 읽음)
  const sg = await autoBursts(p.sources[0], { channel: 0 });
  assert.equal(sg.channel, 0);
  assert.ok(sg.ranges.some((q2) => q2.start_sec <= 21.04 && q2.end_sec >= 21.04), JSON.stringify(sg.ranges));
  await assert.rejects(() => autoBursts(p.sources[0], { channel: 3 }), /CH4/);
});

test('BU-6 목소리 대역도(mid): 몸통에 솟은 지직거림은 켜면 줄고 끄면 그대로, 주변 말소리 크기의 음절은 남김', () => {
  // 4.00~4.08초에 넓은 대역 지직거림(흰 잡음 −14dBFS — 몸통 300~2000Hz에도 솟음)
  const n = 10 * SR, x = voiced(10, -26), fl = hiss(n, -62, 7), cr = hiss(n, -14, 11);
  for (let i = 0; i < n; i++) x[i] += fl[i] + (i >= 4 * SR && i < 4.08 * SR ? cr[i] : 0);
  const a = Math.round(3.99 * SR), b = Math.round(4.09 * SR);
  const on = burstSuppress(x, SR, [[a, b]]), off = burstSuppress(x, SR, [[a, b]], { mid: false });
  const body = (y) => bandDb(y, 3.97, 4.11, 400, 1600);
  assert.ok(body(x) - body(on.y) >= 4, `켜면 몸통 −${(body(x) - body(on.y)).toFixed(1)}dB`);
  assert.ok(Math.abs(body(x) - body(off.y)) < 0.5, `끄면 몸통 그대로 ${(body(x) - body(off.y)).toFixed(2)}dB`);
  assert.equal(on.stats.mid, true); assert.equal(off.stats.mid, false);
  // 잡소리 없는 말소리 구간을 골라도(실수로) 몸통은 거의 그대로 — 주변 말소리의 큰 쪽 + 3dB까지는 두므로
  const c = Math.round(5.6 * SR), d = Math.round(5.75 * SR);
  const sp = burstSuppress(x, SR, [[c, d]]);
  const dBody = bandDb(x, 5.6, 5.75, 300, 2000) - bandDb(sp.y, 5.6, 5.75, 300, 2000);
  assert.ok(dBody < 1, `말소리만 있는 구간 몸통 −${dBody.toFixed(2)}dB`);
});
