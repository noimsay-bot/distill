// 흔들림 v1/v2 비교(D-077): 같은 원본·같은 최대 크롭으로 렌더하고, 보정에 쓴 분석기(블록 정합)와 다른 방법으로 평가한다.
//   node tools/stab-eval.mjs INPUT.mkv [--out 폴더] [--crop 12] [--smoothing 3] [--vertical 100] [--absent]
//   --absent: 사용자가 "사람 없음"을 확인한 클립(헤드룸 검사 안 함)
// 평가(독립):
//   - 위상 상관(2D FFT, 화면 가운데 256×128, 회색 축소)으로 출력 프레임 사이 전역 이동을 다시 잰다 → 경로의 빠른 떨림(±0.25초 평균을 뺀 것)·
//     느린 출렁임(±1초 평균 − ±0.25초 평균) RMS(원본 px). 보정에 쓴 블록 정합과 다른 방법이다.
//   - 헤드룸: 출력 영상에서 얼굴을 다시 찾아(Windows 검출기) 같은 프레임 원본의 머리 위 여백과 비교(얼굴 위 − 0.6×얼굴 높이, 프레임 높이 비율).
//     검출 흔들림이 있어 1% 넘게 줄어든 표본만 '줄어듦'으로 센다(사람이 확인할 후보).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { detectHeads, faceDetectorAvailable } from '../engine/face.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { analyzeShake } from '../engine/stabilize.mjs';
import { requireTool } from '../engine/tools.mjs';
import { frameInterlace } from '../engine/video_render.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const input = path.resolve(argv[0]);
const out = path.resolve(opt('--out', input.replace(/\.[^.]+$/, '_stab')));
fs.mkdirSync(out, { recursive: true });
const P = { mode: 'smooth', smoothing: Number(opt('--smoothing', 3)), max_crop: Number(opt('--crop', 12)), vertical: Number(opt('--vertical', 100)) };
const absent = argv.includes('--absent');
const before = await sha256File(input);
const info = await inspect(input), v = info.video[0], il = await frameInterlace(input);
const t0 = performance.now();
const a = await analyzeShake(input, v, { interlaced: il.interlaced, tff: il.top_field_first });
const analyzeMs = Math.round(performance.now() - t0);
a.source_sha256 = before;
if (faceDetectorAvailable()) a.heads = await detectHeads(input, v, { totalFrames: a.motion.length });
const runs = { v1: { ...P }, v2: { ...P, algorithm: 'nrs-stabilize-2', headroom_protect: true, auto_intent: true, heads_absent: absent } };
const outputs = {};
for (const [k, prm] of Object.entries(runs)) {
  const p = createProject('stab-eval');
  await addSource(p, input);
  const st = p.clips[0].filters.find((x) => x.id === 'stabilize');
  const params = { ...prm, analysis: a };
  if (k === 'v1') delete params.algorithm;
  Object.assign(st, { enabled: true, params: k === 'v1' ? { mode: P.mode, smoothing: P.smoothing, max_crop: P.max_crop, vertical: P.vertical, analysis: a } : params });
  saveProject(p, path.join(out, `${k}.project.json`));
  const o = path.join(out, `${k}.mkv`);
  const t = performance.now();
  const rep = await renderProject(p, o, { overwrite: true });
  outputs[k] = { file: o, ms: Math.round(performance.now() - t), pipeline: rep.pipeline.filter((s) => s.includes('stabilize')), frames: rep.frame_check?.output };
  console.log(k, outputs[k].pipeline.join(' | '), `${outputs[k].ms}ms`);
}

// ---- 위상 상관(독립 평가)
const ff = requireTool('ffmpeg');
const GW = 256, GH = 128;
function grayFrames(file) {
  const b = execFileSync(ff, ['-v', 'error', '-i', file, '-vf', `scale=512:-2,crop=${GW}:${GH},format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 30 });
  const n = b.length / (GW * GH), fr = [];
  for (let i = 0; i < n; i++) fr.push(Float64Array.from(b.subarray(i * GW * GH, (i + 1) * GW * GH)));
  return fr;
}
function fft1(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let s = 2; s <= n; s <<= 1) { const a = ((inv ? 2 : -2) * Math.PI) / s; for (let i = 0; i < n; i += s) for (let k = 0; k < s / 2; k++) { const wr = Math.cos(a * k), wi = Math.sin(a * k), p = i + k + s / 2, xr = re[p] * wr - im[p] * wi, xi = re[p] * wi + im[p] * wr; re[p] = re[i + k] - xr; im[p] = im[i + k] - xi; re[i + k] += xr; im[i + k] += xi; } }
}
function fft2(re, im, inv) {
  const r = new Float64Array(GW), i2 = new Float64Array(GW);
  for (let y = 0; y < GH; y++) { for (let x = 0; x < GW; x++) { r[x] = re[y * GW + x]; i2[x] = im[y * GW + x]; } fft1(r, i2, inv); for (let x = 0; x < GW; x++) { re[y * GW + x] = r[x]; im[y * GW + x] = i2[x]; } }
  const c = new Float64Array(GH), ci = new Float64Array(GH);
  for (let x = 0; x < GW; x++) { for (let y = 0; y < GH; y++) { c[y] = re[y * GW + x]; ci[y] = im[y * GW + x]; } fft1(c, ci, inv); for (let y = 0; y < GH; y++) { re[y * GW + x] = c[y]; im[y * GW + x] = ci[y]; } }
}
const hann = Float64Array.from({ length: GW * GH }, (_, k) => (0.5 - 0.5 * Math.cos((2 * Math.PI * (k % GW)) / GW)) * (0.5 - 0.5 * Math.cos((2 * Math.PI * Math.floor(k / GW)) / GH)));
function spectrum(g) { const m = g.reduce((s, x) => s + x, 0) / g.length, re = Float64Array.from(g, (x, k) => (x - m) * hann[k]), im = new Float64Array(g.length); fft2(re, im, false); return [re, im]; }
function shift(A, B) {
  const re = new Float64Array(GW * GH), im = new Float64Array(GW * GH);
  for (let k = 0; k < re.length; k++) { const r = A[0][k] * B[0][k] + A[1][k] * B[1][k], i = A[1][k] * B[0][k] - A[0][k] * B[1][k], m = Math.hypot(r, i) + 1e-9; re[k] = r / m; im[k] = i / m; }
  fft2(re, im, true);
  let best = 0, bk = 0;
  for (let k = 0; k < re.length; k++) if (re[k] > best) { best = re[k]; bk = k; }
  let x = bk % GW, y = Math.floor(bk / GW);
  const at = (xx, yy) => re[((yy + GH) % GH) * GW + ((xx + GW) % GW)];
  const sub = (l, c, r) => (l + r - 2 * c >= 0 ? 0 : (l - r) / (2 * (l + r - 2 * c)));
  const fx = x + sub(at(x - 1, y), best, at(x + 1, y)), fy = y + sub(at(x, y - 1), best, at(x, y + 1));
  return [fx > GW / 2 ? fx - GW : fx, fy > GH / 2 ? fy - GH : fy];
}
const scale = v.width / 512; // 측정 px → 원본 px
function pathMetrics(file) {
  const g = grayFrames(file).map(spectrum), path2 = [[0, 0]];
  for (let i = 1; i < g.length; i++) { const [dx, dy] = shift(g[i - 1], g[i]); path2.push([path2[i - 1][0] + dx * scale, path2[i - 1][1] + dy * scale]); }
  const fps = v.fps_num / v.fps_den, ma = (d, r) => path2.map((_, i) => { let s = 0, k = 0; for (let j = Math.max(0, i - r); j <= Math.min(path2.length - 1, i + r); j++) { s += path2[j][d]; k++; } return s / k; });
  const res = {};
  for (const [d, name] of [[0, 'x'], [1, 'y']]) {
    const m1 = ma(d, Math.round(0.25 * fps)), m2 = ma(d, Math.round(fps));
    const r = (arr) => Math.round(Math.sqrt(arr.reduce((s, x) => s + x * x, 0) / arr.length) * 100) / 100;
    res[`fast_${name}`] = r(path2.map((p, i) => p[d] - m1[i]));
    res[`slow_${name}`] = r(m1.map((x, i) => x - m2[i]));
  }
  res.net = path2.at(-1).map((x) => Math.round(x));
  return res;
}
const metrics = { orig: pathMetrics(input) };
for (const k of Object.keys(runs)) metrics[k] = pathMetrics(outputs[k].file);
// ---- 헤드룸(출력에서 얼굴 다시 찾기)
const headroom = {};
if (faceDetectorAvailable()) {
  const topOf = (s) => (s.boxes.length ? Math.min(...s.boxes.map(([, y, , h]) => y - 0.6 * h)) : null);
  const orig = a.heads.samples;
  for (const k of Object.keys(runs)) {
    const o = (await detectHeads(outputs[k].file, (await inspect(outputs[k].file)).video[0], { totalFrames: a.motion.length })).samples;
    let both = 0, lower = 0, worst = 0;
    for (const s of o) {
      const so = orig.find((x) => x.n === s.n);
      const t1 = topOf(s), t0 = so && topOf(so);
      if (t1 == null || t0 == null) continue;
      both++;
      const d = t1 - Math.max(0, t0);
      if (d < -0.01) lower++;
      worst = Math.min(worst, d);
    }
    headroom[k] = { compared: both, reduced_over_1pct: lower, worst_change_pct: Math.round(worst * 1000) / 10 };
  }
}
// ---- 비교 영상(보기 전용)
const cmp = path.join(out, 'compare_orig_v1_v2.mp4');
execFileSync(ff, ['-v', 'error', '-y', '-i', input, '-i', outputs.v1.file, '-i', outputs.v2.file, '-filter_complex', '[0:v]scale=640:-2[a];[1:v]scale=640:-2[b];[2:v]scale=640:-2[c];[a][b][c]hstack=3', '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', cmp]);
const after = await sha256File(input);
const report = { input, sha256_before: before, unchanged: before === after, params: runs, analyze_ms: analyzeMs, heads: a.heads ? { samples: a.heads.samples.length, with_face: a.heads.samples.filter((s) => s.boxes.length).length } : null, outputs, path_metrics_phase_correlation: metrics, headroom_redetected: headroom };
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
console.table(metrics);
console.table(headroom);
console.log(`비교: ${cmp}`);
