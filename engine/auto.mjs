// 자동 복구 값 제안 — 원본을 측정해 각 복구 도구의 시작 값을 계산한다(측정 → 값만 돌려줌).
// 결과는 제안일 뿐이다: 화면에서 사용자가 보고 적용·조정한다(명세 §4 "사용자가 승인하지 않은 자동 보정 금지").
// 값을 만드는 데 생성형 모델을 쓰지 않는다 — 신호 통계(RMS·분위수·MAD·무채색 평균)만 쓴다.
import { AUDIO_ALGORITHM_V2, TONAL_N, tonalDepthDb, tonalPeaks } from './audio.mjs';
import { neutralFromRgb, resolveColor, toLinear, WB_ALGORITHM_V3 } from './whitebalance.mjs';
import { blockTotal, defaultLook } from './whitebalance_v3.mjs';
import { EXPOSURE_ALGORITHM_V3, faceCore, maskShapeAt, pixelFormat, planesOf, rasterizeMask, refineSkinMask, resolveTransfer, TRANSFER_CURVES } from './exposure.mjs';
import { decodePcm } from './pcm.mjs';
import { sourceAudioPath } from './media_io.mjs';
import { EngineError } from './tools.mjs';
import { decodeFrames } from './video_render.mjs';

const db = (v) => 20 * Math.log10(v + 1e-12);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r1 = (v) => Math.round(v * 10) / 10;

// ---------------------------------------------------------------- 음성
// 1) 100ms 창 RMS로 가장 조용한 1초(디지털 무음 제외)를 잡음 샘플로
// 2) 음성 레벨 = 창 RMS 95% 분위수, 잡음 바닥 = 잡음 샘플 RMS → 신호 대 잡음비(SNR)
// 3) 강도 = 95 − 2.5 × SNR(dB), 20~85로 제한 (SNR 30dB 이상이면 약하게, 5dB 이하면 강하게)
// 4) 하이패스 80Hz(목소리 아래 저역 잡음), 원음 혼합 100%, 음성 대역 보호 50%
// 채널: 측정할 채널(없으면 전부). 분석은 최대 앞 180초.
export async function autoAudio(src, { channels = null, maxSec = 180 } = {}) {
  if (!src.metadata.has_audio) throw new EngineError('NO_AUDIO', '원본에 음성이 없습니다.', 3);
  const end = Math.min(src.metadata.duration || maxSec, maxSec);
  const pcm = await decodePcm(sourceAudioPath(src), { start: 0, end });
  const sr = pcm.sampleRate;
  const use = (channels?.length ? channels : pcm.channels.map((_, i) => i)).filter((c) => c < pcm.channels.length);
  const win = Math.round(sr * 0.1);
  const nWin = Math.floor(pcm.channels[0].length / win);
  if (nWin < 15) throw new EngineError('TOO_SHORT', '음성이 너무 짧아(1.5초 미만) 자동으로 잡음을 추정할 수 없습니다.', 2);
  const rms = new Float64Array(nWin);
  for (let w = 0; w < nWin; w++) {
    let s = 0;
    for (const c of use) {
      const x = pcm.channels[c];
      for (let i = w * win; i < (w + 1) * win; i++) s += x[i] * x[i];
    }
    rms[w] = Math.sqrt(s / (win * use.length));
  }
  // 가장 조용한 연속 1초(10창), 디지털 무음(−90dBFS 미만)이 섞인 곳은 제외
  let best = -1, bestE = Infinity;
  for (let w = 0; w + 10 <= nWin; w++) {
    let e = 0, silent = false;
    for (let k = w; k < w + 10; k++) {
      if (db(rms[k]) < -90) silent = true;
      e += rms[k] * rms[k];
    }
    if (!silent && e < bestE) { bestE = e; best = w; }
  }
  if (best < 0) throw new EngineError('ALL_SILENT', '음성이 모두 무음이라 잡음을 추정할 수 없습니다.', 2);
  const noiseDb = db(Math.sqrt(bestE / 10));
  const sorted = [...rms].sort((a, b) => a - b);
  const speechDb = db(sorted[Math.floor(0.95 * (sorted.length - 1))]);
  const snr = speechDb - noiseDb;
  // 거의 무음(D-072): 가장 큰 소리(95% 분위)도 −70dBFS 아래면 녹음된 소리가 사실상 없다 — 처리할 것이 없으므로 제안하지 않는다
  // (실제 P2 0152N8 CH3 −84dBFS에 강도 85·톤 억제를 제안했었다)
  if (speechDb < -70) throw new EngineError('NEAR_SILENT', `소리가 거의 없는 채널입니다(가장 큰 소리 ${r1(speechDb)} dBFS). 처리하지 않고 원본 그대로 둡니다.`, 2);
  const strength = Math.round(clamp(95 - 2.5 * snr, 20, 85));
  const params = {
    algorithm: AUDIO_ALGORITHM_V2,
    strength,
    highpass_hz: 80,
    wet: 100,
    speech_protect: 50,
    noise_profile: { start_sec: r1((best * win) / sr * 1000) / 1000, end_sec: r1(((best + 10) * win) / sr * 1000) / 1000 },
  };
  if (channels?.length) params.channels = use;
  // 톤성 잡음(D-060): 잡음 샘플 스펙트럼에 좁은 봉우리(장비 소음 '삐–')가 있으면 그 봉우리만 깎도록 제안
  const tones = noiseTones(pcm, use, best * win, (best + 10) * win, sr);
  if (tones.length) params.tonal_suppress = 80;
  // 말소리 또렷하게(D-064·D-065): 신호 대 잡음비가 30dB 미만이면 짧은 튀는 소리 낮추기 60, 말 사이 게이트 50
  const clarity = snr < 30;
  if (clarity) Object.assign(params, { declick: 60, gate: 50 });
  // 음색(D-073): 예전에는 모든 음성에 3kHz +2dB를 걸었다. 이제 말소리 장기 스펙트럼을 재서 먹먹할(고역 부족) 때만 3kHz를,
  // 웅웅거릴(저역 과다) 때만 250Hz를 1~3dB 안에서 바꾼다. 기준 기울기는 근접 마이크 말소리 평균(LTASS 근사)이며 경험값이다
  const tone = speechTone(pcm, use, best * win, (best + 10) * win, rms, Math.max(noiseDb + 6, speechDb - 12), win, sr);
  const eq = [];
  if (tone && tone.presence_deficit_db >= 4) eq.push({ freq_hz: 3000, gain_db: Math.min(3, Math.round(tone.presence_deficit_db / 3)), q: 0.8 });
  if (tone && tone.boom_excess_db >= 4) eq.push({ freq_hz: 250, gain_db: -Math.min(3, Math.round(tone.boom_excess_db / 3)), q: 1 });
  if (eq.length) params.eq = eq;
  return {
    tool: 'audio',
    params,
    measured: { noise_floor_dbfs: r1(noiseDb), speech_level_dbfs: r1(speechDb), snr_db: r1(snr), analyzed_sec: r1(end), channels: use.map((c) => c + 1), tonal_peaks: tones.slice(0, 8), ...(tone && { tone }) },
    explain: `가장 조용한 1초(${params.noise_profile.start_sec}~${params.noise_profile.end_sec}초)를 잡음 샘플로 잡았습니다. 잡음 바닥 ${r1(noiseDb)} dBFS, 음성 ${r1(speechDb)} dBFS → 신호 대 잡음비 ${r1(snr)} dB → 감쇠 강도 ${strength}.${tones.length ? ` 잡음에 일정한 높은 소리(${tones.slice(0, 4).map((t) => `${t.hz}Hz`).join('·')})가 있어 그 주파수만 더 깎습니다(톤성 잡음 억제 80).` : ''}${clarity ? ' 말 사이의 소리와 짧게 튀는 소리를 낮춥니다(게이트 50·튀는 소리 60).' : ''}${eq.length ? ` 말소리가 ${eq.map((b) => (b.gain_db > 0 ? `먹먹해(고역이 평균보다 ${tone.presence_deficit_db}dB 부족) 3kHz +${b.gain_db}dB` : `웅웅거려(저역이 평균보다 ${tone.boom_excess_db}dB 많음) 250Hz ${b.gain_db}dB`)).join(', ')}를 제안합니다.` : tone ? ' 말소리 음색은 평균 범위라 EQ는 넣지 않았습니다.' : ''} 목소리가 씹히면 강도를 낮추세요.`,
    warnings: snr < 6 ? [{ code: 'LOW_SNR', message: '음성과 잡음 차이가 6dB 미만입니다. 강하게 줄이면 말소리도 함께 깎일 수 있습니다.' }] : [],
  };
}

// 말소리 음색(D-073): 말소리 창(잡음 + 6dB와 음성 레벨 − 12dB 중 높은 값보다 큰 100ms 창)의 평균 스펙트럼 − 잡음 샘플 스펙트럼 → 대역 평균 밀도(dB)
//   먹먹함 = (500~1500Hz − 2~5kHz) − 11dB, 웅웅거림 = (150~400Hz − 500~1500Hz) − 3dB  (근접 마이크 말소리 평균 기울기, 경험값)
function speechTone(pcm, use, a, b, rms, minDb, win, sr) {
  const N = 4096, bins = N / 2 + 1, hann = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const avg = (starts) => {
    const p = new Float64Array(bins);
    let n = 0;
    for (const c of use) for (const o of starts) {
      const x = pcm.channels[c];
      if (o + N > x.length) continue;
      const re = new Float64Array(N), im = new Float64Array(N);
      for (let i = 0; i < N; i++) re[i] = x[o + i] * hann[i];
      fftInPlace(re, im);
      for (let k = 0; k < bins; k++) p[k] += re[k] * re[k] + im[k] * im[k];
      n++;
    }
    return n ? p.map((v) => v / n) : null;
  };
  const speech = [];
  for (let w = 0; w < rms.length; w++) if (db(rms[w]) > minDb) speech.push(w * win);
  if (speech.length < 10) return null;
  const noise = [];
  for (let o = a; o + N <= b; o += N / 2) noise.push(o);
  const S = avg(speech), Nn = noise.length ? avg(noise) : new Float64Array(bins);
  if (!S) return null;
  const band = (lo, hi) => { let s = 0, k0 = Math.floor((lo * N) / sr), k1 = Math.ceil((hi * N) / sr); for (let k = k0; k <= k1; k++) s += Math.max(S[k] - Nn[k], 0.1 * S[k]); return 10 * Math.log10(s / (k1 - k0 + 1) + 1e-30); };
  const low = band(150, 400), mid = band(500, 1500), pres = band(2000, 5000);
  return { presence_deficit_db: r1(mid - pres - 11), boom_excess_db: r1(low - mid - 3) };
}

// 잡음 구간의 평균 스펙트럼(톤성 잡음 억제 단계와 같은 긴 창)에서 톤성 봉우리
function noiseTones(pcm, use, a, b, sr) {
  const N = TONAL_N(sr), bins = N / 2 + 1;
  const prof = new Float64Array(bins);
  let n = 0;
  for (const c of use) {
    const x = pcm.channels[c];
    for (let o = a; o + N <= b; o += N / 4) {
      const re = new Float64Array(N), im = new Float64Array(N);
      for (let i = 0; i < N; i++) re[i] = x[o + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
      fftInPlace(re, im);
      for (let k = 0; k < bins; k++) prof[k] += re[k] * re[k] + im[k] * im[k];
      n++;
    }
  }
  if (!n) return [];
  return tonalPeaks(tonalDepthDb(Float32Array.from(prof, (v) => v / n), sr, N), sr, N);
}
function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const p = i + j, q = p + len / 2, tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr;
        re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

// ---------------------------------------------------------------- 영상 공통
async function frameAt(src, info, n, count = 1) {
  const v = info.video[0];
  if (!v) throw new EngineError('NO_VIDEO', '원본에 영상이 없습니다.', 3);
  const start = Math.max(0, n - Math.floor(count / 2));
  const { frames, f } = await decodeFrames(src.path, v, start, count);
  if (!frames.length) throw new EngineError('DECODE_FAILED', `프레임 ${n}을 읽지 못했습니다.`, 5);
  return { frames, f, v, center: Math.min(frames.length - 1, n - start) };
}

// ---------------------------------------------------------------- 인물 노출 (D-076, v3 제안)
// 마스크가 없으면 인터뷰 화면에서 흔한 얼굴·상반신 자리(가운데 위)에 타원을 제안한다 — 사용자가 옮겨야 한다.
// 예전(D-061): 타원 전체 Y′ 중앙값을 고정 42%와 비교해 부족분의 40%. 눈·머리카락·옷이 섞여 치우쳤다.
// 이제: 얼굴 중심 사전 + 사람·배경 색 모델로 고른 **신뢰할 피부**(선택 ≥ 0.7)만 재고, 아래 10%(눈·눈썹·콧구멍·머리카락)와
//   위 2%(반사 하이라이트)를 뺀 뒤 밝은 면(75% 분위)·그늘 면(25% 분위)을 따로 잰다.
//   노출(얼굴 밝기) = 밝은 면을 목표(target_pct, 기본 42%)로 올리는 스톱, 최대 max_ev(기본 1.5).
//   채움광(그늘 보정) = 밝은 면과 그늘 면의 차이(스톱)에 비례(30~90%) — 그늘을 더 채우되 명암 보존 50%로 큰 그늘만.
//   장면 문맥(참고만): 얼굴 둘레 배경이 얼굴 밝은 면보다 어두우면(어두운 장면) 부족분의 절반만 — 얼굴만 떠 보이지 않게.
//   배경이 아주 밝아도(창문) 목표를 올리지 않는다. 피부색별 목표표는 쓰지 않는다(같은 목표, 피부 자체 밝기는 측정값 그대로 반영).
//   얼굴 잡음(다음 프레임과의 차이)이 크면 밝힌 뒤 잡음이 2% 넘지 않게 노출을 줄인다.
export async function autoExposure(project, info, n, { mask = null, transferParams = {} } = {}) {
  const src = project.sources[0];
  const { frames, f, v, center } = await frameAt(src, info, n, 2);
  const warnings = [];
  let transfer = 'bt709';
  try {
    transfer = resolveTransfer(v, transferParams).transfer;
  } catch (e) {
    warnings.push({ code: e.code, message: e.message });
  }
  const proposedMask = mask ? null : { type: 'ellipse', keyframes: [{ frame: n, cx: 0.5, cy: 0.4, rx: 0.15, ry: 0.3, angle: 0 }] };
  const m = mask || proposedMask;
  const shape = maskShapeAt(m, n);
  const ras = rasterizeMask(m.type, shape, f.width, f.height, { feather: 0 });
  if (!ras.w || !ras.h) throw new EngineError('BAD_MASK', '마스크 안에 픽셀이 없습니다.', 2);
  const maskW = Math.max(1, ras.w);
  // 경계: 넉넉히 넓힌 영역(폭 30%) 안에서 얼굴 모양만 남긴다(인물 모양 마스크). feather는 폭의 20% — 크게 흐려 후광을 감추지 않는다
  const feather = Math.min(500, Math.round(maskW * 0.2)), expand = Math.min(200, Math.round(maskW * 0.3));
  const target = clamp((transferParams.target_pct ?? 42) / 100, 0.1, 0.8), maxEv = clamp(transferParams.max_ev ?? 1.5, 0, 3);
  const buf = frames[center];
  const wide = rasterizeMask(m.type, shape, f.width, f.height, { feather, expand });
  const core = faceCore(m.type, shape, f.width, f.height);
  const skin = refineSkinMask(wide, buf, f, 100, null, { core });
  const p = planesOf(buf, f), yN = (X, Y) => (p.y[Y * f.width + X] - f.yBlack) / f.yScale;
  const vals = [], idx = [];
  for (let j = 0; j < skin.h; j++) for (let i = 0; i < skin.w; i++) if (skin.a[j * skin.w + i] >= 0.7) { const X = skin.x0 + i, Y = skin.y0 + j; vals.push(yN(X, Y)); idx.push(Y * f.width + X); }
  if (vals.length < 200) throw new EngineError('BAD_MASK', '마스크 안에서 피부로 볼 수 있는 픽셀이 너무 적습니다. 마스크를 얼굴에 맞추세요.', 2);
  const sorted = [...vals].sort((a, b) => a - b), q = (t) => sorted[Math.min(sorted.length - 1, Math.floor(t * (sorted.length - 1)))];
  const trimmed = sorted.slice(Math.floor(0.1 * sorted.length), Math.ceil(0.98 * sorted.length));
  const qt = (t) => trimmed[Math.min(trimmed.length - 1, Math.floor(t * (trimmed.length - 1)))];
  const lit = qt(0.75), shade = qt(0.25), mid = qt(0.5), spec = q(0.99);
  // 배경 문맥: 넓힌 영역 바깥 고리(폭의 25%)의 중앙값
  const ex = Math.round(maskW * 0.25), bg = [];
  for (let Y = Math.max(0, wide.y0 - ex); Y < Math.min(f.height, wide.y0 + wide.h + ex); Y += 3) for (let X = Math.max(0, wide.x0 - ex); X < Math.min(f.width, wide.x0 + wide.w + ex); X += 3) {
    const i = X - wide.x0, j = Y - wide.y0;
    if (i >= 0 && j >= 0 && i < wide.w && j < wide.h && wide.a[j * wide.w + i] > 0) continue;
    bg.push(yN(X, Y));
  }
  bg.sort((a, b) => a - b);
  const bgMed = bg.length ? bg[bg.length >> 1] : null;
  const curve = TRANSFER_CURVES[transfer] || TRANSFER_CURVES.bt709;
  if (mid < 0.03) warnings.push({ code: 'SHADOW_CRUSHED', message: '피부가 거의 완전한 검정입니다. 기록되지 않은 디테일은 밝혀도 되살아나지 않습니다.' });
  let full = lit > 0.005 ? Math.log2(curve.inv(target) / curve.inv(lit)) : 4;
  const darkScene = bgMed != null && bgMed < lit && full > 0;
  if (darkScene) full *= 0.5;
  // 어두운 얼굴을 밝히는 제안이다: 이미 목표보다 밝으면 그대로(밝은 면이 잘리기 직전(85%↑)일 때만 −0.5까지 낮춤)
  let ev = clamp(full, lit > 0.85 ? -0.5 : 0, maxEv);
  ev = Math.round(ev * 20) / 20;
  // 잡음: 두 프레임 차이(피부 안)로 σ — 밝힌 뒤 σ·2^ev가 2%를 넘지 않게
  let sigma = null;
  if (frames.length > 1) {
    const b2 = planesOf(frames[center === 0 ? 1 : 0], f).y, a2 = p.y;
    const pa = Float64Array.from(idx, (k) => a2[k]), pb = Float64Array.from(idx, (k) => b2[k]);
    sigma = madSigma(pa, pb, f.yScale);
    if (sigma > 0 && ev > 0 && sigma * 2 ** ev > 0.02) {
      const cap = Math.max(0, Math.log2(0.02 / sigma));
      if (cap < ev) { warnings.push({ code: 'FACE_NOISE', message: `얼굴 잡음(σ ${r1(sigma * 100)}%)이 커 노출을 +${r1(cap)} 스톱으로 줄였습니다. 더 밝히면 잡음도 커집니다(노이즈 감소는 자동으로 켜지 않음).` }); ev = cap; }
    }
  }
  ev = Math.round(ev * 20) / 20;
  const contrastStops = shade > 0.005 ? Math.log2(curve.inv(lit) / curve.inv(shade)) : 2;
  // 밝은 면은 충분한데 그늘 면이 1스톱 넘게 어두우면: 그늘만 채운다(작은 노출 + 채움광 90 — 밝은 면은 거의 그대로)
  const fillOnly = ev < 0.3 && contrastStops >= 1 && lit <= 0.85;
  if (fillOnly) ev = Math.round(Math.min(maxEv, 0.5 * (contrastStops - 0.7)) * 20) / 20;
  const relight = ev > 0 ? (fillOnly ? 90 : Math.round(clamp(35 * contrastStops, 30, 90) / 5) * 5) : 0;
  if (lit < 0.2 && ev > 0.5) warnings.push({ code: 'SKIN_TONE_AMBIGUOUS', message: `피부 밝은 면이 ${r1(lit * 100)}%로 낮습니다. 어둡게 찍힌 얼굴인지 원래 피부 톤이 어두운지는 밝기만으로 구분할 수 없습니다 — 피부 톤이 바뀌어 보이면 목표 밝기나 최대 보정을 낮추세요.` });
  if (spec >= 0.95) warnings.push({ code: 'HIGHLIGHT_NEAR_CLIP', message: `피부 가장 밝은 곳(반사)이 ${r1(spec * 100)}%라 하이라이트 보호를 켰습니다.` });
  const params = { algorithm: EXPOSURE_ALGORITHM_V3, ev, shadows: 0, midtones: 0, contrast: 0, saturation: 0, feather, expand, mix: 100, relight, skin_mask: 100, shading: 50, highlight: spec >= 0.85 ? 70 : 50, target_pct: Math.round(target * 100), max_ev: maxEv };
  return {
    tool: 'expo',
    params,
    proposed_mask: proposedMask,
    measured: { skin_px: vals.length, skin_lit_pct: r1(lit * 100), skin_shade_pct: r1(shade * 100), skin_mid_pct: r1(mid * 100), skin_specular_pct: r1(spec * 100), shade_stops: r1(contrastStops), background_median_pct: bgMed == null ? null : r1(bgMed * 100), dark_scene: darkScene, face_noise_sigma_pct: sigma == null ? null : r1(sigma * 100), target_pct: Math.round(target * 100), max_ev: maxEv, frame: n },
    explain: `${proposedMask ? '얼굴 자리(가운데 위)에 타원 마스크를 제안했습니다 — 플레이어에서 얼굴에 맞게 옮기세요. ' : ''}피부로 판단한 ${vals.length}픽셀(눈·머리카락 등 어두운 10%·반사 2% 뺌)에서 밝은 면 ${r1(lit * 100)}% · 그늘 면 ${r1(shade * 100)}%(차이 ${r1(contrastStops)}스톱). ${fillOnly ? `밝은 면은 목표(${Math.round(target * 100)}%) 근처라 그늘 면만 채웁니다: +${ev} 스톱 + 채움광 90%(밝은 면은 거의 그대로).` : ev > 0 ? `밝은 면을 목표 ${Math.round(target * 100)}%로 ${darkScene ? `올리는 양의 절반(배경 ${r1(bgMed * 100)}%가 얼굴보다 어두운 장면 — 얼굴만 떠 보이지 않게)` : '올리는 양'}만 +${ev} 스톱(최대 ${maxEv}), 그늘은 채움광 ${relight}%로 더 채웁니다.` : `밝은 면이 이미 목표(${Math.round(target * 100)}%) 이상이고 그늘 차이도 작아 바꾸지 않습니다.`} 명암 보존 50%로 코·볼 그늘은 남깁니다. 한 프레임에서 잰 제안입니다 — 고개 돌림·조명 변화가 큰 샷은 다른 프레임에서도 확인하세요.`,
    warnings,
  };
}

// 두 프레임 같은 위치 차이로 잡음 σ 추정(코드값 단위 ÷ scale). σ = MAD/0.6745/√2.
// 정수 코드값의 |차이|는 계단 모양이라 그냥 중앙값은 최대 0.5단계 치우친다 → 계급 안에서 보간한 중앙값을 쓴다.
export function madSigma(pa, pb, scale) {
  const hist = new Map();
  let n = 0;
  for (let i = 0; i < pa.length; i += 3) {
    const d = Math.abs(pa[i] - pb[i]);
    hist.set(d, (hist.get(d) || 0) + 1);
    n++;
  }
  const keys = [...hist.keys()].sort((x, y) => x - y);
  let cum = 0, med = 0;
  for (const k of keys) {
    const c = hist.get(k), lo = k === 0 ? 0 : k - 0.5, w = k === 0 ? 0.5 : 1;
    if (cum + c >= n / 2) {
      med = lo + ((n / 2 - cum) / c) * w;
      break;
    }
    cum += c;
  }
  return med / 0.6745 / Math.SQRT2 / scale;
}

// ---------------------------------------------------------------- 영상 노이즈
// 연속 두 프레임 루마 차이의 중앙 절대 편차(MAD)로 잡음 σ를 추정(움직임이 있어도 중앙값이라 덜 흔들림).
// σ = MAD/0.6745/√2. 잡음 범위 문턱(σ_th = 6%·강도)이 잡음 σ의 3배가 되게: 강도 = 3σ/0.06, 10~100.
export async function autoDenoise(project, info, n) {
  const src = project.sources[0];
  const { frames, f } = await frameAt(src, info, n, 2);
  if (frames.length < 2) throw new EngineError('TOO_SHORT', '프레임이 2장 이상 필요합니다.', 2);
  const a = planesOf(frames[0], f), b = planesOf(frames[1], f);
  const sy = madSigma(a.y, b.y, f.yScale), sc = (madSigma(a.u, b.u, f.cScale) + madSigma(a.v, b.v, f.cScale)) / 2;
  const strength = Math.round(clamp((3 * sy) / 0.06 * 100, 10, 100));
  const chroma = Math.round(clamp((3 * sc) / 0.06 * 100, 10, 100));
  const radius = sy > 0.004 ? 2 : 1;
  return {
    tool: 'dn',
    params: { strength, chroma, spatial: 20, temporal_radius: radius, mix: 100 },
    measured: { luma_noise_pct: r1(sy * 1000) / 10, chroma_noise_pct: r1(sc * 1000) / 10, frames: [n, n + 1] },
    explain: `프레임 ${n}·${n + 1} 차이로 잡음을 추정했습니다: 휘도 ${r1(sy * 1000) / 10}%, 색 ${r1(sc * 1000) / 10}% → 휘도 ${strength}, 색 ${chroma}, 앞뒤 ${radius}프레임. 질감이 뭉개지면 강도나 공간 필터를 낮추세요.`,
    warnings: sy < 0.002 ? [{ code: 'LOW_NOISE', message: '잡음이 거의 없습니다. 노이즈 감소가 필요 없을 수 있습니다.' }] : [],
  };
}

// ---------------------------------------------------------------- 화이트밸런스(전역)
// 무채색 후보(채도 |CbCr| < 0.06, 밝기 20~85%) 픽셀의 선형 RGB 평균이 무채색이 되는 색온도·틴트.
// 후보가 화면의 1% 미만이면 전체 평균(그레이 월드)으로 대신하고 신뢰도 낮음 경고.
// v3(D-078, 현장 색감 보존): 화면 평균을 회색으로 만들지 않는다(그레이 월드 대체 없음). 무채색 후보(채도 < 0.04, 밝기 25~85%, 채널 안 잘림)가
// 화면의 3% 이상이고 화면 16칸 중 4칸 이상에 퍼져 있을 때만, 후보의 로그 색 비 중앙값으로 '중립에 필요한 보정'을 재고
// 현장 색감 = 원래 색 기운의 30%를 남기고 강도 50%로 제안한다(측정 근거가 약한 자동 추정이라 보수적으로). 근거가 없으면 보정을 제안하지 않는다.
// 제안일 뿐 — 적용·활성은 사용자가(화면은 미리보기 뒤 '적용').
async function autoWbV3(f, frames, center, color, n) {
  const p = planesOf(frames[center], f), { kr, kb } = color, kg = 1 - kr - kb;
  const lr = [], lb = [], cells = new Set();
  let total = 0;
  for (let y = 0; y < f.height; y += 2) for (let x = 0; x < f.width; x += 2) {
    total++;
    const Y = (p.y[y * f.width + x] - f.yBlack) / f.yScale, ci = Math.floor(y / f.sy) * f.cw + Math.floor(x / f.sx);
    const cb = (p.u[ci] - f.cZero) / f.cScale, cr = (p.v[ci] - f.cZero) / f.cScale;
    if (!(Y > 0.25 && Y < 0.85 && Math.hypot(cb, cr) < 0.04)) continue;
    const Rp = Y + 2 * (1 - kr) * cr, Bp = Y + 2 * (1 - kb) * cb, Gp = (Y - kr * Rp - kb * Bp) / kg;
    if (Rp >= 0.98 || Gp >= 0.98 || Bp >= 0.98) continue;
    const R = toLinear(Rp, color), G = toLinear(Gp, color), B = toLinear(Bp, color);
    if (!(R > 1e-5 && G > 1e-5 && B > 1e-5)) continue;
    lr.push(Math.log2(R / G)); lb.push(Math.log2(B / G));
    cells.add(Math.min(3, Math.floor((4 * y) / f.height)) * 4 + Math.min(3, Math.floor((4 * x) / f.width)));
  }
  const pct = (100 * lr.length) / total;
  if (pct < 3 || cells.size < 4) {
    return { tool: 'wb', params: null, measured: { method: 'none', neutral_candidates_pct: r1(pct), cells: cells.size, frame: n },
      explain: `화면에서 무채색으로 볼 근거가 부족합니다(후보 ${r1(pct)}%, 퍼진 칸 ${cells.size}/16). 화면 평균으로 맞추면 조명 분위기까지 지워지므로 보정을 제안하지 않습니다. 주 조명을 받는 실제 흰색·회색 물체에 '기준 카드'를 놓고 측정하세요.`,
      warnings: [{ code: 'WB_NO_EVIDENCE', message: '신뢰할 무채색 근거가 없어 자동 보정을 제안하지 않았습니다.' }] };
  }
  const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
  const linMed = { r: 2 ** med(lr), g: 1, b: 2 ** med(lb) };
  const needed = neutralFromRgb(linMed);
  const look = defaultLook(needed), proposal = { reference: { frame: n, box: null, needed: { temperature: needed.temperature, tint: needed.tint }, confidence: 'auto', n_valid: lr.length }, look, strength: 50 };
  const applied = blockTotal(proposal);
  return { tool: 'wb', params: proposal, applied, measured: { method: 'neutral-candidates', neutral_candidates_pct: r1(pct), cells: cells.size, needed, frame: n },
    explain: `무채색 후보(화면의 ${r1(pct)}%, 16칸 중 ${cells.size}칸)의 색 비 중앙값으로 중립까지 색온도 ${needed.temperature}·틴트 ${needed.tint}가 필요하다고 봤습니다. 현장 색감으로 원래 색 기운의 30%를 남기고 강도 50%만 제안합니다(적용 보정 색온도 ${r1(applied.temperature)}·틴트 ${r1(applied.tint)} — 상대값, 켈빈 아님). 후보가 실제로 흰색·회색 물체인지는 알 수 없습니다 — 기준 카드로 확인하면 더 확실합니다.`,
    warnings: needed.clamped ? [{ code: 'OUT_OF_RANGE', message: '필요한 보정이 조절 범위를 넘습니다. 유색 조명·물체일 수 있습니다.' }] : [] };
}
export async function autoWb(project, info, n, wbParams = {}) {
  const src = project.sources[0];
  const { frames, f, v, center } = await frameAt(src, info, n);
  const color = resolveColor(v, wbParams);
  if (wbParams.algorithm === WB_ALGORITHM_V3) return autoWbV3(f, frames, center, color, n);
  const { kr, kb } = color, kg = 1 - kr - kb;
  const p = planesOf(frames[center], f);
  const acc = (pred) => {
    let R = 0, G = 0, B = 0, cnt = 0;
    for (let y = 0; y < f.height; y += 2) for (let x = 0; x < f.width; x += 2) {
      const Y = (p.y[y * f.width + x] - f.yBlack) / f.yScale;
      const ci = Math.floor(y / f.sy) * f.cw + Math.floor(x / f.sx);
      const cb = (p.u[ci] - f.cZero) / f.cScale, cr = (p.v[ci] - f.cZero) / f.cScale;
      if (!pred(Y, cb, cr)) continue;
      const Rp = Y + 2 * (1 - kr) * cr, Bp = Y + 2 * (1 - kb) * cb, Gp = (Y - kr * Rp - kb * Bp) / kg;
      if (color.curve) { R += toLinear(Rp, color); G += toLinear(Gp, color); B += toLinear(Bp, color); } // v2: 원본 전송 특성의 정확한 곡선
      else { R += Math.max(0, Rp) ** (1 / 0.45); G += Math.max(0, Gp) ** (1 / 0.45); B += Math.max(0, Bp) ** (1 / 0.45); }
      cnt++;
    }
    return { r: R / cnt, g: G / cnt, b: B / cnt, cnt };
  };
  const total = Math.ceil(f.height / 2) * Math.ceil(f.width / 2);
  let lin = acc((Y, cb, cr) => Y > 0.2 && Y < 0.85 && Math.hypot(cb, cr) < 0.06);
  const warnings = [];
  let method = 'neutral-pixels';
  if (lin.cnt < total * 0.01) {
    lin = acc((Y) => Y > 0.05 && Y < 0.95);
    method = 'gray-world';
    warnings.push({ code: 'LOW_CONFIDENCE', message: '화면에 무채색에 가까운 곳이 거의 없어 화면 전체 평균으로 계산했습니다. "회색 지점"으로 직접 고르는 편이 정확합니다.' });
  }
  const s = neutralFromRgb(lin);
  if (s.clamped) warnings.push({ code: 'OUT_OF_RANGE', message: '필요한 보정이 조절 범위를 넘어 최대값으로 제한했습니다.' });
  return {
    tool: 'wb',
    params: { temperature: s.temperature, tint: s.tint },
    measured: { method, sample_pct: r1((lin.cnt / total) * 100), frame: n },
    explain: `${method === 'neutral-pixels' ? `무채색에 가까운 픽셀(화면의 ${r1((lin.cnt / total) * 100)}%)` : '화면 전체 평균'}이 회색이 되도록 색온도 ${s.temperature}, 틴트 ${s.tint}. 조명이 섞여 있으면 영역(WB1·WB2)으로 따로 맞추세요.`,
    warnings,
  };
}
