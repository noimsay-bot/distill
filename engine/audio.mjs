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
import path from 'node:path';
import { EngineError } from './tools.mjs';
import { applyMatch, matchSummary } from './audio_match.mjs';
import { interSamplePeaks } from './loudness.mjs';
import { substituteActive, substituteChannels } from './substitute.mjs';

export const AUDIO_ALGORITHM = 'nrs-spectral-attenuation-1';
const N_FFT = 2048;
const HOP = 512; // 75% 겹침, sqrt-Hann 분석/합성 창 → 이득 1이면 완전 재구성

// 채널마다 따로 둘 수 있는 값(channel_params[채널] = 이 키들 중 일부). 없는 키는 공통 값을 쓴다.
// P2 4채널처럼 채널마다 다른 목소리·잡음이 들어 있을 때 채널별로 강도·잡음 샘플 등을 따로 정한다.
export const CHANNEL_KEYS = ['strength', 'strength_keyframes', 'wet', 'highpass_hz', 'notch_hz', 'notch_harmonics', 'eq', 'noise_profile', 'bypass_ranges', 'attack_ms', 'release_ms', 'speech_protect', 'tonal_suppress', 'gate', 'declick', 'dereverb', 'thump', 'match', 'separation', 'level', 'level_target_db', 'compress', 'limit_db', 'out_gain_db', 'substitute', 'duck', 'burst', 'stems', 'sounds'];
export const channelParams = (p, ci) => ({ ...p, ...(p.channel_params?.[ci] || {}) });
const maxStrength = (p) => (p.strength_keyframes?.length ? Math.max(...p.strength_keyframes.map((k) => k.strength)) : p.strength || 0);
// 학습형 분리를 이 채널에 쓰는가(D-073): 엔진을 고르고 강도 > 0
export const separationActive = (p) => !!p.separation && p.separation.engine !== 'none' && (p.separation.strength || 0) > 0;
// 소리 나누기(D-145): 음성·지속 잡음·울림·나머지 네 몫의 크기(%). 하나라도 100보다 작으면 켜짐(모두 100 = 원본 그대로, 처리 안 함)
// 소리 나누기(D-146): 일곱 가지, 값 −100~+100(0 그대로, −100 지움, +100 두 배 = +6dB). 진폭 배율 = 1 + 값/100
export const SOUND_KEYS = ['voice', 'tonal', 'noise', 'reverb', 'low', 'transient', 'other'];
export const SOUND_NAMES = Object.freeze({ voice: '음성', tonal: '웅웅거림(톤)', noise: '지속 잡음', reverb: '울림', low: '저음 잡음(바람·진동)', transient: '튀는 소리', other: '나머지' });
export const STEM_KEYS = ['voice', 'noise', 'reverb', 'other']; // D-145 예전 형식 stems(0~100% 크기)
// 채널 값 → 일곱 소리의 값(없으면 null). 예전 stems는 크기 L% = 1 + v/100 이므로 v = L − 100(같은 소리), 지속 잡음 → 톤·지속 잡음, 나머지 → 저음·튀는 소리·나머지
export function soundLevels(p) {
  if (p.sounds) return Object.fromEntries(SOUND_KEYS.map((k) => [k, p.sounds[k] ?? 0]));
  if (p.stems) {
    const v = (k) => (p.stems[k] ?? 100) - 100;
    return { voice: v('voice'), tonal: v('noise'), noise: v('noise'), reverb: v('reverb'), low: v('other'), transient: v('other'), other: v('other') };
  }
  return null;
}
export const stemsActive = (p) => { const l = soundLevels(p); return !!l && SOUND_KEYS.some((k) => l[k] !== 0); };
const dynamicsActive = (p) => (p.level || 0) > 0 || (p.compress || 0) > 0 || p.limit_db != null;
const burstActive = (p) => !!p.burst && (p.burst.ranges || []).length > 0 && (p.burst.depth_db ?? BURST_DEFAULTS.depth_db) > 0;
const duckActive = (p) => !!p.duck && (p.duck.ranges || []).length > 0 && (p.duck.depth_db ?? 20) > 0;
const paramsActive = (p) => (p.wet ?? 100) > 0 && (substituteActive(p) || duckActive(p) || burstActive(p) || maxStrength(p) > 0 || (p.highpass_hz || 0) > 0 || (p.notch_hz || 0) > 0 || (p.eq || []).some((b) => b.gain_db) || ((p.tonal_suppress || 0) > 0 && !!p.noise_profile && p.algorithm === AUDIO_ALGORITHM_V2) || (p.gate || 0) > 0 || (p.declick || 0) > 0 || (p.dereverb || 0) > 0 || (p.thump || 0) > 0 || (p.match?.amount || 0) > 0 || separationActive(p) || stemsActive(p) || dynamicsActive(p) || (p.out_gain_db || 0) !== 0);
// 처리하는 채널 중 분리를 쓰는 채널 번호(미리 엔진을 돌려야 하는 채널). 채널 수 n
export function separationChannels(params, n) {
  const only = Array.isArray(params.channels) ? new Set(params.channels) : null;
  return Array.from({ length: n }, (_, ci) => ci).filter((ci) => (!only || only.has(ci)) && (separationActive(channelParams(params, ci)) || stemsActive(channelParams(params, ci))) && (channelParams(params, ci).wet ?? 100) > 0);
}
// 미리듣기를 클립 전체 문맥으로 해야 하는가(D-073): 분리(모델 상태가 길게 남음)나 음량 단계(말소리 레벨 추적)를 쓰면
// 결함 구간 대체(D-123)도: 두 채널의 시간 차·음색을 클립 전체(앞 180초)로 정하므로 미리듣기 = 렌더가 되게
// 잡소리 구간 낮추기(D-140)는 구간 앞뒤 0.4초만 보므로 창(앞뒤 2초 문맥)으로 충분하다. 1.5초 넘는 구간만 클립 전체로(창 경계를 넘을 수 있어서)
// 말 사이 게이트(D-139)도: 말소리 판단 바닥(voicingTrack — 처리하는 소리 전체 에너지의 20% 분위)을 창 하나로 재면 렌더와 다르게 열고 닫힌다
// (실제 카드 0053HV CH2에서 0.1초 창의 26%가 3dB 넘게, 최대 12.5dB 달랐다). 게이트를 켜면 클립 전체를 처리해 잘라 쓴다 — 렌더 결과는 그대로
export const needsFullContext = (params) => [params, ...(params.channel_params || []).filter(Boolean).map((c) => ({ ...params, ...c }))].some((p) => separationActive(p) || stemsActive(p) || dynamicsActive(p) || substituteActive(p) || (p.gate || 0) > 0 || (burstActive(p) && p.burst.ranges.some((r) => r.end_sec - r.start_sec > 1.5)));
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
  num(p.tonal_suppress, 0, 100, 'tonal_suppress');
  num(p.gate, 0, 100, 'gate');
  num(p.declick, 0, 100, 'declick');
  num(p.dereverb, 0, 100, 'dereverb');
  num(p.thump, 0, 100, 'thump');
  if (p.match != null) {
    const m = p.match;
    if (typeof m !== 'object' || Array.isArray(m)) bad('match는 { ref_path, ref_channel, amount, level } 형식이어야 합니다.');
    if (typeof m.ref_path !== 'string' || !m.ref_path.trim()) bad('match.ref_path(기준 음성 파일)를 지정하세요.');
    if (m.ref_channel != null && !(Number.isInteger(m.ref_channel) && m.ref_channel >= 0 && m.ref_channel < 64)) bad('match.ref_channel은 0 이상 정수여야 합니다.');
    num(m.amount, 0, 100, 'match.amount');
    num(m.ref_start_sec, 0, 1e7, 'match.ref_start_sec');
    num(m.ref_end_sec, 0, 1e7, 'match.ref_end_sec');
    if (m.ref_start_sec != null && m.ref_end_sec != null && !(m.ref_end_sec > m.ref_start_sec)) bad('match 기준 구간이 올바르지 않습니다.');
    if (m.level != null && typeof m.level !== 'boolean') bad('match.level은 참/거짓이어야 합니다.');
  }
  if (p.separation != null) {
    const s = p.separation;
    if (typeof s !== 'object' || Array.isArray(s)) bad('separation은 { engine, strength, mode } 형식이어야 합니다.');
    if (!['none', 'dfn3'].includes(s.engine)) bad("separation.engine은 'none' 또는 'dfn3'이어야 합니다.");
    num(s.strength, 0, 100, 'separation.strength');
    num(s.speech_db, 0, 50, 'separation.speech_db');
    if (s.mode != null && !SEPARATION_MODES.includes(s.mode)) bad(`separation.mode는 ${SEPARATION_MODES.join(', ')} 중 하나여야 합니다.`);
  }
  if (p.stems != null) {
    const st = p.stems;
    if (typeof st !== 'object' || Array.isArray(st)) bad('stems는 { voice, noise, reverb, other } 형식이어야 합니다.');
    const extra = Object.keys(st).filter((k) => !STEM_KEYS.includes(k));
    if (extra.length) bad(`stems에 모르는 값이 있습니다: ${extra.join(', ')}`);
    for (const k of STEM_KEYS) num(st[k], 0, 100, `stems.${k}`);
  }
  if (p.sounds != null) {
    const st = p.sounds;
    if (typeof st !== 'object' || Array.isArray(st)) bad(`sounds는 { ${SOUND_KEYS.join(', ')} } 형식이어야 합니다.`);
    const extra = Object.keys(st).filter((k) => !SOUND_KEYS.includes(k));
    if (extra.length) bad(`sounds에 모르는 값이 있습니다: ${extra.join(', ')}`);
    for (const k of SOUND_KEYS) num(st[k], -100, 100, `sounds.${k}`);
    if (p.stems != null) bad('sounds와 예전 형식 stems는 함께 쓸 수 없습니다. stems를 지우세요.');
  }
  if (stemsActive(p) && separationActive(p)) bad('소리 나누기와 학습형 분리(separation)는 함께 켤 수 없습니다. 하나를 끄세요.');
  num(p.level, 0, 100, 'level');
  num(p.level_target_db, -40, -10, 'level_target_db');
  num(p.compress, 0, 100, 'compress');
  num(p.limit_db, -20, 0, 'limit_db');
  num(p.out_gain_db, -24, 24, 'out_gain_db');
  const rangeList = (list, name) => {
    if (!Array.isArray(list) || list.length > 2000) bad(`${name}는 [{start_sec, end_sec}] 배열이어야 합니다.`);
    for (const r of list) if (!r || typeof r !== 'object' || !(Number.isFinite(r.start_sec) && Number.isFinite(r.end_sec) && r.end_sec > r.start_sec && r.start_sec >= 0)) bad(`${name} 구간이 올바르지 않습니다.`);
  };
  if (p.substitute != null) {
    const s = p.substitute;
    if (typeof s !== 'object' || Array.isArray(s)) bad('substitute는 { from_channel, ranges, fade_ms } 형식이어야 합니다.');
    if (!(Number.isInteger(s.from_channel) && s.from_channel >= 0 && s.from_channel < 64)) bad('substitute.from_channel(대체에 쓸 채널, 0부터)을 지정하세요.');
    rangeList(s.ranges || [], 'substitute.ranges');
    num(s.fade_ms, 2, 200, 'substitute.fade_ms');
  }
  if (p.burst != null) {
    const b = p.burst;
    if (typeof b !== 'object' || Array.isArray(b)) bad('burst는 { ranges, depth_db, from_hz } 형식이어야 합니다.');
    rangeList(b.ranges || [], 'burst.ranges');
    for (const r of b.ranges || []) if (r.end_sec - r.start_sec > 10) bad('burst 구간은 10초까지입니다(잡소리 한 덩어리씩 고르세요).');
    num(b.depth_db, 0, 60, 'burst.depth_db');
    num(b.from_hz, 500, 8000, 'burst.from_hz');
    if (b.mid != null && typeof b.mid !== 'boolean') bad('burst.mid는 참/거짓이어야 합니다.');
    for (const r of b.ranges || []) if (r.quiet != null && typeof r.quiet !== 'boolean') bad('burst 구간의 quiet(말 없음)는 참/거짓이어야 합니다.');
  }
  if (p.duck != null) {
    const d = p.duck;
    if (typeof d !== 'object' || Array.isArray(d)) bad('duck은 { ranges, depth_db } 형식이어야 합니다.');
    rangeList(d.ranges || [], 'duck.ranges');
    num(d.depth_db, 0, 60, 'duck.depth_db');
  }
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
  else if (type === 'lowpass') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + alpha; a1 = -2 * c; a2 = 1 - alpha; }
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
// 미리듣기 작업자가 처리 중에도 바로 그만둘 수 있게 하는 자리(D-131): 긴 처리는 거의 FFT 반복이라 64번에 한 번 묻는다. 그만둘 때는 check가 던진다(평소에는 null)
export const abortHook = { check: null };
let abortTick = 0;
export function makeFft(n) {
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), nsin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); nsin[i] = -sin[i]; }
  // 두 단계를 한 번에 지나간다(D-131): 나비 연산과 그 순서·반올림은 한 단계씩 할 때와 같고(값이 비트까지 같다) 메모리를 오가는 횟수만 준다
  const pair = (re, im, half, S) => {
    const size = half << 1, full = size << 1, s1 = n / size, s2 = n / full;
    for (let j = 0, k1 = 0, k2 = 0, k3 = half * s2; j < half; j++, k1 += s1, k2 += s2, k3 += s2) {
      const w1r = cos[k1], w1i = S[k1], w2r = cos[k2], w2i = S[k2], w3r = cos[k3], w3i = S[k3];
      for (let a = j; a < n; a += full) {
        const b = a + half, c = b + half, d = c + half;
        let xr = re[b], xi = im[b], yr = re[d], yi = im[d];
        let tr = xr * w1r - xi * w1i, ti = xr * w1i + xi * w1r;
        const ar = re[a], ai = im[a], br = ar - tr, bi = ai - ti, a2r = ar + tr, a2i = ai + ti;
        tr = yr * w1r - yi * w1i; ti = yr * w1i + yi * w1r;
        const cr = re[c], ci = im[c], dr = cr - tr, di = ci - ti, c2r = cr + tr, c2i = ci + ti;
        tr = c2r * w2r - c2i * w2i; ti = c2r * w2i + c2i * w2r;
        re[c] = a2r - tr; im[c] = a2i - ti; re[a] = a2r + tr; im[a] = a2i + ti;
        tr = dr * w3r - di * w3i; ti = dr * w3i + di * w3r;
        re[d] = br - tr; im[d] = bi - ti; re[b] = br + tr; im[b] = bi + ti;
      }
    }
  };
  return (re, im, inverse) => {
    if (abortHook.check !== null && (++abortTick & 63) === 0) abortHook.check();
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    const S = inverse ? sin : nsin;
    let half = 1;
    if (levels & 1) {
      const wi = S[0];
      for (let i = 0; i < n; i += 2) {
        const ar = re[i + 1], ai = im[i + 1], tr = ar - ai * wi, ti = ar * wi + ai;
        re[i + 1] = re[i] - tr; im[i + 1] = im[i] - ti;
        re[i] += tr; im[i] += ti;
      }
      half = 2;
    }
    for (; half < n; half <<= 2) pair(re, im, half, S);
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  };
}

// 채널에 녹음된 소리가 있는지(D-139): 마이크가 연결되지 않은 입력은 프리앰프 잡음(쉬익)만 일정하게 들어 있다.
// 실제 카드(P2, CH3 입력 없음): 100ms RMS 95% 분위 −68.5dBFS로 예전 기준(−70dBFS)을 넘지만, 크기 변화(p95 − p50) 0.2~0.6dB이고
// 스펙트럼이 흰 잡음처럼 평평하다(평탄도 약 0.9). 실제 녹음은 짧고 일정한 현장음이라도 크기 변화가 1dB 안팎까지 작아질 수 있어
// 크기 변화만으로는 가르지 않고, 평평한 스펙트럼(쉬익)일 때만 '입력 없음'으로 본다. 일정한 험(전원 50·60Hz)만 든 채널은 평탄도가
// 0에 가까워 입력 없음으로 보지 않는다(소리는 있다 — 들어 보고 사람이 정한다). 측정만 하고 소리는 바꾸지 않는다.
export const NO_INPUT = { maxP95Db: -70, maxSpreadDb: 1.5, minFlatness: 0.5 };
export function channelPresence(x, sr) {
  const W = Math.max(1, Math.round(0.1 * sr)), r = [];
  for (let i = 0; i + W <= x.length; i += W) { let s = 0; for (let j = i; j < i + W; j++) s += x[j] * x[j]; r.push(10 * Math.log10(s / W + 1e-20)); }
  if (!r.length) return { p95_db: -200, p50_db: -200, spread_db: 0, flatness: null, empty: true, reason: 'too_short' };
  r.sort((a, b) => a - b);
  const q = (f) => r[Math.floor(f * (r.length - 1))];
  const p95 = q(0.95), p50 = q(0.5), spread = p95 - p50;
  // 평균 파워 스펙트럼(2048점, 신호 전체에서 고르게 최대 64창)의 평탄도 = 기하 평균 ÷ 산술 평균(100Hz ~ 0.9 × 나이퀴스트, 직류 제외)
  const N = 2048, fft = makeFft(N), P = new Float64Array(N / 2);
  const frames = Math.max(0, Math.floor((x.length - N) / N) + 1), step = Math.max(1, Math.floor(frames / 64));
  let n = 0;
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < frames; f += step) {
    const o = f * N;
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)); im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < N / 2; k++) P[k] += re[k] * re[k] + im[k] * im[k];
    n++;
  }
  let flatness = null;
  if (n) {
    const k0 = Math.max(1, Math.ceil((100 * N) / sr)), k1 = Math.floor(0.45 * N);
    let lg = 0, ar = 0;
    for (let k = k0; k <= k1; k++) { lg += Math.log(P[k] + 1e-30); ar += P[k]; }
    const cnt = k1 - k0 + 1;
    flatness = Math.exp(lg / cnt) / (ar / cnt + 1e-30);
  }
  const quiet = p95 < NO_INPUT.maxP95Db, hiss = spread < NO_INPUT.maxSpreadDb && flatness != null && flatness > NO_INPUT.minFlatness;
  const r1 = (v) => Math.round(v * 10) / 10;
  return { p95_db: r1(p95), p50_db: r1(p50), spread_db: Math.round(spread * 100) / 100, flatness: flatness == null ? null : Math.round(flatness * 1000) / 1000, empty: quiet || hiss, reason: quiet ? 'quiet' : hiss ? 'hiss' : null };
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

// 톤성 잡음(좁은 봉우리) 찾기(D-060, FilmCraft DeHum·Resolve Voice Isolation이 없애는 장비 소음 '삐–'·'웅–'):
// 잡음 샘플 평균 스펙트럼에서 주변(±280Hz) 중앙값보다 TONAL_MIN_DB 넘게 솟은 봉우리 → 그 봉우리와 양옆 2 bin을 각자 솟은 만큼 − 1dB(최대 30dB) 깎는다.
// 깎은 뒤에도 그 주파수는 주변 잡음 높이보다 낮아지지 않는다(봉우리만 평평하게). 이득 ≤ 1 — 소리를 더하지 않는다.
// 100Hz 아래는 하이패스·노치 몫이라 보지 않는다.
const TONAL_MIN_DB = 6, TONAL_MAX_DB = 30;
export function tonalDepthDb(profile, sr, N) {
  const bins = profile.length, half = Math.max(3, Math.round((280 * N) / sr));
  const dbs = Float64Array.from(profile, (v) => 10 * Math.log10(v + 1e-30));
  const depth = new Float32Array(bins), lo = Math.ceil((100 * N) / sr);
  for (let b = lo; b < bins - 1; b++) {
    const w = dbs.slice(Math.max(0, b - half), Math.min(bins, b + half + 1)).sort();
    const ex = dbs[b] - w[w.length >> 1];
    if (ex > TONAL_MIN_DB && dbs[b] >= dbs[b - 1] && dbs[b] >= dbs[b + 1]) {
      // 봉우리 모양 전체(±2 bin — 창 누설)를 bin마다 자기 높이만큼 주변 중앙값 + 1dB까지 내린다
      const med = w[w.length >> 1];
      for (let k = Math.max(1, b - 2); k <= Math.min(bins - 1, b + 2); k++) depth[k] = Math.max(depth[k], Math.min(TONAL_MAX_DB, dbs[k] - med - 1));
    }
  }
  return depth;
}
// 톤성 잡음 억제 단계(D-060): 잡음은 일정하므로 시간에 따라 바뀌지 않는 이득 — 곧 아주 좁은 노치 여러 개.
// 주파수 해상도가 중요해 본 처리(43ms 창)와 따로 긴 창(약 170ms, 48kHz에서 8192 → 5.9Hz 간격)으로 한다.
// 봉우리는 잡음 샘플 구간에서만 재고, 이득은 클립 전체에 같다(≤ 1 — 더하지 않음, 봉우리 밖 주파수는 1).
export const TONAL_N = (sr) => 2 ** Math.min(15, Math.max(10, Math.round(Math.log2(0.17 * sr))));
export function tonalSuppress(x, sr, noiseRange, amount) {
  const N = TONAL_N(sr), H = N / 4, bins = N / 2 + 1, pad = N;
  const fft = makeFft(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const norm = (2 * H) / N, len = x.length;
  const frames = Math.ceil((len + 2 * pad - N) / H) + 1;
  const re = new Float64Array(N), im = new Float64Array(N);
  // 잡음 샘플 구간 평균 파워(구간보다 창이 길면 그 구간 가운데 한 창)
  const prof = new Float64Array(bins);
  let f0 = Math.max(0, Math.floor((noiseRange[0] + pad) / H)), f1 = Math.min(frames - 1, Math.floor((noiseRange[1] + pad - N) / H));
  if (f1 < f0) f0 = f1 = Math.max(0, Math.round(((noiseRange[0] + noiseRange[1]) / 2 + pad - N / 2) / H));
  for (let f = f0; f <= f1; f++) {
    frameInput(x, pad, re, im, win, f * H, N);
    fft(re, im, false);
    for (let b = 0; b < bins; b++) prof[b] += (re[b] * re[b] + im[b] * im[b]) / (f1 - f0 + 1);
  }
  const depth = tonalDepthDb(prof, sr, N);
  const gain = Float64Array.from(depth, (d) => 10 ** (-(d * amount) / 20));
  const peaks = tonalPeaks(depth, sr, N).map((p) => ({ hz: p.hz, db: Math.round(p.db * amount * 10) / 10 }));
  if (!peaks.length) return { y: x, peaks };
  const ola = overlapAdd(len, pad, N, H);
  for (let f = 0; f < frames; f++) {
    frameInput(x, pad, re, im, win, f * H, N);
    fft(re, im, false);
    for (let b = 0; b < bins; b++) { re[b] *= gain[b]; im[b] *= gain[b]; }
    for (let b = 1; b < bins - 1; b++) { re[N - b] = re[b]; im[N - b] = -im[b]; }
    fft(re, im, true);
    ola.add(re, win, norm);
  }
  return { y: ola.finish(), peaks };
}
// 말 사이 게이트(D-064): 말이 없는 동안 들리는 짧은 소리(문·발소리·부딪힘 '탁')를 줄인다. 일정한 잡음 추정으로는 못 잡는 종류.
// 말 판단 = 목소리의 주기성(70~400Hz 기본음, 정규화 자기상관 ≥ 0.45) + 잡음 바닥보다 6dB 이상. 판단한 말 구간 앞 120ms·뒤 250ms를
// 더하고 200ms보다 짧은 틈은 메워(자음·숨·끝소리 보호), 그 밖에서만 0.25 × gate dB(100 → 25dB) 줄인다. 열림 5ms·닫힘 60ms로 부드럽게.
// 이득 ≤ 1 — 소리를 만들지 않는다. 말하는 도중의 튀는 소리는 남는다(말과 겹쳐 있어 구분하지 않음).
// 10ms마다 목소리 주기성(harm 0~1)·에너지(dB)·유성음 여부(voiced)·말 구간(keep: 앞뒤 여유·짧은 틈 메움)
export function voicingTrack(x, sr) {
  const len = x.length;
  // 판단용 신호: 70~1000Hz, 12kHz 근처로 솎기
  const dec = Math.max(1, Math.round(sr / 12000)), fs2 = sr / dec;
  let b = applyBiquad(x, biquad('highpass', 70, sr, Math.SQRT1_2), sr);
  b = applyBiquad(b, biquad('lowpass', 1000, sr, Math.SQRT1_2), sr);
  const d = new Float32Array(Math.floor(len / dec));
  for (let i = 0; i < d.length; i++) d[i] = b[i * dec];
  const hop = Math.round(0.01 * fs2), win = Math.round(0.03 * fs2), lagMin = Math.floor(fs2 / 400), lagMax = Math.ceil(fs2 / 70);
  const frames = Math.max(0, Math.floor((d.length - win - lagMax) / hop) + 1);
  const harm = new Float32Array(frames), en = new Float32Array(frames), f0 = new Float32Array(frames); // f0: 주기성이 가장 큰 지연의 음높이(Hz, 화자 구분 제안 D-124)
  // 에너지는 전대역(원래 신호)으로 10ms마다
  const hopS = Math.round(0.01 * sr), winS = Math.round(0.03 * sr);
  for (let f = 0; f < frames; f++) {
    if (abortHook.check !== null && (f & 63) === 0) abortHook.check();
    const o = f * hop;
    let e0 = 0;
    for (let i = 0; i < win; i++) e0 += d[o + i] * d[o + i];
    let best = 0, bestL = 0;
    if (e0 > 1e-12) {
      // 지연 네 개씩 함께 더한다(D-131): 지연마다 더하는 순서는 한 개씩 할 때와 같아 값이 같고, 앞 덧셈을 기다리지 않아 빠르다
      let L = lagMin;
      for (; L + 3 <= lagMax; L += 4) {
        let c0 = 0, c1 = 0, c2 = 0, c3 = 0, q0 = 0, q1 = 0, q2 = 0, q3 = 0;
        for (let i = o, e = o + win, p = o + L; i < e; i++, p++) {
          const v = d[i], a = d[p], b = d[p + 1], g = d[p + 2], h = d[p + 3];
          c0 += v * a; q0 += a * a; c1 += v * b; q1 += b * b; c2 += v * g; q2 += g * g; c3 += v * h; q3 += h * h;
        }
        const r0 = c0 / Math.sqrt(e0 * q0 + 1e-20), r1 = c1 / Math.sqrt(e0 * q1 + 1e-20), r2 = c2 / Math.sqrt(e0 * q2 + 1e-20), r3 = c3 / Math.sqrt(e0 * q3 + 1e-20);
        if (r0 > best) { best = r0; bestL = L; }
        if (r1 > best) { best = r1; bestL = L + 1; }
        if (r2 > best) { best = r2; bestL = L + 2; }
        if (r3 > best) { best = r3; bestL = L + 3; }
      }
      for (; L <= lagMax; L++) {
        let c = 0, e1 = 0;
        for (let i = 0; i < win; i++) { c += d[o + i] * d[o + i + L]; e1 += d[o + i + L] * d[o + i + L]; }
        const r = c / Math.sqrt(e0 * e1 + 1e-20);
        if (r > best) { best = r; bestL = L; }
      }
    }
    harm[f] = best;
    f0[f] = bestL ? fs2 / bestL : 0;
    let e = 0;
    const os = f * hopS;
    for (let i = 0; i < winS && os + i < len; i++) e += x[os + i] * x[os + i];
    en[f] = 10 * Math.log10(e / winS + 1e-20);
  }
  if (!frames) return { frames: 0, hopS, harm, en, f0, voiced: new Uint8Array(0), keep: new Uint8Array(0) };
  const sorted = Array.from(en).sort((p, q) => p - q), floor = sorted[Math.floor(0.2 * (sorted.length - 1))];
  const sp = new Uint8Array(frames);
  for (let f = 0; f < frames; f++) sp[f] = harm[f] >= 0.45 && en[f] > floor + 6 ? 1 : 0;
  // 앞 120ms·뒤 250ms 넓히고 200ms보다 짧은 틈 메우기
  const pre = 12, post = 25, gap = 20;
  const keep = new Uint8Array(frames);
  for (let f = 0; f < frames; f++) if (sp[f]) for (let k = Math.max(0, f - pre); k <= Math.min(frames - 1, f + post); k++) keep[k] = 1;
  for (let f = 0; f < frames; ) {
    if (keep[f]) { f++; continue; }
    let g = f;
    while (g < frames && !keep[g]) g++;
    if (f > 0 && g < frames && g - f < gap) for (let k = f; k < g; k++) keep[k] = 1;
    f = g;
  }
  return { frames, hopS, harm, en, f0, voiced: sp, keep };
}
export function speechGate(x, sr, amount, track = voicingTrack(x, sr)) {
  const depthDb = 0.25 * Math.max(0, Math.min(100, amount));
  const len = x.length;
  const { frames, hopS, keep } = track;
  if (!frames) return { y: x, stats: { speech_sec: 0, frames: 0 } };
  // 프레임 → 샘플 이득(열림 5ms, 닫힘 60ms 평활), 마지막 프레임 뒤는 그 값
  const low = 10 ** (-depthDb / 20), aOpen = Math.exp(-1 / (0.005 * sr)), aClose = Math.exp(-1 / (0.06 * sr));
  const y = new Float32Array(len);
  let g = keep[0] ? 1 : low, speechFrames = 0;
  for (let f = 0; f < frames; f++) speechFrames += keep[f];
  for (let i = 0; i < len; i++) {
    const t = keep[Math.min(frames - 1, Math.floor(i / hopS))] ? 1 : low;
    const c = t > g ? aOpen : aClose;
    g = c * g + (1 - c) * t;
    y[i] = x[i] * Math.min(1, g);
  }
  return { y, stats: { depth_db: depthDb, speech_sec: Math.round(speechFrames * 0.01 * 100) / 100, gated_sec: Math.round((frames - speechFrames) * 0.01 * 100) / 100 } };
}

// 짧은 튀는 소리 낮추기(D-065, FilmCraft DeClick과 같은 목적): 상용 디클릭은 튄 자리를 예측한 소리로 메우지만(새 샘플 생성)
// 여기서는 메우지 않고 **낮추기만** 한다. 1.5kHz 위 성분(영위상 저역통과의 나머지 — 합치면 원래 신호와 같음)에서
// 2ms 에너지가 주변(±50ms, 가운데 ±6ms 제외) 중앙값보다 (16 − 6·d)dB 넘게 솟고 6ms 안에 끝나는 곳만 찾아, 솟은 만큼 − 3dB(최대 18dB × d)
// 낮춘다(앞뒤 1ms 코사인). d = declick/100. 1.5kHz 아래(목소리 몸통)는 그대로.
// 길이: 6ms까지는 언제나. 7~16ms는 자음(파열음 '트'·'크'는 목소리를 끊는다)과 구분하려고 ① 말이 없는 곳이거나
// ② 앞뒤 25ms 모두 유성음(모음이 이어지는 중간)일 때만 — 말 시작·끝에 걸친 긴 소리는 자음일 수 있어 건드리지 않는다.
export function clickSuppress(x, sr, amount, track = null) {
  const d = Math.max(0, Math.min(1, amount / 100));
  const len = x.length;
  if (d <= 0 || len < sr * 0.2) return { y: x, stats: { clicks: 0 } };
  const low = applyBiquad(x, biquad('lowpass', 1500, sr, Math.SQRT1_2), sr);
  const hi = new Float32Array(len);
  for (let i = 0; i < len; i++) hi[i] = x[i] - low[i];
  const h = Math.round(0.002 * sr), n = Math.floor(len / h);
  const e = new Float64Array(n);
  for (let f = 0; f < n; f++) { let s = 0; for (let i = f * h; i < (f + 1) * h; i++) s += hi[i] * hi[i]; e[f] = 10 * Math.log10(s / h + 1e-20); }
  const thr = 16 - 6 * d, maxDepth = 18 * d;
  const gain = new Float32Array(len).fill(1);
  let clicks = 0, longClicks = 0;
  const tr = track || voicingTrack(x, sr);
  const at = (sec) => Math.max(0, Math.min(tr.frames - 1, Math.floor((sec * sr) / tr.hopS)));
  const longOk = (s0, s1) => {
    if (!tr.frames) return false;
    const mid = (s0 + s1) / 2 / sr;
    if (!tr.keep[at(mid)]) return true; // 말이 없는 곳
    return tr.voiced[at(s0 / sr - 0.025)] && tr.voiced[at(s1 / sr + 0.025)]; // 모음 한가운데
  };
  for (let f = 25; f < n - 25; f++) {
    const w = [...e.subarray(f - 25, f - 3), ...e.subarray(f + 4, f + 26)].sort((a, b) => a - b);
    const med = w[w.length >> 1], ex = e[f] - med;
    if (ex <= thr || e[f] < e[f - 1] || e[f] < e[f + 1]) continue;
    let a = f, b = f;
    while (a > f - 7 && e[a - 1] - med > 6) a--;
    while (b < f + 7 && e[b + 1] - med > 6) b++;
    if (b - a + 1 > 8 || e[a - 1] - med > 6 || e[b + 1] - med > 6) continue; // 16ms보다 길면 건드리지 않는다
    const long = b - a + 1 > 3;
    if (long && !longOk(a * h, (b + 1) * h)) continue; // 7~16ms인데 말 시작·끝 — 자음일 수 있다
    if (long) longClicks++;
    const g = 10 ** (-Math.min(maxDepth, ex - 3) / 20), ramp = Math.round(0.001 * sr);
    const s0 = a * h, s1 = (b + 1) * h;
    for (let i = Math.max(0, s0 - ramp); i < Math.min(len, s1 + ramp); i++) {
      const t = i < s0 ? (s0 - i) / ramp : i >= s1 ? (i - s1 + 1) / ramp : 0;
      const gi = g + (1 - g) * (t > 0 ? 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, t)) : 0);
      if (gi < gain[i]) gain[i] = gi;
    }
    clicks++;
    f = b + 1;
  }
  if (!clicks) return { y: x, stats: { clicks: 0 } };
  const y = new Float32Array(len);
  for (let i = 0; i < len; i++) y[i] = low[i] + hi[i] * gain[i];
  return { y, stats: { clicks, long_clicks: longClicks, threshold_db: thr, max_depth_db: maxDepth } };
}

// 울림 줄이기(D-066): 카메라 앞 마이크로 먼 곳의 목소리를 받으면 방 울림(잔향)이 같이 들어온다.
// 늦은 잔향 추정(Lebart 2001): 잔향은 지수로 줄어든다 → 지금 프레임의 늦은 잔향 파워 ≈ e^(−2δ·Td)·(Td 전 평활 파워), δ = 3·ln10/RT60, Td = 50ms.
// 이득 = max(바닥, 1 − β·잔향/지금 파워)를 주파수·시간으로 부드럽게 — 직접음(말 시작)은 거의 그대로, 말 끝에 남는 울림 꼬리만 줄어든다.
// RT60은 녹음에서 직접 잰다(소리가 잦아드는 구간들의 감쇠 기울기 중앙값, 0.2~1.2초). 바닥 = −0.15 × dereverb dB(100 → 15dB). 이득 ≤ 1.
export function estimateRt60(x, sr) {
  const h = Math.round(0.01 * sr), n = Math.floor(x.length / h), e = new Float64Array(n);
  for (let f = 0; f < n; f++) { let s = 0; for (let i = f * h; i < (f + 1) * h; i++) s += x[i] * x[i]; e[f] = 10 * Math.log10(s / h + 1e-20); }
  const floor = Array.from(e).sort((a, b) => a - b)[Math.floor(0.1 * (n - 1))] ?? -120;
  const slopes = [];
  for (let f = 1; f < n - 10; f++) {
    if (!(e[f] >= e[f - 1] && e[f] > e[f + 1])) continue; // 봉우리에서 시작
    let g = f;
    while (g + 1 < n && e[g + 1] <= e[g] + 0.5 && e[g + 1] > floor + 6) g++;
    if (g - f < 10 || e[f] - e[g] < 12) continue; // 100ms·12dB 이상 이어진 감쇠만
    // 처음 20ms(직접음 끝)는 빼고 직선 맞춤
    const a = f + 2, len = g - a + 1;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let k = a; k <= g; k++) { const t = (k - a) * 0.01; sx += t; sy += e[k]; sxx += t * t; sxy += t * e[k]; }
    const slope = (len * sxy - sx * sy) / (len * sxx - sx * sx);
    if (slope < -5) slopes.push(slope);
    f = g;
  }
  if (slopes.length < 3) return { rt60: null, decays: slopes.length };
  slopes.sort((a, b) => b - a); // 완만한 것부터
  const med = slopes[Math.floor(slopes.length / 2)];
  return { rt60: Math.max(0.2, Math.min(1.2, -60 / med)), decays: slopes.length };
}
export function dereverb(x, sr, amount, rt60Given = null) {
  const d = Math.max(0, Math.min(1, amount / 100));
  if (d <= 0) return { y: x, stats: null };
  const est = rt60Given ? { rt60: rt60Given, decays: null } : estimateRt60(x, sr);
  const rt60 = est.rt60 ?? 0.5;
  const N = 2 ** Math.round(Math.log2(0.0213 * sr)), H = N / 4, bins = N / 2 + 1, pad = N;
  const fft = makeFft(N), win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const norm = (2 * H) / N, len = x.length, frames = Math.ceil((len + 2 * pad - N) / H) + 1;
  const D = Math.max(1, Math.round((0.05 * sr) / H)), delta = (3 * Math.LN10) / rt60, decay = Math.exp(-2 * delta * D * H / sr);
  const gmin = 10 ** (-(15 * d) / 20), beta = 1 + 0.5 * d;
  const as = Math.exp(-H / (0.02 * sr)); // 잔향 추정용 평활(20ms)
  const relC = Math.exp(-H / (0.06 * sr)), attC = Math.exp(-H / (0.005 * sr));
  const hist = Array.from({ length: D + 1 }, () => new Float64Array(bins));
  const S = new Float64Array(bins), gPrev = new Float64Array(bins).fill(1);
  const re = new Float64Array(N), im = new Float64Array(N), ola = overlapAdd(len, pad, N, H);
  let sumG = 0, cntG = 0;
  for (let f = 0; f < frames; f++) {
    frameInput(x, pad, re, im, win, f * H, N);
    fft(re, im, false);
    const old = hist[f % (D + 1)]; // D프레임 전 평활 파워
    const g = new Float64Array(bins);
    for (let b = 0; b < bins; b++) {
      const P = re[b] * re[b] + im[b] * im[b];
      const late = f >= D ? decay * old[b] : 0;
      let G = P > 1e-20 ? 1 - (beta * late) / P : 1;
      G = Math.max(gmin, Math.min(1, G));
      const c = G < gPrev[b] ? relC : attC;
      g[b] = c * gPrev[b] + (1 - c) * G;
      S[b] = as * S[b] + (1 - as) * P;
    }
    hist[f % (D + 1)].set(S);
    for (let b = 0; b < bins; b++) {
      const v = Math.min(1, (g[Math.max(0, b - 1)] + 2 * g[b] + g[Math.min(bins - 1, b + 1)]) / 4);
      gPrev[b] = g[b];
      re[b] *= v; im[b] *= v;
      if (b > 0 && b < bins - 1) { sumG += v; cntG++; }
    }
    for (let b = 1; b < bins - 1; b++) { re[N - b] = re[b]; im[N - b] = -im[b]; }
    fft(re, im, true);
    ola.add(re, win, norm);
  }
  return { y: ola.finish(), stats: { amount: Math.round(d * 100), rt60_ms: Math.round(rt60 * 1000), rt60_estimated: !rt60Given && est.rt60 != null, decays: est.decays, floor_db: Math.round(15 * d * 10) / 10, mean_gain_db: Math.round(20 * Math.log10(sumG / Math.max(1, cntG)) * 10) / 10 } };
}

// 마이크 쿵 소리 줄이기(D-067): 무선(핀) 마이크를 손으로 치거나 옷·몸에 부딪히면 낮은 대역에 짧고 큰 '쿵'이 생긴다.
// 250Hz 아래 성분(영위상 저역통과 — 나머지와 합치면 원래 신호)에서 5ms 에너지가 주변(±300ms, 가운데 ±30ms 제외) 중앙값보다
// (22 − 8·d)dB 넘게 갑자기(10ms 안에 6dB 넘게) 솟고, 가운데 대역(300Hz~2kHz)보다 8dB 넘게 더 솟으며(목소리와 구분 — D-067 실제 카드 시험),
// 200ms 안에 끝나는 곳을 찾아, 그 동안 낮은 대역만 솟은 만큼 − 3dB(최대 30·d dB) 낮춘다(앞뒤 5ms).
// 250Hz 위(말소리 대부분)는 그대로. 부딪힘의 높은 '탁'은 짧은 튀는 소리 낮추기(declick)가 맡는다. 잘린(클리핑) 샘플은 되살리지 않는다.
export function thumpSuppress(x, sr, amount) {
  const d = Math.max(0, Math.min(1, amount / 100));
  const len = x.length;
  if (d <= 0 || len < sr * 0.7) return { y: x, stats: { thumps: 0 } };
  const lo = applyBiquad(x, biquad('lowpass', 250, sr, Math.SQRT1_2), sr);
  // 비교용 가운데 대역(약 300Hz~2kHz): 목소리는 낮은 대역과 가운데 대역이 같이 커지고, 쿵은 낮은 대역만 훨씬 커진다
  const mid = applyBiquad(Float32Array.from(x, (v, i) => v - lo[i]), biquad('lowpass', 2000, sr, Math.SQRT1_2), sr);
  const h = Math.round(0.005 * sr), n = Math.floor(len / h), e = new Float64Array(n), em = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0, sm = 0;
    for (let i = f * h; i < (f + 1) * h; i++) { s += lo[i] * lo[i]; sm += mid[i] * mid[i]; }
    e[f] = 10 * Math.log10(s / h + 1e-20); em[f] = 10 * Math.log10(sm / h + 1e-20);
  }
  const W = 60, C = 6, thr = 22 - 8 * d, maxDepth = 30 * d;
  const gain = new Float32Array(len).fill(1);
  const events = [];
  for (let f = 2; f < n; f++) {
    const w = [];
    for (let k = Math.max(0, f - W); k <= Math.min(n - 1, f + W); k++) if (Math.abs(k - f) > C) w.push(e[k]);
    w.sort((a, b) => a - b);
    const base = w[w.length >> 1];
    if (e[f] - base <= thr || e[f] - Math.min(e[f - 1], e[f - 2]) < 6) continue; // 갑자기 솟는 곳에서 시작
    // 낮은 대역이 가운데 대역보다 8dB 넘게 더 솟아야 쿵(목소리 첫소리·파열음은 둘이 같이 커진다)
    const wm = [];
    for (let k = Math.max(0, f - W); k <= Math.min(n - 1, f + W); k++) if (Math.abs(k - f) > C) wm.push(em[k]);
    wm.sort((a, b) => a - b);
    const midEx = Math.max(...em.subarray(f, Math.min(n, f + 4))) - wm[wm.length >> 1];
    if (e[f] - base - midEx < 8) continue;
    let g = f;
    while (g + 1 < n && e[g + 1] - base > 6) g++;
    if (g - f + 1 > 40) { f = g; continue; } // 200ms 넘으면 쿵이 아니다(말·음악일 수 있음)
    for (let k = f; k <= g; k++) {
      const dep = Math.min(maxDepth, Math.max(0, e[k] - base - 3));
      const gk = 10 ** (-dep / 20), ramp = h;
      for (let i = Math.max(0, k * h - ramp); i < Math.min(len, (k + 1) * h + ramp); i++) {
        const t = i < k * h ? (k * h - i) / ramp : i >= (k + 1) * h ? (i - (k + 1) * h + 1) / ramp : 0;
        const gi = gk + (1 - gk) * (t > 0 ? 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, t)) : 0);
        if (gi < gain[i]) gain[i] = gi;
      }
    }
    events.push([Math.round((f * h / sr) * 1000) / 1000, Math.round((e[f] - base) * 10) / 10, (g - f + 1) * 5]);
    f = g;
  }
  if (!events.length) return { y: x, stats: { thumps: 0 } };
  let clipped = 0;
  const y = new Float32Array(len);
  for (let i = 0; i < len; i++) { y[i] = x[i] - lo[i] + lo[i] * gain[i]; if (gain[i] < 1 && Math.abs(x[i]) >= 0.999) clipped++; }
  return { y, stats: { thumps: events.length, events: events.slice(0, 20), clipped_samples: clipped } };
}

// 잡소리 구간 낮추기(D-140): 핀 마이크의 지직거림·건드림·옷 스침(30~300ms)을 **사람이 고른 구간에서만** 낮춘다.
// 한 채널만 쓴다(다른 채널을 참고하지 않음 — 사용자 2026-12-08). 실제 카드에서 한 채널의 특징(고역 모양·거칠기·유성음과 겹침)으로는
// 'ㅅ·ㅆ' 같은 마찰음과 가를 수 없었다(D-140) → 자동으로 낮추지 않고, findBursts는 후보만 제안한다.
// 방법: 구간 앞뒤(±0.4초, 구간 경계에서 프레임 반+경사만큼 띄움, 다른 구간 제외)의 같은 채널 소리를 bin마다 잰 '주변 스펙트럼'을 천장으로,
// 구간 안 스펙트럼이 그보다 큰 만큼만 낮춘다(이득 ≤ 1, 최대 depthDb). 대역마다 천장이 다르다:
//  - 높은 대역(≥ fromHz, 지직·스침): 주변의 중앙값(hi.q) + hi.db — 고른 구간 안의 높은 소리는 주변 보통 크기까지
//  - 낮은 대역(< lowHz, 쿵): 주변의 중앙값(low.q) + low.db — 쿵 바로 뒤에 말이 이어져도 쿵 앞의 조용한 크기 쪽으로(실제 카드 0073H9 6.6초)
//  - 목소리 몸통(lowHz~fromHz): 주변의 큰 쪽(body.q = 90% 분위) + body.db — 말소리 큰 음절은 남기고 그보다 솟은 것만.
//    mid = true일 때만(기본 켬, D-140 2차: 실제 카드에서 지직거림이 몸통에도 +15~18dB 솟아 들렸다)
//  - '말 없음' 구간(ranges의 셋째 값 = true, 편집자가 고름 — D-140 4차·5차): 목소리가 없는 프레임에서만 저역·몸통(높은 대역 아래)의 천장을
//    앞뒤 1초 주변의 바닥 소리(quiet_q = 10% 분위)로. 높은 대역('ㅅ·ㅆ' 자음)과 목소리가 있는 프레임(앞뒤 약 20ms 포함)은 위 보통 천장 그대로.
//    목소리 판단은 그 프레임 둘레 2048표본만 본다(makeVoicedAt) → 미리듣기 = 렌더.
//    4차는 모든 대역·모든 프레임을 바닥까지 낮춰 말소리까지 지워졌다(사용자 "너무 지워서 말소리까지 지워졌어").
// 목소리 기본음 아래(sub_hz = 70Hz 아래, 91Hz까지 경사)는 모든 구간·모든 프레임에서 바닥 소리(quiet_q)까지(D-140 5차): 쿵은 이 대역이 바닥보다 +42~48dB인데
// 말소리는 +12dB뿐이다(0073H9, 남성 목소리 기본음 약 100Hz 위) — 말소리를 건드리지 않고 쿵의 몸집을 덜어낸다.
// 0Hz 칸(아주 낮은 성분)도 낮춘다(D-140 4차): 마이크를 건드린 쿵은 20Hz 아래가 매우 크고(0073H9 4.03초), 그대로 두면 창 번짐으로 20~250Hz에 남았다.
// 구간 밖 표본은 원본 그대로(같은 값). 새 소리를 만들지 않는다 — 메우거나 예측하지 않고 낮추기만.
// 프레임 격자는 절대 표본 위치(absOff = 클립 시작 표본)에 맞춰 미리듣기 창과 렌더가 같은 프레임을 쓴다.
// 목소리 판단(D-140 5차): 표본 c 둘레 2048표본(버퍼 밖은 0)만 보고, 100~1000Hz 파워의 자기상관(Hann 창 보정)이 75~400Hz 주기에서 thr(말 없음 기본 0.5) 이상이면 목소리.
// 말 없음에서는 다섯 프레임 중 둘 이상이면 목소리로 본다: 실제 카드 0073H9·0053HV에서 voicingTrack이 유성으로 본 프레임은 0.0~0.3dB만 더 줄었다(잡음·쿵을 목소리로 보는 쪽으로 틀린다 = 덜 낮춤).
// 한 프레임 둘레만 보므로 미리듣기 창과 렌더가 같은 답을 낸다(voicingTrack은 클립 전체 바닥 크기를 써서 창마다 달라질 수 있다).
export function makeVoicedAt(x, sr, thr = 0.5) { const score = makeVoiceScore(x, sr); return (c) => score(c) >= thr; }
export function makeVoiceScore(x, sr) {
  const len = x.length, NV = 2048, fftV = makeFft(NV), winV = new Float64Array(NV), reV = new Float64Array(NV), imV = new Float64Array(NV);
  for (let i = 0; i < NV; i++) winV[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / NV);
  const lagLo = Math.floor(sr / 400), lagHi = Math.min(NV / 2, Math.ceil(sr / 75)), kLo = Math.ceil((100 * NV) / sr), kHi = Math.floor((1000 * NV) / sr);
  const wac = new Float64Array(lagHi + 1); // Hann 창 자체의 자기상관(정규화) — 지연이 길수록 작아지는 것을 보정
  { let w0 = 0; for (let i = 0; i < NV; i++) w0 += winV[i] * winV[i]; for (let L = 0; L <= lagHi; L++) { let v = 0; for (let i = 0; i + L < NV; i++) v += winV[i] * winV[i + L]; wac[L] = v / w0; } }
  return (c) => {
    for (let i = 0; i < NV; i++) { const j = c - NV / 2 + i; reV[i] = (j >= 0 && j < len ? x[j] : 0) * winV[i]; imV[i] = 0; }
    fftV(reV, imV, false);
    for (let k = 0; k <= NV / 2; k++) { const p = k >= kLo && k <= kHi ? reV[k] * reV[k] + imV[k] * imV[k] : 0; reV[k] = p; imV[k] = 0; }
    for (let k = 1; k < NV / 2; k++) { reV[NV - k] = reV[k]; imV[NV - k] = 0; }
    fftV(reV, imV, true);
    const r0 = reV[0];
    if (!(r0 > 1e-14)) return 0;
    let best = 0;
    for (let L = lagLo; L <= lagHi; L++) best = Math.max(best, reV[L] / r0 / wac[L]);
    return best;
  };
}
export const BURST_DEFAULTS = Object.freeze({ depth_db: 40, from_hz: 2000, low_hz: 250, fade_ms: 10, context_sec: 0.4, hi_q: 0.5, hi_db: 0, low_q: 0.5, low_db: 0, body_q: 0.9, body_db: 3, mid: true, quiet_q: 0.1, quiet_context_sec: 1, sub_hz: 70, voice_thr: 0.5, voice_need: 2 });
export function burstSuppress(x, sr, ranges, { depthDb = BURST_DEFAULTS.depth_db, fromHz = BURST_DEFAULTS.from_hz, lowHz = BURST_DEFAULTS.low_hz, fadeMs = BURST_DEFAULTS.fade_ms, contextSec = BURST_DEFAULTS.context_sec, hiQ = BURST_DEFAULTS.hi_q, hiDb = BURST_DEFAULTS.hi_db, lowQ = BURST_DEFAULTS.low_q, lowDb = BURST_DEFAULTS.low_db, bodyQ = BURST_DEFAULTS.body_q, bodyDb = BURST_DEFAULTS.body_db, mid = BURST_DEFAULTS.mid, quietQ = BURST_DEFAULTS.quiet_q, quietContextSec = BURST_DEFAULTS.quiet_context_sec, subHz = BURST_DEFAULTS.sub_hz, voiceThr = BURST_DEFAULTS.voice_thr, voiceNeed = BURST_DEFAULTS.voice_need, absOff = 0 } = {}) {
  const len = x.length;
  const N = 1024, H = 256, bins = N / 2 + 1, fft = makeFft(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const norm = 1 / 1.5; // 주기 Hann² 4겹 합 = 1.5
  const fade = Math.max(1, Math.round((fadeMs / 1000) * sr)), ctx = Math.round(contextSec * sr), guard = N / 2 + fade;
  // 구간 합치기(겹치거나 경사 두 개 안으로 붙은 것)
  // 셋째 값 quiet = '말 없음'. 합쳐진 구간은 모두 말 없음일 때만 말 없음(말소리를 바닥까지 낮추지 않게)
  const rs = ranges.map(([a, b, quiet]) => [Math.max(0, a), Math.min(len, b), !!quiet]).filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  const merged = [];
  for (const r of rs) { const m = merged.at(-1); if (m && r[0] <= m[1] + 2 * fade) { m[1] = Math.max(m[1], r[1]); m[2] = m[2] && r[2]; } else merged.push([...r]); }
  if (!merged.length || depthDb <= 0) return { y: x, stats: { ranges: 0, skipped: 0 } };
  const floorG = 10 ** (-depthDb / 20);
  // bin마다 무게: 높은 대역 wh(0.85·fromHz~fromHz 직선), 낮은 대역 wl(lowHz~1.2·lowHz 직선), 몸통 wm = 나머지(mid일 때만)
  const wh = new Float64Array(bins), wl = new Float64Array(bins), wm = new Float64Array(bins), ws = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    const f = (k * sr) / N;
    wh[k] = f >= fromHz ? 1 : f <= 0.85 * fromHz ? 0 : (f - 0.85 * fromHz) / (0.15 * fromHz);
    wl[k] = (f <= lowHz ? 1 : f >= 1.2 * lowHz ? 0 : (1.2 * lowHz - f) / (0.2 * lowHz)) * (1 - wh[k]);
    wm[k] = mid ? Math.max(0, 1 - wh[k] - wl[k]) : 0;
    ws[k] = f <= subHz ? 1 : f >= 1.3 * subHz ? 0 : (1.3 * subHz - f) / (0.3 * subHz); // 목소리 기본음 아래(D-140 5차)
  }
  const sw = Array.from({ length: bins }, (_, k) => Math.max(1, Math.round(k * 0.08))); // 주파수 평활 폭(약 ±1/8옥타브)
  const smooth = (P) => {
    const c = new Float64Array(bins + 1);
    for (let k = 0; k < bins; k++) c[k + 1] = c[k] + P[k];
    const o = new Float64Array(bins);
    for (let k = 0; k < bins; k++) { const a = Math.max(0, k - sw[k]), b = Math.min(bins - 1, k + sw[k]); o[k] = (c[b + 1] - c[a]) / (b - a + 1); }
    return o;
  };
  const re = new Float64Array(N), im = new Float64Array(N);
  const spectrum = (s) => { // 프레임 시작 s(버퍼 밖은 0)의 파워
    for (let i = 0; i < N; i++) { const j = s + i; re[i] = (j >= 0 && j < len ? x[j] : 0) * win[i]; im[i] = 0; }
    fft(re, im, false);
    const P = new Float64Array(bins);
    for (let k = 0; k < bins; k++) P[k] = re[k] * re[k] + im[k] * im[k];
    return P;
  };
  // 절대 격자: 프레임 시작 s는 (s + absOff) % H == 0
  const gridAtOrBefore = (s) => s - ((((s + absOff) % H) + H) % H);
  const inAny = (a, b) => merged.some(([p, q]) => a < q + guard && b > p - guard);
  const gainOf = (P, C) => (P > C ? Math.max(floorG, Math.sqrt(C / P)) : 1);
  const voicedAt = makeVoicedAt(x, sr, voiceThr);
  const HOLD = 4; // 목소리 프레임 앞뒤 4프레임(약 21ms)도 목소리로
  const y = new Float32Array(x);
  let done = 0, skipped = 0, maxCut = 0, quiets = 0, voicedFrames = 0, quietFrames = 0;
  const cuts = [];
  const ctxQ = Math.max(ctx, Math.round(quietContextSec * sr));
  for (const [a, b, quiet] of merged) {
    // 주변 스펙트럼: 프레임 [s, s+N)이 구간(± guard) 밖이고 버퍼 안인 앞뒤 1초(ctxQ) 안 프레임. 보통 천장은 앞뒤 ctx(0.4초) 안 것만, 바닥 소리는 1초 안 모두로
    const refs = [], near = [];
    for (let s = gridAtOrBefore(a - ctxQ); s + N <= a - fade; s += H) if (s >= 0 && !inAny(s, s + N)) { const P = smooth(spectrum(s)); refs.push(P); if (s >= a - ctx) near.push(P); }
    for (let s = gridAtOrBefore(b + fade) + H; s <= b + ctxQ; s += H) if (s >= 0 && s + N <= len && !inAny(s, s + N)) { const P = smooth(spectrum(s)); refs.push(P); if (s <= b + ctx) near.push(P); }
    if (near.length < 6) { skipped++; continue; } // 주변 소리가 너무 적다(클립 끝·구간이 촘촘함) — 그대로 둔다
    const cHi = new Float64Array(bins), cLo = new Float64Array(bins), cMid = new Float64Array(bins), cFl = new Float64Array(bins), col = new Float64Array(near.length), colA = new Float64Array(refs.length);
    const q = (v) => Math.floor(v * (near.length - 1)), iH = q(hiQ), iL = q(lowQ), iM = q(bodyQ), iQ = Math.floor(quietQ * (refs.length - 1)), pH = 10 ** (hiDb / 10), pL = 10 ** (lowDb / 10), pM = 10 ** (bodyDb / 10);
    for (let k = 0; k < bins; k++) {
      for (let j = 0; j < near.length; j++) col[j] = near[j][k];
      for (let j = 0; j < refs.length; j++) colA[j] = refs[j][k];
      col.sort(); colA.sort();
      cHi[k] = col[iH] * pH; cLo[k] = col[iL] * pL; cMid[k] = col[iM] * pM; cFl[k] = Math.min(colA[iQ], cLo[k], cMid[k]);
    }
    // 바꾸는 표본 [o0, o1): 무게 > 0인 프레임(가운데가 (a − fade, b + fade))이 덮는 곳. 이 표본을 덮는 프레임은 모두 다시 더한다
    const o0 = Math.max(0, a - fade - N / 2), o1 = Math.min(len, b + fade + N / 2);
    const acc = new Float64Array(o1 - o0);
    let eIn = 0, eOut = 0;
    const s0 = gridAtOrBefore(o0 - N + 1);
    // 말 없음: 프레임마다 목소리 판단(앞뒤 HOLD 프레임으로 넓힘) — 목소리 프레임은 보통 천장
    let voiced = null;
    if (quiet) {
      // 프레임 점수 → 다섯 프레임(약 27ms) 중 voiceNeed(2) 이상이면 목소리(잡음이 한 프레임 넘는 것은 빼고) → 앞뒤 HOLD 프레임으로 넓힘
      const nF = Math.ceil((o1 - s0) / H) + 1, P2 = HOLD + 2, v = new Uint8Array(nF + 2 * P2), m = new Uint8Array(nF + 2 * HOLD);
      for (let i = -P2; i < nF + P2; i++) v[i + P2] = voicedAt(s0 + i * H + N / 2) ? 1 : 0;
      for (let i = 0; i < nF + 2 * HOLD; i++) m[i] = v[i] + v[i + 1] + v[i + 2] + v[i + 3] + v[i + 4] >= voiceNeed ? 1 : 0;
      voiced = new Uint8Array(nF);
      for (let i = 0; i < nF; i++) { let on = 0; for (let d = 0; d <= 2 * HOLD; d++) on |= m[i + d]; voiced[i] = on; }
    }
    for (let s = s0; s < o1; s += H) {
      const c = s + N / 2;
      const w = c >= a && c <= b ? 1 : c < a ? Math.max(0, 1 - (a - c) / fade) : Math.max(0, 1 - (c - b) / fade);
      if (w <= 0) { // 그대로: x·win²·norm
        for (let i = 0; i < N; i++) { const j = s + i; if (j >= o0 && j < o1) acc[j - o0] += x[j] * win[i] * win[i] * norm; }
        continue;
      }
      const P = smooth(spectrum(s));
      const fq = quiet && !voiced[(s - s0) / H];
      if (quiet && c >= a && c <= b) { quietFrames++; if (!fq) voicedFrames++; }
      for (let k = 0; k < bins; k++) {
        if (!fq && wh[k] <= 0 && wl[k] <= 0 && wm[k] <= 0) continue;
        // 목소리 없는 프레임: 높은 대역은 보통 천장, 그 아래(저역·몸통, 0Hz 포함)는 바닥 소리까지(보통 천장과 둘 중 더 낮은 쪽)
        const gq = fq ? 1 - w * (1 - wh[k]) * (1 - gainOf(P[k], cFl[k])) : 1; // 보통 천장보다 더 키우지 않게 min
        const gs = ws[k] > 0 ? 1 - w * ws[k] * (1 - gainOf(P[k], cFl[k])) : 1;
        const g = Math.min(gq, gs, (wh[k] <= 0 && wl[k] <= 0 && wm[k] <= 0) ? 1 : Math.min(1 - w * wh[k] * (1 - gainOf(P[k], cHi[k])), 1 - w * wl[k] * (1 - gainOf(P[k], cLo[k])), 1 - w * wm[k] * (1 - gainOf(P[k], cMid[k]))));
        if (c >= a && c <= b) { const p = re[k] * re[k] + im[k] * im[k]; eIn += p; eOut += p * g * g; }
        re[k] *= g; im[k] *= g;
      }
      for (let k = 1; k < bins - 1; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
      fft(re, im, true);
      for (let i = 0; i < N; i++) { const j = s + i; if (j >= o0 && j < o1) acc[j - o0] += re[i] * win[i] * norm; }
    }
    for (let j = o0; j < o1; j++) y[j] = acc[j - o0];
    const cut = eOut > 0 ? Math.round(10 * Math.log10(eIn / eOut) * 10) / 10 : 0;
    cuts.push(cut); maxCut = Math.max(maxCut, cut); done++; if (quiet) quiets++;
  }
  return { y, stats: { ranges: done, skipped, quiet: quiets, quiet_voiced_frames: voicedFrames, quiet_frames: quietFrames, cut_db_max: maxCut, cut_db: cuts.slice(0, 50), depth_db: depthDb, from_hz: fromHz, mid } };
}

// 잡소리 후보 찾기(D-140, 제안만): 한 채널에서 5ms 프레임마다 ① 12kHz 위(나이퀴스트가 낮으면 4kHz 위) ② 250Hz 아래가
// 주변(±300ms, 가운데 ±30ms 제외) 중앙값보다 minRiseDb 넘게 솟은 덩어리(400ms까지). ②는 가운데 대역(300Hz~3kHz)보다 8dB 넘게 더 솟을 때만(목소리와 구분, D-067).
// 기준 − 3dB를 넘는 프레임이 둘(10ms) 이상인 덩어리만(고역이 기준 + 5dB 넘으면 하나도). 경계는 min(기준 − 6, 14)dB까지, 앞뒤 0.1초 안의 약한 고역 솟음(12dB, 15ms)은 꼬리로 붙인다. 마찰음('ㅅ·ㅆ')도 ①로 잡힌다 — 편집자가 들어 보고 지운다. 솟은 크기 순으로 최대 maxCount개, 시간 순으로 돌려준다.
export function findBursts(x, sr, { clipStartSec = 0, minRiseDb = 20, maxCount = 150 } = {}) {
  const N = 512, H = Math.round(0.005 * sr), fft = makeFft(N), bins = N / 2;
  const hiLo = sr / 2 > 14000 ? 12000 : 4000, hiHi = Math.min(20000, sr / 2);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const n = Math.max(0, Math.floor((x.length - N) / H) + 1);
  const U = new Float64Array(n), L = new Float64Array(n), M = new Float64Array(n), Q = new Float64Array(n);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < n; f++) {
    const o = f * H;
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * win[i]; im[i] = 0; }
    fft(re, im, false);
    let u = 0, l = 0, m = 0, q4 = 0;
    for (let k = 1; k < bins; k++) {
      const hz = (k * sr) / N, p = re[k] * re[k] + im[k] * im[k];
      if (hz >= hiLo && hz < hiHi) u += p; else if (hz < 250) l += p; else if (hz >= 300 && hz < 3000) m += p;
      if (hz >= 4000 && hz < Math.min(12000, sr / 2)) q4 += p;
    }
    // 바닥 −50(이 FFT 크기로 약 −92dBFS): 디지털 무음(0)에서 시작하는 소리가 수백 dB 솟은 것으로 보이지 않게
    U[f] = Math.max(-50, 10 * Math.log10(u + 1e-20)); L[f] = Math.max(-50, 10 * Math.log10(l + 1e-20)); M[f] = Math.max(-50, 10 * Math.log10(m + 1e-20)); Q[f] = Math.max(-50, 10 * Math.log10(q4 + 1e-20));
  }
  const W = Math.round(0.3 / 0.005), C = Math.round(0.03 / 0.005);
  const localMed = (A) => {
    const out = new Float64Array(n), w = [];
    for (let f = 0; f < n; f++) {
      w.length = 0;
      for (let k = Math.max(0, f - W); k <= Math.min(n - 1, f + W); k += 2) if (Math.abs(k - f) > C) w.push(A[k]);
      w.sort((p, q) => p - q);
      out[f] = w.length ? w[w.length >> 1] : A[f];
    }
    return out;
  };
  const mU = localMed(U), mL = localMed(L), mM = localMed(M), mQ = localMed(Q);
  // 저역: 가운데 대역보다 8dB 넘게 더 솟고, 그 순간 저역이 가운데 대역보다 10dB 넘게 크다(남성 목소리 기본음은 250Hz 아래라 말 시작에도 저역이 솟는다 — 시험 BU-3)
  // 기준은 주변 중앙값과 바로 앞 50ms(10~60ms 전) 중앙값 중 낮은 쪽 — 쿵 바로 뒤에 말이 이어지면 주변 중앙값이 높아 놓쳤다(0073H9 6.6초, D-140 2차)
  const prevMed = (A) => { const out = new Float64Array(n), w = []; for (let f = 0; f < n; f++) { w.length = 0; for (let k = Math.max(0, f - 12); k <= f - 2; k++) w.push(A[k]); w.sort((p, q) => p - q); out[f] = w.length ? w[w.length >> 1] : A[f]; } return out; };
  const pL = prevMed(L), pM = prevMed(M);
  const lowRise = (f, bL, bM) => (L[f] - bL - Math.max(0, M[f] - bM) > 8 ? L[f] - bL : -99);
  const riseU = (f) => U[f] - mU[f], riseL = (f) => (L[f] - M[f] > 10 ? Math.max(lowRise(f, mL[f], mM[f]), lowRise(f, Math.min(mL[f], pL[f]), Math.min(mM[f], pM[f]))) : -99);
  const T = minRiseDb, E = Math.min(T - 6, 14), maxLen = Math.round(0.4 / 0.005);
  const events = [];
  for (const [kind, rise] of [['high', riseU], ['low', riseL]]) {
    for (let f = 0; f < n; ) {
      if (rise(f) <= T) { f++; continue; }
      // 경계는 기준과 상관없이 E(= min(T − 6, 14)dB)까지 넓힌다 — 기준을 높여도 잡소리 꼬리까지 덮게
      let a = f, b = f, peak = rise(f);
      while (a > 0 && rise(a - 1) > E && b - a < maxLen) a--;
      while (b + 1 < n && (rise(b + 1) > E || (b + 2 < n && rise(b + 2) > E)) && b - a < maxLen) { b++; peak = Math.max(peak, rise(b)); }
      // T − 3dB 넘는 프레임이 하나뿐(5ms)이면 버린다(소리가 갑자기 시작하는 첫 프레임도 이렇게 보인다).
      // 다만 고역이 기준 + 5dB 넘게 솟은 한 프레임은 남긴다 — 아주 짧은 지직거림(0073H9 8.92초, +26dB 5ms)을 '튀는 소리 낮추기'가 잡지 못했다(D-140 3차)
      let over = 0;
      for (let k = a; k <= b; k++) if (rise(k) > T - 3) over++;
      if (over >= 2 || (kind === 'high' && peak > T + 5)) events.push({ kind, a, b, peak });
      f = b + 1;
    }
  }
  // 꼬리 잇기(D-140 3차): 찾은 덩어리 앞뒤 0.1초 안에서 고역(12kHz 위 또는 4~12kHz)이 12dB 넘게 15ms 이상 솟은 곳을 그 덩어리에 붙인다.
  // 잡소리는 잠깐 꺼졌다 다시 이어지는데(0073H9 5.31~5.39·6.62~6.66·10.87~10.97초, +12~19dB), 기준에 못 미쳐 구간 밖에 남았다(2차를 들은 사용자 "아직 부족해").
  // 이웃한 덩어리가 없는 약한 솟음은 붙이지 않는다(마찰음 후보가 늘지 않게). 한 덩어리는 400ms까지.
  const WT = 12, nearT = Math.round(0.1 / 0.005), riseW = (f) => Math.max(riseU(f), Q[f] - mQ[f]), weak = [];
  for (let f = 0; f < n; ) {
    if (riseW(f) <= WT) { f++; continue; }
    let b = f;
    while (b + 1 < n && (riseW(b + 1) > WT || (b + 2 < n && riseW(b + 2) > WT)) && b - f < maxLen) b++;
    if (b - f + 1 >= 3) weak.push([f, b]);
    f = b + 1;
  }
  for (const e of events) {
    for (let grew = true; grew; ) {
      grew = false;
      for (const [p, q] of weak) if (q >= e.a - nearT && p <= e.b + nearT && (p < e.a || q > e.b) && Math.max(e.b, q) - Math.min(e.a, p) < maxLen) { e.a = Math.min(e.a, p); e.b = Math.max(e.b, q); grew = true; }
    }
  }
  // 겹치거나 앞뒤 여유(앞 20·뒤 60ms)를 붙이면 닿는 덩어리는 하나로(고역+저역 = both)
  events.sort((p, q) => p.a - q.a);
  const out = [], near = Math.ceil((0.08 * sr + N) / H);
  for (const e of events) {
    const m = out.at(-1);
    if (m && e.a <= m.b + near) { m.b = Math.max(m.b, e.b); m.peak = Math.max(m.peak, e.peak); if (m.kind !== e.kind) m.kind = 'both'; } else out.push({ ...e });
  }
  // 앞 20ms·뒤 60ms 여유(뒤는 울림·꼬리, D-140 2차)
  const pre = 0.02, post = 0.06, toSec = (s) => Math.round((clipStartSec + s) * 1000) / 1000, voicedAt = makeVoicedAt(x, sr);
  const total = out.length;
  const top = out.sort((p, q) => q.peak - p.peak).slice(0, maxCount).sort((p, q) => p.a - q.a);
  return {
    ranges: top.map((e) => {
      const a = Math.max(0, (e.a * H) / sr - pre), b = Math.min(x.length / sr, (e.b * H + N) / sr + post);
      // 목소리 비율(10ms마다, D-140 5차): 낮으면 말 사이의 잡소리 — 화면이 '말 없음'을 제안한다
      let v = 0, n = 0;
      for (let t = a; t <= b; t += 0.01, n++) v += voicedAt(Math.round(t * sr)) ? 1 : 0;
      return { start_sec: toSec(a), end_sec: toSec(b), kind: e.kind, rise_db: Math.round(e.peak * 10) / 10, voiced: n ? Math.round((v / n) * 100) / 100 : 0 };
    }),
    found: total, min_rise_db: T, high_band_hz: [hiLo, hiHi],
  };
}

// 사람이 읽는 봉우리 목록(보고서·자동 제안): [{ hz, db }] 깊은 순
export function tonalPeaks(depth, sr, N) {
  const out = [];
  for (let b = 1; b < depth.length - 1; b++) if (depth[b] > 0 && depth[b] >= depth[b - 1] && depth[b] > depth[b + 1]) out.push({ hz: Math.round((b * sr) / N), db: Math.round(depth[b] * 10) / 10 });
  return out.sort((a, b) => b.db - a.db);
}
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

// ---------------------------------------------------------------- 학습형 음성 분리 적용(연구용, D-073)
// d = 분리 엔진 출력(engine/separation.mjs, 같은 길이·시간축). 원본 x에 쓰는 방법 두 가지:
//  mask(기본): 짧은 창(약 21ms) STFT에서 bin마다 G = min(1, |D|/|X|)를 원본 X에 곱한다. 위상은 원본 그대로 → 기존 엔진과 같은 불변식(이득 ≤ 1,
//    입력에 없는 성분이 생기지 않음)을 이 단계에서 직접 강제한다. 엔진이 키운 곳(|D| > |X|)은 1로 묶인다.
//  direct(연구): y = lim·x + (1−lim)·d — 엔진 출력을 그대로 쓴다. DFN의 복소 필터는 이웃 프레임을 섞어 크기를 키우고 위상을 바꿀 수 있다
//    (이득 ≤ 1이 보장되지 않음). 그래서 기본값이 아니고, 키운 에너지 비율을 보고서에 남긴다.
// 강도(0~100) → 감쇠 한계 att = 0.5 × 강도 dB(100 → 50dB), lim = 10^(−att/20). mask: G' = lim + (1−lim)·G. 강도 0 → 원본 그대로(처리 안 함).
// 말소리 칸 한계(speechDb, D-122, mask만): 엔진이 약한 자음·말끝을 잡음으로 잘못 봐도 speechDb까지만 깎는다. 어느 칸을 '말소리'로 보나:
//   ① 시간 — 말 구간(speechKeep: 원본·엔진 출력 중 하나라도 목소리, 앞 120·뒤 250ms 여유). 쉼은 att 그대로(잡음이 가장 잘 들리는 곳).
//      dB로 평활: 말로 들어갈 때(덜 깎기) 10ms, 쉼으로 갈 때 30ms.
//   ② 주파수 칸 — 말 구간 안에서도 원본 칸이 그 bin의 잡음 바닥보다 9dB 넘게 솟은 곳만(15dB에서 다 풀림). 바닥 = 칸 파워(130ms 평활)의
//      최근 1.5초 최솟값 × 2(최소 통계 편향 보정, 0.25초 묶음 6개). 처음엔 ①만 했는데 실제 인터뷰(0001P4 CH2)는 93%가 말 구간이라 말 사이 잡음까지 덜 깎여
//      바닥 잡음이 2.4~4.7dB 커졌다 → 잡음 높이 칸은 말하는 동안에도 att까지.
//   칸 한계 = att − w·(att − 시간 한계), w = 솟은 정도(0~1). null이면 예전과 같다. 이득 ≤ 1 그대로.
export const SEPARATION_MODES = ['mask', 'direct'];
// 분리 한계를 나눌 말 구간: 원본과 엔진 출력 둘 중 하나라도 말로 보면 말(엔진이 지운 약한 말도 원본 쪽에서 잡는다)
export function speechKeep(x, d, sr) {
  const a = voicingTrack(x, sr), b = voicingTrack(d, sr);
  const keep = new Uint8Array(a.frames);
  for (let f = 0; f < a.frames; f++) keep[f] = a.keep[f] || (f < b.frames && b.keep[f]) ? 1 : 0;
  return { frames: a.frames, hopS: a.hopS, keep };
}
export function applySeparation(x, d, sr, { mode = 'mask', strength = 0, speechDb = null, keep = null } = {}) {
  if (!(strength > 0)) return { y: x, stats: null };
  if (!d || d.length !== x.length) throw new EngineError('SEPARATION_NOT_PREPARED', '음성 분리 결과가 없거나 길이가 원본과 다릅니다.', 5);
  const attDb = 0.5 * Math.min(100, strength), lim = 10 ** (-attDb / 20);
  const N = 2 ** Math.round(Math.log2(0.0213 * sr)), H = N / 4, bins = N / 2 + 1, pad = N, len = x.length;
  // 프레임마다 감쇠 한계(dB). 말 구간 한계가 없으면 모두 att(예전과 같은 값)
  const split = mode === 'mask' && speechDb != null && speechDb < attDb;
  const tr = split ? keep || speechKeep(x, d, sr) : null;
  let curDb = attDb, speechFr = 0, pauseFr = 0;
  const aOpen = Math.exp(-H / (0.01 * sr)), aClose = Math.exp(-H / (0.03 * sr));
  const limAt = (f) => {
    if (!split) return lim;
    const c = f * H + N / 2 - pad; // 이 프레임 가운데 표본
    const k = tr.frames ? tr.keep[Math.max(0, Math.min(tr.frames - 1, Math.floor(c / tr.hopS)))] : 0;
    if (k) speechFr++; else pauseFr++;
    const t = k ? speechDb : attDb, a = t < curDb ? aOpen : aClose;
    curDb = a * curDb + (1 - a) * t;
    return curDb;
  };
  // ② 칸별 잡음 바닥(말 구간 한계를 쓸 때만)
  const sm = split ? new Float64Array(bins) : null, sl = split ? new Float64Array(bins) : null, fl = split ? new Float64Array(bins) : null;
  // 바닥 = 최근 1.5초 최솟값: 0.25초 묶음 6개의 최솟값 고리(Martin 최소 통계 방식) — 디지털 무음 뒤에도 1.5초 안에 바닥이 돌아온다
  const V = Math.max(1, Math.round((0.25 * sr) / H)), U = 6;
  const cur = split ? new Float64Array(bins).fill(Infinity) : null, ringMin = split ? new Float64Array(bins).fill(Infinity) : null;
  const ring = split ? Array.from({ length: U }, () => new Float64Array(bins).fill(Infinity)) : null;
  let subN = 0, subI = 0;
  const f0 = Math.ceil((pad - N / 2) / H), T0 = 10 ** (9 / 10), aSlow = Math.exp(-H / (0.13 * sr));
  let protCells = 0, speechCells = 0;
  if (split) { const k0 = tr.frames && tr.keep[0]; curDb = k0 ? speechDb : attDb; }
  const fft = makeFft(N), win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const norm = (2 * H) / N, frames = Math.ceil((len + 2 * pad - N) / H) + 1;
  const xr = new Float64Array(N), xi = new Float64Array(N), dr = new Float64Array(N), di = new Float64Array(N);
  const ola = mode === 'mask' ? overlapAdd(len, pad, N, H) : null;
  let eX = 0, eD = 0, eUp = 0, sumG = 0, cnt = 0, maxGain = 0;
  for (let f = 0; f < frames; f++) {
    frameInput(x, pad, xr, xi, win, f * H, N);
    frameInput(d, pad, dr, di, win, f * H, N);
    fft(xr, xi, false);
    fft(dr, di, false);
    const tDb = limAt(f), open = split && tDb < attDb - 0.01;
    if (split && f >= f0 && ++subN >= V) { // 묶음 끝: 고리에 넣고 고리 최솟값 다시
      subN = 0; ring[subI].set(cur); subI = (subI + 1) % U; cur.fill(Infinity);
      for (let b = 0; b < bins; b++) { let m = Infinity; for (let u = 0; u < U; u++) if (ring[u][b] < m) m = ring[u][b]; ringMin[b] = m; }
    }
    for (let b = 0; b < bins; b++) {
      const px = xr[b] * xr[b] + xi[b] * xi[b], pd = dr[b] * dr[b] + di[b] * di[b];
      eX += px; eD += pd;
      if (pd > px) eUp += pd - px; // 엔진이 원본보다 키운 에너지
      if (!ola) continue;
      let limB = lim;
      if (split) {
        if (f >= f0) { // 앞 덧댐(0) 프레임은 건너뜀 — 0에서 올라오는 평활값이 바닥을 아주 낮게 잡아 잡음 칸까지 솟아 보였다
        sm[b] = f === f0 ? px : 0.7 * sm[b] + 0.3 * px;
        sl[b] = f === f0 ? px : aSlow * sl[b] + (1 - aSlow) * px; // 바닥은 더 느리게 평활한 파워(130ms)에서 — 빠른 평활의 최솟값은 평균보다 한참 낮아 잡음 칸도 솟아 보였다
        if (sl[b] < cur[b]) cur[b] = sl[b];
        fl[b] = 2 * Math.min(cur[b], ringMin[b]); // 최솟값은 평균 잡음보다 낮다 → ×2(+3dB) 보정
        }
        if (open) {
          speechCells++;
          const r = sm[b] / (fl[b] + 1e-30);
          if (r > T0) {
            const w = Math.min(1, (10 * Math.log10(r) - 9) / 6);
            if (w > 0.5) protCells++;
            limB = 10 ** (-(attDb - w * (attDb - tDb)) / 20);
          }
        }
      }
      const g = px > 0 ? Math.min(1, Math.sqrt(pd / px)) : 1;
      const v = limB + (1 - limB) * g;
      if (v > maxGain) maxGain = v;
      sumG += v; cnt++;
      xr[b] *= v; xi[b] *= v;
    }
    if (!ola) continue;
    for (let b = 1; b < bins - 1; b++) { xr[N - b] = xr[b]; xi[N - b] = -xi[b]; }
    fft(xr, xi, true);
    ola.add(xr, win, norm);
  }
  if (maxGain > 1 + 1e-6) throw new EngineError('SAFETY_VIOLATION', '분리 마스크 이득이 1을 넘었습니다(증폭 금지 위반).', 5);
  const y = ola ? ola.finish() : Float32Array.from(x, (v, i) => lim * v + (1 - lim) * d[i]);
  const r1 = (v) => Math.round(v * 10) / 10;
  const split_ = split && { speech_limit_db: speechDb, speech_sec: Math.round((speechFr * H) / sr * 100) / 100, pause_sec: Math.round((pauseFr * H) / sr * 100) / 100, speech_cells_protected_pct: Math.round((1000 * protCells) / Math.max(1, speechCells)) / 10 };
  return { y, stats: { mode, strength, att_limit_db: attDb, ...split_, n_fft: ola ? N : null, engine_level_change_db: r1(10 * Math.log10((eD + 1e-30) / (eX + 1e-30))), engine_amplified_energy_pct: Math.round((1e4 * eUp) / (eD + 1e-30)) / 100, ...(ola && { mean_gain_db: r1(20 * Math.log10(sumG / Math.max(1, cnt))), max_gain: maxGain }) } };
}

// ---------------------------------------------------------------- 소리 나누기(D-145)
// 갤럭시 '오디오 지우개'처럼 녹음을 몇 가지 소리로 나눠 각각의 크기를 고른다. 나누는 단위는 짧은 창(약 21ms) STFT의 칸(시간 × 주파수)이고,
// 칸마다 원본 파워를 네 몫(합 = 1)으로 가른다:
//   ① 음성 = 학습형 분리(DeepFilterNet3) 결과 파워 ÷ 원본 파워(1에서 자름). 단, 말 구간(speechKeep)에서 그 bin 잡음 바닥보다 9dB 넘게 솟고
//      (15dB에서 완전히) 늦은 잔향 추정보다 세 배 넘게 큰 칸(둘 다 평활 파워 — 순간 파워는 울림 꼬리 속에서도 자주 튀어 꼬리를 말소리로 지켰다)은 엔진이 뭐라 하든 음성으로 본다(말소리 보호 — 엔진이 말을 잡음으로 잘못 봐도 지우지 않게).
//   ② 지속 잡음 = 그 bin 잡음 바닥(130ms 평활 파워의 최근 1.5초 최솟값 × 2, D-122와 같은 추적) — 비행기 웅웅거림·에어컨처럼 늘 깔린 소리.
//   ③ 울림 = 늦은 잔향 추정(Lebart, D-066): 50ms 전 평활 파워에서 잡음 바닥을 뺀 값 × e^(−2δ·50ms), RT60은 녹음에서 잰다.
//   ④ 나머지 = 남은 몫(문·발소리·부딪힘 같은 일정하지 않은 소리).
// 칸 이득 = √(Σ 몫 × (크기/100)²) ≤ 1 — 모두 100이면 1. 원본 위상 그대로, 원본을 깎기만 한다(소리를 더하거나 만들지 않음 — 넘으면 SAFETY_VIOLATION).
// 이득은 시간으로만 부드럽게(60ms, 음성 몫이 큰 칸이 열릴 때만 5ms — 말 시작은 바로 열리고, 꼬리는 천천히 닫힘). 주파수로는 섞지 않는다(말소리 칸이 이웃 잡음 칸에 끌려 깎이지 않게).
// 원본이 0인 칸은 그대로 0(무음 → 무음).
const DFN_ENGINE_ID = 'dfn3';
export function applyStems(x, d, sr, levels = {}, { rt60 = null, keep = null, analyzeOnly = false, releaseMs = 60 } = {}) {
  if (!d || d.length !== x.length) throw new EngineError('SEPARATION_NOT_PREPARED', '음성 분석 결과가 없거나 길이가 원본과 다릅니다.', 5);
  const K = SOUND_KEYS.length;
  const lv = Object.fromEntries(SOUND_KEYS.map((k) => [k, Math.max(-100, Math.min(100, Math.round(levels?.[k] ?? 0)))]));
  const amp = SOUND_KEYS.map((k) => 1 + lv[k] / 100), g2 = amp.map((v) => v * v), maxAmp = Math.max(...amp);
  const est = rt60 ? { rt60 } : estimateRt60(x, sr);
  const RT = est.rt60 ?? 0.5;
  const N = 2 ** Math.round(Math.log2(0.0213 * sr)), H = N / 4, bins = N / 2 + 1, pad = N, len = x.length;
  const tr = keep || speechKeep(x, d, sr);
  const fft = makeFft(N), win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const norm = (2 * H) / N, frames = Math.ceil((len + 2 * pad - N) / H) + 1;
  // 잡음 바닥(D-122와 같음): 느린 평활(130ms) 파워의 0.25초 묶음 6개 최솟값 고리 × 2
  const sm = new Float64Array(bins), sl = new Float64Array(bins), fl = new Float64Array(bins), flo = new Float64Array(bins), env = new Float64Array(bins);
  const V = Math.max(1, Math.round((0.25 * sr) / H)), U = 6;
  const cur = new Float64Array(bins).fill(Infinity), ringMin = new Float64Array(bins).fill(Infinity);
  const ring = Array.from({ length: U }, () => new Float64Array(bins).fill(Infinity));
  let subN = 0, subI = 0;
  const f0 = Math.ceil((pad - N / 2) / H), T0 = 10 ** (9 / 10), aSlow = Math.exp(-H / (0.13 * sr));
  // 늦은 잔향(D-066과 같은 상수): Td = 50ms, 20ms 평활 파워
  const D = Math.max(1, Math.round((0.05 * sr) / H)), decay = Math.exp((-2 * ((3 * Math.LN10) / RT) * D * H) / sr), as = Math.exp(-H / (0.02 * sr));
  const hist = Array.from({ length: D + 1 }, () => new Float64Array(bins)), S = new Float64Array(bins);
  const relC = Math.exp(-H / ((releaseMs / 1000) * sr)), attC = Math.exp(-H / (0.005 * sr)), gPrev = new Float64Array(bins).fill(1);
  const xr = new Float64Array(N), xi = new Float64Array(N), dr = new Float64Array(N), di = new Float64Array(N), pxA = new Float64Array(bins);
  const ola = analyzeOnly ? null : overlapAdd(len, pad, N, H);
  const lowB = Math.ceil((250 * N) / sr); // 이 칸 아래(약 250Hz 밑)의 남은 소리 = 저음 잡음
  const hiB0 = Math.round((400 * N) / sr), hiB1 = Math.min(bins, Math.round((4000 * N) / sr));
  const E = new Float64Array(K), Es = new Float64Array(K), Ep = new Float64Array(K), sh = new Float64Array(K);
  let maxGain = 0, protCells = 0, speechCells = 0, speechFr = 0, pauseFr = 0;
  for (let f = 0; f < frames; f++) {
    frameInput(x, pad, xr, xi, win, f * H, N);
    frameInput(d, pad, dr, di, win, f * H, N);
    fft(xr, xi, false);
    fft(dr, di, false);
    if (f >= f0 && ++subN >= V) {
      subN = 0; ring[subI].set(cur); subI = (subI + 1) % U; cur.fill(Infinity);
      for (let b = 0; b < bins; b++) { let m = Infinity; for (let u = 0; u < U; u++) if (ring[u][b] < m) m = ring[u][b]; ringMin[b] = m; }
    }
    const c = f * H + N / 2 - pad;
    const k = tr.frames ? tr.keep[Math.max(0, Math.min(tr.frames - 1, Math.floor(c / tr.hopS)))] : 0;
    const inClip = c >= 0 && c < len;
    if (inClip) { if (k) speechFr++; else pauseFr++; }
    // 1) 칸별 평활 파워와 잡음 바닥
    for (let b = 0; b < bins; b++) {
      const px = xr[b] * xr[b] + xi[b] * xi[b];
      pxA[b] = px;
      if (f >= f0) {
        sm[b] = f === f0 ? px : 0.7 * sm[b] + 0.3 * px;
        sl[b] = f === f0 ? px : aSlow * sl[b] + (1 - aSlow) * px;
        if (sl[b] < cur[b]) cur[b] = sl[b];
        fl[b] = 2 * Math.min(cur[b], ringMin[b]);
      }
      flo[b] = Number.isFinite(fl[b]) ? fl[b] : 0;
    }
    // 2) 바닥의 좁은 봉우리 = 웅웅거림(톤): 양옆 2~5칸(약 90~230Hz 떨어진) 바닥의 최솟값 중 큰 쪽보다 6dB 넘게 솟은 만큼
    for (let b = 0; b < bins; b++) {
      let L = Infinity, Rr = Infinity;
      for (let j = 2; j <= 5; j++) { if (b - j >= 0 && flo[b - j] < L) L = flo[b - j]; if (b + j < bins && flo[b + j] < Rr) Rr = flo[b + j]; }
      env[b] = L === Infinity || Rr === Infinity ? flo[b] : Math.max(L, Rr); // 한쪽이 없는 가장자리(0~90Hz)는 톤으로 보지 않음(기울기를 봉우리로 착각)
    }
    // 400Hz~4kHz에 또렷한(바닥보다 9dB 넘게 솟은) 칸이 여덟 이상인가 — 저음 칸의 말소리 보호는 이때만(말에는 그 위로 넓게 배음이 있고,
    // 바람·진동은 저역에 모인다. 70~1000Hz 주기성으로 말을 찾는 voicingTrack은 좁은 저역 잡음을 말로 본다)
    // 큰 저음은 창 옆엽으로 높은 칸에 새어 들어와 '솟은 칸'을 만든다 → 400Hz~4kHz 에너지가 250Hz 밑의 1/10(−10dB) 이상일 때만 말로 본다
    // 또는 분리 엔진이 이 순간 400Hz~4kHz에서 말소리를 30% 넘게 듣고 있으면(바람만 있으면 엔진은 말로 듣지 않는다) — 실제 말의 낮은 소리를 지킴
    let hiCnt = 0, eLo = 0, eHi = 0, dHi = 0, xHi = 0;
    if (k) {
      for (let b = 0; b < lowB; b++) eLo += sm[b];
      for (let b = hiB0; b < hiB1; b++) { eHi += sm[b]; xHi += pxA[b]; dHi += dr[b] * dr[b] + di[b] * di[b]; if (flo[b] > 0 && sm[b] > T0 * flo[b]) hiCnt++; }
    }
    const hiSpeech = (hiCnt >= 8 && eHi >= 0.1 * eLo) || (xHi > 0 && dHi >= 0.3 * xHi);
    // 3) 칸마다 원본 파워를 일곱 몫(합 1)으로 → 이득 = √(Σ 몫 × 배율²)
    const old = hist[f % (D + 1)];
    for (let b = 0; b < bins; b++) {
      const px = pxA[b], pd = dr[b] * dr[b] + di[b] * di[b], floor = flo[b];
      const late = f >= D ? decay * Math.max(0, old[b] - floor) : 0;
      S[b] = as * S[b] + (1 - as) * px;
      let G = 1, sv = 1;
      if (px > 1e-30) {
        sv = Math.min(1, pd / px);
        if (k) {
          speechCells++;
          const r = sm[b] / (floor + 1e-30);
          if (r > T0 && sm[b] > 3 * late && (b >= lowB || hiSpeech)) { const w = Math.min(1, (10 * Math.log10(r) - 9) / 6); if (w > sv) { sv = w; if (w > 0.5) protCells++; } }
        }
        let rest = 1 - sv;
        // 지속 잡음·울림 몫은 평활 파워(약 15ms)에 대한 비율 — 순간 파워는 칸마다 크게 출렁여(지수 분포) 평균 위로 튄 만큼이 '나머지'로 새어 나갔다
        const ps = f >= f0 && sm[b] > 1e-30 ? sm[b] : px;
        const sn = Math.min(rest, floor / ps); rest -= sn;
        const tf = floor > 4 * env[b] ? (floor - env[b]) / floor : 0;
        const srv = Math.min(rest, late / ps); rest -= srv;
        rest = Math.max(0, rest);
        sh[0] = sv; sh[1] = sn * tf; sh[2] = sn - sh[1]; sh[3] = srv; sh[4] = 0; sh[5] = 0; sh[6] = 0;
        // 남은 몫: 낮은 칸이면 저음 잡음, 짧게 솟았으면(15ms 평활이 130ms 평활의 4배 넘음) 튀는 소리, 아니면 나머지
        if (b < lowB) sh[4] = rest; else if (f >= f0 && sm[b] > 4 * sl[b]) sh[5] = rest; else sh[6] = rest;
        let g = 0;
        for (let q = 0; q < K; q++) { g += g2[q] * sh[q]; if (inClip) { E[q] += sh[q] * px; if (k) Es[q] += sh[q] * px; else Ep[q] += sh[q] * px; } }
        G = Math.sqrt(Math.min(maxAmp * maxAmp, g));
      }
      // 빨리 여는 것(5ms)은 음성 몫이 큰 칸만 — 말 시작을 놓치지 않게. 다른 칸은 열고 닫기를 같은 빠르기로(빨리 열고 천천히 닫으면 출렁이는
      // 울림·잡음 칸에서 이득이 위쪽 봉우리에 붙어 덜 줄었다: 합성 울림 꼬리 −3dB)
      // 튀는 소리가 대부분인 칸은 빨리(5ms) 닫는다 — 2ms 딸깍은 60ms에 걸쳐 닫으면 다 지나간 뒤다(−100에서 −1.7dB)
      const a = G < gPrev[b] ? (sh[5] > 0.5 && px > 1e-30 ? attC : relC) : sv < 0.5 ? relC : attC;
      const v = Math.min(maxAmp, a * gPrev[b] + (1 - a) * G);
      gPrev[b] = v;
      if (v > maxGain) maxGain = v;
      xr[b] *= v; xi[b] *= v;
    }
    hist[f % (D + 1)].set(S);
    if (!ola) continue;
    for (let b = 1; b < bins - 1; b++) { xr[N - b] = xr[b]; xi[N - b] = -xi[b]; }
    fft(xr, xi, true);
    ola.add(xr, win, norm);
  }
  if (maxGain > maxAmp + 1e-6) throw new EngineError('SAFETY_VIOLATION', `소리 나누기 이득(${maxGain.toFixed(3)})이 고른 가장 큰 배율(${maxAmp})을 넘었습니다.`, 5);
  const pct = (o) => { const t = o.reduce((s2, v) => s2 + v, 0) || 1; return Object.fromEntries(SOUND_KEYS.map((q, i) => [q, Math.round((1000 * o[i]) / t) / 10])); };
  // 말 없는 동안 각 소리의 평균 크기를 말하는 동안 음성 크기에 견줘(dB) — 쉼에서 얼마나 들리는가
  const vs = Es[0] / Math.max(1, speechFr);
  const rel = Object.fromEntries(SOUND_KEYS.map((q, i) => [q, pauseFr && vs > 0 && Ep[i] > 0 ? Math.round(100 * Math.log10(Ep[i] / pauseFr / vs)) / 10 : null]));
  return {
    y: ola ? ola.finish() : null,
    stats: { levels: lv, share_pct: pct(E), speech_share_pct: pct(Es), pause_share_pct: pct(Ep), pause_vs_speech_db: rel, speech_sec: Math.round(((speechFr * H) / sr) * 100) / 100, pause_sec: Math.round(((pauseFr * H) / sr) * 100) / 100, protected_pct: Math.round((1000 * protCells) / Math.max(1, speechCells)) / 10, rt60_ms: Math.round(RT * 1000), rt60_estimated: !rt60 && est.rt60 != null, n_fft: N, max_gain: Math.round(maxGain * 1e4) / 1e4 },
  };
}

// ---------------------------------------------------------------- 음량 단계(D-073): 분리·잡음 감소 뒤, 원음 혼합 앞. 셋 다 따로 켠다(기본 0/끔)
// 넓은 대역 이득 하나만 바꾼다(주파수별 모양·위상 그대로) — 소리를 만들지 않는다.
// 말소리 레벨링(level 0~100, level_target_db 기본 −26dBFS): 말 구간(voicingTrack keep)의 ±0.75초 파워 평균을 목표로
//   (목표 − 레벨) × level/100 dB, ±12dB 안. 말이 없는 곳은 앞뒤 말소리 이득을 그대로 둔다(쉼에서 잡음을 따로 키우지 않음).
//   이득은 τ 0.4초로 천천히(펌핑 방지).
export function levelSpeech(x, sr, amount, targetDb = -26, track = voicingTrack(x, sr)) {
  const a = Math.max(0, Math.min(1, amount / 100));
  const { frames, hopS, keep, en } = track;
  if (a <= 0 || !frames) return { y: x, stats: { speech_sec: 0 } };
  const W = 75, pk = new Float64Array(frames + 1), ck = new Float64Array(frames + 1);
  for (let f = 0; f < frames; f++) { pk[f + 1] = pk[f] + (keep[f] ? 10 ** (en[f] / 10) : 0); ck[f + 1] = ck[f] + keep[f]; }
  const want = new Float64Array(frames).fill(NaN);
  const levels = [];
  for (let f = 0; f < frames; f++) {
    if (!keep[f]) continue;
    const lo = Math.max(0, f - W), hi = Math.min(frames, f + W + 1), c = ck[hi] - ck[lo];
    if (c < 20) continue;
    const L = 10 * Math.log10((pk[hi] - pk[lo]) / c + 1e-30);
    levels.push(L);
    want[f] = Math.max(-12, Math.min(12, a * (targetDb - L)));
  }
  if (!levels.length) return { y: x, stats: { speech_sec: 0 } };
  // 말 없는 프레임: 앞 말소리 값(처음 말 앞은 첫 말소리 값)
  let last = want.find((v) => !Number.isNaN(v));
  for (let f = 0; f < frames; f++) { if (Number.isNaN(want[f])) want[f] = last; else last = want[f]; }
  const c = Math.exp(-0.01 / 0.4), gdb = new Float64Array(frames);
  let g = want[0];
  for (let f = 0; f < frames; f++) { g = c * g + (1 - c) * want[f]; gdb[f] = g; }
  const y = new Float32Array(x.length);
  let gmin = Infinity, gmax = -Infinity;
  for (let i = 0; i < x.length; i++) {
    const fp = i / hopS - 0.5, f0 = Math.max(0, Math.min(frames - 1, Math.floor(fp))), f1 = Math.min(frames - 1, f0 + 1), t = Math.max(0, Math.min(1, fp - f0));
    const d = gdb[f0] + (gdb[f1] - gdb[f0]) * t;
    if (d < gmin) gmin = d;
    if (d > gmax) gmax = d;
    y[i] = x[i] * 10 ** (d / 20);
  }
  levels.sort((p, q) => p - q);
  const r1 = (v) => Math.round(v * 10) / 10;
  return { y, stats: { amount: Math.round(a * 100), target_db: targetDb, speech_level_median_db: r1(levels[levels.length >> 1]), gain_db_min: r1(gmin), gain_db_max: r1(gmax) } };
}
// 완만한 컴프레서(compress 0~100): RMS(10ms) 검출, 문턱 = 말소리 중앙 레벨 + 6dB, 비율 1 + 2·compress/100(최대 3:1), 무릎 6dB,
// 어택 5ms·릴리스 150ms. 줄이기만 한다(이득 ≤ 1).
export function compressSpeech(x, sr, amount, track = voicingTrack(x, sr)) {
  const a = Math.max(0, Math.min(1, amount / 100));
  if (a <= 0) return { y: x, stats: null };
  const sp = [];
  for (let f = 0; f < track.frames; f++) if (track.keep[f]) sp.push(track.en[f]);
  if (!sp.length) return { y: x, stats: { reduced_db_max: 0 } };
  sp.sort((p, q) => p - q);
  const T = sp[sp.length >> 1] + 6, R = 1 + 2 * a, K = 6;
  const ce = Math.exp(-1 / (0.01 * sr)), ca = Math.exp(-1 / (0.005 * sr)), cr = Math.exp(-1 / (0.15 * sr));
  const y = new Float32Array(x.length);
  let e = 0, gr = 0, maxGr = 0;
  for (let i = 0; i < x.length; i++) {
    e = ce * e + (1 - ce) * x[i] * x[i];
    const L = 10 * Math.log10(e + 1e-30), over = L - T;
    const want = over <= -K / 2 ? 0 : over >= K / 2 ? (1 - 1 / R) * over : ((1 - 1 / R) * (over + K / 2) ** 2) / (2 * K);
    const c = want > gr ? ca : cr;
    gr = c * gr + (1 - c) * want;
    if (gr > maxGr) maxGr = gr;
    y[i] = x[i] * 10 ** (-gr / 20);
  }
  return { y, stats: { amount: Math.round(a * 100), threshold_db: Math.round(T * 10) / 10, ratio: Math.round(R * 100) / 100, reduced_db_max: Math.round(maxGr * 10) / 10 } };
}
// 봉우리 제한(limit_db −20~0, 없으면 끔): 샘플 사이 봉우리를 라우드니스 측정과 같은 4배 오버샘플링(48탭 sinc)으로 찾아 ceiling을 넘지 않게
// 앞보기 2ms 최솟값 + 평균으로 이득을 만들고(봉우리 앞에서 미리 줄임), 50ms에 걸쳐 되돌린다. 이득 ≤ 1.
// 결과 트루피크는 보고서 loudness에서 다시 잰다(이득이 샘플 사이에서 조금 바뀌어 상한을 아주 조금 넘을 수 있음).
export function limitPeaks(x, sr, ceilingDb) {
  const c = 10 ** (ceilingDb / 20), n = x.length, L = Math.max(1, Math.round(0.002 * sr));
  const pk = interSamplePeaks(x), r = new Float32Array(n);
  let hit = 0;
  for (let i = 0; i < n; i++) { r[i] = pk[i] > c ? c / pk[i] : 1; if (r[i] < 1) hit++; }
  if (!hit) return { y: x, stats: { ceiling_db: ceilingDb, limited_samples: 0 } };
  // m[i] = r의 [i−L, i+L] 최솟값(단조 덱) → [i−L, i+L] 평균은 r[i] 이하
  const m = new Float32Array(n), q = new Int32Array(n);
  let h = 0, t = 0;
  for (let i = 0, j = 0; i < n; i++) {
    for (; j <= Math.min(n - 1, i + L); j++) { while (t > h && r[q[t - 1]] >= r[j]) t--; q[t++] = j; }
    while (q[h] < i - L) h++;
    m[i] = r[q[h]];
  }
  const y = new Float32Array(n), cr = Math.exp(-1 / (0.05 * sr));
  let s = 0, g = 1, minG = 1;
  for (let i = 0; i < Math.min(n, L); i++) s += m[i];
  for (let i = 0; i < n; i++) {
    if (i + L < n) s += m[i + L];
    if (i - L - 1 >= 0) s -= m[i - L - 1];
    const avg = s / (Math.min(n - 1, i + L) - Math.max(0, i - L) + 1);
    g = Math.min(avg, cr * g + (1 - cr));
    if (g < minG) minG = g;
    y[i] = x[i] * g;
  }
  return { y, stats: { ceiling_db: ceilingDb, limited_samples: hit, max_reduction_db: Math.round(-200 * Math.log10(minG)) / 10 } };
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
const sgn = (v) => (v > 0 ? `+${v}` : `${v}`);
const strengthLabel = (p, st) => (st.stems ? `소리 나누기 ${SOUND_KEYS.filter((k) => st.stems.levels[k] !== 0).map((k) => `${SOUND_NAMES[k]} ${sgn(st.stems.levels[k])}`).join('·')} (몫 ${SOUND_KEYS.map((k) => `${SOUND_NAMES[k]} ${st.stems.share_pct[k]}`).join('/')}%, 말소리 보호 칸 ${st.stems.protected_pct}%, RT60 ${st.stems.rt60_ms}ms) · ` : '') + (st.separation ? `separation=${st.separation.engine} ${st.separation.mode} ${st.separation.strength} (감쇠 한계 ${st.separation.att_limit_db}dB${st.separation.speech_limit_db != null ? `, 말하는 동안 ${st.separation.speech_limit_db}dB(말 ${st.separation.speech_sec}초·쉼 ${st.separation.pause_sec}초)` : ''}, 엔진 입력 이득 ${st.separation.run?.input_gain_db ?? 0}dB${st.separation.run?.resampled ? `, ${st.separation.run.resampled}` : ''}) · ` : '') + (p.strength_keyframes?.length ? `strength 키프레임 ×${p.strength_keyframes.length} (${p.strength_keyframes.map((k) => `${k.time_sec}s:${k.strength}`).join(' ')}${st.att_db != null ? `, ${st.mode}, max ${st.att_db.toFixed(1)}dB` : ', 모두 0'})` : p.strength > 0 ? `strength=${p.strength} (${st.mode}, max ${st.att_db.toFixed(1)}dB)` : 'strength=0')
  + (st.thump ? ` · thump=${st.thump.amount} (${st.thump.thumps}곳)` : '')
  + (st.burst ? ` · burst=${st.burst.depth_db}dB ${st.burst.from_hz}Hz↑${st.burst.mid ? '·몸통' : ''} (${st.burst.ranges}구간${st.burst.quiet ? `, 말 없음 ${st.burst.quiet}` : ''}${st.burst.skipped ? `, 주변 부족 ${st.burst.skipped}` : ''}, 최대 −${st.burst.cut_db_max}dB)` : '')
  + (st.dereverb ? ` · dereverb=${st.dereverb.amount} (RT60 ${st.dereverb.rt60_ms}ms${st.dereverb.rt60_estimated ? ' 측정' : ' 기본값'}, 바닥 −${st.dereverb.floor_db}dB)` : '')
  + (st.declick ? ` · declick=${st.declick.amount} (${st.declick.clicks}곳)` : '')
  + (st.gate ? ` · gate=${st.gate.amount} (말 없는 ${st.gate.gated_sec}s −${st.gate.depth_db}dB)` : '')
  + (st.tonal ? ` · tonal=${st.tonal.amount} (${st.tonal.peaks.length ? st.tonal.peaks.slice(0, 6).map((t) => `${t.hz}Hz −${t.db}dB`).join(', ') : '봉우리 없음'})` : '')
  + (st.level ? ` · level=${st.level.amount ?? 0} (목표 ${st.level.target_db ?? '-'}dBFS, 이득 ${st.level.gain_db_min ?? 0}~${st.level.gain_db_max ?? 0}dB)` : '')
  + (st.compress ? ` · compress=${st.compress.amount} (${st.compress.ratio}:1, 최대 −${st.compress.reduced_db_max}dB)` : '')
  + (st.limit ? ` · limit=${st.limit.ceiling_db}dB (${st.limit.limited_samples}샘플)` : '');
const substituteLabel = (s) => `substitute ← CH${s.from_channel} ×${s.ranges} (${s.replaced_sec}초, 시간 차 ${s.lag_ms}ms${s.polarity < 0 ? '·극성 반전' : ''}, 상관 ${s.correlation}, 음량 ${s.level_db >= 0 ? '+' : ''}${s.level_db}dB)`;
// channels: Float32Array[] (채널별), sr: 샘플레이트, clipStartSec: 클립이 원본에서 시작하는 시각
// opts.substituted: 결함 구간 대체(D-123)를 이미 한 결과 { channels, stats }(미리듣기 — 분리 엔진에 대체한 채널을 넣으려고 먼저 한다). 없으면 여기서 한다
export function processAudio(channels, sr, params, opts = {}) { // opts.matchRefs: 톤 맞추기를 켰으면 prepareMatch 결과
  const proc = audioProcessor(sr, params, opts);
  const sub = opts.substituted || substituteChannels(channels, sr, params, opts.clipStartSec || 0);
  const outputs = sub.channels.map((x, ci) => proc.channel(ci, x, undefined, sub.stats[ci]));
  return { channels: outputs, ...proc.finish() };
}

// 채널 하나씩 처리하는 처리기(긴 파일 렌더는 채널을 하나씩 읽고 처리하고 써서 메모리를 채널 하나 분량으로, D-049).
// channel(ci, x)는 채널 번호 순서대로 부른다. 처리하지 않는 채널은 x 그대로 돌려준다. finish() = pipeline·warnings·stats
// matchRefs: prepareMatch(audio_match.mjs) 결과(톤 맞추기를 켠 채널만). 켰는데 없으면 처리하지 않고 거부(fail closed)
// separations[ci]: 분리를 켠 채널의 엔진 출력(engine/separation.mjs prepareSeparation). 켰는데 없으면 거부(fail closed, 다른 엔진으로 대신하지 않음).
export function audioProcessor(sr, params, { clipStartSec = 0, matchRefs = null, separations = null } = {}) {
  validateAudioParams(params);
  const base = { strength: 0, wet: 100, attack_ms: 50, release_ms: 300, speech_protect: 50, ...params };
  // 알고리즘을 지정하지 않은 예전 프로젝트는 v1 그대로(재현성)
  const algorithm = base.algorithm || AUDIO_ALGORITHM;
  const toSample = (sec) => Math.round((sec - clipStartSec) * sr);
  const xfade = Math.round(0.01 * sr); // 바이패스 경계 10ms 크로스페이드
  let stats;
  const channelStats = [], channelPipelines = [], extraWarnings = [];
  const warnOnce = (w) => { if (!extraWarnings.some((x) => x.code === w.code && x.message === w.message)) extraWarnings.push(w); };
  let clipIn = 0, clipOut = 0;
  // channels: 처리할 채널 번호(0부터). 없으면 전부. 빠진 채널은 원본 그대로(샘플 동일)
  const only = Array.isArray(base.channels) ? new Set(base.channels) : null;
  const perChannel = Array.isArray(base.channel_params) && base.channel_params.some(Boolean);
  // subStats: 이 채널 x가 결함 구간 대체(D-123)를 거쳤으면 그 기록(x는 이미 대체한 채널 — 원음 혼합·바이패스도 대체한 채널 기준)
  const channel = (ci, x, sepD = separations?.[ci], subStats = null) => {
    if (only && !only.has(ci)) return x;
    // 이 채널의 값 = 공통 값 + 채널별 값(channel_params[ci])
    const p = channelParams(base, ci);
    const filters = preFilters(p, sr);
    const noiseRange = p.noise_profile ? [toSample(p.noise_profile.start_sec), toSample(p.noise_profile.end_sec)] : null;
    if (noiseRange && (noiseRange[0] < 0 || noiseRange[1] > x.length)) throw new EngineError('BAD_PARAM', `잡음 샘플 구간이 클립 범위를 벗어났습니다(CH${ci + 1}).`, 2);
    const wet = p.wet / 100;
    const bypass = (p.bypass_ranges || []).map((r) => [toSample(r.start_sec), toSample(r.end_sec)]);
    let y = x;
    // 학습형 음성 분리(D-073): 맨 앞 — 엔진은 원본 채널 그대로를 받았다(미리듣기·렌더 같은 입력)
    let sep = null;
    if (separationActive(p) && wet > 0) {
      if (!sepD) throw new EngineError('SEPARATION_NOT_PREPARED', `음성 분리 결과를 준비하지 못했습니다(CH${ci + 1}). 다른 엔진으로 대신 처리하지 않습니다.`, 5);
      const s = applySeparation(x, sepD.d, sr, { mode: p.separation.mode || 'mask', strength: p.separation.strength, speechDb: p.separation.speech_db ?? null });
      y = s.y;
      sep = { ...s.stats, engine: p.separation.engine, run: sepD.info };
    }
    // 소리 나누기(D-145): 분리와 같은 자리(맨 앞, 원본 채널 그대로를 엔진에). 둘을 함께 켜면 거부(어느 쪽이 깎은 것인지 흐려짐)
    let stems = null;
    if (stemsActive(p) && wet > 0) {
      if (separationActive(p)) throw new EngineError('BAD_PARAM', `CH${ci + 1}: 소리 나누기와 학습형 분리는 함께 켤 수 없습니다. 하나를 끄세요.`, 2);
      if (!sepD) throw new EngineError('SEPARATION_NOT_PREPARED', `소리 나누기에 쓸 음성 분석(DeepFilterNet3)을 준비하지 못했습니다(CH${ci + 1}). 다른 방법으로 대신 처리하지 않습니다.`, 5);
      const s = applyStems(x, sepD.d, sr, soundLevels(p));
      y = s.y;
      stems = { ...s.stats, engine: DFN_ENGINE_ID, run: sepD.info };
    }
    for (const f of filters) y = applyBiquad(y, f.k, sr);
    const keyed = strengthCurve(p.strength_keyframes, sr, clipStartSec);
    // 톤성 잡음 억제(tonal_suppress, D-060): v2에서 잡음 샘플이 있을 때만, 본 감쇠 앞에(v1은 재현성 때문에 그대로)
    let tonal = null, thump = null;
    // 마이크 쿵 줄이기(D-067): 맨 앞 — 큰 저역 쿵이 잡음 추정·말 판단을 흔들지 않게
    if ((p.thump || 0) > 0) {
      const t = thumpSuppress(y, sr, p.thump);
      y = t.y;
      thump = { amount: p.thump, ...t.stats };
    }
    // 잡소리 구간 낮추기(D-140): 쿵 줄이기 다음, 잡음 감쇠 앞 — 큰 지직거림이 잡음 추정·말 판단을 흔들지 않게. 사람이 고른 구간만
    let burst = null;
    if (burstActive(p)) {
      const b = burstSuppress(y, sr, p.burst.ranges.map((q) => [Math.round(q.start_sec * sr) - Math.round(clipStartSec * sr), Math.round(q.end_sec * sr) - Math.round(clipStartSec * sr), q.quiet === true]), { depthDb: p.burst.depth_db ?? BURST_DEFAULTS.depth_db, fromHz: p.burst.from_hz ?? BURST_DEFAULTS.from_hz, mid: p.burst.mid ?? BURST_DEFAULTS.mid, absOff: Math.round(clipStartSec * sr) });
      y = b.y;
      burst = b.stats;
    }
    if (algorithm === AUDIO_ALGORITHM_V2 && (p.tonal_suppress || 0) > 0 && noiseRange) {
      const t = tonalSuppress(y, sr, noiseRange, p.tonal_suppress / 100);
      y = t.y;
      tonal = { amount: p.tonal_suppress, peaks: t.peaks };
    }
    const r = (algorithm === AUDIO_ALGORITHM_V2 ? spectralAttenuateV2 : spectralAttenuate)(y, sr, { strength: p.strength, ...keyed, attackMs: p.attack_ms, releaseMs: p.release_ms, speechProtect: p.speech_protect / 100, noiseRange });
    if (tonal) r.stats = { ...r.stats, tonal };
    if (thump) r.stats = { ...r.stats, thump };
    if (burst) r.stats = { ...r.stats, burst };
    // 울림 줄이기(D-066): 잡음을 줄인 뒤(잡음이 잔향 추정에 섞이지 않게), 튀는 소리·게이트 앞
    if ((p.dereverb || 0) > 0) {
      const dr = dereverb(r.y, sr, p.dereverb);
      r.y = dr.y;
      r.stats = { ...r.stats, dereverb: dr.stats };
    }
    // 짧은 튀는 소리 낮추기(D-065): 본 감쇠 뒤(배경이 줄어 더 도드라진 것까지), 게이트 앞
    const track = (p.declick || 0) > 0 || (p.gate || 0) > 0 ? voicingTrack(r.y, sr) : null;
    if ((p.declick || 0) > 0) {
      const dc = clickSuppress(r.y, sr, p.declick, track);
      r.y = dc.y;
      r.stats = { ...r.stats, declick: { amount: p.declick, ...dc.stats } };
    }
    // 말 사이 게이트(D-064): 본 감쇠 뒤, 원음 혼합 전
    if ((p.gate || 0) > 0) {
      const gt = speechGate(r.y, sr, p.gate, track);
      r.y = gt.y;
      r.stats = { ...r.stats, gate: { amount: p.gate, ...gt.stats } };
    }
    if (sep) r.stats = { ...r.stats, separation: sep };
    if (stems) r.stats = { ...r.stats, stems };
    if (subStats) r.stats = { ...r.stats, substitute: subStats };
    // 낮출 구간(D-124, 기자 등 필요 없는 목소리): 레벨링·압축이 그 구간 소리를 말소리 크기로 재지 않게 말 구간에서 뺀다
    const duckR = duckActive(p) ? p.duck.ranges.map((q) => [toSample(q.start_sec), toSample(q.end_sec)]) : null;
    const unduck = (tr) => {
      if (!duckR) return tr;
      const keep = Uint8Array.from(tr.keep);
      for (const [a, b] of duckR) for (let f = Math.max(0, Math.floor(a / tr.hopS)); f < Math.min(tr.frames, Math.ceil(b / tr.hopS)); f++) keep[f] = 0;
      return { ...tr, keep };
    };
    // 음량 단계(D-073): 말소리 레벨링 → 컴프레서 → 봉우리 제한, 원음 혼합 앞(원음 혼합 0 / 바이패스 = 원본 그대로)
    if ((p.level || 0) > 0 || (p.compress || 0) > 0) {
      const tr = unduck(voicingTrack(r.y, sr));
      if ((p.level || 0) > 0) {
        const lv = levelSpeech(r.y, sr, p.level, p.level_target_db ?? -26, tr);
        r.y = lv.y;
        r.stats = { ...r.stats, level: lv.stats };
      }
      if ((p.compress || 0) > 0) {
        // 레벨링한 만큼 에너지가 바뀌었으니 말소리 레벨을 다시 잰다
        const cp = compressSpeech(r.y, sr, p.compress, (p.level || 0) > 0 ? unduck(voicingTrack(r.y, sr)) : tr);
        r.y = cp.y;
        r.stats = { ...r.stats, compress: cp.stats };
      }
    }
    if (p.limit_db != null) {
      const lm = limitPeaks(r.y, sr, p.limit_db);
      r.y = lm.y;
      r.stats = { ...r.stats, limit: lm.stats };
    }
    stats = r.stats;
    channelStats[ci] = r.stats;
    channelPipelines.push(`CH${ci + 1}: ${[subStats ? substituteLabel(subStats) : null, ...filters.filter((f) => f.name).map((f) => f.name), strengthLabel(p, r.stats), p.bypass_ranges?.length ? `bypass ×${p.bypass_ranges.length}` : null, `wet=${p.wet}%`].filter(Boolean).join(' · ')}`);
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
    }
    // 톤 맞추기(D-068): 맨 끝 — 다 고친 소리의 음색·크기를 기준 음성에 맞춘다(EQ·음량, 시간 불변)
    let out = o;
    if ((p.match?.amount || 0) > 0) {
      const m = matchRefs?.[ci];
      if (!m) throw new EngineError('MATCH_NOT_PREPARED', `톤 맞추기 기준을 읽지 못했습니다(CH${ci + 1}).`, 5);
      out = applyMatch(o, sr, m);
      channelStats[ci] = { ...channelStats[ci], match: { amount: m.amount, level_db: m.level_db, ref: m.ref, eq: matchSummary(m) } };
      stats = channelStats[ci];
      channelPipelines[channelPipelines.length - 1] += ` · match=${m.amount} (기준 ${path.basename(m.ref.path)} CH${m.ref.channel}, 음량 ${m.level_db >= 0 ? '+' : ''}${m.level_db}dB, EQ ${matchSummary(m)})`;
    }
    // 구간 낮추기(D-124): 톤 맞추기 뒤·출력 이득 앞. 지정 구간 전체에 이득 하나(depth_db, 기본 20dB), 경계 30ms 선형(가운데 = 경계). 줄이기만.
    if (duckR) {
      const lowG = 10 ** (-(p.duck.depth_db ?? 20) / 20), ramp = Math.round(0.03 * sr), half = ramp >> 1;
      const z = Float32Array.from(out);
      let ducked = 0;
      for (const [a, b] of duckR) {
        for (let i = Math.max(0, a - half); i < Math.min(z.length, b + half); i++) {
          const w = Math.min(1, (i - (a - half)) / ramp, ((b + half) - i) / ramp); // 0 → 1(다 낮춤)
          z[i] = out[i] * (1 - w + w * lowG);
        }
        ducked += Math.max(0, Math.min(z.length, b) - Math.max(0, a));
      }
      out = z;
      const dk = { ranges: duckR.length, depth_db: p.duck.depth_db ?? 20, ducked_sec: Math.round((ducked / sr) * 100) / 100 };
      channelStats[ci] = { ...channelStats[ci], duck: dk };
      stats = channelStats[ci];
      channelPipelines[channelPipelines.length - 1] += ` · duck=${dk.depth_db}dB ×${dk.ranges} (${dk.ducked_sec}초)`;
    }
    // 출력 이득(D-121): 맨 끝 — 이 채널 결과 전체(다시 섞은 주변 소리·바이패스 구간 포함)에 넓은 대역 이득 하나. 레벨링(±12dB)으로 모자란 아주 작은 녹음용.
    // 봉우리 제한을 켰으면 이득 뒤에 한 번 더 건다(이득으로 생긴 봉우리가 상한을 넘지 않게). 소리를 만들지 않는다.
    if ((p.out_gain_db || 0) !== 0) {
      const g = 10 ** (p.out_gain_db / 20), z = new Float32Array(out.length);
      for (let i = 0; i < out.length; i++) z[i] = out[i] * g;
      out = z;
      const og = { gain_db: p.out_gain_db };
      if (p.limit_db != null) { const lm = limitPeaks(out, sr, p.limit_db); out = lm.y; og.limited_samples = lm.stats.limited_samples; }
      channelStats[ci] = { ...channelStats[ci], out_gain: og };
      stats = channelStats[ci];
      channelPipelines[channelPipelines.length - 1] += ` · out_gain=${p.out_gain_db > 0 ? '+' : ''}${p.out_gain_db}dB${og.limited_samples != null ? ` (제한 ${p.limit_db}dBTP, ${og.limited_samples}표본)` : ''}`;
    }
    for (let i = 0; i < x.length; i++) {
      if (Math.abs(x[i]) >= 1) clipIn++;
      if (Math.abs(out[i]) >= 1) clipOut++;
    }
    // 겹친 처리 검사(D-079, 측정·경고만 — 값은 바꾸지 않음)
    // ① 학습형 분리 뒤에도 강한 잡음 감쇠·게이트가 그대로 걸리면 억제가 겹친다
    if (sep && ((p.strength || 0) >= 40 || (p.gate || 0) >= 50))
      warnOnce({ code: 'AUDIO_STACKED_SUPPRESSION', message: `음성 분리 뒤에도 잡음 감쇠 강도 ${p.strength || 0}${(p.gate || 0) > 0 ? `·말 사이 게이트 ${p.gate}` : ''}가 그대로 적용됩니다. 억제가 겹쳐 자음·말끝이 깎일 수 있으니 분리만 켠 소리와 비교해 듣고 감쇠 강도를 낮춰 보세요(자동으로 바꾸지 않음).` });
    // ② 레벨링·톤 맞추기는 이득을 올릴 수 있다 — 말 사이(원본 기준 말 구간 밖)의 남은 잡음이 원본보다 커졌는지 잰다
    if ((p.level || 0) > 0 || (p.compress || 0) > 0 || (p.match?.amount || 0) > 0) {
      const tr = voicingTrack(x, sr);
      let ep0 = 0, ep1 = 0, es0 = 0, es1 = 0;
      for (let fr = 0; fr < tr.frames; fr++) {
        let a0 = 0, a1 = 0;
        for (let i = fr * tr.hopS, e = Math.min(x.length, i + tr.hopS); i < e; i++) { a0 += x[i] * x[i]; a1 += out[i] * out[i]; }
        if (tr.keep[fr]) { es0 += a0; es1 += a1; } else { ep0 += a0; ep1 += a1; }
      }
      const dB = (a, b) => (a > 0 && b > 0 ? Math.round(100 * Math.log10(b / a)) / 10 : null);
      const pause = { pause_change_db: dB(ep0, ep1), speech_change_db: dB(es0, es1) };
      channelStats[ci] = { ...channelStats[ci], pause };
      stats = channelStats[ci];
      if (pause.pause_change_db != null && pause.pause_change_db > 1)
        warnOnce({ code: 'AUDIO_PAUSE_NOISE_RAISED', message: `CH${ci + 1}: 말 사이 소리(남은 잡음·처리 흔적)가 원본보다 ${pause.pause_change_db}dB 커졌습니다(말소리 ${pause.speech_change_db}dB). 레벨링 목표·톤 맞추기 음량을 낮추거나 잡음 감소를 먼저 확인하세요.` });
    }
    return out;
  };
  return { channel, finish: () => finishAudio() };
  function finishAudio() {
    // 채널별 값이 있으면 채널마다 한 줄, 없으면 예전과 같은 한 줄(보고서 호환)
    const p = base;
    const filters = preFilters(p, sr);
    const ms = stats?.match;
    const pipeline = perChannel ? [`${algorithm} 채널별`, ...channelPipelines] : [
      stats?.substitute ? substituteLabel(stats.substitute) : null,
      ...filters.filter((f) => f.name).map((f) => f.name),
      (maxStrength(p) > 0 || stats?.tonal || stats?.gate || stats?.declick || stats?.dereverb || stats?.thump || stats?.burst || stats?.match || stats?.separation || stats?.stems || stats?.level || stats?.compress || stats?.limit) && stats ? `${algorithm} ${strengthLabel(p, stats)}` : null,
      p.bypass_ranges?.length ? `bypass ranges ×${p.bypass_ranges.length}` : null,
      `wet=${p.wet}%`,
      ms ? `match=${ms.amount} (기준 ${path.basename(ms.ref.path)} CH${ms.ref.channel}, 음량 ${ms.level_db >= 0 ? '+' : ''}${ms.level_db}dB, EQ ${ms.eq})` : null,
      stats?.duck ? `duck=${stats.duck.depth_db}dB ×${stats.duck.ranges} (${stats.duck.ducked_sec}초)` : null,
      stats?.out_gain ? `out_gain=${stats.out_gain.gain_db > 0 ? '+' : ''}${stats.out_gain.gain_db}dB${stats.out_gain.limited_samples != null ? ` (제한 ${p.limit_db}dBTP, ${stats.out_gain.limited_samples}표본)` : ''}` : null,
    ].filter(Boolean);
    const warnings = [...extraWarnings];
    if (clipOut > 0) warnings.push({ code: 'OUTPUT_CLIPPING', message: `출력에 클리핑 샘플 ${clipOut}개(0dBFS 이상)가 있습니다. 키운 값(EQ 부스트·소리 나누기 +·출력 이득)을 줄이거나 봉우리 제한을 켜세요.` });
    if ((p.notch_hz || 0) > 0 && (p.notch_harmonics || 0) >= 1) warnings.push({ code: 'NOTCH_SPEECH_OVERLAP', message: `노치 고조파(${p.notch_hz * 2}Hz 이상)는 남성 목소리 기본음(약 85~180Hz)과 겹쳐 음성 성분도 깎을 수 있습니다. 험이 실제로 있을 때만 쓰세요.` });
    if (clipIn > 0) warnings.push({ code: 'SOURCE_CLIPPING', message: `원본에 이미 클리핑된 샘플 ${clipIn}개가 있습니다. 잘린 파형은 복구할 수 없습니다.` });
    return { pipeline, warnings, stats: { ...stats, algorithm, clip_in: clipIn, clip_out: clipOut, ...(perChannel && { channels: channelStats.map((s, ci) => s && { channel: ci + 1, mode: s.mode, att_db: s.att_db, max_gain: s.max_gain, ...(s.pause && { pause: s.pause }) }).filter(Boolean) }) } };
  }
}

// 제거된 성분(원본 − 결과): 무엇을 덜어냈는지 따로 듣기
export const removedComponent = (dry, out) => dry.map((x, c) => {
  const y = out[c], r = new Float32Array(x.length);
  if (y !== x) for (let i = 0; i < r.length; i++) r[i] = x[i] - y[i];
  return r;
});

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
