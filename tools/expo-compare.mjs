// 인물 노출 비교(D-076): 같은 원본·같은 얼굴 마스크로 예전 방식(v2 + 예전 자동 제안 규칙)과 v3(새 자동 제안)를 렌더하고
// 같은 프레임 비교 그림·비교 영상·지표를 남긴다. 로컬만, 원본은 읽기만.
//   node tools/expo-compare.mjs INPUT.mkv [--ref 프레임] [--out 폴더] [--frames 0,30,60] [--assume-bt709]
//   --mask cx,cy,rx,ry: 수동 타원(키프레임 1개)
//   --assume-bt709: 원본에 전송 특성 정보가 없을 때만(화면의 'BT.709로 간주'와 같음 — 사용자가 고르는 것)
// 지표(얼굴 마스크 안 피부 = v3 선택 ≥ 0.7, 원본 Y′ 기준):
//   lit/shade   피부 밝은 면(75%)·그늘 면(25%) Y′ %, 그 차이(스톱, 입체감 — 너무 줄면 평평)
//   edge_band   선택 경계 바로 바깥 띠(선택 0.05~0.3)의 평균 밝기 변화(코드값) — 후광 지표
//   flicker     얼굴 안 평균 보정량(출력 − 원본, Y′)의 프레임 간 변화 RMS — 깜빡임 지표
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { autoExposure } from '../engine/auto.mjs';
import { faceCore, maskShapeAt, planesOf, rasterizeMask, refineSkinMask, TRANSFER_CURVES } from '../engine/exposure.mjs';
import { autoFaceMask } from '../engine/face.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool } from '../engine/tools.mjs';
import { decodeFrames } from '../engine/video_render.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const input = path.resolve(argv[0]);
const out = path.resolve(opt('--out', path.join(path.dirname(input), path.basename(input, path.extname(input)) + '_expo')));
fs.mkdirSync(out, { recursive: true });
const info = await inspect(input), v = info.video[0];
const total = (await decodeFrames(input, v, 0, 100000)).frames.length;
const ref = Number(opt('--ref', Math.floor(total / 2)));
const before = await sha256File(input);

console.log('얼굴 찾는 중…');
const mm = opt('--mask'); // 수동 타원 "cx,cy,rx,ry"(0~1) — 얼굴 검출을 건너뜀(화면에서 직접 그린 마스크와 같음)
const face = mm ? (() => { const [cx, cy, rx, ry] = mm.split(',').map(Number); return { keyframes: [{ frame: 0, cx, cy, rx, ry, angle: 0 }], confidence: null, lost_ranges: [] }; })() : await autoFaceMask(input, v, { ref, totalFrames: total });
const mask = { id: 'face1', type: 'ellipse', keyframes: face.keyframes, ...(face.lost_ranges?.length && { lost_ranges: face.lost_ranges }) };
async function project(params) {
  const p = createProject('expo-compare');
  await addSource(p, input);
  p.masks.push(structuredClone(mask));
  const ex = p.clips[0].filters.find((x) => x.id === 'masked_exposure');
  Object.assign(ex, { enabled: true, mask_id: 'face1', params: { ...ex.params, ...params, ...(argv.includes('--assume-bt709') && { assume_transfer: 'bt709' }) } });
  return p;
}
// 예전 자동 제안(D-061·D-063): 타원 안 Y′ 중앙값을 42%로 맞추는 노출의 40%, 채움광 70, 인물 모양 100, feather 50%·expand 40% 폭
const { frames: rf, f } = await decodeFrames(input, v, ref, 1);
const shape = maskShapeAt(mask, ref), ras = rasterizeMask('ellipse', shape, f.width, f.height, { feather: 0 });
const py = planesOf(rf[0], f).y, vals = [];
for (let j = 0; j < ras.h; j++) for (let i = 0; i < ras.w; i++) if (ras.a[j * ras.w + i] >= 1) vals.push((py[(ras.y0 + j) * f.width + ras.x0 + i] - f.yBlack) / f.yScale);
vals.sort((a, b) => a - b);
const c = TRANSFER_CURVES.bt709, med = vals[vals.length >> 1];
const evOld = Math.round(Math.max(-1, Math.min(1.5, 0.4 * Math.log2(c.inv(0.42) / c.inv(med)))) * 20) / 20;
const P_OLD = { algorithm: undefined, ev: evOld, shadows: evOld > 0.3 ? 10 : 0, midtones: 0, contrast: 0, saturation: 0, feather: Math.min(500, Math.round(ras.w * 0.5)), expand: Math.min(200, Math.round(ras.w * 0.4)), mix: 100, relight: evOld > 0 ? 70 : 0, skin_mask: 100 };
delete P_OLD.algorithm;
const pNew = await project({});
const sug = await autoExposure(pNew, info, ref, { mask, transferParams: argv.includes('--assume-bt709') ? { assume_transfer: 'bt709' } : {} });
const P_NEW = sug.params;
const runs = { v2_old: P_OLD, v3_new: P_NEW };
const outputs = {};
for (const [k, prm] of Object.entries(runs)) {
  const p = await project(prm);
  saveProject(p, path.join(out, `${k}.project.json`));
  const o = path.join(out, `${k}.mkv`);
  const t0 = performance.now();
  const rep = await renderProject(p, o, { overwrite: true });
  outputs[k] = { file: o, ms: Math.round(performance.now() - t0), frames: rep.frame_check?.output ?? null, applied: !!rep.frame_check, warnings: rep.warnings.map((w) => w.code) };
  console.log(k, JSON.stringify(prm), `${outputs[k].ms}ms`);
}
// 지표
const all = { orig: (await decodeFrames(input, v, 0, total)).frames };
for (const k of Object.keys(runs)) all[k] = (await decodeFrames(outputs[k].file, (await inspect(outputs[k].file)).video[0], 0, total)).frames;
const yN = (buf, i) => (planesOf(buf, f).y[i] - f.yBlack) / f.yScale;
const metrics = {};
for (const k of Object.keys(runs)) metrics[k] = { lit: [], shade: [], stops: [], edge: [], gain: [] };
metrics.orig = { lit: [], shade: [], stops: [] };
for (let n = 0; n < total; n += Math.max(1, Math.round(total / 40))) {
  const sh = maskShapeAt(mask, n);
  const skin = refineSkinMask(rasterizeMask('ellipse', sh, f.width, f.height, { feather: P_NEW.feather, expand: P_NEW.expand }), all.orig[n], f, 100, null, { core: faceCore('ellipse', sh, f.width, f.height) });
  const inside = [], band = [];
  for (let j = 0; j < skin.h; j++) for (let i = 0; i < skin.w; i++) {
    const a = skin.a[j * skin.w + i], idx = (skin.y0 + j) * f.width + skin.x0 + i;
    if (a >= 0.7) inside.push(idx); else if (a > 0.05 && a < 0.3) band.push(idx);
  }
  for (const k of ['orig', ...Object.keys(runs)]) {
    const ys = inside.map((i) => yN(all[k][n], i)).sort((a, b) => a - b);
    const tr = ys.slice(Math.floor(ys.length * 0.1), Math.ceil(ys.length * 0.98)), q = (t) => tr[Math.floor(t * (tr.length - 1))];
    metrics[k].lit.push(q(0.75)); metrics[k].shade.push(q(0.25)); metrics[k].stops.push(Math.log2(c.inv(q(0.75)) / c.inv(Math.max(0.005, q(0.25)))));
    if (k !== 'orig') {
      metrics[k].edge.push(band.length ? band.reduce((s, i) => s + (planesOf(all[k][n], f).y[i] - planesOf(all.orig[n], f).y[i]), 0) / band.length : 0);
      metrics[k].gain.push(inside.reduce((s, i) => s + yN(all[k][n], i) - yN(all.orig[n], i), 0) / inside.length);
    }
  }
}
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length, r1 = (x) => Math.round(x * 10) / 10;
const summary = {};
for (const [k, m] of Object.entries(metrics)) {
  summary[k] = { lit_pct: r1(100 * mean(m.lit)), shade_pct: r1(100 * mean(m.shade)), lit_shade_stops: r1(mean(m.stops) * 10) / 10 };
  if (m.gain) {
    const d = m.gain.slice(1).map((g, i) => g - m.gain[i]);
    summary[k].edge_band_codes = r1(mean(m.edge));
    summary[k].flicker_rms_pct = Math.round(Math.sqrt(mean(d.map((x) => x * x))) * 1e4) / 100;
  }
}
// 같은 프레임 비교 그림(원본 | v2 | v3)·비교 영상(보기 전용 H.264)
const ff = requireTool('ffmpeg');
const list = (opt('--frames') || [0, Math.floor(total / 2), total - 1].join(',')).split(',').map(Number);
const lbl = (t) => `drawtext=text='${t}':x=20:y=20:fontsize=36:fontcolor=white:box=1:boxcolor=black@0.5`;
for (const n of list) {
  const png = path.join(out, `frame${n}_orig_v2_v3.png`);
  execFileSync(ff, ['-v', 'error', '-y', '-i', input, '-i', outputs.v2_old.file, '-i', outputs.v3_new.file, '-filter_complex', `[0:v]select=eq(n\\,${n}),scale=960:-2[a];[1:v]select=eq(n\\,${n}),scale=960:-2[b];[2:v]select=eq(n\\,${n}),scale=960:-2[c];[a][b][c]hstack=3`, '-frames:v', '1', png]);
}
const cmp = path.join(out, 'compare_orig_v2_v3.mp4');
execFileSync(ff, ['-v', 'error', '-y', '-i', input, '-i', outputs.v2_old.file, '-i', outputs.v3_new.file, '-filter_complex', '[0:v]scale=640:-2[a];[1:v]scale=640:-2[b];[2:v]scale=640:-2[c];[a][b][c]hstack=3', '-c:v', 'libx264', '-crf', '14', '-pix_fmt', 'yuv420p', cmp]);
const after = await sha256File(input);
const report = { input, sha256_before: before, sha256_after: after, unchanged: before === after, ref, face: { keyframes: face.keyframes.length, confidence: face.confidence, lost_ranges: face.lost_ranges }, params: runs, suggestion: { measured: sug.measured, warnings: sug.warnings, explain: sug.explain }, outputs, summary };
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
console.table(summary);
console.log(`비교: ${out}`);
