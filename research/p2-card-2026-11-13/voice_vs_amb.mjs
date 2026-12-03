// 사용자 청취(11-17): CH1은 주변 소리도 들리지만 음성이 훨씬 크고 또렷 / 12번은 주변 소리는 비슷한데 음성이 작아 잡소리가 커 들림.
// 같은 판정(CH1 10ms 프레임: 유성음 = 말, 말 구간 밖 = 쉼)으로 각 파일의 음성(유성음 평균 파워)과 주변 소리(쉼 평균 파워) 차를 잰다.
// 시간 차는 CH2 원본 기준(audio_pair와 같은 방법). CH1 자신은 시간 차 0. 사용: node … [파일 이름 일부…]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { voicingTrack } from '../../engine/audio.mjs';
import { decodePcm } from '../../engine/pcm.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../../p2-test/20261113');
const SR = 48000;
const ch1 = (await decodePcm(path.join(OUT, '0001P4_ch1.wav'), {})).channels[0];
const x = (await decodePcm(path.join(OUT, '0001P4_ch2.wav'), {})).channels[0];
function lagOf(a, b) {
  const s0 = 60 * SR, n = 30 * SR;
  let best = -Infinity, lag = 0;
  for (let L = -4800; L <= 4800; L += 8) { let e = 0; for (let i = s0; i < s0 + n; i += 8) e += a[i] * b[i + L]; if (e > best) { best = e; lag = L; } }
  for (let L = lag - 8; L <= lag + 8; L++) { let e = 0; for (let i = s0; i < s0 + n; i += 2) e += a[i] * b[i + L]; if (e > best) { best = e; lag = L; } }
  return lag;
}
const lag = lagOf(ch1, x), tr = voicingTrack(ch1, SR), H = tr.hopS;
const db = (v) => Math.round(100 * Math.log10(v + 1e-30)) / 10;
function m(s, off) {
  // 평균 파워(몇 개의 큰 소리 — 카메라 옆 사람 목소리 등, CH2/CH1 +15dB — 에 끌려감)와 함께 프레임 dB 중앙값(늘 깔린 주변 소리·보통 음성)
  let ev = 0, nv = 0, ep = 0, np = 0; const vs = [], ps = [];
  for (let f = 0; f < tr.frames; f++) {
    const a = f * H + off; if (a < 0 || a + H > s.length) continue;
    let e = 0; for (let i = a; i < a + H; i++) e += s[i] * s[i];
    if (tr.voiced[f]) { ev += e; nv += H; vs.push(e / H); } else if (!tr.keep[f]) { ep += e; np += H; ps.push(e / H); }
  }
  const med = (v) => db(v.sort((p, q) => p - q)[v.length >> 1]);
  const v = db(ev / nv), p = db(ep / np), mv = med(vs), mp = med(ps);
  // 말끝 울림 꼬리: CH1 유성음이 100ms 넘게 이어지다 끝난 곳마다, 끝 앞 100ms 대비 끝 뒤 50~250ms 에너지(dB, 중앙값). 낮을수록 울림이 적다
  const tails = [];
  for (let f = 10; f + 25 < tr.frames; f++) {
    if (!(tr.voiced[f - 1] && !tr.voiced[f])) continue;
    let run = 0; for (let k = f - 1; k >= 0 && tr.voiced[k]; k--) run++;
    if (run < 10) continue;
    let ok = true; for (let k = f; k < f + 25; k++) if (tr.voiced[k]) ok = false;
    if (!ok) continue;
    const E = (a0, a1) => { let e = 0; for (let g = a0; g < a1; g++) { const o = g * H + off; for (let i = o; i < o + H; i++) e += (s[i] || 0) ** 2; } return e / (a1 - a0); };
    tails.push(10 * Math.log10(E(f + 5, f + 25) / (E(f - 10, f) + 1e-30) + 1e-30));
  }
  tails.sort((p, q) => p - q);
  // 말소리 대역 비: 유성음 프레임의 2~5kHz 대 200~500Hz 에너지(dB) — 또렷함 쪽
  const band = (lo, hi) => { const w1 = 2 * Math.PI * lo / SR, w2 = 2 * Math.PI * hi / SR; let e = 0; // 간단한 1차 고역·저역 두 번씩
    const a1 = Math.exp(-w1), a2 = Math.exp(-w2); let h1 = 0, h2 = 0, p1 = 0, p2 = 0, l1 = 0, l2 = 0;
    const out = new Float32Array(s.length);
    for (let i = 0; i < s.length; i++) { h1 = a1 * (h1 + s[i] - p1); p1 = s[i]; h2 = a1 * (h2 + h1 - p2); p2 = h1; l1 = (1 - a2) * h2 + a2 * l1; l2 = (1 - a2) * l1 + a2 * l2; out[i] = l2; }
    for (let f2 = 0; f2 < tr.frames; f2++) { if (!tr.voiced[f2]) continue; const o = f2 * H + off; if (o < 0 || o + H > s.length) continue; for (let i = o; i < o + H; i++) e += out[i] * out[i]; }
    return e; };
  const pres = Math.round(100 * Math.log10(band(2000, 5000) / band(200, 500))) / 10;
  return { voice_db: v, ambient_db: p, voice_minus_ambient_db: Math.round((v - p) * 10) / 10, voice_med_db: mv, ambient_med_db: mp, voice_minus_ambient_med_db: Math.round((mv - mp) * 10) / 10, tail_db: Math.round(10 * tails[tails.length >> 1]) / 10, tails: tails.length, presence_db: pres };
}
const want = process.argv.slice(2);
const files = ['0001P4_ch1.wav', '0001P4_ch2.wav', ...fs.readdirSync(OUT).filter((n) => /^0001P4_ch2_.+\.wav$/.test(n) && (!want.length || want.some((w) => n.includes(w)))).sort()];
const res = {};
for (const n of files) {
  const s = n === '0001P4_ch1.wav' ? ch1 : (await decodePcm(path.join(OUT, n), {})).channels[0];
  res[n] = m(s, n === '0001P4_ch1.wav' ? 0 : lag);
  console.log(n.padEnd(40), JSON.stringify(res[n]));
}
const rf = path.join(HERE, 'result-0001P4-voice-vs-amb.json');
fs.writeFileSync(rf, JSON.stringify({ ...(fs.existsSync(rf) ? JSON.parse(fs.readFileSync(rf, 'utf8')) : {}), ...res }, null, 2));
