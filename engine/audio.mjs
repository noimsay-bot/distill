// M1 오디오 복구 (DEVELOPMENT_SPEC F-02) — 비생성형 신호 처리만 사용
//
// 처리 순서: 하이패스 → 노치(50/60Hz+고조파) → 파라메트릭 EQ → STFT 스펙트럼 감쇠 → 구간별 바이패스 → 원음 혼합(wet/dry)
//
// 생성 금지 보장:
//  - 스펙트럼 단계의 이득 g(t,f)는 항상 [gmin, 1]로 고정한다. 어떤 주파수 성분도 증폭하지 않고 감쇠만 한다.
//    → 입력에 없는 성분(새 발화·새 음향)이 출력에 생길 수 없다. 무음 입력 → 무음 출력.
//  - 위상은 입력 그대로 쓴다(크기만 줄인다).
//  - 바이쿼드(EQ)는 사용자가 지정한 경우에만 쓰며, 부스트는 사용자 설정값으로만 발생한다(자동 부스트 없음).
//
// 강도(strength 0~100) 매핑 (문서화된 내부 파라미터):
//   최대 감쇠 att_db = 0.30 × strength   (100 → 30 dB, 0 → 처리 없음)
//   과감산 계수 alpha = 1 + strength/100  (1.0 ~ 2.0)
//   음성 대역(300~3400Hz) 보호: 음성이 있는 프레임에서는 감쇠를 min(att_db, 12dB) × (1 - protect)로 제한
//   이득 g = clamp(1 - alpha·N/P, 10^(-att_db/20), 1)   (N: 잡음 파워 추정, P: 신호 파워)
//   구간별 강도(strength_keyframes [{time_sec, strength}], 원본 시각): 있으면 strength 대신 STFT 프레임마다 그 시각의 강도
//   (키프레임 사이 직선 보간, 처음 앞·마지막 뒤는 그 값). 위 식의 att_db·alpha(β)·보호 한도를 프레임마다 다시 정할 뿐 이득 ≤ 1은 그대로.
import { EngineError } from './tools.mjs';

export const AUDIO_ALGORITHM = 'nrs-spectral-attenuation-1';
const N_FFT = 2048;
const HOP = 512; // 75% 겹침, sqrt-Hann 분석/합성 창 → 이득 1이면 완전 재구성

// 채널마다 따로 둘 수 있는 값(channel_params[채널] = 이 키들 중 일부). 없는 키는 공통 값을 쓴다.
// P2 4채널처럼 채널마다 다른 목소리·잡음이 들어 있을 때 채널별로 강도·잡음 샘플 등을 따로 정한다.
export const CHANNEL_KEYS = ['strength', 'strength_keyframes', 'wet', 'highpass_hz', 'notch_hz', 'notch_harmonics', 'eq', 'noise_profile', 'bypass_ranges', 'attack_ms', 'release_ms', 'speech_protect'];
export const channelParams = (p, ci) => ({ ...p, ...(p.channel_params?.[ci] || {}) });
const maxStrength = (p) => (p.strength_keyframes?.length ? Math.max(...p.strength_keyframes.map((k) => k.strength)) : p.strength || 0);
const paramsActive = (p) => (p.wet ?? 100) > 0 && (maxStrength(p) > 0 || (p.highpass_hz || 0) > 0 || (p.notch_hz || 0) > 0 || (p.eq || []).some((b) => b.gain_db));
// 처리하는 채널(channels, 없으면 전부) 중 하나라도 실제로 바꾸면 켜진 것. 채널 수를 모르면 공통 값과 채널별 값을 모두 본다
export function isAudioActive(filter) {
  if (!filter?.enabled) return false;
  const p = filter.params || {};
  const cps = p.channel_params || [];
  const idx = Array.isArray(p.channels) ? p.channels : [...cps.keys(), -1];
  return idx.some((ci) => paramsActive(ci < 0 ? p : channelParams(p, ci)));
}

export function validateAudioParams(p) {
  const bad = (m) => {
    throw new EngineError('BAD_PARAM', m, 2);
  };
  const num = (v, lo, hi, name) => {
    if (v == null) return;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) bad(`${name}는 ${lo}~${hi} 사이 숫자여야 합니다.`);
  };
  num(p.strength, 0, 100, 'strength');
  num(p.wet, 0, 100, 'wet');
  num(p.highpass_hz, 0, 1000, 'highpass_hz');
  num(p.notch_hz, 0, 400, 'notch_hz');
  num(p.notch_harmonics, 0, 8, 'notch_harmonics');
  num(p.attack_ms, 1, 2000, 'attack_ms');
  num(p.release_ms, 1, 5000, 'release_ms');
  num(p.speech_protect, 0, 100, 'speech_protect');
  if (p.algorithm != null && !AUDIO_ALGORITHMS.includes(p.algorithm)) bad(`algorithm은 ${AUDIO_ALGORITHMS.join(', ')} 중 하나여야 합니다.`);
  if (p.channels != null && (!Array.isArray(p.channels) || !p.channels.every((c) => Number.isInteger(c) && c >= 0 && c < 64))) bad('channels는 채널 번호(0부터) 배열이어야 합니다.');
  if (p.notch_hz && ![50, 60].includes(p.notch_hz)) bad('notch_hz는 0(끔), 50, 60 중 하나여야 합니다.');
  for (const b of p.eq || []) {
    num(b.freq_hz, 20, 20000, 'eq.freq_hz');
    num(b.gain_db, -24, 12, 'eq.gain_db');
    num(b.q, 0.1, 20, 'eq.q');
  }
  if (p.noise_profile) {
    const { start_sec, end_sec } = p.noise_profile;
    if (!(end_sec > start_sec && start_sec >= 0)) bad('noise_profile 구간이 올바르지 않습니다.');
    if (end_sec - start_sec < 0.25) bad('잡음 샘플 구간은 0.25초 이상이어야 합니다.');
  }
  for (const r of p.bypass_ranges || []) if (!(r.end_sec > r.start_sec)) bad('bypass_ranges 구간이 올바르지 않습니다.');
  if (p.strength_keyframes != null) {
    if (!Array.isArray(p.strength_keyframes) || p.strength_keyframes.length > 1000) bad('strength_keyframes는 [{time_sec, strength}] 배열이어야 합니다.');
    const seen = new Set();
    for (const k of p.strength_keyframes) {
      if (!k || typeof k !== 'object') bad('strength_keyframes 항목이 올바르지 않습니다.');
      num(k.time_sec, 0, 1e7, 'strength_keyframes.time_sec');
      num(k.strength, 0, 100, 'strength_keyframes.strength');
      if (k.time_sec == null || k.strength == null) bad('strength_keyframes 항목에는 time_sec와 strength가 있어야 합니다.');
      if (seen.has(k.time_sec)) bad(`같은 시각(${k.time_sec}초)에 강도 키프레임이 두 개 있습니다.`);
      seen.add(k.time_sec);
    }
  }
  if (p.channel_params != null) {
    if (!Array.isArray(p.channel_params) || p.channel_params.length > 64) bad('channel_params는 채널별 설정 배열이어야 합니다.');
    for (const [ci, cp] of p.channel_params.entries()) {
      if (cp == null) continue;
      if (typeof cp !== 'object' || Array.isArray(cp)) bad(`channel_params[${ci}]는 설정 객체여야 합니다.`);
      const extra = Object.keys(cp).filter((k) => !CHANNEL_KEYS.includes(k));
      if (extra.length) bad(`채널별로 바꿀 수 없는 값입니다: ${extra.join(', ')}`);
      validateAudioParams({ ...cp, channel_params: null });
    }
  }
}

// ---------------------------------------------------------------- 바이쿼드 (RBJ Audio EQ Cookbook)
function biquad(type, f0, sr, q = 0.707, gainDb = 0) {
  const w = (2 * Math.PI * f0) / sr, c = Math.cos(w), s = Math.sin(w), alpha = s / (2 * q);
  const A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'highpass') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + alpha; a1 = -2 * c; a2 = 1 - alpha; }
  else if (type === 'notch') { b0 = 1; b1 = -2 * c; b2 = 1; a0 = 1 + alpha; a1 = -2 * c; a2 = 1 - alpha; }
  else { b0 = 1 + alpha * A; b1 = -2 * c; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * c; a2 = 1 - alpha / A; }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}
function biquadPass(x, k) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = k.b0 * x[i] + k.b1 * x1 + k.b2 * x2 - k.a1 * y1 - k.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; x[i] = v;
  }
}
// 영위상(forward-backward) 필터: 앞으로 한 번, 뒤로 한 번 → 위상 0, 크기 |H|².
// 위상이 그대로이므로 원음과 섞어도(wet/dry, 바이패스 경계) 저역이 상쇄되지 않는다.
// 양 끝은 홀수 반사(2·x[0] − x[k])로 늘려 시작/끝 과도 응답을 줄인다.
function applyBiquad(x, k, sr) {
  const n = x.length, pad = Math.min(n - 1, sr);
  const e = new Float64Array(n + 2 * pad);
  for (let i = 0; i < pad; i++) { e[i] = 2 * x[0] - x[pad - i]; e[pad + n + i] = 2 * x[n - 1] - x[n - 2 - i]; }
  for (let i = 0; i < n; i++) e[pad + i] = x[i];
  biquadPass(e, k);
  e.reverse();
  biquadPass(e, k);
  e.reverse();
  return Float32Array.from(e.subarray(pad, pad + n));
}
// 설계값은 영위상 두 번 통과(|H|²)를 감안해 사용자 설정과 같은 응답이 되도록 맞춘다:
//  하이패스: 2차 버터워스 한 개 × 2회 = 24dB/oct, 차단 주파수를 0.802배로 내려 설정 주파수에서 −3dB
//  노치: Q × 1.554 → −3dB 폭이 Q30 한 번 통과와 같음
//  EQ: 한 번에 gain/2 dB → 중심 이득 = 설정값
export function preFilters(p, sr) {
  const list = [];
  if (p.highpass_hz > 0) list.push({ name: `highpass ${p.highpass_hz}Hz (zero-phase)`, k: biquad('highpass', p.highpass_hz * 0.802, sr, Math.SQRT1_2) });
  if (p.notch_hz > 0) {
    for (let h = 1; h <= 1 + (p.notch_harmonics || 0); h++) {
      const f = p.notch_hz * h;
      if (f < sr / 2 - 100) list.push({ name: `notch ${f}Hz`, k: biquad('notch', f, sr, 30 * 1.554) });
    }
  }
  for (const b of p.eq || []) if (b.gain_db) list.push({ name: `eq ${b.freq_hz}Hz ${b.gain_db}dB`, k: biquad('peak', b.freq_hz, sr, b.q || 1, b.gain_db / 2) });
  return list;
}

// ---------------------------------------------------------------- FFT (반복형 radix-2)
function makeFft(n) {
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
  return (re, im, inverse) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cos[k], wi = inverse ? sin[k] : -sin[k];
          const ar = re[i + j + half], ai = im[i + j + half];
          const tr = ar * wr - ai * wi, ti = ar * wi + ai * wr;
          re[i + j + half] = re[i + j] - tr; im[i + j + half] = im[i + j] - ti;
          re[i + j] += tr; im[i + j] += ti;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  };
}

// ---------------------------------------------------------------- 흐르는 STFT (긴 파일, D-048)
// 예전에는 클립 전체의 프레임(스펙트럼·파워·평활값)을 배열에 들고 있어 1분 모노에 약 200MB가 들었다(30분 4채널이면 수십 GB).
// 이제 필요한 앞뒤 창만 고리 버퍼에 두고, 출력은 겹쳐 더하면서 끝난 샘플부터 내보낸다. 계산과 더하는 순서는 예전과 같다 → 출력 샘플 동일.
// 앞뒤 pad만큼 0을 붙인 입력(복사하지 않음)의 o번째부터 N개 × 창
function frameInput(x, pad, re, im, win, o, N) {
  const len = x.length;
  for (let i = 0; i < N; i++) { const j = o + i - pad; re[i] = (j >= 0 && j < len ? x[j] : 0) * win[i]; im[i] = 0; }
}
// 겹쳐 더하기: 프레임은 0부터 차례로. 프레임 f를 더하면 f·H 앞 샘플은 끝난 값 → 그만큼 내보내고 앞으로 민다
export function overlapAdd(len, pad, N, H) {
  const y = new Float32Array(len), acc = new Float64Array(N);
  let base = 0; // acc[0] = 패딩 신호의 base번째 샘플
  const flush = (n) => { for (let i = 0; i < n; i++) { const k = base + i - pad; if (k >= 0 && k < len) y[k] = acc[i]; } };
  return {
    add(re, win, norm) {
      for (let i = 0; i < N; i++) acc[i] += re[i] * win[i] * norm;
      flush(H);
      acc.copyWithin(0, H);
      acc.fill(0, N - H);
      base += H;
    },
    finish() { flush(N); return y; },
  };
}
// 프레임 고리 버퍼: 칸을 다시 쓰기 전에 그 칸의 프레임이 아직 필요한지 확인(크기를 잘못 잡으면 결과가 틀리는 대신 멈춘다)
function frameRing(R, make) {
  const slots = Array.from({ length: R }, () => ({ f: -1, ...make() }));
  return {
    slot: (f) => { const s = slots[f % R]; s.f = f; return s; },
    get: (f) => { const s = slots[f % R]; if (s.f !== f) throw new EngineError('INTERNAL', `STFT 버퍼에 프레임 ${f}가 없습니다.`, 5); return s; },
  };
}
// 가운데 정렬 이동 최솟값(bin별, ±d)을 흐르면서: A(k) = k번째 값(bins). k는 줄지 않게 부른다. M = 값 개수.
// 전체 배열 단조 덱(예전 slidingMin)과 bin마다 같은 넣기·빼기 → 같은 값
export function streamingMin(bins, d, M, A) {
  const C = 2 * d + 3;
  const q = new Int32Array(bins * C), h = new Int32Array(bins), t = new Int32Array(bins);
  const out = new Float32Array(bins);
  let next = 0, last = -1;
  return (k) => {
    if (k === last) return out;
    const hi = Math.min(M - 1, k + d);
    for (; next <= hi; next++) {
      const a = A(next);
      for (let b = 0; b < bins; b++) {
        const v = a[b], o = b * C;
        while (t[b] > h[b] && A(q[o + ((t[b] - 1) % C)])[b] >= v) t[b]--;
        q[o + (t[b] % C)] = next;
        t[b]++;
      }
    }
    for (let b = 0; b < bins; b++) {
      const o = b * C;
      while (q[o + (h[b] % C)] < k - d) h[b]++;
      out[b] = A(q[o + (h[b] % C)])[b];
    }
    last = k;
    return out;
  };
}
// v1 최소값 추적: 창 [f−span, f+span] 안에서 lo부터 2칸 간격(lo와 같은 홀짝) 프레임의 최솟값. 홀짝 덱 두 개로 같은 집합의 최솟값
export function parityMin(bins, span, frames, A) {
  const C = span + 3;
  const q = [new Int32Array(bins * C), new Int32Array(bins * C)], h = [new Int32Array(bins), new Int32Array(bins)], t = [new Int32Array(bins), new Int32Array(bins)];
  let next = 0;
  return (f, outArr, scale) => {
    const lo = Math.max(0, f - span), hi = Math.min(frames - 1, f + span);
    for (; next <= hi; next++) {
      const a = A(next), p = next & 1, Q = q[p], T = t[p], Hh = h[p];
      for (let b = 0; b < bins; b++) {
        const v = a[b], o = b * C;
        while (T[b] > Hh[b] && A(Q[o + ((T[b] - 1) % C)])[b] >= v) T[b]--;
        Q[o + (T[b] % C)] = next;
        T[b]++;
      }
    }
    for (const p of [0, 1]) {
      const Q = q[p], T = t[p], Hh = h[p];
      for (let b = 0; b < bins; b++) { const o = b * C; while (Hh[b] < T[b] && Q[o + (Hh[b] % C)] < lo) Hh[b]++; }
    }
    const p = lo & 1, Q = q[p], Hh = h[p];
    for (let b = 0; b < bins; b++) outArr[b] = A(Q[b * C + (Hh[b] % C)])[b] * scale;
    return outArr;
  };
}

// ---------------------------------------------------------------- STFT 스펙트럼 감쇠 (채널 하나)
// opts: { strength, attackMs, releaseMs, speechProtect(0~1), noiseRange:[s0,s1] 샘플 | null }
// opts.strengthAt(샘플 위치) — 구간별 강도. 없으면 opts.strength 하나
export function spectralAttenuate(x, sr, opts) {
  const strength = opts.strengthAt ? opts.strengthMax : opts.strength || 0;
  if (strength <= 0) return { y: Float32Array.from(x), stats: { mode: 'off' } };
  const fft = makeFft(N_FFT);
  const bins = N_FFT / 2 + 1;
  const win = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT)); // sqrt-Hann
  // sqrt-Hann² 합 = N/(2·HOP) → 합성 정규화
  const norm = (2 * HOP) / N_FFT;
  const pad = N_FFT;
  const len = x.length;
  const total = len + 2 * pad;
  const frames = Math.ceil((total - N_FFT) / HOP) + 1;

  // 1) 프레임 파워 스펙트럼(차례로, 필요한 만큼 앞서 계산)
  const fre = new Float64Array(N_FFT), fim = new Float64Array(N_FFT);
  const analyze = (f, p, c) => {
    frameInput(x, pad, fre, fim, win, f * HOP, N_FFT);
    fft(fre, fim, false);
    for (let b = 0; b < bins; b++) { p[b] = fre[b] * fre[b] + fim[b] * fim[b]; if (c) { c[2 * b] = fre[b]; c[2 * b + 1] = fim[b]; } }
  };

  // 2) 잡음 파워 추정
  let mode, noiseAt;
  const span = Math.max(8, Math.round((1.5 * sr) / HOP));
  const ring = frameRing(2 * span + 4, () => ({ p: new Float32Array(bins), c: new Float32Array(bins * 2), s: new Float32Array(bins) }));
  let done = -1; // 계산한 마지막 프레임
  const a = 0.7;
  const ensure = (upto) => {
    for (upto = Math.min(frames - 1, upto); done < upto; ) {
      const f = ++done, sl = ring.slot(f);
      analyze(f, sl.p, sl.c);
      if (!opts.noiseRange) {
        const prev = f > 0 ? ring.get(f - 1).s : null;
        for (let b = 0; b < bins; b++) sl.s[b] = f === 0 ? sl.p[b] : a * prev[b] + (1 - a) * sl.p[b];
      }
    }
  };
  if (opts.noiseRange) {
    // 정적: 지정한 잡음 구간 프레임의 평균 파워
    mode = 'stationary-profile';
    const f0 = Math.max(0, Math.floor((opts.noiseRange[0] + pad) / HOP)), f1 = Math.min(frames - 1, Math.floor((opts.noiseRange[1] + pad - N_FFT) / HOP));
    if (f1 <= f0) throw new EngineError('BAD_PARAM', '잡음 샘플 구간이 클립 범위를 벗어났거나 너무 짧습니다.', 2);
    const prof = new Float32Array(bins), p = new Float32Array(bins);
    for (let f = f0; f <= f1; f++) { analyze(f, p, null); for (let b = 0; b < bins; b++) prof[b] += p[b] / (f1 - f0 + 1); }
    noiseAt = () => prof;
  } else {
    // 비정적: 약 1.5초 창의 최소값 추적(minimum statistics) × 보정 계수
    mode = 'nonstationary-min-tracking';
    const BIAS = 1.5; // 최소값은 평균보다 작으므로 보정
    const pm = parityMin(bins, span, frames, (g) => { ensure(g); return ring.get(g).s; });
    const n = new Float32Array(bins);
    noiseAt = (f) => pm(f, n, BIAS);
  }

  // 3) 이득 계산 (항상 gmin ≤ g ≤ 1). 강도는 프레임마다(구간별 강도), 없으면 하나
  const protect = opts.speechProtect ?? 0.5;
  const curve = (s) => { const attDb = 0.3 * s; return { attDb, alpha: 1 + s / 100, gmin: Math.pow(10, -attDb / 20), speechFloor: Math.pow(10, -(Math.min(attDb, 12) * (1 - protect)) / 20) }; };
  const fixed = curve(strength);
  const { attDb, alpha, gmin } = fixed;
  const bHz = sr / N_FFT;
  const s0 = Math.floor(300 / bHz), s1 = Math.ceil(3400 / bHz);
  const fps = sr / HOP;
  const relCoef = Math.exp(-1 / ((opts.releaseMs || 300) / 1000 * fps)); // 감쇠 쪽으로 천천히
  const attCoef = Math.exp(-1 / ((opts.attackMs || 50) / 1000 * fps)); // 회복 쪽으로 빠르게
  let gPrev = new Float32Array(bins).fill(1);
  let maxGain = 0;
  const re = new Float64Array(N_FFT), im = new Float64Array(N_FFT);
  const ola = overlapAdd(len, pad, N_FFT, HOP);
  const shadow = makeShadow(opts.shadow, len, pad, frames * HOP + N_FFT);
  for (let f = 0; f < frames; f++) {
    ensure(f);
    const n = noiseAt(f), fr = ring.get(f), p = fr.p;
    const { alpha, gmin, speechFloor } = opts.strengthAt ? curve(opts.strengthAt(f * HOP + N_FFT / 2 - pad)) : fixed;
    // 음성 존재 판단: 음성 대역 SNR > 6dB
    let ps = 0, ns = 0;
    for (let b = s0; b <= s1; b++) { ps += p[b]; ns += n[b]; }
    const speech = ns > 0 && ps / ns > 4;
    const g = new Float32Array(bins);
    for (let b = 0; b < bins; b++) {
      let v = p[b] > 0 ? 1 - (alpha * n[b]) / p[b] : 0;
      let floor = gmin;
      if (speech && b >= s0 && b <= s1) floor = Math.max(gmin, speechFloor);
      v = Math.min(1, Math.max(floor, v));
      // 시간 스무딩: 이득이 내려갈 때는 release, 올라갈 때는 attack
      const c = v < gPrev[b] ? relCoef : attCoef;
      g[b] = c * gPrev[b] + (1 - c) * v;
    }
    // 주파수 스무딩(3-bin) — 뮤지컬 노이즈 완화. 평균이므로 1을 넘지 않는다.
    const gs = new Float32Array(bins);
    for (let b = 0; b < bins; b++) {
      const l = g[Math.max(0, b - 1)], r = g[Math.min(bins - 1, b + 1)];
      gs[b] = Math.min(1, (l + 2 * g[b] + r) / 4);
      if (gs[b] > maxGain) maxGain = gs[b];
    }
    gPrev = g;
    shadow?.apply(f * HOP, gs, fft, win, norm, N_FFT);
    // 크기만 줄이고 위상 유지
    const s = fr.c;
    for (let b = 0; b < bins; b++) { re[b] = s[2 * b] * gs[b]; im[b] = s[2 * b + 1] * gs[b]; }
    for (let b = 1; b < bins - 1; b++) { re[N_FFT - b] = re[b]; im[N_FFT - b] = -im[b]; }
    fft(re, im, true);
    ola.add(re, win, norm);
  }
  if (maxGain > 1 + 1e-6) throw new EngineError('SAFETY_VIOLATION', '스펙트럼 이득이 1을 넘었습니다(증폭 금지 위반).', 5);
  const y = ola.finish();
  return { y, shadow: shadow?.result(), stats: { mode, att_db: attDb, alpha, gmin, max_gain: maxGain, n_fft: N_FFT, hop: HOP, ...(opts.strengthAt && { keyframed: true }) } };
}

// 평가용 그림자 필터: 입력에서 계산한 이득을 다른 신호(예: 섞기 전 깨끗한 음성·잡음)에 그대로 적용한다.
// 이득 계산에는 쓰지 않는다. 음성 손상과 잡음 감소를 따로 재는 데만 쓴다(tools/audio-bench.mjs).
function makeShadow(signals, len, pad, total) {
  if (!signals?.length) return null;
  const src = signals.map((x) => { const v = new Float64Array(total); for (let i = 0; i < len; i++) v[i + pad] = x[i]; return v; });
  const outs = signals.map(() => new Float64Array(total));
  return {
    apply(o, gs, fft, win, norm, n) {
      const re = new Float64Array(n), im = new Float64Array(n);
      for (const [k, v] of src.entries()) {
        for (let i = 0; i < n; i++) { re[i] = v[o + i] * win[i]; im[i] = 0; }
        fft(re, im, false);
        for (let b = 0; b <= n / 2; b++) { re[b] *= gs[b]; im[b] *= gs[b]; }
        for (let b = 1; b < n / 2; b++) { re[n - b] = re[b]; im[n - b] = -im[b]; }
        fft(re, im, true);
        for (let i = 0; i < n; i++) outs[k][o + i] += re[i] * win[i] * norm;
      }
    },
    result: () => outs.map((v) => Float32Array.from(v.subarray(pad, pad + len))),
  };
}

// ---------------------------------------------------------------- v2: MCRA 잡음 추정 + log-MMSE(LSA) 이득
// v1과 같은 안전 불변식: 이득 ∈ [floor, 1], 입력 위상 그대로 → 입력에 없는 성분이 생길 수 없다.
// 바뀐 점(v1 대비):
//  - 창: 약 43ms (48kHz에서 2048), 홉 1/4(512). v1과 같은 주파수 해상도.
//  - 이득: 1 − αN/P (순간 파워 차감) 대신 Ephraim–Malah log-spectral amplitude 추정기(1985) +
//    decision-directed 사전 SNR(a = 0.9) + 2단계 보정(TSNR). 순간 파워 요동에 덜 반응한다.
//    (a·창 길이·TSNR은 tools/audio-bench.mjs 비교로 골랐다. 21ms 창·a = 0.98은 음성 보존이 2dB 이상 나빴다)
//  - 잡음 추정(잡음 샘플 없음): 최소값 × 고정 보정(1.5) 대신 Cohen MCRA —
//    평활 파워 S의 1.5초 창 최소값 Smin으로 bin별 음성 존재(S/Smin > 5)를 판단하고,
//    음성이 없을 때만 실제 파워의 재귀 평균(τ 156ms)으로 잡음을 갱신한다(최소값 편향 없음).
//  - 음성 보호: 300~3400Hz 프레임 단위 이진 판정 대신 모든 주파수 bin의 음성 존재 확률 p로 바닥값을 정한다.
//    → 4~8kHz 마찰음(ㅅ·ㅆ·ㅊ·ㅎ)도 보호된다. 바닥 감쇠(dB) = (1−p)·att_db + p·min(att_db,12)·(1−protect)
//  - 강도 매핑은 v1과 같다: 최대 감쇠 att_db = 0.30 × strength. 잡음 과대 추정 β = 1 + strength/200.
export const AUDIO_ALGORITHM_V2 = 'nrs-spectral-attenuation-2';
export const AUDIO_ALGORITHMS = [AUDIO_ALGORITHM, AUDIO_ALGORITHM_V2];

// 지수 적분 E1(x) (Abramowitz–Stegun 5.1.53 / 5.1.56, 상대 오차 < 5e-5)
function expint1(x) {
  if (x < 1) return -Math.log(x) - 0.57721566 + x * (0.99999193 + x * (-0.24991055 + x * (0.05519968 + x * (-0.00976004 + x * 0.00107857))));
  return ((Math.exp(-x) / x) * (x * x + 2.334733 * x + 0.250621)) / (x * x + 3.330657 * x + 1.681534);
}

export function spectralAttenuateV2(x, sr, opts) {
  const strength = opts.strengthAt ? opts.strengthMax : opts.strength || 0;
  if (strength <= 0) return { y: Float32Array.from(x), stats: { mode: 'off' } };
  const N = 2 ** Math.min(13, Math.max(8, Math.round(Math.log2(0.0427 * sr))));
  const H = N / 4;
  const fft = makeFft(N);
  const bins = N / 2 + 1;
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const norm = (2 * H) / N;
  const pad = N;
  const len = x.length;
  const frames = Math.ceil((len + 2 * pad - N) / H) + 1;
  const coef = (tauSec) => Math.exp(-H / (tauSec * sr));

  // 1) 프레임별 스펙트럼, 파워, 평활 파워 S (주파수 [¼ ½ ¼] + 시간 τ 36ms) — 차례로, 필요한 만큼 앞서 계산(흐르는 STFT)
  const fre = new Float64Array(N), fim = new Float64Array(N);
  const analyze = (f, p, c) => {
    frameInput(x, pad, fre, fim, win, f * H, N);
    fft(fre, fim, false);
    for (let b = 0; b < bins; b++) { p[b] = fre[b] * fre[b] + fim[b] * fim[b]; if (c) { c[2 * b] = fre[b]; c[2 * b + 1] = fim[b]; } }
  };
  const as = coef(0.036);
  const lo = Math.ceil(pad / H), hi = Math.floor((pad + len - N) / H);
  const d = Math.max(8, Math.round((0.75 * sr) / H));
  const ring = frameRing(2 * d + lo + 8, () => ({ p: new Float32Array(bins), c: new Float32Array(bins * 2), s: new Float32Array(bins) }));
  let done = -1;
  const ensure = (upto) => {
    for (upto = Math.min(frames - 1, upto); done < upto; ) {
      const f = ++done, sl = ring.slot(f), p = sl.p, s = sl.s;
      analyze(f, p, sl.c);
      const prev = f > 0 ? ring.get(f - 1).s : null;
      for (let b = 0; b < bins; b++) {
        const sf = 0.25 * p[Math.max(0, b - 1)] + 0.5 * p[b] + 0.25 * p[Math.min(bins - 1, b + 1)];
        s[b] = f === 0 ? sf : as * prev[b] + (1 - as) * sf;
      }
    }
  };

  // 2) 잡음 기준: 잡음 샘플(정적 프로파일) 또는 MCRA
  const BMIN = 1.5, DELTA = 5;
  let profile = null, SminAt = null, mode;
  if (opts.noiseRange) {
    mode = 'stationary-profile';
    const f0 = Math.max(0, Math.floor((opts.noiseRange[0] + pad) / H)), f1 = Math.min(frames - 1, Math.floor((opts.noiseRange[1] + pad - N) / H));
    if (f1 <= f0) throw new EngineError('BAD_PARAM', '잡음 샘플 구간이 클립 범위를 벗어났거나 너무 짧습니다.', 2);
    profile = new Float32Array(bins);
    const p = new Float32Array(bins);
    for (let f = f0; f <= f1; f++) { analyze(f, p, null); for (let b = 0; b < bins; b++) profile[b] += p[b] / (f1 - f0 + 1); }
  } else {
    mode = 'nonstationary-mcra';
    // 앞뒤 0 채움이 걸친 프레임은 최솟값 계산에서 뺀다(넣으면 Smin = 0 → 클립 처음·끝 약 1초가 처리되지 않음).
    // 바깥 프레임은 가장 가까운 안쪽 프레임 값을 쓴다.
    if (hi > lo) {
      const min = streamingMin(bins, d, hi - lo + 1, (k) => { ensure(lo + k); return ring.get(lo + k).s; });
      SminAt = (f) => min(Math.min(hi, Math.max(lo, f)) - lo);
    } else {
      const min = streamingMin(bins, d, frames, (k) => { ensure(k); return ring.get(k).s; }); // 창 하나보다 짧은 클립
      SminAt = (f) => min(f);
    }
  }

  // 3) 이득 (항상 floor ≤ g ≤ 1). 강도는 프레임마다(구간별 강도), 없으면 하나
  const protect = opts.speechProtect ?? 0.5;
  const curve = (s) => { const attDb = 0.3 * s; return { attDb, beta: 1 + s / 200, speechAttDb: Math.min(attDb, 12) * (1 - protect) }; };
  const fixed = curve(strength);
  const { attDb, beta } = fixed;
  const A_DD = 0.9, XI_MIN = 10 ** (-25 / 10);
  const ap = coef(0.005), ad = coef(0.156);
  const relCoef = coef((opts.releaseMs || 300) / 1000);
  const attCoef = coef((opts.attackMs || 50) / 1000);
  const lambda = profile ? profile : Float32Array.from(SminAt(0), (v) => v * BMIN);
  const pres = new Float32Array(bins);
  const prevA2 = new Float32Array(bins); // 이전 프레임 추정 크기²(G²·P)
  let gPrev = new Float32Array(bins).fill(1);
  let maxGain = 0;
  const re = new Float64Array(N), im = new Float64Array(N);
  const ola = overlapAdd(len, pad, N, H);
  const shadow = makeShadow(opts.shadow, len, pad, frames * H + N);
  for (let f = 0; f < frames; f++) {
    ensure(f);
    const Smin = profile ? null : SminAt(f);
    const fr = ring.get(f), P = fr.p, s = fr.s;
    const { attDb, beta, speechAttDb } = opts.strengthAt ? curve(opts.strengthAt(f * H + N / 2 - pad)) : fixed;
    const g = new Float32Array(bins);
    for (let b = 0; b < bins; b++) {
      // 음성 존재 지표 → 확률 p(재귀 평활, τ 5ms)
      const ind = profile ? s[b] > (DELTA / BMIN) * profile[b] : s[b] > DELTA * Smin[b];
      pres[b] = ap * pres[b] + (1 - ap) * (ind ? 1 : 0);
      if (!profile) {
        const a = ad + (1 - ad) * pres[b]; // 음성이 있으면 잡음 갱신을 멈춘다
        lambda[b] = a * lambda[b] + (1 - a) * P[b];
      }
      const ln = beta * lambda[b];
      let G = 0;
      if (ln > 0 && P[b] > 0) {
        const gamma = P[b] / ln;
        const xi = Math.max(XI_MIN, (A_DD * prevA2[b]) / ln + (1 - A_DD) * Math.max(gamma - 1, 0));
        const v = Math.max(1e-10, (xi * gamma) / (1 + xi));
        G = Math.min(1, (xi / (1 + xi)) * Math.exp(0.5 * expint1(v)));
        // 2단계(TSNR, Plapous 2006): 이번 프레임 추정으로 사전 SNR을 다시 구해 decision-directed의 한 프레임 지연(말 시작 감쇠)을 줄인다
        const xi2 = Math.max(XI_MIN, G * G * gamma), v2 = Math.max(1e-10, (xi2 * gamma) / (1 + xi2));
        G = Math.min(1, (xi2 / (1 + xi2)) * Math.exp(0.5 * expint1(v2)));
      } else if (P[b] > 0) G = 1; // 잡음 0으로 추정된 bin은 건드리지 않는다
      prevA2[b] = G * G * P[b];
      const floor = 10 ** (-((1 - pres[b]) * attDb + pres[b] * speechAttDb) / 20);
      const v = Math.min(1, Math.max(floor, G));
      const c = v < gPrev[b] ? relCoef : attCoef;
      g[b] = c * gPrev[b] + (1 - c) * v;
    }
    const gs = new Float32Array(bins);
    for (let b = 0; b < bins; b++) {
      const l = g[Math.max(0, b - 1)], r = g[Math.min(bins - 1, b + 1)];
      gs[b] = Math.min(1, (l + 2 * g[b] + r) / 4);
      if (gs[b] > maxGain) maxGain = gs[b];
    }
    gPrev = g;
    shadow?.apply(f * H, gs, fft, win, norm, N);
    const c = fr.c;
    for (let b = 0; b < bins; b++) { re[b] = c[2 * b] * gs[b]; im[b] = c[2 * b + 1] * gs[b]; }
    for (let b = 1; b < bins - 1; b++) { re[N - b] = re[b]; im[N - b] = -im[b]; }
    fft(re, im, true);
    ola.add(re, win, norm);
  }
  if (maxGain > 1 + 1e-6) throw new EngineError('SAFETY_VIOLATION', '스펙트럼 이득이 1을 넘었습니다(증폭 금지 위반).', 5);
  const y = ola.finish();
  return { y, shadow: shadow?.result(), stats: { mode, att_db: attDb, beta, gmin: 10 ** (-attDb / 20), max_gain: maxGain, n_fft: N, hop: H, ...(opts.strengthAt && { keyframed: true }) } };
}

// ---------------------------------------------------------------- 전체 처리
// 구간별 강도: 키프레임(원본 시각) → 샘플 위치의 강도 함수. 키프레임이 없으면 {}(고정 강도 그대로)
export function strengthCurve(keyframes, sr, clipStartSec = 0) {
  if (!keyframes?.length) return {};
  const ks = [...keyframes].sort((a, b) => a.time_sec - b.time_sec).map((k) => [(k.time_sec - clipStartSec) * sr, k.strength]);
  const strengthAt = (i) => {
    if (i <= ks[0][0]) return ks[0][1];
    if (i >= ks.at(-1)[0]) return ks.at(-1)[1];
    let j = 0;
    while (ks[j + 1][0] < i) j++;
    const [t0, s0] = ks[j], [t1, s1] = ks[j + 1];
    return s0 + ((s1 - s0) * (i - t0)) / (t1 - t0);
  };
  return { strengthAt, strengthMax: Math.max(...ks.map((k) => k[1])) };
}
const strengthLabel = (p, st) => (p.strength_keyframes?.length ? `strength 키프레임 ×${p.strength_keyframes.length} (${p.strength_keyframes.map((k) => `${k.time_sec}s:${k.strength}`).join(' ')}${st.att_db != null ? `, ${st.mode}, max ${st.att_db.toFixed(1)}dB` : ', 모두 0'})` : p.strength > 0 ? `strength=${p.strength} (${st.mode}, max ${st.att_db.toFixed(1)}dB)` : 'strength=0');
// channels: Float32Array[] (채널별), sr: 샘플레이트, clipStartSec: 클립이 원본에서 시작하는 시각
export function processAudio(channels, sr, params, opts = {}) {
  const proc = audioProcessor(sr, params, opts);
  const outputs = channels.map((x, ci) => proc.channel(ci, x));
  return { channels: outputs, ...proc.finish() };
}

// 채널 하나씩 처리하는 처리기(긴 파일 렌더는 채널을 하나씩 읽고 처리하고 써서 메모리를 채널 하나 분량으로, D-049).
// channel(ci, x)는 채널 번호 순서대로 부른다. 처리하지 않는 채널은 x 그대로 돌려준다. finish() = pipeline·warnings·stats
export function audioProcessor(sr, params, { clipStartSec = 0 } = {}) {
  validateAudioParams(params);
  const base = { strength: 0, wet: 100, attack_ms: 50, release_ms: 300, speech_protect: 50, ...params };
  // 알고리즘을 지정하지 않은 예전 프로젝트는 v1 그대로(재현성)
  const algorithm = base.algorithm || AUDIO_ALGORITHM;
  const toSample = (sec) => Math.round((sec - clipStartSec) * sr);
  const xfade = Math.round(0.01 * sr); // 바이패스 경계 10ms 크로스페이드
  let stats;
  const channelStats = [], channelPipelines = [];
  let clipIn = 0, clipOut = 0;
  // channels: 처리할 채널 번호(0부터). 없으면 전부. 빠진 채널은 원본 그대로(샘플 동일)
  const only = Array.isArray(base.channels) ? new Set(base.channels) : null;
  const perChannel = Array.isArray(base.channel_params) && base.channel_params.some(Boolean);
  const channel = (ci, x) => {
    if (only && !only.has(ci)) return x;
    // 이 채널의 값 = 공통 값 + 채널별 값(channel_params[ci])
    const p = channelParams(base, ci);
    const filters = preFilters(p, sr);
    const noiseRange = p.noise_profile ? [toSample(p.noise_profile.start_sec), toSample(p.noise_profile.end_sec)] : null;
    if (noiseRange && (noiseRange[0] < 0 || noiseRange[1] > x.length)) throw new EngineError('BAD_PARAM', `잡음 샘플 구간이 클립 범위를 벗어났습니다(CH${ci + 1}).`, 2);
    const wet = p.wet / 100;
    const bypass = (p.bypass_ranges || []).map((r) => [toSample(r.start_sec), toSample(r.end_sec)]);
    let y = x;
    for (const f of filters) y = applyBiquad(y, f.k, sr);
    const keyed = strengthCurve(p.strength_keyframes, sr, clipStartSec);
    const r = (algorithm === AUDIO_ALGORITHM_V2 ? spectralAttenuateV2 : spectralAttenuate)(y, sr, { strength: p.strength, ...keyed, attackMs: p.attack_ms, releaseMs: p.release_ms, speechProtect: p.speech_protect / 100, noiseRange });
    stats = r.stats;
    channelStats[ci] = r.stats;
    channelPipelines.push(`CH${ci + 1}: ${[...filters.filter((f) => f.name).map((f) => f.name), strengthLabel(p, r.stats), p.bypass_ranges?.length ? `bypass ×${p.bypass_ranges.length}` : null, `wet=${p.wet}%`].filter(Boolean).join(' · ')}`);
    y = r.y;
    const o = new Float32Array(x.length);
    for (let i = 0; i < x.length; i++) {
      // 구간별 바이패스(원음), 경계는 선형 크로스페이드
      let w = wet;
      for (const [a, b] of bypass) {
        if (i >= a - xfade && i < b + xfade) {
          const d = i < a ? (a - i) / xfade : i >= b ? (i - b + 1) / xfade : 0;
          w = Math.min(w, wet * Math.min(1, d));
        }
      }
      o[i] = w * y[i] + (1 - w) * x[i];
      if (Math.abs(x[i]) >= 1) clipIn++;
      if (Math.abs(o[i]) >= 1) clipOut++;
    }
    return o;
  };
  return { channel, finish: () => finishAudio() };
  function finishAudio() {
    // 채널별 값이 있으면 채널마다 한 줄, 없으면 예전과 같은 한 줄(보고서 호환)
    const p = base;
    const filters = preFilters(p, sr);
    const pipeline = perChannel ? [`${algorithm} 채널별`, ...channelPipelines] : [
      ...filters.filter((f) => f.name).map((f) => f.name),
      maxStrength(p) > 0 && stats ? `${algorithm} ${strengthLabel(p, stats)}` : null,
      p.bypass_ranges?.length ? `bypass ranges ×${p.bypass_ranges.length}` : null,
      `wet=${p.wet}%`,
    ].filter(Boolean);
    const warnings = [];
    if (clipOut > 0) warnings.push({ code: 'OUTPUT_CLIPPING', message: `출력에 클리핑 샘플 ${clipOut}개(0dBFS 이상)가 있습니다. EQ 부스트를 줄이세요.` });
    if ((p.notch_hz || 0) > 0 && (p.notch_harmonics || 0) >= 1) warnings.push({ code: 'NOTCH_SPEECH_OVERLAP', message: `노치 고조파(${p.notch_hz * 2}Hz 이상)는 남성 목소리 기본음(약 85~180Hz)과 겹쳐 음성 성분도 깎을 수 있습니다. 험이 실제로 있을 때만 쓰세요.` });
    if (clipIn > 0) warnings.push({ code: 'SOURCE_CLIPPING', message: `원본에 이미 클리핑된 샘플 ${clipIn}개가 있습니다. 잘린 파형은 복구할 수 없습니다.` });
    return { pipeline, warnings, stats: { ...stats, algorithm, clip_in: clipIn, clip_out: clipOut, ...(perChannel && { channels: channelStats.map((s, ci) => s && { channel: ci + 1, mode: s.mode, att_db: s.att_db, max_gain: s.max_gain }).filter(Boolean) }) } };
  }
}

// 제거된 성분(원본 − 결과): 무엇을 덜어냈는지 따로 듣기
export const removedComponent = (dry, out) => dry.map((x, c) => Float32Array.from(x, (v, i) => v - out[c][i]));

// 파형 요약(화면용): bucket 개수만큼 [min,max]
export function waveformPeaks(x, buckets = 1000) {
  const n = Math.max(1, Math.floor(x.length / buckets));
  const peaks = [];
  for (let i = 0; i < x.length; i += n) {
    let lo = 0, hi = 0;
    for (let j = i; j < Math.min(x.length, i + n); j++) { if (x[j] < lo) lo = x[j]; if (x[j] > hi) hi = x[j]; }
    peaks.push([Number(lo.toFixed(4)), Number(hi.toFixed(4))]);
  }
  return peaks;
}

// 지연 측정(샘플): 원본 대비 결과의 상호상관 최대 위치(±maxLag)
export function measureLagSamples(a, b, maxLag = 2400) {
  const n = Math.min(a.length, b.length);
  let best = 0, bv = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let s = 0;
    for (let i = maxLag; i < n - maxLag; i += 7) s += a[i] * b[i + lag];
    if (s > bv) { bv = s; best = lag; }
  }
  return best;
}
