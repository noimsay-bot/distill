// 라우드니스 측정 (ITU-R BS.1770-4 / EBU R128) — 측정만 한다(자동 정규화 없음).
// K-가중 필터 계수와 게이트 방식은 FilmCraft(audio-dsp/loudness.rs, MIT OR Apache-2.0)의 구현을 참고해 옮겼다.
//
//  - K-가중: 고역 셸프 + RLB 고역통과, 아날로그 원형에서 쌍선형 변환(어떤 샘플레이트도 가능, 48kHz에서 BS.1770 표와 같음)
//  - 순간(400ms)·단기(3s): 100ms마다 계산, 최대값 보고
//  - 통합: 400ms 블록(75% 겹침), −70 LUFS 절대 게이트 + −10 LU 상대 게이트
//  - LRA(EBU Tech 3342): 단기값, −70 절대·−20 상대 게이트, 95% − 10% 백분위
//  - 트루 피크: 4배 오버샘플링(윈도 sinc 보간)의 최대 절대값
//  채널 가중치: 1~4채널은 모두 1.0(서라운드 배치 정보가 없으므로). 5.1은 L R C LFE Ls Rs 순서로 LFE 제외·서라운드 1.41.

const energyToLufs = (e) => (e > 0 ? -0.691 + 10 * Math.log10(e) : -Infinity);

function kPrefilter(sr) {
  const f0 = 1681.974450955533, gainDb = 3.999843853973347, q = 0.7071752369554196;
  const k = Math.tan((Math.PI * f0) / sr);
  const vh = 10 ** (gainDb / 20), vb = vh ** 0.4996667741545416;
  const a0 = 1 + k / q + k * k;
  return { b0: (vh + (vb * k) / q + k * k) / a0, b1: (2 * (k * k - vh)) / a0, b2: (vh - (vb * k) / q + k * k) / a0, a1: (2 * (k * k - 1)) / a0, a2: (1 - k / q + k * k) / a0 };
}
function kRlb(sr) {
  const f0 = 38.13547087602444, q = 0.5003270373238773;
  const k = Math.tan((Math.PI * f0) / sr);
  const a0 = 1 + k / q + k * k;
  return { b0: 1, b1: -2, b2: 1, a1: (2 * (k * k - 1)) / a0, a2: (1 - k / q + k * k) / a0 };
}
function filter(x, c) {
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

export function channelWeights(n) {
  if (n === 6) return [1, 1, 1, 0, 1.41, 1.41];
  if (n === 5) return [1, 1, 1, 1.41, 1.41];
  return new Array(n).fill(1);
}

// 4배 오버샘플링 트루 피크 (윈도 sinc 48탭/위상, 위상마다 이득 1로 정규화)
function truePeak(x) {
  const L = 4, taps = 48, half = taps / 2;
  const h = [];
  for (let p = 0; p < L; p++) {
    const ph = [];
    for (let t = -half + 1; t <= half; t++) {
      const n = t - p / L;
      const sinc = n === 0 ? 1 : Math.sin(Math.PI * n) / (Math.PI * n);
      const w = 0.5 + 0.5 * Math.cos((Math.PI * n) / half); // Hann
      ph.push(sinc * w);
    }
    const sum = ph.reduce((x, y) => x + y, 0);
    h.push(ph.map((v) => v / sum));
  }
  let peak = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > peak) peak = a;
    for (let p = 1; p < L; p++) {
      let s = 0;
      for (let t = 0; t < taps; t++) {
        const j = i + t - half + 1;
        if (j >= 0 && j < x.length) s += h[p][t] * x[j];
      }
      const as = Math.abs(s);
      if (as > peak) peak = as;
    }
  }
  return peak;
}

// channels: Float32Array[] (채널별), sr: 샘플레이트
export function measureLoudness(channels, sr) {
  const n = channels[0]?.length || 0;
  const w = channelWeights(channels.length);
  const pre = kPrefilter(sr), rlb = kRlb(sr);
  const step = Math.round(sr * 0.1); // 100ms
  const nSub = Math.floor(n / step);
  // 채널 가중 K-가중 제곱합을 100ms 하위 블록별로
  const sub = new Float64Array(nSub);
  let samplePeak = 0, tp = 0;
  channels.forEach((x, c) => {
    for (let i = 0; i < n; i++) if (Math.abs(x[i]) > samplePeak) samplePeak = Math.abs(x[i]);
    tp = Math.max(tp, truePeak(x));
    if (!w[c]) return;
    const y = filter(filter(x, pre), rlb);
    for (let b = 0; b < nSub; b++) {
      let s = 0;
      for (let i = b * step; i < (b + 1) * step; i++) s += y[i] * y[i];
      sub[b] += w[c] * s;
    }
  });
  const windowEnergy = (len) => {
    const out = [];
    for (let b = len - 1; b < nSub; b++) {
      let s = 0;
      for (let k = b - len + 1; k <= b; k++) s += sub[k];
      out.push(s / (len * step));
    }
    return out;
  };
  const m = windowEnergy(4), st = windowEnergy(30);
  // 통합: 400ms 블록(100ms 간격 = 75% 겹침) 이중 게이트
  const abs = m.filter((e) => energyToLufs(e) > -70);
  let integrated = -Infinity, relGate = null;
  if (abs.length) {
    relGate = energyToLufs(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
    const rel = abs.filter((e) => energyToLufs(e) > relGate);
    if (rel.length) integrated = energyToLufs(rel.reduce((a, b) => a + b, 0) / rel.length);
  }
  // LRA
  let lra = 0;
  const stAbs = st.filter((e) => energyToLufs(e) > -70);
  if (stAbs.length) {
    const g = energyToLufs(stAbs.reduce((a, b) => a + b, 0) / stAbs.length) - 20;
    const v = stAbs.map(energyToLufs).filter((l) => l > g).sort((a, b) => a - b);
    if (v.length) lra = v[Math.min(v.length - 1, Math.round(0.95 * (v.length - 1)))] - v[Math.round(0.1 * (v.length - 1))];
  }
  const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
  return {
    standard: 'ITU-R BS.1770-4 / EBU R128',
    duration_sec: n / sr,
    integrated_lufs: r1(integrated),
    momentary_max_lufs: r1(Math.max(-Infinity, ...m.map(energyToLufs))),
    short_term_max_lufs: r1(Math.max(-Infinity, ...st.map(energyToLufs))),
    lra_lu: r1(lra),
    sample_peak_dbfs: r1(samplePeak > 0 ? 20 * Math.log10(samplePeak) : -Infinity),
    true_peak_dbtp: r1(tp > 0 ? 20 * Math.log10(tp) : -Infinity),
    relative_gate_lufs: r1(relGate ?? -Infinity),
    // 화면 그래프용: 단기 라우드니스(100ms 간격)
    short_term_curve: st.map((e) => r1(energyToLufs(e))),
  };
}
