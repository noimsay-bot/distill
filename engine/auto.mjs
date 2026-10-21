// 자동 복구 값 제안 — 원본을 측정해 각 복구 도구의 시작 값을 계산한다(측정 → 값만 돌려줌).
// 결과는 제안일 뿐이다: 화면에서 사용자가 보고 적용·조정한다(명세 §4 "사용자가 승인하지 않은 자동 보정 금지").
// 값을 만드는 데 생성형 모델을 쓰지 않는다 — 신호 통계(RMS·분위수·MAD·무채색 평균)만 쓴다.
import { AUDIO_ALGORITHM_V2, TONAL_N, tonalDepthDb, tonalPeaks } from './audio.mjs';
import { neutralFromRgb, resolveColor, toLinear } from './whitebalance.mjs';
import { maskShapeAt, pixelFormat, planesOf, rasterizeMask, resolveTransfer, TRANSFER_CURVES } from './exposure.mjs';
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
  // 말소리 또렷하게(D-064·D-065): 신호 대 잡음비가 30dB 미만이면 짧은 튀는 소리 낮추기 60, 말 사이 게이트 50, 3kHz +2dB(명료도 대역)
  const clarity = snr < 30;
  if (clarity) Object.assign(params, { declick: 60, gate: 50, eq: [{ freq_hz: 3000, gain_db: 2, q: 1 }] });
  return {
    tool: 'audio',
    params,
    measured: { noise_floor_dbfs: r1(noiseDb), speech_level_dbfs: r1(speechDb), snr_db: r1(snr), analyzed_sec: r1(end), channels: use.map((c) => c + 1), tonal_peaks: tones.slice(0, 8) },
    explain: `가장 조용한 1초(${params.noise_profile.start_sec}~${params.noise_profile.end_sec}초)를 잡음 샘플로 잡았습니다. 잡음 바닥 ${r1(noiseDb)} dBFS, 음성 ${r1(speechDb)} dBFS → 신호 대 잡음비 ${r1(snr)} dB → 감쇠 강도 ${strength}.${tones.length ? ` 잡음에 일정한 높은 소리(${tones.slice(0, 4).map((t) => `${t.hz}Hz`).join('·')})가 있어 그 주파수만 더 깎습니다(톤성 잡음 억제 80).` : ''}${clarity ? ' 말 사이의 소리와 짧게 튀는 소리를 낮추고(게이트 50·튀는 소리 60) 3kHz를 2dB 올려 말소리를 또렷하게 합니다.' : ''} 목소리가 씹히면 강도를 낮추세요.`,
    warnings: snr < 6 ? [{ code: 'LOW_SNR', message: '음성과 잡음 차이가 6dB 미만입니다. 강하게 줄이면 말소리도 함께 깎일 수 있습니다.' }] : [],
  };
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

// ---------------------------------------------------------------- 인물 노출
// 마스크가 없으면 인터뷰 화면에서 흔한 얼굴·상반신 자리(가운데 위)에 타원을 제안한다 — 사용자가 옮겨야 한다.
// 마스크 안 Y' 중앙값을 목표 42%로 맞추는 노출의 40%만(D-061 — 역광 장면은 얼굴이 배경보다 어두운 게 자연스럽다.
// 전부 맞추면 실제 P2 인터뷰에서 +2EV가 나와 얼굴만 떠 보이고 잘림이 생겼다), −1~+1.5 스톱으로 제한.
// 경계: 마스크 폭의 40%만큼 넓히고(expand) 폭의 50%로 부드럽게(feather), 그 안에서 피부색으로 얼굴 모양만 남긴다(D-063).
export async function autoExposure(project, info, n, { mask = null, transferParams = {} } = {}) {
  const src = project.sources[0];
  const { frames, f, v, center } = await frameAt(src, info, n);
  const warnings = [];
  let transfer = 'bt709';
  try {
    transfer = resolveTransfer(v, transferParams).transfer;
  } catch (e) {
    warnings.push({ code: e.code, message: e.message });
  }
  const proposedMask = mask ? null : { type: 'ellipse', keyframes: [{ frame: n, cx: 0.5, cy: 0.4, rx: 0.15, ry: 0.3, angle: 0 }] };
  const m = mask || proposedMask;
  const ras = rasterizeMask(m.type, maskShapeAt(m, n), f.width, f.height, { feather: 0 });
  const maskW = Math.max(1, ras.w); // 이 프레임 마스크의 가로 폭(px)
  const feather = Math.min(500, Math.round(maskW * 0.5)), expand = Math.min(200, Math.round(maskW * 0.4)); // 값 범위(exposure.mjs) 안으로. 인물 모양 마스크가 피부만 남기므로 넉넉히(D-063)
  const p = planesOf(frames[center], f);
  const vals = [];
  for (let j = 0; j < ras.h; j++) for (let i = 0; i < ras.w; i++) if (ras.a[j * ras.w + i] >= 1) vals.push((p.y[(ras.y0 + j) * f.width + ras.x0 + i] - f.yBlack) / f.yScale);
  if (!vals.length) throw new EngineError('BAD_MASK', '마스크 안에 픽셀이 없습니다.', 2);
  vals.sort((a, b) => a - b);
  const med = vals[Math.floor(vals.length / 2)];
  const target = 0.42;
  if (med < 0.03) warnings.push({ code: 'SHADOW_CRUSHED', message: '마스크 안이 거의 완전한 검정입니다. 기록되지 않은 디테일은 밝혀도 되살아나지 않습니다.' });
  // 렌더와 같은 전송 특성 곡선으로 선형광 비율을 구한다
  const curve = TRANSFER_CURVES[transfer] || TRANSFER_CURVES.bt709;
  const full = med > 0.005 ? Math.log2(curve.inv(target) / curve.inv(med)) : 4;
  const ev = Math.round(clamp(full * 0.4, -1, 1.5) * 20) / 20;
  // 채움광 70%·인물 모양 마스크 100%(D-063 — 80%면 원래 타원이 20% 남아 옅은 후광): 그늘진 곳을 더, 피부만 — 동그랗게 밝아지지 않게
  const params = { ev, shadows: ev > 0.3 ? 10 : 0, midtones: 0, contrast: 0, saturation: 0, feather, expand, mix: 100, relight: ev > 0 ? 70 : 0, skin_mask: 100 };
  return {
    tool: 'expo',
    params,
    proposed_mask: proposedMask,
    measured: { mask_median_luma_pct: r1(med * 100), target_pct: target * 100, frame: n },
    explain: `${proposedMask ? '얼굴 자리(가운데 위)에 타원 마스크를 제안했습니다 — 플레이어에서 얼굴에 맞게 옮기세요. ' : ''}마스크 안 밝기 중앙값 ${r1(med * 100)}%. 목표 ${target * 100}%까지는 ${r1(full)} 스톱이지만 자연스럽게 그 40%인 ${ev > 0 ? '+' : ''}${ev} 스톱만 올립니다. 영역은 마스크 폭의 40% 넓히고 그 안에서 실제 피부색을 따라 얼굴 모양만(인물 모양 마스크 100%), 그늘진 곳을 더 밝힙니다(채움광 70%).`,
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
export async function autoWb(project, info, n, wbParams = {}) {
  const src = project.sources[0];
  const { frames, f, v, center } = await frameAt(src, info, n);
  const color = resolveColor(v, wbParams);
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
