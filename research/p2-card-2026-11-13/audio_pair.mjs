// 0001P4: CH2(카메라 마이크)를 복구해 CH1(슈어 마이크) 수준에 얼마나 가까워지는지 — 같은 화자를 동시에 녹음한 실제 자료.
// 생성 없음: 엔진의 신호 처리(잡음 감쇠·잔향 줄임·톤 맞추기 EQ/음량, 선택적으로 마스크형 분리)만. 원본 카드는 읽기만(채널 WAV는 p2-test/에 뽑아 둔 사본).
// 처리 = 앱과 같은 엔진 렌더(renderProject, 보고서 포함). 측정은 CH1을 기준으로(시간 차 맞춤):
//   SI-SDR(척도 불변, 높을수록 CH1과 같은 파형), 음색 차(말소리 평균 스펙트럼 1/3옥타브 100Hz~8kHz, 전체 음량 차 뺀 RMS dB),
//   바닥 잡음(0.1초 창 RMS 아래 10%)·말소리(위 10%)·그 차, LUFS.
// 사용: node research/p2-card-2026-11-13/audio_pair.mjs [--only v0,v1,...]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { speechLtas } from '../../engine/audio_match.mjs';
import { autoAudio } from '../../engine/auto.mjs';
import { measureLoudness } from '../../engine/loudness.mjs';
import { decodePcm } from '../../engine/pcm.mjs';
import { addSource, createProject } from '../../engine/project_store.mjs';
import { renderProject } from '../../engine/render.mjs';
import { findDeepFilter } from '../../engine/separation.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../../p2-test/20261113');
const CH1 = path.join(OUT, '0001P4_ch1.wav'), CH2 = path.join(OUT, '0001P4_ch2.wav');
const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : null; };
const MEASURE_ONLY = process.argv.includes('--measure-only'); // 이미 만든 결과 파일을 다시 재기만
const ONLY = (arg('only') || '').split(',').filter(Boolean);
const resFile = path.join(HERE, 'result-0001P4-audio.json');
const results = fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile, 'utf8')) : {};
const keep = () => fs.writeFileSync(resFile, JSON.stringify(results, null, 2));
const SR = 48000;

const ref = (await decodePcm(CH1, {})).channels[0];
const refL = speechLtas(ref, SR);

function lagOf(a, b) { // b가 a보다 늦은 표본 수(60~90초 구간)
  const s0 = 60 * SR, n = 30 * SR;
  let best = -Infinity, lag = 0;
  for (let L = -4800; L <= 4800; L += 8) { let e = 0; for (let i = s0; i < s0 + n; i += 8) e += a[i] * b[i + L]; if (e > best) { best = e; lag = L; } }
  for (let L = lag - 8; L <= lag + 8; L++) { let e = 0; for (let i = s0; i < s0 + n; i += 2) e += a[i] * b[i + L]; if (e > best) { best = e; lag = L; } }
  return lag;
}
const db = (x) => Math.round(10 * 20 * Math.log10(Math.max(x, 1e-9))) / 10;
function levels(x) {
  const w = 4800, r = [];
  for (let i = 0; i + w <= x.length; i += w) { let e = 0; for (let k = i; k < i + w; k++) e += x[k] * x[k]; r.push(Math.sqrt(e / w)); }
  r.sort((p, q) => p - q);
  const floor = db(r[Math.floor(r.length * 0.1)]), speech = db(r[Math.floor(r.length * 0.9)]);
  return { floor_db: floor, speech_db: speech, speech_minus_floor_db: Math.round((speech - floor) * 10) / 10 };
}
function measure(y) {
  const lag = lagOf(ref, y);
  const n = Math.min(ref.length, y.length - Math.max(0, lag)) - Math.max(0, -lag);
  let rr = 0, ry = 0;
  for (let i = Math.max(0, -lag); i < n; i++) { rr += ref[i] * ref[i]; ry += ref[i] * y[i + lag]; }
  const g = ry / rr;
  let es = 0, en = 0;
  for (let i = Math.max(0, -lag); i < n; i++) { const t = g * ref[i], d = y[i + lag] - t; es += t * t; en += d * d; }
  const L = speechLtas(y, SR);
  let timbre = null;
  if (L && refL) {
    const ks = [];
    // 100Hz~8kHz(말소리 대역 — 톤 맞추기는 80Hz~12kHz만 맞춘다. 처음엔 40Hz~20kHz 전부를 봐서 80Hz 아래 차가 숫자를 덮었다)
    for (let k = 0; k < L.db.length; k++) { const hz = 40 * Math.pow(500, k / (L.db.length - 1)); if (hz >= 100 && hz <= 8000) ks.push(k); }
    const d = ks.map((k) => L.db[k] - refL.db[k]), m = d.reduce((a, b) => a + b, 0) / d.length;
    timbre = Math.round(10 * Math.sqrt(d.reduce((a, b) => a + (b - m) ** 2, 0) / d.length)) / 10;
  }
  return { lag_samples: lag, si_sdr_db: Math.round(10 * 10 * Math.log10(es / en)) / 10, timbre_vs_ch1_db: timbre, ...levels(y), lufs: measureLoudness([y], SR).integrated_lufs };
}

results.ch1 = { ...levels(ref), lufs: measureLoudness([ref], SR).integrated_lufs };
console.log('CH1(기준)', JSON.stringify(results.ch1));

const auto = await autoAudio({ path: CH2, metadata: { has_audio: true, duration: 190 } });
const { channels, ...base } = auto.params;
results.auto = { params: base, measured: auto.measured };
console.log('자동 제안', JSON.stringify(base));
const match = { ref_path: CH1, ref_channel: 0, amount: 100, level: true };
const hasDfn = !!findDeepFilter();
const VARIANTS = {
  v0_original: null,
  v1_auto: { ...base },
  v2_auto_match: { ...base, match },
  v3_auto_dereverb_match: { ...base, dereverb: 50, match },
  ...(hasDfn && { v4_dfn_match: { ...base, separation: { engine: 'dfn3', strength: 80, mode: 'mask' }, match }, v5_dfn_dereverb_match: { ...base, dereverb: 50, separation: { engine: 'dfn3', strength: 80, mode: 'mask' }, match } }),
  // 사용자 청취(11-13): 6번(분리)처럼 음성만 강조하되 주변 소리는 옵션으로 조금 — 분리 뒤 겹친 억제(잡음 감쇠·게이트)는 끄고,
  // 주변 소리 남김 = 원음 혼합(wet): 빼낸 성분(원본 − 처리)을 (1 − wet) 만큼 다시 섞는다 → 20·log10(1 − wet) dB
  ...(hasDfn && Object.fromEntries([['e1_voice', 100], ['e2_voice_amb24', 94], ['e3_voice_amb18', 87], ['e4_voice_amb12', 75]].map(([k, wet]) => [k, { ...base, strength: 0, gate: 0, wet, separation: { engine: 'dfn3', strength: 80, mode: 'mask' }, match }]))),
};
results.variants ??= {};
for (const [k, params] of Object.entries(VARIANTS)) {
  if (ONLY.length && !ONLY.includes(k)) continue;
  const out = path.join(OUT, `0001P4_ch2_${k}.wav`);
  const t = performance.now();
  let file = CH2, report = null;
  if (params && MEASURE_ONLY && fs.existsSync(out)) file = out;
  else if (params) {
    const p = createProject(k);
    await addSource(p, CH2);
    const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
    Object.assign(f, { enabled: true, params: { ...f.params, ...params } });
    fs.rmSync(out, { force: true });
    report = await renderProject(p, out, { reportPath: out.replace(/\.wav$/, '.restoration_report.json'), overwrite: true });
    file = out;
  }
  const y = (await decodePcm(file, {})).channels[0];
  results.variants[k] = { ...(MEASURE_ONLY ? { ms: results.variants[k]?.ms } : { ms: Math.round(performance.now() - t) }), params, pipeline: report?.audio?.pipeline ?? report?.audio_pipeline ?? null, ...measure(y) };
  keep();
  console.log(k, JSON.stringify(results.variants[k]).slice(0, 400));
}
