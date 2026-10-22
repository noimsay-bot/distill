// 음성 복구 비교 평가(D-073) — 자체 DSP 엔진 / 학습형 분리(DeepFilterNet3, 마스크·직접) / RNNoise(Shotcut melt, 비교용)를
// 같은 입력으로 돌리고 수치와 A/B 청취 파일을 남긴다. 전부 로컬·오프라인. 원본 파일은 읽기만 한다.
//
// 사용:
//   node tools/voice-eval.mjs [--out DIR] [--quick] [--real FILE ...] [--pair CAM.wav LAV.wav] [--no-rnnoise]
//   --out   결과 폴더(기본 test-media/voice-eval — git 제외 폴더)
//   --real  정답 없는 실제 녹음(기본: test-media/kakao-1018/011240_original.wav가 있으면 그것). 청취 파일과 무참조 수치만
//   --pair  같은 화자를 동시에 녹음한 카메라 마이크 + 핀/핸드 마이크. 핀 마이크를 기준으로 정렬·음량 맞춤 뒤 SI-SDR·음색 차이
//           (이 자료가 있어야 "근접 마이크에 얼마나 가까운가"를 잴 수 있다 — 없으면 그 판정을 하지 않는다)
//
// 자료(정답 있는 장면)는 **합성 말소리 v2(engine/fixtures.mjs speechLikeV2, 실제 말소리 아님)** + 잡음:
//   Shotcut 내장 실제 효과음 녹음(차 문·벨크로·종이·딸랑이·음악 상자·칼림바·웃음 — 비교 시험에만, 저장소에 넣지 않음) + 합성 도로 잡음·웅성거림·잔향.
//   회귀·비교용이며 실제 한국어 인터뷰 품질을 대신하지 않는다.
// 지표(STFT 1024/256, 48kHz):
//   SI-SDR        정답(마른 음성)과의 척도 불변 신호 대 왜곡비(정렬 ±50ms). 높을수록 좋음
//   NR_talk       말하는 동안(정답 프레임 에너지 > 최대 −35dB) 잡음이 큰 bin(잡음 ≥ 음성 + 6dB)의 입력/출력 에너지 비 — 겹친 잡음 감소
//   NR_pause      말 없는 프레임 전체의 입력/출력 에너지 비 — 말 사이 잡음 감소
//   SpLoss        음성이 큰 bin(음성 ≥ 잡음 + 6dB)에서 출력/정답 에너지 비(dB, 음수 = 말소리가 깎임)
//   Fric          ㅅ·ㅎ 구간 4~10kHz 출력/정답 에너지 비(dB) — 자음 손상(크게 음수) / 잡음 남음(양수)
//   Tail          낱말 끝 150ms 출력/정답(dB) — 말끝 손상
//   Timbre        말 프레임 장기 스펙트럼(1/3옥타브 100Hz~8kHz) 정답과의 RMS 차이(dB, 전체 음량 차이는 뺌)
//   Edge          첫 낱말·마지막 낱말 에너지 출력/정답(dB)
//   ms            처리 시간(분리 엔진 실행 포함), len 출력 샘플 수 = 입력 확인
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processAudio, voicingTrack } from '../engine/audio.mjs';
import { SR, speechLikeV2 } from '../engine/fixtures.mjs';
import { measureLoudness } from '../engine/loudness.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { writeWavF32 } from '../engine/preview.mjs';
import { DFN_VERSION, findDeepFilter, prepareSeparation } from '../engine/separation.mjs';
import { findTool, requireTool } from '../engine/tools.mjs';
import { ENGINE_VERSION } from '../engine/version.mjs';

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const quick = argv.includes('--quick');
const OUT = path.resolve(opt('--out') || 'test-media/voice-eval');
const reals = [];
for (let i = 0; i < argv.length; i++) if (argv[i] === '--real') reals.push(argv[i + 1]);
if (!reals.length && fs.existsSync('test-media/kakao-1018/011240_original.wav')) reals.push('test-media/kakao-1018/011240_original.wav');
const pairI = argv.indexOf('--pair');
const pair = pairI >= 0 ? [argv[pairI + 1], argv[pairI + 2]] : null;
fs.mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- 후보(엔진 설정 = 실제 audio_restore params)
const V2 = 'nrs-spectral-attenuation-2';
const CANDIDATES = {
  orig: null,
  dsp_v2_60: { algorithm: V2, strength: 60 },
  dsp_v2_60_derev60: { algorithm: V2, strength: 60, dereverb: 60 },
  dfn_mask_60: { algorithm: V2, separation: { engine: 'dfn3', strength: 60, mode: 'mask' } },
  dfn_mask_100: { algorithm: V2, separation: { engine: 'dfn3', strength: 100, mode: 'mask' } },
  dfn_direct_100: { algorithm: V2, separation: { engine: 'dfn3', strength: 100, mode: 'direct' } },
  dfn_mask_100_derev60: { algorithm: V2, separation: { engine: 'dfn3', strength: 100, mode: 'mask' }, dereverb: 60 },
  dfn_mask_100_dyn: { algorithm: V2, separation: { engine: 'dfn3', strength: 100, mode: 'mask' }, level: 60, compress: 30, limit_db: -1 },
};
const MELT = findTool('melt');
const useRnnoise = !argv.includes('--no-rnnoise') && !!MELT;

// ---------------------------------------------------------------- 자료
const FF = requireTool('ffmpeg');
const read48 = (f) => { // 비교용 잡음 재료: 48kHz 모노로(제품 경로 아님)
  const b = execFileSync(FF, ['-v', 'error', '-i', f, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
};
const SFX_DIR = MELT ? path.join(path.dirname(MELT), 'share', 'shotcut', 'elements', 'sounds') : null;
const sfx = (name) => { const f = SFX_DIR && path.join(SFX_DIR, `${name}.flac`); return f && fs.existsSync(f) ? read48(f) : null; };
function prng(seed) { let s = seed >>> 0; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
const pw = (x, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return s / Math.max(1, b - a); };
const dB = (v) => 10 * Math.log10(v + 1e-30);
const scaleTo = (x, ref, snr) => { const g = Math.sqrt(pw(ref) / (pw(x) * 10 ** (snr / 10) + 1e-30)); return Float32Array.from(x, (v) => v * g); };
const loopTo = (x, n) => Float32Array.from({ length: n }, (_, i) => x[i % x.length]);
function brown(n, seed) { const r = prng(seed), o = new Float32Array(n); let b = 0; for (let i = 0; i < n; i++) { b = 0.997 * b + 0.04 * (r() * 2 - 1); o[i] = b; } return o; }
function roadNoise(n, seed) {
  const r = prng(seed), o = brown(n, seed);
  let lp = 0, prev = 0, hp = 0;
  for (let i = 0; i < n; i++) {
    const w = r() * 2 - 1; hp = 0.97 * (hp + w - prev); prev = w; lp = 0.6 * lp + 0.4 * hp; // 타이어 쉬익(대략 0.5~3kHz)
    const t = i / SR, swell = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / 7) ** 2 + 1.2 * Math.exp(-(((t % 9) - 5) ** 2) / 1.5); // 지나가는 차
    o[i] = swell * (o[i] + 0.25 * lp);
  }
  return o;
}
function rir(rt60, seed, drr = 0) { // 지수 감쇠 잡음 임펄스 응답(직접음 + 늦은 잔향, DRR dB)
  const len = Math.round(rt60 * SR), r = prng(seed), h = new Float32Array(len);
  const k = (3 * Math.LN10) / rt60;
  let e = 0;
  for (let i = Math.round(0.004 * SR); i < len; i++) { h[i] = (r() * 2 - 1) * Math.exp((-k * i) / SR); e += h[i] * h[i]; }
  const g = Math.sqrt(10 ** (-drr / 10) / e);
  for (let i = 1; i < len; i++) h[i] *= g;
  h[0] = 1;
  return h;
}
function convolve(x, h) { // FFT 겹쳐 더하기
  const N = 1 << Math.ceil(Math.log2(h.length * 2)), B = N - h.length + 1, out = new Float32Array(x.length);
  const fft = (re, im, inv) => {
    for (let i = 1, j = 0; i < N; i++) { let b = N >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
    for (let s = 2; s <= N; s <<= 1) { const a = ((inv ? 2 : -2) * Math.PI) / s; for (let i = 0; i < N; i += s) for (let k = 0; k < s / 2; k++) { const wr = Math.cos(a * k), wi = Math.sin(a * k), p = i + k + s / 2, xr = re[p] * wr - im[p] * wi, xi = re[p] * wi + im[p] * wr; re[p] = re[i + k] - xr; im[p] = im[i + k] - xi; re[i + k] += xr; im[i + k] += xi; } }
    if (inv) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
  };
  const hr = new Float64Array(N), hi = new Float64Array(N); hr.set(h); fft(hr, hi, false);
  for (let o = 0; o < x.length; o += B) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < B && o + i < x.length; i++) re[i] = x[o + i];
    fft(re, im, false);
    for (let i = 0; i < N; i++) { const a = re[i] * hr[i] - im[i] * hi[i]; im[i] = re[i] * hi[i] + im[i] * hr[i]; re[i] = a; }
    fft(re, im, true);
    for (let i = 0; i < N && o + i < x.length; i++) out[o + i] += re[i];
  }
  return out;
}
const add = (...xs) => Float32Array.from(xs[0], (_, i) => xs.reduce((s, x) => s + (x ? x[i] : 0), 0));
function place(n, clips, seed) { // 효과음을 여러 시각에
  const r = prng(seed), o = new Float32Array(n);
  for (const [c, at, g] of clips) { if (!c) continue; const i0 = Math.round(at * SR); for (let i = 0; i < c.length && i0 + i < n; i++) o[i0 + i] += g * c[i]; }
  void r;
  return o;
}

function scenes() {
  const S = quick ? 10 : 16, n = S * SR, list = [];
  const sp = (o = {}) => speechLikeV2(S, o);
  const base = sp({ seed: 21 });
  const ref = base.x;
  list.push({ name: 'clean', desc: '깨끗한 합성 말소리(잡음 없음) — 불필요한 손상 확인', ref, marks: base.marks, noise: new Float32Array(n) });
  // 실내 울림: RT60 0.6초, 직접음 대 잔향 −3dB(먼 마이크) + 약한 공조 잡음
  const wet = convolve(ref, rir(0.6, 5, 3));
  list.push({ name: 'room_reverb', desc: '실내 울림(RT60 0.6s, DRR −3dB) + 공조 잡음 SNR 20dB', ref, marks: base.marks, mixed: add(wet, scaleTo(brown(n, 3), ref, 20)), reverb: true });
  list.push({ name: 'road', desc: '도로 소음(저역 웅웅·타이어·지나가는 차) SNR 3dB', ref, marks: base.marks, noise: scaleTo(roadNoise(n, 9), ref, 3) });
  // 음악·군중: 실제 음악 상자·칼림바 녹음 + 웅성거림(다른 합성 화자 4명, 울림) + 실제 웃음
  const music = sfx('Music Box Ting') || sfx('Kalimba');
  const babble = add(...[31, 41, 51, 61].map((s, k) => convolve(speechLikeV2(S, { seed: s, start: 0.1 * k, pause: [0.05, 0.2], f0: 110 + 30 * k }).x, rir(0.5, s, 6))));
  const laugh = sfx('Laugh');
  const mc = add(music ? scaleTo(loopTo(music, n), ref, 8) : null, scaleTo(babble, ref, 8), laugh ? place(n, [[laugh, 3, 1], [laugh, 9.5, 0.8]], 1) : null);
  list.push({ name: 'music_crowd', desc: `음악(${music ? '실제 녹음 Music Box' : '없음'}) + 웅성거림(합성 4명) + 웃음(${laugh ? '실제 녹음' : '없음'}) 합 SNR 약 4dB`, ref, marks: base.marks, noise: scaleTo(mc, ref, 4) });
  // 충격음·옷 스침: 실제 차 문·벨크로·종이·딸랑이를 말하는 도중과 쉼에
  const im = place(n, [[sfx('Car Door'), 2.1, 1], [sfx('Velcro Rip'), 5.3, 0.7], [sfx('Page Turn'), 8.2, 1], [sfx('Rattle'), 11.0, 0.8], [sfx('Car Door'), 13.7, 0.6]], 2);
  list.push({ name: 'impacts_rustle', desc: '충격음·스침(실제 차 문·벨크로·종이·딸랑이 녹음, 말 도중 포함) + 약한 잡음, 효과음 합 SNR 0dB', ref, marks: base.marks, noise: add(scaleTo(im, ref, 0), scaleTo(brown(n, 4), ref, 25)) });
  // 작은 목소리: 말소리를 −35dBFS 근처로 낮추고 지속 잡음 SNR 0dB
  const small = Float32Array.from(ref, (v) => v * 0.08);
  list.push({ name: 'small_voice', desc: '작은 목소리(말 RMS 약 −46dBFS) + 지속 잡음 SNR 0dB', ref: small, marks: base.marks, noise: scaleTo(add(brown(n, 6), roadNoise(n, 7)), small, 0) });
  // 이어지는 발화: 쉼 거의 없음, 200Hz 근처 긴 모음 섞음
  const cont = sp({ seed: 77, pause: [0.02, 0.06], f0: 200 });
  list.push({ name: 'continuous', desc: '쉼 없이 이어지는 발화(음높이 약 200Hz) + 지속 잡음 SNR 10dB', ref: cont.x, marks: cont.marks, noise: scaleTo(brown(n, 8), cont.x, 10) });
  // 시작·끝: 0.02초에 시작, 끝 직전까지
  const edge = sp({ seed: 88, start: 0.02 });
  list.push({ name: 'edges', desc: '클립 맨 앞(0.02s)과 끝까지 이어진 발화 + 지속 잡음 SNR 10dB', ref: edge.x, marks: edge.marks, noise: scaleTo(brown(n, 10), edge.x, 10) });
  list.push({ name: 'noise_only', desc: '말 없음: 도로 + 음악 + 웅성거림만(새 말소리가 생기는지)', ref: null, marks: null, mixed: add(scaleTo(roadNoise(n, 12), ref, 6), music ? scaleTo(loopTo(music, n), ref, 10) : null, scaleTo(babble, ref, 10)) });
  list.push({ name: 'silence', desc: '완전 무음', ref: null, marks: null, mixed: new Float32Array(n) });
  for (const s of list) if (!s.mixed) s.mixed = add(s.ref, s.noise);
  return list;
}

// ---------------------------------------------------------------- 실행
async function runCandidate(params, x) {
  const t0 = performance.now();
  if (!params) return { y: x, ms: 0 };
  const seps = await prepareSeparation(params, [x], SR);
  const r = processAudio([x], SR, params, { separations: seps });
  return { y: r.channels[0], ms: Math.round(performance.now() - t0), stats: r.stats, pipeline: r.pipeline };
}
function rnnoise(x) { // Shotcut melt의 RNNoise(비교용). 지연은 상호상관으로 맞춘다(제품 경로 아님)
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-rnn-'));
  try {
    const a = path.join(d, 'in.wav'), b = path.join(d, 'out.wav');
    writeWavF32(a, [x], SR);
    const t0 = performance.now();
    execFileSync(MELT, [a, '-filter', 'rnnoise', '-consumer', `avformat:${b}`, 'acodec=pcm_f32le', `ar=${SR}`, 'channels=1', 'vn=1', 'video_off=1'], { stdio: 'ignore' });
    const ms = Math.round(performance.now() - t0);
    const y = read48(b), lag = bestLag(x, y, 4800), o = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) o[i] = y[i + lag] || 0;
    return { y: o, ms, lag };
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
function bestLag(a, b, L) {
  let best = 0, bv = -Infinity;
  for (let lag = -L; lag <= L; lag += 2) { let s = 0; for (let i = L; i < Math.min(a.length, b.length) - L; i += 5) s += a[i] * b[i + lag]; if (s > bv) { bv = s; best = lag; } }
  for (let lag = best - 2; lag <= best + 2; lag++) { let s = 0; for (let i = L; i < Math.min(a.length, b.length) - L; i += 5) s += a[i] * b[i + lag]; if (s > bv) { bv = s; best = lag; } }
  return best;
}

// ---------------------------------------------------------------- 지표
const N = 1024, H = 256, BINS = N / 2 + 1;
const WIN = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
function fftR(re, im) {
  for (let i = 1, j = 0; i < N; i++) { let b = N >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let s = 2; s <= N; s <<= 1) { const a = (-2 * Math.PI) / s; for (let i = 0; i < N; i += s) for (let k = 0; k < s / 2; k++) { const wr = Math.cos(a * k), wi = Math.sin(a * k), p = i + k + s / 2, xr = re[p] * wr - im[p] * wi, xi = re[p] * wi + im[p] * wr; re[p] = re[i + k] - xr; im[p] = im[i + k] - xi; re[i + k] += xr; im[i + k] += xi; } }
}
function spec(x) {
  const F = Math.floor((x.length - N) / H) + 1, P = Array.from({ length: F }, () => new Float32Array(BINS));
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < F; f++) { for (let i = 0; i < N; i++) { re[i] = x[f * H + i] * WIN[i]; im[i] = 0; } fftR(re, im); for (let b = 0; b < BINS; b++) P[f][b] = re[b] * re[b] + im[b] * im[b]; }
  return P;
}
function sisdr(r, e) {
  let d = 0, rr = 0; for (let i = 0; i < r.length; i++) { d += r[i] * e[i]; rr += r[i] * r[i]; }
  const a = d / rr; let t = 0, n = 0; for (let i = 0; i < r.length; i++) { const s = a * r[i]; t += s * s; n += (e[i] - s) ** 2; }
  return dB(t / n);
}
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
function bandRatio(y, s, ivs, lo, hi) {
  const b0 = Math.floor((lo * N) / SR), b1 = Math.ceil((hi * N) / SR), Y = spec(y), S = spec(s);
  let ey = 0, es = 0;
  for (const [a, b] of ivs) for (let f = Math.floor((a * SR) / H); f <= Math.min(Y.length - 1, Math.floor((b * SR - N) / H)); f++) for (let k = b0; k <= b1; k++) { ey += Y[f][k]; es += S[f][k]; }
  return es > 0 ? dB(ey / es) : null;
}
function metrics(sc, y) {
  const m = { len_ok: y.length === sc.mixed.length };
  const L = measureLoudness([y], SR);
  m.lufs = r1(L.integrated_lufs); m.true_peak = r1(L.true_peak_dbtp);
  if (!sc.ref) {
    m.out_dbfs = r1(dB(pw(y))); m.in_dbfs = r1(dB(pw(sc.mixed)));
    let mx = 0; for (const v of y) mx = Math.max(mx, Math.abs(v)); m.max_abs = mx;
    const ti = voicingTrack(sc.mixed, SR), to = voicingTrack(y, SR);
    const vf = (t) => { let v = 0; for (let f = 0; f < t.frames; f++) v += t.voiced[f]; return t.frames ? Math.round((1000 * v) / t.frames) / 10 : 0; };
    m.voiced_pct_in = vf(ti); m.voiced_pct_out = vf(to);
    return m;
  }
  const s = sc.ref, x = sc.mixed, nz = Float32Array.from(x, (v, i) => v - s[i]);
  m.si_sdr = r1(sisdr(s, y));
  const S = spec(s), Nn = spec(nz), X = spec(x), Y = spec(y);
  let smax = 0; const fe = S.map((p) => p.reduce((a, v) => a + v, 0)); for (const v of fe) smax = Math.max(smax, v);
  let xt = 0, yt = 0, xp = 0, yp = 0, ys = 0, ss = 0;
  for (let f = 0; f < S.length; f++) {
    const talk = fe[f] > smax * 10 ** -3.5;
    for (let b = 0; b < BINS; b++) {
      if (talk) {
        if (Nn[f][b] >= 4 * S[f][b]) { xt += X[f][b]; yt += Y[f][b]; }
        if (S[f][b] >= 4 * Nn[f][b]) { ys += Y[f][b]; ss += S[f][b]; }
      } else if (fe[f] < smax * 1e-6) { xp += X[f][b]; yp += Y[f][b]; }
    }
  }
  m.nr_talk = xt > 0 ? r1(dB(xt / (yt + 1e-30))) : null;
  m.nr_pause = xp > 0 ? r1(dB(xp / (yp + 1e-30))) : null;
  m.sp_loss = ss > 0 ? r1(dB(ys / ss)) : null;
  m.fric = r1(bandRatio(y, s, sc.marks.fricatives, 4000, 10000));
  m.tail = r1(bandRatio(y, s, sc.marks.tails, 80, 10000));
  // 음색: 말 프레임 1/3옥타브 장기 스펙트럼
  const bands = []; for (let fc = 100; fc <= 8000; fc *= 2 ** (1 / 3)) bands.push([fc / 2 ** (1 / 6), fc * 2 ** (1 / 6)]);
  const lt = (P) => bands.map(([lo, hi]) => { let e = 0; for (let f = 0; f < P.length; f++) if (fe[f] > smax * 1e-2) for (let b = Math.floor((lo * N) / SR); b <= Math.ceil((hi * N) / SR); b++) e += P[f][b]; return dB(e); });
  const ls = lt(S), ly = lt(Y), dif = ls.map((v, i) => ly[i] - v), mean = dif.reduce((a, v) => a + v, 0) / dif.length;
  m.timbre = r1(Math.sqrt(dif.reduce((a, v) => a + (v - mean) ** 2, 0) / dif.length));
  const w = sc.marks.words;
  m.edge_first = r1(bandRatio(y, s, [w[0]], 80, 10000));
  m.edge_last = r1(bandRatio(y, s, [w.at(-1)], 80, 10000));
  return m;
}
// 정답 없는 실제 녹음: 원본에서 말 구간(voicingTrack keep)·쉼을 정하고 같은 구간의 입력 대비 출력 레벨
function realMetrics(x, y, tr) {
  let sx = 0, sy = 0, px = 0, py = 0;
  for (let f = 0; f < tr.frames; f++) for (let i = f * tr.hopS; i < Math.min(x.length, (f + 1) * tr.hopS); i++) { if (tr.keep[f]) { sx += x[i] * x[i]; sy += y[i] * y[i]; } else { px += x[i] * x[i]; py += y[i] * y[i]; } }
  const L = measureLoudness([y], SR);
  return { speech_change_db: r1(dB(sy / (sx + 1e-30))), pause_change_db: px > 0 ? r1(dB(py / (px + 1e-30))) : null, lufs: r1(L.integrated_lufs), true_peak: r1(L.true_peak_dbtp), len_ok: y.length === x.length };
}

// ---------------------------------------------------------------- 본문
const sha = (x) => crypto.createHash('sha256').update(Buffer.from(x.buffer, x.byteOffset, x.byteLength)).digest('hex').slice(0, 16);
const report = { tool: 'tools/voice-eval.mjs', engine_version: ENGINE_VERSION, separation_engine: findDeepFilter() ? DFN_VERSION : '없음', rnnoise: useRnnoise ? 'Shotcut melt rnnoise 필터(비교용)' : '미실행', date: new Date().toISOString(), host: `${os.cpus()[0]?.model} ×${os.cpus().length}`, candidates: CANDIDATES, scenes: [], real: [], pair: null, note: '정답 있는 장면은 합성 말소리 v2 — 회귀·비교용. 실제 인터뷰 품질·근접 마이크 수준 판정에 쓰지 않는다.' };
const cands = Object.entries(CANDIDATES).filter(([, p]) => !p?.separation || findDeepFilter());
for (const sc of scenes()) {
  const dir = path.join(OUT, sc.name);
  fs.mkdirSync(dir, { recursive: true });
  writeWavF32(path.join(dir, '00_input.wav'), [sc.mixed], SR);
  if (sc.ref) writeWavF32(path.join(dir, '00_reference_clean.wav'), [sc.ref], SR);
  const row = { name: sc.name, desc: sc.desc, input_sha256_16: sha(sc.mixed), results: {} };
  const runs = [...cands.map(([k, p]) => [k, () => runCandidate(p, sc.mixed)]), ...(useRnnoise ? [['rnnoise', async () => rnnoise(sc.mixed)]] : [])];
  for (const [k, fn] of runs) {
    const r = await fn();
    row.results[k] = { ms: r.ms, ...(r.lag != null && { aligned_lag: r.lag }), ...metrics(sc, r.y), ...(r.stats?.separation && { engine_amplified_energy_pct: r.stats.separation.engine_amplified_energy_pct }) };
    if (k !== 'orig') { writeWavF32(path.join(dir, `${k}.wav`), [r.y], SR); writeWavF32(path.join(dir, `${k}_removed.wav`), [Float32Array.from(sc.mixed, (v, i) => v - r.y[i])], SR); }
  }
  report.scenes.push(row);
  console.log(`\n[${sc.name}] ${sc.desc}`);
  console.table(Object.fromEntries(Object.entries(row.results).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([kk]) => !['len_ok'].includes(kk)))])));
}
for (const f of reals) {
  const pcm = await decodePcm(f, {});
  const dir = path.join(OUT, 'real_' + path.basename(f).replace(/\W+/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const fileSha = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  for (const [ci, x0] of pcm.channels.entries()) {
    if (pcm.sampleRate !== SR) { console.log(`${f}: ${pcm.sampleRate}Hz — 이 평가는 48kHz 자료만`); break; }
    const x = x0, tr = voicingTrack(x, SR), row = { file: f, channel: ci + 1, sha256: fileSha, seconds: r1(x.length / SR), results: {} };
    writeWavF32(path.join(dir, `ch${ci + 1}_00_input.wav`), [x], SR);
    for (const [k, p] of cands) {
      const r = await runCandidate(p, x);
      row.results[k] = { ms: r.ms, ...realMetrics(x, r.y, tr) };
      if (k !== 'orig') { writeWavF32(path.join(dir, `ch${ci + 1}_${k}.wav`), [r.y], SR); writeWavF32(path.join(dir, `ch${ci + 1}_${k}_removed.wav`), [Float32Array.from(x, (v, i) => v - r.y[i])], SR); }
    }
    if (useRnnoise) { const r = rnnoise(x); row.results.rnnoise = { ms: r.ms, aligned_lag: r.lag, ...realMetrics(x, r.y, tr) }; writeWavF32(path.join(dir, `ch${ci + 1}_rnnoise.wav`), [r.y], SR); }
    report.real.push(row);
    console.log(`\n[실제 ${f} CH${ci + 1}] 정답 없음 — 말 구간/쉼 레벨 변화(dB)`);
    console.table(row.results);
  }
  const after = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  if (after !== fileSha) throw new Error(`원본이 바뀌었습니다! ${f}`);
  report.real.filter((r) => r.file === f).forEach((r) => (r.sha256_after = after));
}
if (pair) {
  const cam = (await decodePcm(pair[0], {})).channels[0], lav = (await decodePcm(pair[1], {})).channels[0];
  const lag = bestLag(cam, lav, Math.round(0.5 * SR)), n = Math.min(cam.length, lav.length - Math.max(0, lag));
  const ref = Float32Array.from({ length: n }, (_, i) => lav[i + lag] || 0), x = cam.subarray(0, n);
  const sc = { name: 'pair', mixed: x, ref, marks: { fricatives: [], tails: [], words: [[0, n / SR]] } };
  report.pair = { cam: pair[0], lav: pair[1], lag_samples: lag, results: {} };
  for (const [k, p] of cands) { const r = await runCandidate(p, x); report.pair.results[k] = { si_sdr_vs_lav: r1(sisdr(ref, r.y)), timbre_vs_lav: metrics(sc, r.y).timbre }; }
  console.table(report.pair.results);
}
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
console.log(`\n결과: ${OUT}${path.sep}report.json (장면별 폴더에 입력·정답·후보·제거 성분 WAV)`);
