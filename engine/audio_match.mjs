// 음성 톤 맞추기(D-068): 다른 때·다른 곳에서 녹음한 음성(예: 리포트 녹음 뒤 한 문장만 다시 읽음)을 기준 음성의 음색·크기에 맞춘다.
// 방법(신호 처리만, 소리를 만들지 않음 — EQ와 음량 조절):
//  1) 기준·대상 각각 말소리 구간만(목소리 주기성, voicingTrack) 평균 스펙트럼(LTAS)을 잰다(4096점 창 ≈ 85ms, 1/3옥타브로 부드럽게).
//  2) EQ 곡선 = 기준 − 대상(dB), 80Hz~12kHz에서만(밖은 0으로 이어짐), ±12dB로 제한, × 강도(amount%).
//  3) 음량: EQ를 건 대상의 말소리 평균 파워를 기준과 같게(±20dB 제한, × 강도). level=false면 EQ만.
//  4) 대상 전체에 시간에 따라 바뀌지 않는 필터 하나로 적용(같은 창 크기 STFT, 고정 이득) — 문장 안에서 음색이 출렁이지 않는다.
// 곡선과 음량은 미리듣기·렌더 모두 같은 값을 쓰도록 렌더/미리듣기 전에 클립 전체(최대 앞 180초)로 한 번 잰다(prepareMatch).
import fs from 'node:fs';
import path from 'node:path';
import { decodePcm } from './pcm.mjs';
import { voicingTrack } from './audio.mjs';
import { EngineError } from './tools.mjs';

const N_LTAS = 4096;
const CURVE_POINTS = 120; // 40Hz~20kHz 로그 간격
const curveHz = (k) => 40 * Math.pow(20000 / 40, k / (CURVE_POINTS - 1));

function hannFft(N) {
  const levels = Math.log2(N), rev = new Uint32Array(N);
  for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b); rev[i] = r; }
  const cos = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / N)), sin = Float64Array.from({ length: N / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / N));
  return (re, im, inverse) => {
    for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1, step = N / size;
      for (let i = 0; i < N; i += size) for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = cos[k], wi = inverse ? sin[k] : -sin[k], ar = re[i + j + half], ai = im[i + j + half];
        const tr = ar * wr - ai * wi, ti = ar * wi + ai * wr;
        re[i + j + half] = re[i + j] - tr; im[i + j + half] = im[i + j] - ti; re[i + j] += tr; im[i + j] += ti;
      }
    }
    if (inverse) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
  };
}

// 말소리 구간 평균 스펙트럼 → 로그 간격 점의 dB(1/3옥타브 평균) + 말소리 평균 파워(dB)
export function speechLtas(x, sr) {
  const tr = voicingTrack(x, sr);
  const N = N_LTAS, H = N / 4, bins = N / 2 + 1, fft = hannFft(N);
  const win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const acc = new Float64Array(bins);
  let frames = 0, pw = 0, pn = 0;
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let o = 0; o + N <= x.length; o += H) {
    const c = Math.floor((o + N / 2) / tr.hopS);
    if (!tr.frames || !tr.keep[Math.min(tr.frames - 1, c)]) continue;
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * win[i]; im[i] = 0; }
    fft(re, im, false);
    for (let b = 0; b < bins; b++) acc[b] += re[b] * re[b] + im[b] * im[b];
    frames++;
  }
  for (let f = 0; f < tr.frames; f++) if (tr.keep[f]) { const a = f * tr.hopS; for (let i = a; i < Math.min(x.length, a + tr.hopS); i++) pw += x[i] * x[i]; pn += Math.min(tr.hopS, x.length - a); }
  if (frames < 5) return null;
  const db = new Float64Array(CURVE_POINTS);
  for (let k = 0; k < CURVE_POINTS; k++) {
    const fc = curveHz(k), lo = Math.max(1, Math.floor((fc / Math.pow(2, 1 / 6) * N) / sr)), hi = Math.min(bins - 1, Math.ceil((fc * Math.pow(2, 1 / 6) * N) / sr));
    let s = 0, n = 0;
    for (let b = lo; b <= hi; b++) { s += acc[b] / frames; n++; }
    db[k] = 10 * Math.log10(s / Math.max(1, n) + 1e-20);
  }
  return { db, speech_power_db: 10 * Math.log10(pw / Math.max(1, pn) + 1e-20), speech_sec: Math.round((pn / sr) * 10) / 10, frames };
}

// 기준·대상 LTAS → EQ 곡선(dB, 점마다)·음량(dB)
export function matchCurve(ref, tgt, amount = 100, level = true) {
  const a = Math.max(0, Math.min(1, amount / 100));
  const raw = Array.from(ref.db, (v, k) => v - tgt.db[k]);
  // 80Hz~12kHz 밖은 0 쪽으로(1/3옥타브에 걸쳐), 안은 이웃 3점 평균으로 한 번 더 부드럽게
  const w = (hz) => (hz < 80 ? Math.max(0, 1 - Math.log2(80 / hz) * 3) : hz > 12000 ? Math.max(0, 1 - Math.log2(hz / 12000) * 3) : 1);
  const sm = raw.map((_, k) => (raw[Math.max(0, k - 1)] + raw[k] + raw[Math.min(raw.length - 1, k + 1)]) / 3);
  const curve = Float64Array.from(sm, (v, k) => Math.max(-12, Math.min(12, v)) * w(curveHz(k)) * a);
  // EQ를 건 대상의 말소리 파워 변화(점마다 파워 가중) → 남는 음량 차이
  let p0 = 0, p1 = 0;
  for (let k = 0; k < curve.length; k++) { const pk = 10 ** (tgt.db[k] / 10); p0 += pk; p1 += pk * 10 ** (curve[k] / 10); }
  const eqDb = 10 * Math.log10(p1 / p0);
  const levelDb = level ? Math.max(-20, Math.min(20, ref.speech_power_db - (tgt.speech_power_db + eqDb))) * a : 0;
  return { curve, level_db: Math.round(levelDb * 10) / 10 };
}

const curveAt = (curve, hz) => {
  if (hz <= curveHz(0)) return curve[0];
  if (hz >= curveHz(CURVE_POINTS - 1)) return curve[CURVE_POINTS - 1];
  const t = (Math.log(hz / 40) / Math.log(20000 / 40)) * (CURVE_POINTS - 1), k = Math.floor(t);
  return curve[k] + (curve[k + 1] - curve[k]) * (t - k);
};

// 고정 EQ + 음량을 신호 전체에(시간 불변 필터) — sqrt-Hann 겹쳐 더하기(이득 1이면 원래 신호 그대로)
export function applyMatch(x, sr, m) {
  const N = N_LTAS, H = N / 4, bins = N / 2 + 1, pad = N, len = x.length, fft = hannFft(N);
  const win = Float64Array.from({ length: N }, (_, i) => Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)));
  const lv = 10 ** (m.level_db / 20);
  const g = Float64Array.from({ length: bins }, (_, b) => 10 ** (curveAt(m.curve, Math.max(1, (b * sr) / N)) / 20) * lv);
  const frames = Math.ceil((len + 2 * pad - N) / H) + 1, norm = (2 * H) / N;
  const y = new Float64Array(len + 2 * pad + N);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < frames; f++) {
    const o = f * H;
    for (let i = 0; i < N; i++) { const j = o + i - pad; re[i] = (j >= 0 && j < len ? x[j] : 0) * win[i]; im[i] = 0; }
    fft(re, im, false);
    for (let b = 0; b < bins; b++) { re[b] *= g[b]; im[b] *= g[b]; }
    for (let b = 1; b < bins - 1; b++) { re[N - b] = re[b]; im[N - b] = -im[b]; }
    fft(re, im, true);
    for (let i = 0; i < N; i++) y[o + i] += re[i] * win[i] * norm;
  }
  return Float32Array.from(y.subarray(pad, pad + len));
}

// 렌더·미리듣기 전에 한 번: 채널마다 { curve, level_db, ref, tgt } (match.amount > 0인 채널만). 기준 파일은 읽기만 한다
// params: audio_restore 값, srcAudio: 대상 음성 파일 경로, dur: 대상 클립 길이(초)
// decode: 미리듣기 작업자의 캐시한 디코드(같은 인수 → 같은 표본). 없으면 decodePcm
export async function prepareMatch(params, srcAudio, { channels: nCh = 1, signal, decode: dec = null } = {}) {
  const out = [];
  const per = (ci) => ({ ...params, ...(params.channel_params?.[ci] || {}) });
  const only = Array.isArray(params.channels) ? new Set(params.channels) : null;
  const cache = new Map();
  const decode = async (file, s, e) => {
    const k = `${file}|${s}|${e}`;
    if (!cache.has(k)) cache.set(k, dec ? dec(file, { start: s, end: e, signal }) : decodePcm(file, { start: s, end: e, signal }));
    return cache.get(k);
  };
  for (let ci = 0; ci < nCh; ci++) {
    const p = per(ci);
    if (only && !only.has(ci)) continue;
    const m = p.match;
    if (!m || !(m.amount > 0)) continue;
    const ref = path.resolve(m.ref_path);
    if (!fs.existsSync(ref)) throw new EngineError('MATCH_REF_MISSING', `톤 맞추기 기준 음성 파일이 없습니다: ${ref}`, 4);
    const rp = await decode(ref, m.ref_start_sec ?? null, m.ref_end_sec ?? null);
    const rc = m.ref_channel ?? 0;
    if (rc >= rp.channels.length) throw new EngineError('BAD_PARAM', `기준 파일에 CH${rc + 1}이 없습니다(채널 ${rp.channels.length}개).`, 2);
    const tp = await decode(srcAudio, 0, 180);
    const R = speechLtas(rp.channels[rc], rp.sampleRate), T = speechLtas(tp.channels[ci], tp.sampleRate);
    if (!R) throw new EngineError('MATCH_NO_SPEECH', '기준 음성에서 말소리를 찾지 못했습니다(구간·채널을 확인하세요).', 2);
    if (!T) throw new EngineError('MATCH_NO_SPEECH', `맞출 음성(CH${ci + 1})에서 말소리를 찾지 못했습니다.`, 2);
    const c = matchCurve(R, T, m.amount, m.level !== false);
    out[ci] = { ...c, ref: { path: ref, channel: rc + 1, speech_sec: R.speech_sec }, tgt_speech_sec: T.speech_sec, amount: m.amount, level: m.level !== false };
  }
  return out;
}

// 보고서용 요약: 대표 주파수에서 EQ 값
export const matchSummary = (m) => [125, 250, 500, 1000, 2000, 4000, 8000].map((hz) => `${hz >= 1000 ? hz / 1000 + 'k' : hz}:${curveAt(m.curve, hz) >= 0 ? '+' : ''}${curveAt(m.curve, hz).toFixed(1)}`).join(' ');
