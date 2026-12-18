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

export function channelWeights(n) {
  if (n === 6) return [1, 1, 1, 0, 1.41, 1.41];
  if (n === 5) return [1, 1, 1, 1.41, 1.41];
  return new Array(n).fill(1);
}

// 4배 오버샘플링 트루 피크 (윈도 sinc 48탭/위상, 위상마다 이득 1로 정규화)
const TP_L = 4, TP_TAPS = 48, TP_HALF = TP_TAPS / 2;
const TP_H = Array.from({ length: TP_L }, (_, p) => {
  const ph = [];
  for (let t = -TP_HALF + 1; t <= TP_HALF; t++) {
    const n = t - p / TP_L;
    const sinc = n === 0 ? 1 : Math.sin(Math.PI * n) / (Math.PI * n);
    const w = 0.5 + 0.5 * Math.cos((Math.PI * n) / TP_HALF); // Hann
    ph.push(sinc * w);
  }
  const sum = ph.reduce((x, y) => x + y, 0);
  return Float64Array.from(ph, (v) => v / sum);
});
const TP_GAIN = Math.max(1, ...TP_H.map((h) => h.reduce((s, v) => s + Math.abs(v), 0))) * 1.0001; // 보간이 키울 수 있는 최대 배수(반올림 여유)
// 샘플마다 [i, i+1) 사이 봉우리(샘플 값과 보간한 세 점 중 가장 큰 절댓값) — 봉우리 제한(audio.mjs limitPeaks)과 같은 검출
export function interSamplePeaks(x, from = 0, to = x.length) {
  const out = new Float32Array(to - from), [, h1, h2, h3] = TP_H;
  for (let i = from; i < to; i++) {
    let peak = Math.abs(x[i]);
    const o = i - TP_HALF + 1;
    if (o >= 0 && o + TP_TAPS <= x.length) { // 가장자리가 아니면 세 점을 한 번에(같은 순서의 같은 덧셈)
      let s1 = 0, s2 = 0, s3 = 0;
      for (let t = 0; t < TP_TAPS; t++) { const v = x[o + t]; s1 += h1[t] * v; s2 += h2[t] * v; s3 += h3[t] * v; }
      s1 = Math.abs(s1); s2 = Math.abs(s2); s3 = Math.abs(s3);
      if (s1 > peak) peak = s1;
      if (s2 > peak) peak = s2;
      if (s3 > peak) peak = s3;
      out[i - from] = peak;
      continue;
    }
    for (let p = 1; p < TP_L; p++) {
      let s = 0;
      for (let t = 0; t < TP_TAPS; t++) {
        const j = i + t - TP_HALF + 1;
        if (j >= 0 && j < x.length) s += TP_H[p][t] * x[j];
      }
      const as = Math.abs(s);
      if (as > peak) peak = as;
    }
    out[i - from] = peak;
  }
  return out;
}
function truePeak(x) {
  // 최댓값만 필요하므로, 보간해도 지금까지의 최댓값을 넘을 수 없는 덩이는 건너뛴다(|보간값| ≤ 주변 최대 × 계수 절댓값 합). 결과는 전부 계산한 것과 같다
  const B = 64;
  let peak = 0;
  for (let a = 0; a < x.length; a += B) {
    const b = Math.min(x.length, a + B), lo = Math.max(0, a - TP_HALF), hi = Math.min(x.length, b + TP_HALF);
    let m = 0;
    for (let i = lo; i < hi; i++) { const v = Math.abs(x[i]); if (v > m) m = v; }
    if (m * TP_GAIN <= peak) continue;
    const ps = interSamplePeaks(x, a, b);
    for (let i = 0; i < ps.length; i++) if (ps[i] > peak) peak = ps[i];
  }
  return peak;
}

// channels: Float32Array[] (채널별), sr: 샘플레이트
export function measureLoudness(channels, sr) {
  const m = loudnessMeter(channels.length, sr);
  channels.forEach((x, c) => m.add(c, x));
  return m.result();
}

// 원음과 결과를 함께: 처리하지 않은 채널(같은 표본 배열)은 한 번만 잰다(D-132). 값은 measureLoudness 두 번과 같다
// truePeak = false: 통합 라우드니스만 필요할 때 시간이 가장 많이 드는 트루 피크를 재지 않는다(true_peak_dbtp = null, D-133)
export function measureLoudnessPair(a, b, sr, { truePeak = true, onChannel } = {}) {
  const ma = loudnessMeter(a.length, sr, { truePeak }), mb = loudnessMeter(b.length, sr, { truePeak });
  const same = (x, y) => x && y && x.buffer === y.buffer && x.byteOffset === y.byteOffset && x.length === y.length;
  // 단독 청취는 모노 기준이다. 전체 측정에서 제외된 채널만 표본을 다시 읽는다.
  const weights = onChannel && channelWeights(a.length);
  const solo = (x, own, c) => {
    const m = loudnessMeter(1, sr, { truePeak: false });
    m.add(0, x, weights[c] ? own : null);
    return m.result().integrated_lufs;
  };
  a.forEach((x, c) => {
    const own = ma.add(c, x);
    if (!b[c]) return;
    const other = mb.add(c, b[c], same(x, b[c]) ? own : null);
    if (onChannel) {
      const before = solo(x, own, c);
      onChannel(c, before, own === other ? before : solo(b[c], other, c));
    }
  });
  return [ma.result(), mb.result()];
}

// 채널을 하나씩 넣는 측정기(긴 파일 렌더는 채널을 하나씩 처리한다, D-049). add(c, x)는 채널 번호 순서대로. measureLoudness와 같은 계산
export function loudnessMeter(nChannels, sr, { truePeak: withTp = true } = {}) {
  const w = channelWeights(nChannels);
  const pre = kPrefilter(sr), rlb = kRlb(sr);
  const step = Math.round(sr * 0.1); // 100ms
  let n = 0, nSub = 0, sub = new Float64Array(0), started = false;
  const { b0: pb0, b1: pb1, b2: pb2, a1: pa1, a2: pa2 } = pre, { b0: rb0, b1: rb1, b2: rb2, a1: ra1, a2: ra2 } = rlb;
  let samplePeak = 0, tp = 0;
  // 채널 가중 K-가중 제곱합을 100ms 하위 블록별로. 돌려준 값(이 채널이 더한 양)을 다른 측정기의 reuse로 주면 같은 표본을 두 번 재지 않는다
  const add = (c, x, reuse = null) => {
    if (!started) { started = true; n = x.length; nSub = Math.floor(n / step); sub = new Float64Array(nSub); }
    const own = reuse || { peak: 0, tp: 0, sub: new Float64Array(nSub) };
    if (!reuse) measure(x, own, !!w[c]);
    samplePeak = Math.max(samplePeak, own.peak);
    tp = Math.max(tp, own.tp);
    if (w[c]) for (let b = 0; b < nSub; b++) sub[b] += w[c] * own.sub[b];
    return own;
  };
  const measure = (x, own, weighted) => {
    let peak = 0;
    for (let i = 0; i < n; i++) { const v = Math.abs(x[i]); if (v > peak) peak = v; }
    own.peak = peak;
    if (!peak) return; // 소리가 없는 채널(카드의 빈 채널): 모든 값이 0
    if (withTp) own.tp = truePeak(x);
    if (!weighted) return;
    // K-가중 = 앞단 필터 → RLB 필터. 인과 바이쿼드 두 단을 샘플 하나씩 이어서 계산한다(배열 전체를 두 번 만든 예전과 같은 값 —
    // 긴 파일에서 Float64 전체 길이 배열 두 개를 만들지 않는다, D-049)
    let px1 = 0, px2 = 0, py1 = 0, py2 = 0, rx1 = 0, rx2 = 0, ry1 = 0, ry2 = 0;
    for (let b = 0; b < nSub; b++) {
      let s = 0;
      for (let i = b * step; i < (b + 1) * step; i++) {
        const xi = x[i];
        const u = pb0 * xi + pb1 * px1 + pb2 * px2 - pa1 * py1 - pa2 * py2;
        px2 = px1; px1 = xi; py2 = py1; py1 = u;
        const y = rb0 * u + rb1 * rx1 + rb2 * rx2 - ra1 * ry1 - ra2 * ry2;
        rx2 = rx1; rx1 = u; ry2 = ry1; ry1 = y;
        s += y * y;
      }
      own.sub[b] = s;
    }
  };
  return { add, result: () => loudnessResult(n, nSub, sub, step, sr, samplePeak, withTp ? tp : 0) };
}

function loudnessResult(n, nSub, sub, step, sr, samplePeak, tp) {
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
