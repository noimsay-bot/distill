// 음성 복구 알고리즘 벤치마크(합성 자료): nrs-spectral-attenuation-1 / -2 비교
// 사용: node tools/audio-bench.mjs [--quick]
//
// 자료: engine/fixtures.mjs 의 말소리 유사 신호(배음 + 음절 변조, 실제 말소리 아님) + 잡음 2종
//   steady: 갈색+흰색 지속 잡음 / varying: 같은 잡음의 크기가 14초 주기로 ±70% 변함(비정적)
// 지표(높을수록 좋음):
//   SI-SDR  : 처리 결과가 깨끗한 음성에 얼마나 가까운가
//   NR      : 잡음 감소량 = 잡음 파워 / (같은 이득을 잡음에만 적용한 결과) 파워
//   SDR_sp  : 음성 보존 = 깨끗한 음성 / (깨끗한 음성 − 같은 이득을 음성에만 적용한 결과) — 낮으면 말소리 손상
//   logKR   : 뮤지컬 노이즈(낮을수록 좋음) = ln(처리 후 잡음 파워 스펙트럼 첨도 / 처리 전 첨도), 음성이 없는 프레임만 (Uemura 2009)
//   (NR·SDR_sp·logKR는 입력에서 계산한 이득을 섞기 전 신호에 그대로 적용하는 shadow filtering으로 잰다)
// 하이패스·노치·EQ는 끄고 스펙트럼 감쇠 단계만 비교한다.
import { AUDIO_ALGORITHM, AUDIO_ALGORITHM_V2, spectralAttenuate, spectralAttenuateV2 } from '../engine/audio.mjs';
import { SR, speechLike, steadyNoise } from '../engine/fixtures.mjs';

const quick = process.argv.includes('--quick');

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let b = n >> 1;
    for (; j & b; b >>= 1) j ^= b;
    j ^= b;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let s = 2; s <= n; s <<= 1) {
    const a = (-2 * Math.PI) / s;
    for (let i = 0; i < n; i += s) for (let k = 0; k < s / 2; k++) {
      const wr = Math.cos(a * k), wi = Math.sin(a * k), xr = re[i + k + s / 2], xi = im[i + k + s / 2];
      const tr = xr * wr - xi * wi, ti = xr * wi + xi * wr;
      re[i + k + s / 2] = re[i + k] - tr; im[i + k + s / 2] = im[i + k] - ti; re[i + k] += tr; im[i + k] += ti;
    }
  }
}
// 깨끗한 음성이 완전히 0인 프레임에서, bin별 평균으로 정규화한 파워 값의 첨도 비(로그)
function logKurtRatio(noiseIn, noiseOut, clean) {
  const N = 1024, H = 512, b0 = Math.floor((100 * N) / SR), b1 = Math.ceil((8000 * N) / SR);
  const win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const pows = (x) => {
    const fr = [];
    for (let o = 0; o + N <= x.length; o += H) {
      let e = 0;
      for (let i = 0; i < N; i++) e += clean[o + i] ** 2;
      if (e > 0) continue;
      const re = new Float64Array(N), im = new Float64Array(N);
      for (let i = 0; i < N; i++) re[i] = x[o + i] * win[i];
      fft(re, im);
      fr.push(Float64Array.from({ length: b1 - b0 + 1 }, (_, k) => re[b0 + k] ** 2 + im[b0 + k] ** 2));
    }
    return fr;
  };
  const kurt = (fr) => {
    let m2 = 0, m4 = 0, n = 0;
    for (let b = 0; b < fr[0].length; b++) {
      const mu = fr.reduce((s, p) => s + p[b], 0) / fr.length;
      if (!(mu > 0)) continue;
      for (const p of fr) { const v = p[b] / mu; m2 += v * v; m4 += v ** 4; n++; }
    }
    return (m4 / n) / (m2 / n) ** 2;
  };
  return Math.log(kurt(pows(noiseOut)) / kurt(pows(noiseIn)));
}
const SEC = quick ? 12 : 30;
const pw = (x) => x.reduce((s, v) => s + v * v, 0) / x.length;
const dB = (r) => 10 * Math.log10(r);
function sisdr(r, e) {
  let d = 0, rr = 0;
  for (let i = 0; i < r.length; i++) { d += r[i] * e[i]; rr += r[i] * r[i]; }
  const a = d / rr;
  let t = 0, n = 0;
  for (let i = 0; i < r.length; i++) { const s = a * r[i]; t += s * s; n += (e[i] - s) ** 2; }
  return dB(t / n);
}

const { x: clean } = speechLike(SEC, { silenceHead: 1.5 });
const base = steadyNoise(SEC, { hum: 0 });
const noises = {
  steady: base,
  varying: Float32Array.from(base, (v, i) => v * (1 + 0.7 * Math.sin((2 * Math.PI * i) / (14 * SR)))),
};
const algos = { v1: [AUDIO_ALGORITHM, spectralAttenuate], v2: [AUDIO_ALGORITHM_V2, spectralAttenuateV2] };
const profile = [Math.round(0.2 * SR), Math.round(1.3 * SR)];

console.log(`합성 ${SEC}초, ${SR}Hz. 지표 단위 dB. 형식: SI-SDR / NR / SDR_sp / logKR`);
for (const [nName, nz] of Object.entries(noises)) {
  for (const snr of quick ? [5] : [0, 5, 10]) {
    const g = Math.sqrt(pw(clean) / (pw(nz) * 10 ** (snr / 10)));
    const noise = Float32Array.from(nz, (v) => v * g);
    const mix = Float32Array.from(clean, (v, i) => v + noise[i]);
    console.log(`\n[${nName} 잡음, 입력 SNR ${snr}dB] 처리 전 SI-SDR ${sisdr(clean, mix).toFixed(2)}`);
    for (const mode of ['profile', 'auto']) {
      for (const strength of quick ? [60] : [30, 60, 90]) {
        const cells = [];
        for (const [aName, [, fn]] of Object.entries(algos)) {
          const t0 = performance.now();
          const r = fn(mix, SR, { strength, attackMs: 50, releaseMs: 300, speechProtect: 0.5, noiseRange: mode === 'profile' ? profile : null, shadow: [clean, noise] });
          const ms = performance.now() - t0;
          const [cs, ns] = r.shadow;
          const nr = dB(pw(noise) / pw(ns));
          const sd = dB(pw(clean) / pw(Float32Array.from(clean, (v, i) => v - cs[i])));
          cells.push(`${aName} ${sisdr(clean, r.y).toFixed(2).padStart(6)} / ${nr.toFixed(1).padStart(5)} / ${sd.toFixed(1).padStart(5)} / ${logKurtRatio(noise, ns, clean).toFixed(2)} (${(ms / SEC).toFixed(0)}ms/s)`);
        }
        console.log(`  ${mode.padEnd(7)} 강도 ${String(strength).padStart(3)}  ${cells.join('   ')}`);
      }
    }
  }
}
