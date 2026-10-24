// 실제 녹음의 자음 후보 구간 평가(D-082) — 정답(깨끗한 말)이 없는 실제 녹음에서 원본 기준으로 구간을 나눠 처리 결과의 변화를 잰다.
//   node tools/real-consonant.mjs 원본음성 --series 이름=파일 ... [--out 폴더]
// 후보 구간(원본 기준, 46ms 창·12ms 간격):
//   말(유성): 0.1~1kHz 에너지 > 그 대역 잡음 바닥(10% 분위) + 10dB
//   자음 후보: 3~8kHz 에너지 > 그 대역 바닥 + 10dB이고, 같은 창의 0.1~1kHz는 바닥 + 10dB 이하(유성 아님)이며, 앞뒤 150ms 안에 말(유성) 창이 있음
//     (예전 기준 '고역 > 저역'은 이 녹음에서 0개였다 — 휴대폰으로 모니터 스피커를 찍어 고역이 약하다. 0개를 보존 성공으로 세지 않는다)
//   쉼: 전 대역 < 바닥 + 3dB
// 결과는 대리 지표다: 후보의 3~8kHz 변화가 쉼(잡음)의 변화와 비슷하면 자음이 잡음처럼 지워졌다는 신호, 말(유성)의 변화와 비슷하면 상대적으로 남았다는 신호.
// 사람이 듣고 확인하지 않으면 '미검증'. 청취용으로 후보 상위 구간을 원본·결과(같은 음량) 짧은 파일로 남긴다.
import fs from 'node:fs';
import path from 'node:path';
import { measureLoudness } from '../engine/loudness.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { writeWavF32 } from '../engine/preview.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const input = path.resolve(argv[0]);
const series = argv.flatMap((a, i) => (argv[i - 1] === '--series' ? [a.split('=')] : []));
const out = path.resolve(opt('--out', input.replace(/\.[^.]+$/, '_consonants')));
fs.mkdirSync(out, { recursive: true });

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) { const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a); for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < len / 2; k++) { const h = i + k + len / 2, vr = re[h] * cr - im[h] * ci, vi = re[h] * ci + im[h] * cr; re[h] = re[i + k] - vr; im[h] = im[i + k] - vi; re[i + k] += vr; im[i + k] += vi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } } }
}
function bands(x, sr, N = 2048, hop = 576) {
  const win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)), rows = [];
  const b = (p, lo, hi) => { let t = 0; for (let k = Math.round((lo * N) / sr); k < Math.min(N / 2, Math.round((hi * N) / sr)); k++) t += p[k]; return t; };
  for (let s = 0; s + N <= x.length; s += hop) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = x[s + i] * win[i];
    fft(re, im);
    const p = new Float64Array(N / 2); for (let k = 0; k < N / 2; k++) p[k] = re[k] * re[k] + im[k] * im[k];
    rows.push({ t: s / sr, lo: b(p, 100, 1000), hi: b(p, 3000, 8000), all: b(p, 60, sr / 2) });
  }
  return rows;
}
const db = (v) => 10 * Math.log10(v + 1e-20);
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(p * (s.length - 1))]; };
const src = await decodePcm(input), sr = src.sampleRate;
const report = { input, sample_rate: sr, channels: [], note: '정답 없는 실제 녹음 — 원본 기준 구간 분류의 대리 지표. 청취 확인 전에는 미검증', listened: false };
const ys = Object.fromEntries(await Promise.all(series.map(async ([k, f]) => [k, (await decodePcm(path.resolve(f))).channels])));
for (let c = 0; c < src.channels.length; c++) {
  const x = src.channels[c], bx = bands(x, sr);
  const fl = { lo: q(bx.map((r) => db(r.lo)), 0.1), hi: q(bx.map((r) => db(r.hi)), 0.1), all: q(bx.map((r) => db(r.all)), 0.1) };
  const voiced = bx.map((r) => db(r.lo) > fl.lo + 10), pause = bx.map((r) => db(r.all) < fl.all + 3);
  const near = (i) => { for (let j = Math.max(0, i - 13); j <= Math.min(bx.length - 1, i + 13); j++) if (voiced[j]) return true; return false; };
  const cons = bx.map((r, i) => db(r.hi) > fl.hi + 10 && !voiced[i] && near(i));
  const idx = (m) => m.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
  const runs = []; for (const i of idx(cons)) { const l = runs.at(-1); if (l && l[1] === i - 1) l[1] = i; else runs.push([i, i]); }
  const ch = { channel: c + 1, floors_db: fl, frames: { voiced: idx(voiced).length, consonant_candidates: idx(cons).length, pause: idx(pause).length }, candidate_segments: runs.slice(0, 40).map(([a, b]) => [Math.round(bx[a].t * 1000) / 1000, Math.round((bx[b].t + 2048 / sr) * 1000) / 1000]), series: {} };
  for (const [k, chs] of Object.entries(ys)) {
    const by = bands(chs[c], sr), sum = (rows, ids, key) => ids.reduce((t, i) => t + rows[i][key], 0);
    const ch2 = (ids) => ids.length ? { hf_db: Math.round(10 * (db(sum(by, ids, 'hi')) - db(sum(bx, ids, 'hi')))) / 10, full_db: Math.round(10 * (db(sum(by, ids, 'all')) - db(sum(bx, ids, 'all')))) / 10 } : null;
    ch.series[k] = { consonant_candidates: ch2(idx(cons)), voiced: ch2(idx(voiced)), pause: ch2(idx(pause)) };
  }
  if (!idx(cons).length) ch.verdict = '자음 후보 0구간 — 판정 불가(미검증)';
  report.channels.push(ch);
}
// 청취용: 첫 채널 후보 구간 상위 6개(길이 순) — 원본과 각 결과를 같은 음량(전체 라우드니스를 원본에 맞춤)으로, 앞뒤 0.3초 붙여
const c0 = report.channels[0], top = [...c0.candidate_segments].sort((a, b) => b[1] - b[0] - (a[1] - a[0])).slice(0, 6);
const lo = measureLoudness(src.channels, sr).integrated_lufs;
const clip = (chs, [a, b], g) => chs.map((x) => Float32Array.from(x.subarray(Math.max(0, Math.round((a - 0.3) * sr)), Math.min(x.length, Math.round((b + 0.3) * sr))), (v) => v * g));
report.listen = [];
top.forEach((seg, i) => {
  const f0 = path.join(out, `cand${i + 1}_${seg[0].toFixed(2)}s_orig.wav`);
  writeWavF32(f0, clip(src.channels, seg, 1), sr);
  const files = { orig: f0 };
  for (const [k, chs] of Object.entries(ys)) { const g = 10 ** ((lo - measureLoudness(chs, sr).integrated_lufs) / 20), f = path.join(out, `cand${i + 1}_${seg[0].toFixed(2)}s_${k}_matched.wav`); writeWavF32(f, clip(chs, seg, g), sr); files[k] = f; }
  report.listen.push({ segment_sec: seg, files });
});
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
for (const ch of report.channels) console.log(JSON.stringify({ channel: ch.channel, frames: ch.frames, segments: ch.candidate_segments.length, series: ch.series, verdict: ch.verdict ?? null }));
console.log(`보고서: ${path.join(out, 'report.json')}`);
