// 자음 보존 원인 분리 진단(D-082) — 정답을 아는 합성 음성으로 A~E를 따로 잰다. 실제 화질·음질 판정이 아니다.
//   node tools/consonant-diag.mjs [--out 폴더] [--material v2|v3]
// A 자료: speechLikeV2(대역 잡음 자음) / speechLikeV3(성도 공명을 거친 기식·마찰, 모음과 겹치는 전이 — engine/fixtures.mjs)
// B 측정: 구간 표시·지연(엔진 원출력과 깨끗한 말의 상호상관)·투영 이득과 크기(에너지) 비교
// C 엔진: 잡음 없는 깨끗한 말을 넣었을 때 엔진 원출력 d가 자음 에너지를 얼마나 남기나
// D 적용: 마스크(강도 80·100)·직접 방식
// E 후처리: 분리 뒤 하이패스·감쇠(잡음 샘플)·레벨 단계를 하나씩 더함
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { applySeparation, processAudio } from '../engine/audio.mjs';
import { SR, speechLikeV2, speechLikeV3, steadyNoise } from '../engine/fixtures.mjs';
import { dfnSeparate } from '../engine/separation.mjs';
import os from 'node:os';
import { requireTool, run } from '../engine/tools.mjs';

// 구간 종류별 말 성분 측정. y: 결과, s: 깨끗한 말, x: 입력
//  proj: 투영 이득 <y,s>/<s,s>(dB) — 위상·시간이 맞아야 큼
//  proj_lag: ±2ms 안에서 가장 큰 투영(시간 어긋남 진단)
//  energy: 구간 에너지 비 |y|²/|s|²(dB) — 잡음 없는 입력에서만 말 손상으로 해석
export function classMetrics(y, s, marks, sr, { x = null } = {}) {
  const out = {};
  const seg = (a, b) => [Math.max(0, Math.round(a * sr)), Math.min(y.length, Math.round(b * sr))];
  for (const [k, ranges] of Object.entries(marks)) {
    if (!ranges?.length) continue;
    let ys = 0, ss = 0, yy = 0, xx = 0, best = -Infinity, bestLag = 0;
    for (const [a, b] of ranges) { const [i0, i1] = seg(a, b); for (let i = i0; i < i1; i++) { ys += y[i] * s[i]; ss += s[i] * s[i]; yy += y[i] * y[i]; if (x) xx += x[i] * x[i]; } }
    for (let lag = -96; lag <= 96; lag += 4) {
      let t = 0;
      for (const [a, b] of ranges) { const [i0, i1] = seg(a, b); for (let i = Math.max(i0, 96); i < Math.min(i1, y.length - 96); i++) t += y[i + lag] * s[i]; }
      if (t > best) { best = t; bestLag = lag; }
    }
    const db = (v) => Math.round(100 * Math.log10(Math.max(1e-12, v))) / 10;
    out[k] = { n: ranges.length, proj_db: db((ys / ss) ** 2), proj_lag_db: db((best / ss) ** 2), best_lag: bestLag, energy_db: db(yy / ss), ...(x && { input_energy_db: db(xx / ss) }) };
  }
  for (const k of Object.keys(out)) if (k !== 'voiced' && out.voiced) out[k].proj_vs_voiced_db = Math.round((out[k].proj_db - out.voiced.proj_db) * 10) / 10;
  return out;
}
export function pauseLevel(y, x, pauses, sr) {
  let py = 0, px = 0;
  for (const [a, b] of pauses) for (let i = Math.round(a * sr); i < Math.round(b * sr); i++) { py += y[i] ** 2; px += x[i] ** 2; }
  return Math.round(100 * Math.log10(px / py)) / 10;
}
export function speechMaterial(kind, seconds) {
  const sp = kind === 'v3' ? speechLikeV3(seconds, { seed: 9, start: 0.3 }) : speechLikeV2(seconds, { seed: 9, start: 0.3 });
  const quiet = sp.marks.words[1];
  for (let i = Math.round(quiet[0] * SR); i < Math.round(quiet[1] * SR); i++) sp.x[i] *= 0.25;
  const w = sp.marks.words, pauses = [];
  for (let i = 0; i + 1 < w.length; i++) if (w[i + 1][0] - w[i][1] > 0.12) pauses.push([w[i][1] + 0.04, w[i + 1][0] - 0.04]);
  return { s: sp.x, marks: { voiced: sp.marks.voiced, tails: sp.marks.tails, fricatives: sp.marks.fricatives, bursts: sp.marks.bursts, ...(sp.marks.aspirations && { aspirations: sp.marks.aspirations }), quiet: [quiet] }, pauses };
}

// sr ≠ 48000: 같은 자료를 ffmpeg로 리샘플해 엔진 경로(48kHz로 바꿔 돌리고 되돌림)를 거친다 — 구간 시각은 초 단위라 그대로
export async function resampleTo(x, sr) {
  if (sr === SR) return x;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-cd-')), a = path.join(tmp, 'a.f32'), b = path.join(tmp, 'b.f32');
  try {
    fs.writeFileSync(a, Buffer.from(Float32Array.from(x).buffer));
    const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', a, '-af', `aresample=${sr}`, '-f', 'f32le', b]);
    if (r.code) throw new Error(r.stderr);
    const buf = fs.readFileSync(b);
    return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4).slice();
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
export async function diagnose({ material = 'v2', seconds = 8, sr = SR } = {}) {
  const m = speechMaterial(material, seconds), marks = m.marks, pauses = m.pauses;
  const nz0 = steadyNoise(seconds, { level: 0.02, hum: 0.004 });
  const s = await resampleTo(m.s, sr), x = await resampleTo(Float32Array.from(m.s, (v, i) => v + nz0[i]), sr);
  const ds = await dfnSeparate(s, sr), dx = await dfnSeparate(x, sr);
  const r = { material, seconds, sample_rate: sr, counts: Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, v.length])) };
  // C: 깨끗한 입력에 엔진 원출력 — 잡음이 없으니 에너지 비가 곧 말 손상
  r.C_engine_clean = classMetrics(ds.d, s, marks, sr);
  r.C_engine_noisy = classMetrics(dx.d, s, marks, sr, { x });
  // D: 적용 방식
  for (const [k, opt] of [['mask80', { mode: 'mask', strength: 80 }], ['mask100', { mode: 'mask', strength: 100 }], ['direct80', { mode: 'direct', strength: 80 }]]) {
    const y = applySeparation(x, dx.d, sr, opt).y, yc = applySeparation(s, ds.d, sr, opt).y;
    r[`D_${k}`] = { noisy: classMetrics(y, s, marks, sr), clean_input: classMetrics(yc, s, marks, sr), pause_reduction_db: pauseLevel(y, x, pauses, sr) };
  }
  // E: 분리 뒤 후처리 단계를 하나씩
  const np = pauses.find(([a, b]) => b - a >= 0.25);
  const base = { algorithm: 'nrs-spectral-attenuation-2', wet: 100, strength: 0, separation: { engine: 'dfn3', mode: 'mask', strength: 80 } };
  const stages = [
    ['sep', {}], ['sep+hp80', { highpass_hz: 80 }], ['sep+att30', { strength: 30, noise_profile: np && { start_sec: np[0], end_sec: np[1] } }],
    ['sep+level30', { level: 30 }], ['sep+hp+att30+level30', { highpass_hz: 80, strength: 30, level: 30, noise_profile: np && { start_sec: np[0], end_sec: np[1] } }],
    ['att30_only(no sep)', { separation: undefined, strength: 30, noise_profile: np && { start_sec: np[0], end_sec: np[1] } }],
  ];
  for (const [k, p] of stages) {
    const params = { ...base, ...p };
    if (!p.separation && 'separation' in p) delete params.separation;
    const y = processAudio([x], sr, params, { separations: [dx] }).channels[0];
    const yc = processAudio([s], sr, params, { separations: [ds] }).channels[0];
    r[`E_${k}`] = { noisy: classMetrics(y, s, marks, sr), clean_input: classMetrics(yc, s, marks, sr), pause_reduction_db: pauseLevel(y, x, pauses, sr) };
  }
  return r;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const out = path.resolve(opt('--out', 'test-media/consonant-diag'));
  fs.mkdirSync(out, { recursive: true });
  const rep = {};
  for (const m of (opt('--material', 'v2,v3')).split(',')) for (const sr of opt('--sr', '48000,44100').split(',').map(Number)) rep[`${m}@${sr}`] = await diagnose({ material: m, sr });
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(rep, null, 2));
  const brief = (c) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, `${v.proj_db}/${v.proj_lag_db}(lag ${v.best_lag})/E${v.energy_db}`]));
  for (const [m, r] of Object.entries(rep)) for (const [k, v] of Object.entries(r)) if (typeof v === 'object' && !Array.isArray(v)) console.log(m, k, JSON.stringify(v.noisy ? { noisy: brief(v.noisy), clean: brief(v.clean_input), pause: v.pause_reduction_db } : v.voiced ? brief(v) : v));
}
