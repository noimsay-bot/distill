// 0001P4 채널 비교(읽기만): 채널별 음량·말소리 구간, CH1(슈어)↔CH2(카메라 마이크) 시간 차(상호상관)
import { decodePcm } from '../../engine/pcm.mjs';
import { measureLoudness } from '../../engine/loudness.mjs';
const base = process.argv[2] || 'p2-test/20261113/0001P4';
const ch = [];
for (let c = 1; c <= 4; c++) ch.push((await decodePcm(`${base}_ch${c}.wav`, {})).channels[0]);
const sr = 48000, db = (x) => (20 * Math.log10(Math.max(x, 1e-9))).toFixed(1);
for (let c = 0; c < 4; c++) {
  const x = ch[c]; let pk = 0, s = 0;
  for (const v of x) { pk = Math.max(pk, Math.abs(v)); s += v * v; }
  // 0.1초 창 RMS 분포(아래 10% = 바닥 잡음, 위 10% = 말소리)
  const w = 4800, r = [];
  for (let i = 0; i + w <= x.length; i += w) { let e = 0; for (let k = i; k < i + w; k++) e += x[k] * x[k]; r.push(Math.sqrt(e / w)); }
  r.sort((a, b) => a - b);
  const L = measureLoudness([x], sr);
  console.log(`CH${c + 1} 피크 ${db(pk)} dBFS · RMS ${db(Math.sqrt(s / x.length))} · 바닥(10%) ${db(r[Math.floor(r.length * 0.1)])} · 말(90%) ${db(r[Math.floor(r.length * 0.9)])} · LUFS ${L.integrated_lufs ?? JSON.stringify(L).slice(0, 80)}`);
}
// 시간 차: 60~70초 구간 엔벨로프 상관(±100ms)
const a = ch[0], b = ch[1], s0 = 60 * sr, n = 10 * sr;
let best = -Infinity, lag = 0;
for (let L = -4800; L <= 4800; L += 8) { let e = 0; for (let i = s0; i < s0 + n; i += 4) e += a[i] * b[i + L]; if (e > best) { best = e; lag = L; } }
for (let L = lag - 8; L <= lag + 8; L++) { let e = 0; for (let i = s0; i < s0 + n; i++) e += a[i] * b[i + L]; if (e > best) { best = e; lag = L; } }
console.log(`CH2는 CH1보다 ${lag}표본(${(lag / sr * 1000).toFixed(2)}ms) ${lag >= 0 ? '늦음' : '이름'}`);
