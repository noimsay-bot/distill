// D-122: 0001P4 CH2 결과에서 자음 보존·쉼 잡음을 잰다. 정답 파형은 없으니 같은 화자를 동시에 받은 CH1(슈어 근접 마이크)로 구간만 판정한다.
//   CH1 10ms 프레임: 말 구간(voicingTrack keep)·유성음(voiced)·마찰음 후보(말 구간·무성·4kHz 위 에너지가 CH1 고역 바닥 + 12dB 넘음)·쉼(말 구간 밖)
//   CH2 결과 y와 CH2 원본 x를 같은 프레임(시간 차 맞춤)에서 비교: 유성음 변화, 마찰음 고역 변화, 쉼 변화(dB).
//   출력 이득이 달라도 비교되게 유성음 변화를 뺀 값으로 본다 — 자음−모음(0에 가까울수록 자음이 모음만큼 남음), 쉼−말(낮을수록 깨끗).
// 사용: node research/p2-card-2026-11-13/speech_split.mjs  (audio_pair.mjs가 만든 0001P4_ch2_*.wav를 읽기만)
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
// 4kHz 하이패스(RBJ 2차 두 번)
function highpass(sig, f0 = 4000) {
  const w = (2 * Math.PI * f0) / SR, c = Math.cos(w), al = Math.sin(w) / (2 * Math.SQRT1_2), a0 = 1 + al;
  const b0 = (1 + c) / 2 / a0, b1 = -(1 + c) / a0, b2 = b0, a1 = (-2 * c) / a0, a2 = (1 - al) / a0;
  let y = Float32Array.from(sig);
  for (let pass = 0; pass < 2; pass++) {
    const o = new Float32Array(y.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < y.length; i++) { const v = b0 * y[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = y[i]; y2 = y1; y1 = v; o[i] = v; }
    y = o;
  }
  return y;
}
const lag = lagOf(ch1, x);
const tr = voicingTrack(ch1, SR), H = tr.hopS;
const hb1 = highpass(ch1);
const fe = (s, f, off = 0) => { let e = 0; for (let i = f * H + off, k = i + H; i < k; i++) e += s[i] * s[i] || 0; return e; };
const hbDb = Array.from({ length: tr.frames }, (_, f) => 10 * Math.log10(fe(hb1, f) / H + 1e-20));
const hbFloor = [...hbDb].sort((p, q) => p - q)[Math.floor(0.2 * tr.frames)];
const valid = (f) => f * H + lag >= 0 && (f + 1) * H + lag <= x.length;
const cls = { voiced: [], fric: [], pause: [] };
for (let f = 0; f < tr.frames; f++) {
  if (!valid(f)) continue;
  if (!tr.keep[f]) cls.pause.push(f);
  else if (tr.voiced[f]) cls.voiced.push(f);
  else if (hbDb[f] > hbFloor + 12) cls.fric.push(f);
}
const hbx = highpass(x);
const sum = (s, fs) => fs.reduce((a, f) => a + fe(s, f, lag), 0);
const base = { voiced: sum(x, cls.voiced), fric: sum(hbx, cls.fric), pause: sum(x, cls.pause) };
const r1 = (v) => Math.round(v * 10) / 10;
const res = { lag_samples: lag, frames: { voiced: cls.voiced.length, fricative: cls.fric.length, pause: cls.pause.length }, variants: {} };
const files = fs.readdirSync(OUT).filter((n) => /^0001P4_ch2_.+\.wav$/.test(n)).sort();
for (const n of files) {
  const y = (await decodePcm(path.join(OUT, n), {})).channels[0];
  const hby = highpass(y);
  const v = 10 * Math.log10(sum(y, cls.voiced) / base.voiced), fr = 10 * Math.log10(sum(hby, cls.fric) / base.fric), p = 10 * Math.log10(sum(y, cls.pause) / base.pause);
  res.variants[n.replace(/^0001P4_ch2_|\.wav$/g, '')] = { voiced_db: r1(v), fric_hf_db: r1(fr), pause_db: r1(p), consonant_minus_vowel_db: r1(fr - v), pause_minus_speech_db: r1(p - v) };
}
fs.writeFileSync(path.join(HERE, 'result-0001P4-speech-split.json'), JSON.stringify(res, null, 2));
console.log(JSON.stringify(res.frames), 'lag', lag);
for (const [k, v] of Object.entries(res.variants)) console.log(k.padEnd(28), `자음−모음 ${String(v.consonant_minus_vowel_db).padStart(6)} · 쉼−말 ${String(v.pause_minus_speech_db).padStart(6)} · (유성 ${v.voiced_db}, 마찰 고역 ${v.fric_hf_db}, 쉼 ${v.pause_db})`);
