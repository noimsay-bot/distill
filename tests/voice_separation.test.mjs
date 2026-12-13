// 학습형 음성 분리(D-073)·음량 단계 회귀 시험
// DeepFilterNet3 실행 파일(app/bin, git 제외)이 없는 곳(CI 등)에서는 엔진이 필요한 시험을 건너뛰고 그 이유를 남긴다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { applySeparation, compressSpeech, levelSpeech, limitPeaks, processAudio, speechGate, validateAudioParams, voicingTrack } from '../engine/audio.mjs';
import { SR, speechLikeV2, steadyNoise } from '../engine/fixtures.mjs';
import { sha256File } from '../engine/hash.mjs';
import { measureLoudness } from '../engine/loudness.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { previewAudio, writeWavF32 } from '../engine/preview.mjs';
import { addSource, createProject, loadProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { deepFilterStartError, DFN_DELAY, dfnSeparate, findDeepFilter, prepareSeparation, probeDeepFilter, verifyDeepFilter } from '../engine/separation.mjs';

const DFN = findDeepFilter();
const needDfn = DFN ? false : 'DeepFilterNet3 실행 파일 없음(app/bin/deep-filter.exe, git 제외) — 엔진 시험 건너뜀';
let dir, wav, speech, noisy;
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const pw = (x, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return s / Math.max(1, b - a); };
const dB = (v) => 10 * Math.log10(v + 1e-30);
const SEP = { algorithm: 'nrs-spectral-attenuation-2', separation: { engine: 'dfn3', strength: 80, mode: 'mask' } };
function lagOf(a, b, L = 960) {
  let best = 0, bv = -Infinity;
  for (let lag = -L; lag <= L; lag++) { let s = 0; for (let i = L; i < a.length - L; i += 4) s += a[i] * b[i + lag]; if (s > bv) { bv = s; best = lag; } }
  return best;
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-septest-'));
  // 작업 폴더 정리 확인은 임시 폴더의 nrs-sep-* 개수로 한다. 공용 임시 폴더를 쓰면 병렬로 도는 다른 시험 파일(실제 분리를 쓰는 통합·미리듣기 시험)의
  // 작업 폴더가 섞여 개수가 틀어졌다(D-082, 전체 실행에서 재현). 이 시험 파일 프로세스만의 임시 폴더로 — os.tmpdir()은 부를 때마다 환경 변수를 읽는다
  const own = path.join(dir, 'tmp');
  fs.mkdirSync(own);
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = own;
  process.env.NRS_SEPARATION_CACHE = path.join(dir, 'cache');
  speech = speechLikeV2(8, { seed: 5, start: 0.03 }); // 맨 앞(0.03초)부터 말
  const nz = steadyNoise(8, { level: 0.02, hum: 0 });
  noisy = Float32Array.from(speech.x, (v, i) => v + nz[i]);
  wav = path.join(dir, 'two.wav');
  writeWavF32(wav, [noisy, Float32Array.from(nz)], SR);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('SEP 꺼짐·강도 0·원음 혼합 0·음량 단계 0 → 원본과 샘플 동일(엔진 없이도)', () => {
  const x = noisy;
  for (const p of [{ separation: { engine: 'none', strength: 80 } }, { separation: { engine: 'dfn3', strength: 0 } }, { level: 0, compress: 0 }, { separation: { engine: 'dfn3', strength: 80 }, wet: 0 }]) {
    const r = processAudio([x], SR, { algorithm: 'nrs-spectral-attenuation-2', ...p });
    assert.ok(same(r.channels[0], x), JSON.stringify(p));
  }
  assert.equal(applySeparation(x, null, SR, { strength: 0 }).y, x);
});

test('SEP 켰는데 엔진 결과가 없으면 거부(다른 엔진으로 대신하지 않음), 잘못된 값 거부', () => {
  assert.throws(() => processAudio([noisy], SR, SEP), (e) => e.code === 'SEPARATION_NOT_PREPARED');
  assert.throws(() => validateAudioParams({ separation: { engine: 'rnnoise', strength: 50 } }), (e) => e.code === 'BAD_PARAM');
  assert.throws(() => validateAudioParams({ separation: { engine: 'dfn3', strength: 50, mode: 'generate' } }), (e) => e.code === 'BAD_PARAM');
  assert.throws(() => validateAudioParams({ limit_db: 3 }), (e) => e.code === 'BAD_PARAM');
});

test('SEP 엔진 미설치·변조 → 실패로 알림(성공처럼 처리 안 함)', async () => {
  const keep = process.env.NRS_DEEP_FILTER;
  try {
    process.env.NRS_DEEP_FILTER = path.join(dir, 'none.exe');
    await assert.rejects(dfnSeparate(noisy, SR), (e) => e.code === 'SEPARATION_ENGINE_MISSING');
    const fake = path.join(dir, 'fake.exe');
    fs.writeFileSync(fake, 'not the verified binary');
    process.env.NRS_DEEP_FILTER = fake;
    await assert.rejects(dfnSeparate(noisy, SR), (e) => e.code === 'SEPARATION_ENGINE_UNVERIFIED');
  } finally {
    if (keep == null) delete process.env.NRS_DEEP_FILTER; else process.env.NRS_DEEP_FILTER = keep;
  }
});

// D-155: 설치본을 받은 PC에 Visual C++ 런타임이 없거나 보안 프로그램이 막으면 이유를 알린다
test('SEP 엔진이 켜지지 않으면 이유를 알림(Visual C++ 런타임 없음, 막힘)', async () => {
  for (const code of [0xC0000135, 0xC0000135 | 0]) assert.match(deepFilterStartError(code).message, /Visual C\+\+ 2015-2022/);
  assert.doesNotMatch(deepFilterStartError(5).message, /Visual C\+\+/);
  const bad = path.join(dir, 'bad.exe');
  fs.writeFileSync(bad, 'not a program');
  await assert.rejects(probeDeepFilter(bad), (e) => e.code === 'SEPARATION_ENGINE_RUNTIME');
  await assert.rejects(probeDeepFilter(process.execPath + '.none'), (e) => e.code === 'SEPARATION_ENGINE_RUNTIME');
});

test('SEP DFN: 길이·시간축 그대로(지연 0), 끝을 무음으로 채우지 않음, 시작·끝 말 보존, 같은 입력 → 같은 출력', { skip: needDfn }, async () => {
  const a = await dfnSeparate(noisy, SR);
  assert.equal(a.d.length, noisy.length);
  assert.equal(lagOf(speech.x, a.d), 0, '지연');
  assert.equal(a.info.delay_samples_48k, DFN_DELAY);
  const { words } = speech.marks;
  const w0 = words[0], w1 = words.at(-1);
  const at = (t) => Math.round(t * SR);
  // 첫 낱말(0.03초 시작)·마지막 낱말: 유성음 에너지가 6dB 넘게 줄지 않음
  for (const [s, e] of [w0, w1]) assert.ok(dB(pw(a.d, at(s), at(e))) - dB(pw(speech.x, at(s), at(e))) > -6, `낱말 ${s.toFixed(2)}~${e.toFixed(2)}초가 깎임`);
  // 마지막 30ms(지연 보정 -D가 잃던 구간)에 소리가 있으면 출력도 0이 아님
  if (pw(speech.x, noisy.length - 1440) > 1e-6) assert.ok(pw(a.d, noisy.length - 1440) > 0, '끝 30ms가 0');
  const b = await dfnSeparate(noisy, SR, { cache: false });
  assert.ok(same(a.d, b.d), '같은 입력인데 출력이 다름');
});

test('SEP DFN: 무음 → 0, 잡음만 → 커지지 않음, 마스크 방식 이득 ≤ 1·원본 위상', { skip: needDfn }, async () => {
  const z = new Float32Array(SR * 3);
  const rz = await dfnSeparate(z, SR);
  assert.ok(rz.d.every((v) => v === 0));
  const nz = steadyNoise(4, { level: 0.03, hum: 0.01, seed: 3 });
  const rn = await dfnSeparate(nz, SR);
  const y = applySeparation(nz, rn.d, SR, { mode: 'mask', strength: 100 });
  assert.ok(y.stats.max_gain <= 1);
  assert.ok(pw(y.y) <= pw(nz), '잡음이 커짐');
  // 엔진이 키우려 한 곳이 있어도 마스크는 원본보다 크게 만들지 않는다: 엔진 출력을 2배로 키워도 결과 = 원본(이득 1로 묶임)
  const big = Float32Array.from(noisy, (v) => 4 * v);
  const m = applySeparation(noisy, big, SR, { mode: 'mask', strength: 100 });
  assert.ok(m.stats.engine_amplified_energy_pct > 50);
  let e = 0; for (let i = 0; i < noisy.length; i++) e += (m.y[i] - noisy[i]) ** 2;
  assert.ok(dB(e / noisy.length) - dB(pw(noisy)) < -60, '마스크가 원본을 키움');
});

test('SEP DFN: 44.1kHz 입력은 48kHz로 바꿔 처리한 뒤 되돌린다(길이·시간축 같음, 보고서에 기록)', { skip: needDfn }, async () => {
  const sr = 44100, n = Math.round(4 * sr), x = new Float32Array(n);
  const s = speechLikeV2(4, { seed: 9 }).x;
  for (let i = 0; i < n; i++) x[i] = s[Math.floor((i * SR) / sr)] + 0.01 * Math.sin(i);
  const r = await dfnSeparate(x, sr);
  assert.equal(r.d.length, n);
  assert.match(r.info.resampled, /44100/);
  assert.ok(Math.abs(lagOf(x, r.d, 441)) <= 1, '지연');
});

test('SEP 선택한 채널만 처리, 다른 채널 샘플 동일·순서·길이 그대로, 렌더 = 미리듣기(클립 전체 문맥), 원본 SHA-256 그대로, 작업 파일 정리', { skip: needDfn }, async () => {
  const p = createProject('sep');
  await addSource(p, wav);
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  f.enabled = true;
  f.params = { ...f.params, algorithm: 'nrs-spectral-attenuation-2', channels: [0], channel_params: [{ separation: { engine: 'dfn3', strength: 70, mode: 'mask' }, level: 50, compress: 30, limit_db: -1, bypass_ranges: [{ start_sec: 6, end_sec: 6.5 }] }, null] };
  // 프로젝트 저장·다시 열기 → 값 그대로
  const pf = path.join(dir, 'sep.project.json');
  saveProject(p, pf);
  const q = loadProject(pf);
  assert.deepEqual(q.clips[0].filters.find((x) => x.id === 'audio_restore').params, f.params);
  const before = await sha256File(wav);
  const work = () => fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith('nrs-sep-')).length;
  const tmpBefore = work();
  const out = path.join(dir, 'out.wav');
  const rep = await renderProject(q, out, { reportPath: path.join(dir, 'out.json') });
  assert.equal(await sha256File(wav), before);
  assert.ok(rep.sources.every((s) => s.unchanged));
  assert.equal(rep.separation.runs.length, 1);
  assert.equal(rep.separation.runs[0].channel, 1);
  const got = await decodePcm(out), src = await decodePcm(wav);
  assert.equal(got.channels.length, 2);
  assert.equal(got.channels[0].length, src.channels[0].length);
  assert.ok(same(got.channels[1], src.channels[1]), 'CH2가 바뀜');
  assert.ok(!same(got.channels[0], src.channels[0]), 'CH1이 처리되지 않음');
  // 바이패스 구간 안(경계 10ms 밖)은 원본 그대로
  const a = Math.round(6.02 * SR), b = Math.round(6.48 * SR);
  assert.ok(same(got.channels[0].subarray(a, b), src.channels[0].subarray(a, b)), '바이패스 구간이 바뀜');
  // 미리듣기 2~5초 = 렌더의 같은 구간(샘플 동일)
  const pv = await previewAudio(q, { start: 2, duration: 3, outDir: path.join(dir, 'pv') });
  assert.equal(pv.context.full_clip, true);
  const pr = await decodePcm(pv.files.processed);
  const s0 = Math.round(2 * SR);
  assert.ok(same(pr.channels[0], got.channels[0].subarray(s0, s0 + pr.channels[0].length)), '미리듣기와 렌더가 다름');
  assert.equal(work(), tmpBefore, 'DFN 작업 폴더가 남음');
  assert.deepEqual(fs.readdirSync(dir).filter((x) => x.startsWith('.')), [], '렌더 작업 파일이 남음');
});

test('SEP 취소 → CANCELLED, 작업 폴더 정리', { skip: needDfn }, async () => {
  await verifyDeepFilter();
  const ac = new AbortController();
  const long = new Float32Array(SR * 60);
  for (let i = 0; i < long.length; i++) long[i] = 0.05 * Math.sin(i * 0.01) * ((i >> 12) & 1);
  const before = fs.readdirSync(os.tmpdir()).filter((x) => /^nrs-sep-/.test(x)).length;
  setTimeout(() => ac.abort(), 300);
  await assert.rejects(dfnSeparate(long, SR, { signal: ac.signal, cache: false }), (e) => e.code === 'CANCELLED');
  assert.equal(fs.readdirSync(os.tmpdir()).filter((x) => /^nrs-sep-/.test(x)).length, before);
});

test('SEP prepareSeparation: 분리를 켠 채널만 엔진을 돌린다', { skip: needDfn }, async () => {
  const r = await prepareSeparation({ ...SEP, channels: [1] }, [noisy, noisy], SR);
  assert.equal(r[0], undefined);
  assert.equal(r[1].d.length, noisy.length);
});

test('DYN 레벨링: 작은 말소리를 목표 쪽으로, 쉼을 말소리 이득보다 더 키우지 않음, 이득 범위 ±12dB', () => {
  const x = Float32Array.from(speech.x, (v) => v * 0.05); // 약 −26dB
  const tr = voicingTrack(x, SR);
  const r = levelSpeech(x, SR, 100, -26, tr);
  assert.ok(r.stats.gain_db_max <= 12 && r.stats.gain_db_min >= -12);
  const sp = [], ps = [];
  for (let f = 0; f < tr.frames; f++) (tr.keep[f] ? sp : ps).push(f);
  const lv = (y, fs) => { let s = 0, n = 0; for (const f of fs) for (let i = f * tr.hopS; i < (f + 1) * tr.hopS; i++) { s += y[i] * y[i]; n++; } return dB(s / n); };
  assert.ok(lv(r.y, sp) - lv(x, sp) > 6, '말소리가 커지지 않음');
  const gainSp = lv(r.y, sp) - lv(x, sp), gainPs = ps.length ? lv(r.y, ps) - lv(x, ps) : 0;
  assert.ok(gainPs <= gainSp + 1, `쉼 이득 ${gainPs} > 말 이득 ${gainSp}`);
  assert.equal(levelSpeech(x, SR, 0).y, x);
});

test('DYN 압축은 줄이기만, 봉우리 제한은 트루피크(BS.1770)를 상한 근처로·넘는 곳 없으면 그대로', () => {
  const x = Float32Array.from(speech.x, (v) => v * 3);
  const c = compressSpeech(x, SR, 100);
  let up = 0; for (let i = 0; i < x.length; i++) if (Math.abs(c.y[i]) > Math.abs(x[i]) + 1e-9) up++;
  assert.equal(up, 0);
  const l = limitPeaks(x, SR, -3);
  assert.ok(l.stats.limited_samples > 0);
  assert.ok(measureLoudness([l.y], SR).true_peak_dbtp <= -3 + 0.5, `트루피크 ${measureLoudness([l.y], SR).true_peak_dbtp}`);
  const small = Float32Array.from(speech.x, (v) => v * 0.1);
  assert.equal(limitPeaks(small, SR, -1).y, small);
});

test('GATE 경계 사례: 크기가 일정한 200Hz 톤은 게이트 50에서 약 12.5dB 줄어든다(지속 발성 판정 한계) — 이어지는 말은 거의 안 줄어듦', () => {
  const tone = Float32Array.from({ length: SR * 4 }, (_, i) => 0.1 * Math.sin((2 * Math.PI * 200 * i) / SR));
  const g = speechGate(tone, SR, 50);
  const att = dB(pw(tone, SR, 3 * SR)) - dB(pw(g.y, SR, 3 * SR));
  assert.ok(att > 11 && att < 13.5, `감쇠 ${att.toFixed(1)}dB`);
  // 쉼이 20~60ms뿐인 이어지는 합성 발화: 게이트가 건 시간이 전체의 15% 미만
  const cont = speechLikeV2(8, { seed: 77, pause: [0.02, 0.06], f0: 200 }).x;
  const gc = speechGate(cont, SR, 50);
  assert.ok(gc.stats.gated_sec / 8 < 0.15, `이어지는 말에 게이트 ${gc.stats.gated_sec}s`);
});

test('AUTO 음성 자동 제안: 모든 음성에 3kHz를 올리지 않고, 측정해서 먹먹할 때만 ±3dB 안에서 EQ', async () => {
  const { autoAudio } = await import('../engine/auto.mjs');
  const muffled = new Float32Array(noisy.length);
  let a = 0, b = 0;
  const k = Math.exp((-2 * Math.PI * 1200) / SR);
  for (let i = 0; i < noisy.length; i++) { a = k * a + (1 - k) * noisy[i]; b = k * b + (1 - k) * a; muffled[i] = b; } // 1.2kHz 2차 저역통과(먹먹함)
  const mf = path.join(dir, 'muffled.wav');
  writeWavF32(mf, [muffled], SR);
  const res = {};
  for (const [name, file] of [['normal', wav], ['muffled', mf]]) {
    const p = createProject(name);
    const src = await addSource(p, file);
    res[name] = await autoAudio(src, { channels: [0] });
    for (const band of res[name].params.eq || []) {
      assert.ok([3000, 250].includes(band.freq_hz) && Math.abs(band.gain_db) <= 3 && band.gain_db !== 0, JSON.stringify(band));
    }
  }
  const boost = (r) => (r.params.eq || []).find((x) => x.freq_hz === 3000)?.gain_db || 0;
  assert.ok(boost(res.muffled) >= 1, `먹먹한 입력에 고역 제안 없음: ${JSON.stringify(res.muffled.measured.tone)}`);
  assert.ok(boost(res.muffled) > boost(res.normal), `normal ${JSON.stringify(res.normal.measured.tone)} muffled ${JSON.stringify(res.muffled.measured.tone)}`);
});
