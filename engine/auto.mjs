// 자동 복구 값 제안 — 원본을 측정해 각 복구 도구의 시작 값을 계산한다(측정 → 값만 돌려줌).
// 결과는 제안일 뿐이다: 화면에서 사용자가 보고 적용·조정한다(명세 §4 "사용자가 승인하지 않은 자동 보정 금지").
// 값을 만드는 데 생성형 모델을 쓰지 않는다 — 신호 통계(RMS·분위수·MAD·무채색 평균)만 쓴다.
import { AUDIO_ALGORITHM_V2 } from './audio.mjs';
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
  return {
    tool: 'audio',
    params,
    measured: { noise_floor_dbfs: r1(noiseDb), speech_level_dbfs: r1(speechDb), snr_db: r1(snr), analyzed_sec: r1(end), channels: use.map((c) => c + 1) },
    explain: `가장 조용한 1초(${params.noise_profile.start_sec}~${params.noise_profile.end_sec}초)를 잡음 샘플로 잡았습니다. 잡음 바닥 ${r1(noiseDb)} dBFS, 음성 ${r1(speechDb)} dBFS → 신호 대 잡음비 ${r1(snr)} dB → 감쇠 강도 ${strength}. 목소리가 씹히면 강도를 낮추세요.`,
    warnings: snr < 6 ? [{ code: 'LOW_SNR', message: '음성과 잡음 차이가 6dB 미만입니다. 강하게 줄이면 말소리도 함께 깎일 수 있습니다.' }] : [],
  };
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
// 마스크 안 Y' 중앙값을 목표 42%로: 감마 영역 배율 m = 2^(0.45·EV) → EV = log2(목표/중앙값)/0.45, −1~+2 스톱으로 제한.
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
  const feather = Math.round(f.height * 0.04);
  const ras = rasterizeMask(m.type, maskShapeAt(m, n), f.width, f.height, { feather: 0 });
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
  const ev = med > 0.005 ? Math.round(clamp(Math.log2(curve.inv(target) / curve.inv(med)), -1, 2) * 20) / 20 : 2;
  const params = { ev, shadows: ev > 0.3 ? 15 : 0, midtones: 0, contrast: 0, saturation: 0, feather, expand: 0, mix: 100 };
  return {
    tool: 'expo',
    params,
    proposed_mask: proposedMask,
    measured: { mask_median_luma_pct: r1(med * 100), target_pct: target * 100, frame: n },
    explain: `${proposedMask ? '얼굴 자리(가운데 위)에 타원 마스크를 제안했습니다 — 플레이어에서 얼굴에 맞게 옮기세요. ' : ''}마스크 안 밝기 중앙값 ${r1(med * 100)}% → 목표 ${target * 100}%까지 노출 ${ev > 0 ? '+' : ''}${ev} 스톱.`,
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
