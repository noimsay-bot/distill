// 정확한 기준: 질감 이미지에서 JS로 정수 이동 크롭 → 원본 형식 프레임 → 분석 정확도·보정 잔여
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from '../engine/media_io.mjs';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { analyzeShake, planStabilization, warpFrame } from '../engine/stabilize.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrames } from '../engine/video_render.mjs';

const dir = process.argv[2], N = 150, W = 1280, H = 720;
const ff = requireTool('ffmpeg');
// 질감: tex.png(1920×1080)를 회색 16비트로
const r0 = await run(ff, ['-v', 'error', '-i', process.argv[3] || 'tools/stab-tex.png', '-f', 'rawvideo', '-pix_fmt', 'gray16le', 'pipe:1'], { binary: true });
const T = new Uint16Array(r0.stdout.buffer.slice(r0.stdout.byteOffset, r0.stdout.byteOffset + r0.stdout.length));
const jx = (n) => Math.round(160 + 1.5 * n + 9 * Math.sin(2.1 * n) + 5 * Math.sin(0.73 * n + 1));
const jy = (n) => Math.round(90 + 7 * Math.sin(1.7 * n + 0.5) + 4 * Math.sin(0.41 * n));
const f = pixelFormat('yuv422p10le', W, H, 'tv');
const mk = (shake) => {
  const out = [];
  for (let n = 0; n < N; n++) {
    const b = Buffer.alloc(f.frameSize), p = planesOf(b, f);
    const ox = shake ? jx(n) : 160, oy = shake ? jy(n) : 90;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) p.y[y * W + x] = 64 + Math.round((T[(y + oy) * 1920 + x + ox] / 65535) * 876);
    p.u.fill(512); p.v.fill(512);
    out.push(b);
  }
  return out;
};
const enc = async (frames, name) => {
  const raw = path.join(dir, name + '.yuv');
  fs.writeFileSync(raw, Buffer.concat(frames));
  const out = path.join(dir, name + '.mkv');
  await run(ff, ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv422p10le', '-s', `${W}x${H}`, '-framerate', '30000/1001', '-i', raw, '-c:v', 'ffv1', out]);
  return out;
};
const d2 = (an) => { let a = [0, 0]; const p = an.motion.map((m, i) => { if (i) { a[0] += m[0]; a[1] += m[1]; } return [a[0], a[1]]; }); let s = 0; for (let i = 2; i < p.length; i++) s += (p[i][0] - 2 * p[i - 1][0] + p[i - 2][0]) ** 2 + (p[i][1] - 2 * p[i - 1][1] + p[i - 2][1]) ** 2; return Math.sqrt(s / (p.length - 2)); };
const still = await enc(mk(false), 'still');
const shaky = await enc(mk(true), 'shaky_exact');
const v = (await inspect(shaky)).video[0];
const a0 = await analyzeShake(still, v, {});
console.log('정지 영상 측정 잡음(2차 차분):', d2(a0).toFixed(3), 'px, 최대 이동', Math.max(...a0.motion.map((m) => Math.hypot(m[0], m[1]))).toFixed(3));
const an = await analyzeShake(shaky, v, {});
let e = 0;
for (let n = 1; n < N; n++) e += (an.motion[n][0] + (jx(n) - jx(n - 1))) ** 2 + (an.motion[n][1] + (jy(n) - jy(n - 1))) ** 2;
console.log('분석 오차 RMS:', Math.sqrt(e / (N - 1)).toFixed(3), 'px · 원래 흔들림', d2(an).toFixed(2));
const plan = planStabilization(an, { mode: 'smooth', smoothing: 1.5, max_crop: 10 });
const { frames } = await decodeFrames(shaky, v, 0, N);
const outs = frames.map((b, u) => warpFrame(b, f, plan, u));
const stab = await enc(outs, 'stab_exact');
const a2 = await analyzeShake(stab, v, {});
console.log('보정 후 재분석 흔들림:', d2(a2).toFixed(3), 'px · 크롭', plan.crop_pct, '%');
