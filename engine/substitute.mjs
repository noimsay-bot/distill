// 결함 구간 다른 채널로 대체(D-123): 핀(무선) 마이크 채널의 끊김·지직거림·옷 스침·부딪힘 구간을, 같은 순간을 실제로 녹음한 다른 채널
// (카메라 마이크 등)로 바꾼다. 소리를 만들지 않는다 — 넣는 것은 그 순간 다른 마이크에 녹음된 표본(시간 차·극성·음색·크기만 맞춤).
//  1) 시간 차·극성: 두 채널의 정규화 상호상관(±200ms) 최댓값(절댓값) — 앞·가운데·뒤 세 창에서 재고 상관이 가장 큰 창의 값
//  2) 음색·크기: 받는 채널의 말소리 평균 스펙트럼(LTAS)에 주는 채널을 맞춘다(톤 맞추기 D-068과 같은 EQ 곡선·음량, 시간 불변 필터)
//     — 분석은 앞 180초(prepareMatch와 같은 상한)
//  3) 지정 구간만 바꾼다. 경계는 fade_ms(기본 20ms) 길이로 선형 크로스페이드(가운데 = 구간 경계). 구간 밖 표본은 원본 그대로(비트 동일)
// 대체는 처리 체인 맨 앞(원본 고치기 단계): 고친 채널에 분리·잡음 감소·레벨링 등 나머지 처리가 똑같이 걸린다.
// 결함 찾기(detectDefects)는 제안만 한다 — 편집자가 구간을 고치고 지운다.
import { channelParams, voicingTrack } from './audio.mjs';
import { applyMatch, matchCurve, speechLtas } from './audio_match.mjs';
import { EngineError } from './tools.mjs';

export const substituteActive = (p) => !!p?.substitute && Array.isArray(p.substitute.ranges) && p.substitute.ranges.length > 0;
const ANALYSIS_SEC = 180;

// 정규화 상호상관: b가 a보다 lag 표본 늦다(b[i + lag] ↔ a[i])
function xcorr(a, b, s0, n, lag, step) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = s0; i < s0 + n; i += step) {
    const j = i + lag;
    if (j < 0 || j >= b.length) continue;
    ab += a[i] * b[j]; aa += a[i] * a[i]; bb += b[j] * b[j];
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}
// k표본 평균으로 솎기(거친 찾기용 — 평균이 저역 통과 역할)
const decim = (x, k) => { const o = new Float32Array(Math.floor(x.length / k)); for (let i = 0; i < o.length; i++) { let s = 0; for (let j = 0; j < k; j++) s += x[i * k + j]; o[i] = s / k; } return o; };
export function alignChannels(x, donor, sr, { maxLagSec = 0.2 } = {}) {
  const L = Math.round(maxLagSec * sr), len = Math.min(x.length, donor.length);
  const win = Math.min(len - 2 * L, Math.round(20 * sr));
  if (win < Math.round(0.5 * sr)) throw new EngineError('SUBSTITUTE_TOO_SHORT', '대체할 두 채널을 맞추기에 음성이 너무 짧습니다(0.5초 이상 필요).', 2);
  const starts = [...new Set([0.25, 0.5, 0.75].map((t) => Math.max(L, Math.min(len - L - win, Math.round(t * len - win / 2)))))];
  // 거친 찾기: 16배 솎은 신호에서 ±L 전부(처음엔 원래 표본에서 4칸 간격으로 훑어 190초 클립에 16초) → 원래 표본에서 ±24칸 다듬기
  const K = 16, xd = decim(x, K), dd = decim(donor, K), Ld = Math.ceil(L / K);
  let best = { r: 0, lag: 0 };
  for (const s0 of starts) {
    let bl = 0, br = 0;
    for (let lag = -Ld; lag <= Ld; lag++) { const r = xcorr(xd, dd, Math.floor(s0 / K), Math.floor(win / K), lag, 1); if (Math.abs(r) > Math.abs(br)) { br = r; bl = lag; } }
    let fl = bl * K, fr = 0;
    for (let lag = bl * K - 24; lag <= bl * K + 24; lag++) { const r = xcorr(x, donor, s0, win, lag, 1); if (Math.abs(r) > Math.abs(fr)) { fr = r; fl = lag; } }
    if (Math.abs(fr) > Math.abs(best.r)) best = { r: fr, lag: fl };
  }
  return { lag: best.lag, polarity: best.r < 0 ? -1 : 1, correlation: Math.round(Math.abs(best.r) * 1000) / 1000 };
}
// 주는 채널을 받는 채널 시간축으로 옮긴 것(시간 차·극성). 범위 밖은 0(표본이 없음 — 그 자리를 대체하면 거부)
function shifted(donor, lag, polarity, a, b) {
  const out = new Float32Array(b - a);
  for (let i = a; i < b; i++) { const j = i + lag; out[i - a] = j >= 0 && j < donor.length ? polarity * donor[j] : 0; }
  return out;
}
// 시간 차·극성·음색·크기 정하기(대체·결함 찾기 공통) — 같은 입력이면 같은 값(미리듣기 = 렌더)
export function substitutePlan(x, donor, sr) {
  const al = alignChannels(x, donor, sr);
  const n = Math.min(x.length, Math.round(ANALYSIS_SEC * sr));
  const R = speechLtas(x.subarray(0, n), sr), T = speechLtas(shifted(donor, al.lag, al.polarity, 0, n), sr);
  if (!R || !T) throw new EngineError('SUBSTITUTE_NO_SPEECH', '대체할 채널이나 주는 채널에서 말소리를 찾지 못해 음색·크기를 맞출 수 없습니다.', 2);
  return { ...al, match: matchCurve(R, T, 100, true) };
}

// 받는 채널 x의 ranges(초)를 donor로 바꾼다. clipStartSec: x[0]의 미디어 시각
export function substituteChannel(x, donor, sr, sub, clipStartSec = 0, plan = null) {
  const pl = plan || substitutePlan(x, donor, sr);
  const fade = Math.max(1, Math.round(((sub.fade_ms ?? 20) / 1000) * sr)), half = fade >> 1;
  const N = 4096; // applyMatch 창 — 구간 앞뒤로 이만큼 더 걸러 경계 영향 없게
  const y = Float32Array.from(x);
  const ranges = [...sub.ranges].sort((p, q) => p.start_sec - q.start_sec);
  let replaced = 0;
  for (const r of ranges) {
    const a = Math.round((r.start_sec - clipStartSec) * sr), b = Math.round((r.end_sec - clipStartSec) * sr);
    const fa = Math.max(0, a - half), fb = Math.min(x.length, b + half);
    if (fb <= fa) continue;
    const j0 = fa + pl.lag, j1 = fb + pl.lag;
    if (j0 < 0 || j1 > donor.length) throw new EngineError('SUBSTITUTE_OUT_OF_RANGE', `대체 구간 ${r.start_sec.toFixed(3)}~${r.end_sec.toFixed(3)}초에 주는 채널 표본이 없습니다(시간 차 ${(pl.lag / sr * 1000).toFixed(1)}ms).`, 2);
    const s = Math.max(0, fa - N), e = Math.min(x.length, fb + N);
    const d = applyMatch(shifted(donor, pl.lag, pl.polarity, s, e), sr, pl.match);
    for (let i = fa; i < fb; i++) {
      // 구간 경계 가운데로 fade 길이 선형(겹치는 두 신호가 같은 소리라 진폭 합 1)
      const w = Math.min(1, (i - (a - half)) / fade, ((b + half) - i) / fade);
      y[i] = (1 - w) * x[i] + w * d[i - s];
    }
    replaced += b - a;
  }
  const r1 = (v) => Math.round(v * 10) / 10;
  return { y, stats: { from_channel: sub.from_channel + 1, ranges: ranges.length, replaced_sec: Math.round((replaced / sr) * 100) / 100, lag_ms: r1((pl.lag / sr) * 1000), polarity: pl.polarity, correlation: pl.correlation, level_db: pl.match.level_db, fade_ms: sub.fade_ms ?? 20 } };
}

// 처리할 채널마다 대체(미리듣기·processAudio: 모든 채널이 메모리에). 대체가 없으면 같은 배열 그대로
export function substituteChannels(channels, sr, params, clipStartSec = 0) {
  const only = Array.isArray(params.channels) ? new Set(params.channels) : null;
  const out = channels.slice(), stats = [];
  for (let ci = 0; ci < channels.length; ci++) {
    if (only && !only.has(ci)) continue;
    const p = channelParams(params, ci);
    if (!substituteActive(p) || (p.wet ?? 100) <= 0) continue;
    const d = p.substitute.from_channel;
    if (!(d >= 0 && d < channels.length) || d === ci) throw new EngineError('BAD_PARAM', `CH${ci + 1} 대체에 쓸 채널 CH${d + 1}이 없습니다.`, 2);
    const r = substituteChannel(channels[ci], channels[d], sr, p.substitute, clipStartSec);
    out[ci] = r.y; stats[ci] = r.stats;
  }
  return { channels: out, stats };
}
// 대체가 필요한 채널 → 주는 채널(렌더가 주는 채널 파일을 끝까지 남겨 두게)
export function substituteDonors(params, n) {
  const only = Array.isArray(params.channels) ? new Set(params.channels) : null;
  const m = new Map();
  for (let ci = 0; ci < n; ci++) {
    if (only && !only.has(ci)) continue;
    const p = channelParams(params, ci);
    if (substituteActive(p) && (p.wet ?? 100) > 0) m.set(ci, p.substitute.from_channel);
  }
  return m;
}

// ---------------------------------------------------------------- 결함 구간 찾기(제안만)
// 10ms 프레임마다 받는 채널(x)과 시간·음색·크기를 맞춘 주는 채널(d)의 대역 에너지(dB): 저역 < 250Hz, 고역 > 2kHz, 전대역.
//  끊김(dropout): x 전대역이 x 잡음 바닥(아래 10%)보다 12dB 넘게 낮다(신호가 사라짐) — 20ms 이상
//  튐(burst: 옷 스침·지직거림·무선 잡음): x 고역 − d 고역이 보통 차보다 12dB, 중역(0.5~2kHz)도 8dB 넘게 크고, x가 제 바닥보다 뚜렷이 위
//  부딪힘(hit): 같은 방식으로 저역 15dB. 보통 차 = d에도 그 대역 소리가 뚜렷한 프레임(d 바닥 + 10dB)의 차 중앙값(클립 전체)
//  — 다른 마이크에는 없고 핀 마이크에만 갑자기 생긴 소리. 험·에어컨처럼 계속되는 소리는 보통 차에 들어가 잡히지 않는다(험 노치·톤성 억제 몫)
// 프레임을 30ms 넓히고 100ms보다 가까운 것은 합친다. 결과마다 종류·최대 초과 dB·길이.
function bandEnergies(x, sr, H, frames) {
  const lp = (sig, fc) => { const a = Math.exp((-2 * Math.PI * fc) / sr), o = new Float32Array(sig.length); let s1 = 0, s2 = 0; for (let i = 0; i < sig.length; i++) { s1 = (1 - a) * sig[i] + a * s1; s2 = (1 - a) * s1 + a * s2; o[i] = s2; } return o; };
  const lo = lp(x, 250), l500 = lp(x, 500), l2k = lp(x, 2000);
  const e = new Float32Array(frames), el = new Float32Array(frames), em = new Float32Array(frames), eh = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let a = 0, b = 0, c = 0, m = 0;
    for (let i = f * H, k = Math.min(x.length, i + H); i < k; i++) { a += x[i] * x[i]; b += lo[i] * lo[i]; const h = x[i] - l2k[i]; c += h * h; const mm = l2k[i] - l500[i]; m += mm * mm; }
    e[f] = 10 * Math.log10(a / H + 1e-20); el[f] = 10 * Math.log10(b / H + 1e-20); em[f] = 10 * Math.log10(m / H + 1e-20); eh[f] = 10 * Math.log10(c / H + 1e-20);
  }
  return { e, el, em, eh };
}
const pct = (v, q) => { const s = Float32Array.from(v).sort(); return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))]; };
export function detectDefects(x, donor, sr, { clipStartSec = 0, plan = null } = {}) {
  const pl = plan || substitutePlan(x, donor, sr);
  const H = Math.round(0.01 * sr), frames = Math.floor(x.length / H);
  if (frames < 50) return { ranges: [], plan: pl };
  const d = applyMatch(shifted(donor, pl.lag, pl.polarity, 0, x.length), sr, pl.match);
  const X = bandEnergies(x, sr, H, frames), D = bandEnergies(d, sr, H, frames);
  const floor = pct(X.e, 0.1), floorH = pct(X.eh, 0.1), floorL = pct(X.el, 0.1), floorM = pct(X.em, 0.1);
  const dh = Float32Array.from(X.eh, (v, f) => v - D.eh[f]), dl = Float32Array.from(X.el, (v, f) => v - D.el[f]), dm = Float32Array.from(X.em, (v, f) => v - D.em[f]);
  // 보통 차 = 주는 채널에도 그 대역 소리가 뚜렷한 프레임(바닥 + 10dB)의 차 중앙값. 처음엔 앞뒤 ±2초 전체 중앙값을 썼는데,
  // 쉼에서는 주는 채널(카메라) 잡음이 커 차가 아주 낮아 중앙값이 내려가고, 말이 시작되면 차가 솟아 말 시작을 결함으로 봤다
  const refOf = (dv, Dv) => { const fl2 = pct(Dv, 0.1), sel = []; for (let f = 0; f < dv.length; f++) if (Dv[f] > fl2 + 10) sel.push(dv[f]); return sel.length >= 20 ? pct(sel, 0.5) : pct(dv, 0.5); };
  const rh = refOf(dh, D.eh), rl = refOf(dl, D.el), rm = refOf(dm, D.em);
  // 끊김 판정에서 x가 0인 곳(디지털 무음)은 바닥 계산이 −200dB가 되지 않게 — 바닥은 −100dB 아래로 내리지 않는다
  const fl = Math.max(floor, -100);
  const kind = new Uint8Array(frames), excess = new Float32Array(frames); // 1 끊김 2 튐 3 부딪힘
  for (let f = 0; f < frames; f++) {
    const exH = dh[f] - rh, exL = dl[f] - rl, exM = dm[f] - rm;
    if (X.e[f] < fl - 12 && D.e[f] > X.e[f] + 20) { kind[f] = 1; excess[f] = fl - X.e[f]; }
    // 튐은 넓은 대역(옷 스침·지직거림): 고역과 중역(0.5~2kHz) 모두 솟아야 — 고역만 있는 자음(ㅅ·ㅎ)을 결함으로 보지 않게
    else if (exH > 12 && exM > 8 && X.eh[f] > floorH + 15 && X.em[f] > floorM + 10) { kind[f] = 2; excess[f] = exH; }
    else if (exL > 15 && X.el[f] > floorL + 15) { kind[f] = 3; excess[f] = exL; }
  }
  // 넓히기 3프레임·가까운 것 합치기 10프레임·끊김은 2프레임 이상
  const runs = [];
  for (let f = 0; f < frames; ) {
    if (!kind[f]) { f++; continue; }
    let g = f; while (g < frames && kind[g]) g++;
    runs.push([f, g]); f = g;
  }
  const merged = [];
  for (const [a, b] of runs) {
    const last = merged.at(-1);
    if (last && a - last[1] < 10) last[1] = b; else merged.push([a, b]);
  }
  const names = { 1: 'dropout', 2: 'burst', 3: 'hit' };
  const ranges = [];
  for (const [a0, b0] of merged) {
    const cnt = [0, 0, 0, 0];
    let ex = 0;
    for (let f = a0; f < b0; f++) { cnt[kind[f]]++; ex = Math.max(ex, excess[f]); }
    const k = cnt.indexOf(Math.max(cnt[1], cnt[2], cnt[3]));
    if (k === 1 && cnt[1] < 2) continue;
    const a = Math.max(0, a0 - 3), b = Math.min(frames, b0 + 3);
    ranges.push({ start_sec: Math.round((clipStartSec + (a * H) / sr) * 1000) / 1000, end_sec: Math.round((clipStartSec + (b * H) / sr) * 1000) / 1000, kind: names[k], excess_db: Math.round(ex * 10) / 10 });
  }
  return { ranges, plan: pl };
}

// 화면 '결함 구간 찾기'(제안만): 원본 음성 전체를 디코드해 받는 채널(channel)과 주는 채널(from)을 비교. 시각은 미디어 시각(D-081 pcm.startSec)
export async function autoDefects(src, { channel, from, signal } = {}) {
  const { decodePcm } = await import('./pcm.mjs');
  const { sourceAudioPath } = await import('./media_io.mjs');
  const pcm = await decodePcm(sourceAudioPath(src), { signal });
  const n = pcm.channels.length;
  if (!(Number.isInteger(channel) && channel >= 0 && channel < n) || !(Number.isInteger(from) && from >= 0 && from < n) || channel === from) throw new EngineError('BAD_PARAM', `채널을 확인하세요(받는 CH${channel + 1}, 주는 CH${from + 1}, 음성 ${n}채널).`, 2);
  const r = detectDefects(pcm.channels[channel], pcm.channels[from], pcm.sampleRate, { clipStartSec: pcm.startSec ?? 0 });
  const p = r.plan;
  return { ranges: r.ranges, channel, from_channel: from, lag_ms: Math.round((p.lag / pcm.sampleRate) * 10000) / 10, polarity: p.polarity, correlation: p.correlation, level_db: p.match.level_db,
    warnings: p.correlation < 0.2 ? [{ code: 'SUBSTITUTE_LOW_CORRELATION', message: `두 채널의 상관이 낮습니다(${p.correlation}). 같은 소리를 녹음한 채널인지 확인하세요 — 대체한 곳이 어긋나 들릴 수 있습니다.` }] : [] };
}
