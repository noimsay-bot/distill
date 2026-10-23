// 다섯 효과 통합 품질 평가 — 정답을 아는 합성 자료(D-081). 실제 화질·음질 판정이 아니라 정답과 비교하는 회귀 측정이다.
//   node tools/integ-synth.mjs [--out 폴더] [--size 640x360] [--frames 100] [--vfr] [--vstart 초] [--astart 초] [--sr 48000]
// 자료: 역광으로 어두운 얼굴(머리카락 포함 머리 위 경계를 앎) · 피부결 · 세밀한 무늬 · 저대비 휘도 막대와 색만 다른 막대가 움직임 ·
//       저조도 잡음(휘도 σ3·색 σ2 코드) · 걷기 흔들림 + 의도한 틸트(머리가 화면 위로 다가감)·팬·줌 / 음성: 자음·어미·작은 말·쉼 표시가 있는
//       말 같은 합성음 + 지속 잡음(CH1), 처리하지 않을 CH2.
// 같은 장면을 잡음 없이도 만든다(clean). 이상적 결과 = 깨끗한 원본에 노이즈를 뺀 같은 효과(같은 흔들림 분석·마스크·값) — 그것과 비교한다.
// 렌더: 전체 · 효과별 단독 · 전체에서 하나씩 끔 · 음성 분리만/분리+후처리(.wav). 실제 학습형 분리(DeepFilterNet3)를 이 평가에서만 켠다.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pixelFormat, planesOf, maskShapeAt, rasterizeMask } from '../engine/exposure.mjs';
import { SR, speechLikeV2, steadyNoise } from '../engine/fixtures.mjs';
import { sha256File } from '../engine/hash.mjs';
import { measureLoudness } from '../engine/loudness.mjs';
import { audioTimeline, inspect, videoTimestamps } from '../engine/media_io.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { analyzeShake, warpFrame } from '../engine/stabilize.mjs';
import { headroomPair } from '../engine/stabilize_v2.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { rawToPng, videoChainSetup } from '../engine/video_render.mjs';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
// ---------------------------------------------------------------- 장면(세계 좌표, 정규화 Y′·Cb·Cr) + 카메라
export function synthSpec({ W = 640, H = 360, N = 100, fps = 25 } = {}) {
  const k = W / 640;
  // 카메라: 출력(원본 프레임) 화소 (x, y) → 세계 X = (x − W/2)/s + W/2 + ox, Y = (y − H/2)/s + H/2 + oy
  const cam = Array.from({ length: N }, (_, n) => {
    const t = n / fps;
    let oy = 4 * k * Math.sin(2 * Math.PI * 1.8 * t) + 1.5 * k * Math.sin(2 * Math.PI * 3.1 * t), ox = 2 * k * Math.sin(2 * Math.PI * 0.9 * t), s = 1;
    oy += 2 * k * clamp(n - 30, 0, 20); // 의도한 틸트 30~49: 머리가 화면 위로(40·k px)
    ox += 6 * k * clamp(n - 60, 0, 15); // 의도한 팬 60~74(판정 문턱 폭 0.4%/프레임의 2배 넘게)
    s *= 1.006 ** clamp(n - 85, 0, 15); // 의도한 줌 85~99
    return { ox, oy, s };
  });
  const face = { cx: 0.55 * W, cy: 118 * k, rx: 46 * k, ry: 60 * k };
  const headTopW = face.cy - 1.3 * face.ry; // 세계 머리 위(머리카락 끝)
  // 작은 화면에서도 휘도 막대 4px·색 막대 색 표본 2개 폭 이상
  const lumaBar = (n) => ({ x0: 380 * k + 3 * k * n, y0: 230 * k, w: Math.max(4, 6 * k), h: 40 * k });
  const chromaBar = (n) => ({ x0: 560 * k - 2.5 * k * n, y0: 280 * k, w: Math.max(4, 4 * k), h: 30 * k });
  // 불규칙 질감(값 잡음, 격자 5k px 쌍선형) — 벽·창이 너무 고르면 흔들림 분석이 실패한다(640×360에서 100프레임 중 83개 실패 확인)
  const hsh = (i, j) => { let v = Math.imul(i + 1013, 73856093) ^ Math.imul(j + 7919, 19349663); v ^= v >>> 13; v = Math.imul(v, 1274126177); return ((v >>> 0) % 1000) / 1000 - 0.5; };
  const vnoise = (X, Y) => { const g = 5 * k, x = X / g, y = Y / g, i = Math.floor(x), j = Math.floor(y), u = x - i, w = y - j; return (hsh(i, j) * (1 - u) + hsh(i + 1, j) * u) * (1 - w) + (hsh(i, j + 1) * (1 - u) + hsh(i + 1, j + 1) * u) * w; };
  const inBox = (X, Y, b) => X >= b.x0 && X < b.x0 + b.w && Y >= b.y0 && Y < b.y0 + b.h;
  // 세계 점의 Y′, Cb, Cr(n: 프레임 — 움직이는 물체)
  const scene = (X, Y, n) => {
    const u = (X - face.cx) / face.rx, v = (Y - face.cy) / face.ry, r = Math.hypot(u, v);
    // 머리카락: 얼굴 위 모자 모양(위 끝 = headTopW — 머리 보호 마스크 위 끝과 같다)
    if (Y < face.cy - 0.55 * face.ry && ((X - face.cx) / (face.rx * 1.08)) ** 2 + ((Y - (face.cy - 0.62 * face.ry)) / (face.cy - 0.62 * face.ry - headTopW)) ** 2 <= 1) return [0.05 + 0.01 * Math.sin(X * 2.1), 0.0, 0.0];
    if (r <= 1) {
      let Yv = 0.15 - 0.05 * ((X - (face.cx - face.rx)) / (2 * face.rx)) + 0.02 * Math.sin(X * 1.3) * Math.sin(Y * 1.1); // 역광 어두운 피부 + 피부결
      if (((X - face.cx + 0.35 * face.rx) / (0.18 * face.rx)) ** 2 + ((Y - face.cy + 0.2 * face.ry) / (0.08 * face.ry)) ** 2 <= 1 || ((X - face.cx - 0.35 * face.rx) / (0.18 * face.rx)) ** 2 + ((Y - face.cy + 0.2 * face.ry) / (0.08 * face.ry)) ** 2 <= 1) Yv = 0.04; // 눈
      if (((X - face.cx) / (0.35 * face.rx)) ** 2 + ((Y - face.cy - 0.45 * face.ry) / (0.07 * face.ry)) ** 2 <= 1) Yv = 0.08; // 입
      return [Yv, -0.035, 0.045];
    }
    if (Y > face.cy + face.ry && Math.abs(X - face.cx) < 1.6 * face.rx) return [0.2, 0.02, 0.0]; // 옷
    if (X < 200 * W / 640 && Y < 200 * k) return [0.84 + 0.05 * vnoise(X, Y) + (((X - 120 * k) ** 2 + (Y - 80 * k) ** 2) < (12 * k) ** 2 ? 0.08 : 0), -0.05, 0.06]; // 밝은 창(따뜻한 빛, 바깥 풍경 질감) + 작은 반사
    let Yv = 0.5 + 0.02 * Math.sin(X * 0.37) * Math.sin(Y * 0.29) + 0.08 * vnoise(X, Y), cb = 0.03, cr = -0.02; // 벽(차가운 빛) + 질감
    if (X >= 40 * k && X < 140 * k && Y >= 250 * k && Y < 300 * k) Yv += ((Math.floor(X / (2 * k)) + Math.floor(Y / (2 * k))) & 1 ? 0.12 : -0.12); // 세밀한 무늬
    if (inBox(X, Y, lumaBar(n))) Yv += 0.035; // 저대비 휘도 막대(8코드)
    if (inBox(X, Y, chromaBar(n))) cb += 0.018; // 색만 다른 막대(4코드)
    return [Yv, cb, cr];
  };
  const toWorld = (x, y, n) => { const c = cam[n]; return [(x - W / 2) / c.s + W / 2 + c.ox, (y - H / 2) / c.s + H / 2 + c.oy]; };
  const toFrame = (X, Y, n) => { const c = cam[n]; return [(X - W / 2 - c.ox) * c.s + W / 2, (Y - H / 2 - c.oy) * c.s + H / 2]; };
  // 마스크(원본 프레임 좌표, 정규화): face1 = 얼굴 타원, head1 = 머리카락 포함 머리(위 끝 = 머리 위 경계)
  const masks = [
    { id: 'face1', type: 'ellipse', keyframes: cam.map((c, n) => { const [x, y] = toFrame(face.cx, face.cy, n); return { frame: n, cx: x / W, cy: y / H, rx: (face.rx * c.s) / W, ry: (face.ry * c.s) / H, angle: 0 }; }) },
    { id: 'head1', type: 'ellipse', keyframes: cam.map((c, n) => { const ry = (face.cy + face.ry - headTopW) / 2, [x, y] = toFrame(face.cx, headTopW + ry, n); return { frame: n, cx: x / W, cy: y / H, rx: (face.rx * 1.1 * c.s) / W, ry: (ry * c.s) / H, angle: 0 }; }) },
  ];
  const headTop = (n) => toFrame(face.cx, headTopW, n); // 원본 프레임에서 머리 위 경계 (x, y)
  return { W, H, N, fps, k, cam, face, scene, toWorld, toFrame, masks, headTop, lumaBar, chromaBar, truth: { tilt: [31, 50], pan: [61, 75], zoom: [86, 99] } }; // truth: 움직임이 실제로 있는 프레임(motion[n] = n−1 → n)
}

// 2×2 표본 평균(가장자리 계단 줄임)으로 프레임 하나 → yuv420p Buffer. noise: [σY, σC] 코드
export function renderSynthFrame(spec, n, f, { noise = [0, 0], seed = 1 } = {}) {
  const b = Buffer.alloc(f.frameSize), p = planesOf(b, f), { W, H } = spec;
  let s = (seed * 7919 + n * 104729) % 2147483647 || 1;
  const g = () => { s = (s * 16807) % 2147483647; const a = s / 2147483647; s = (s * 16807) % 2147483647; return Math.sqrt(-2 * Math.log(Math.max(1e-9, a))) * Math.cos(2 * Math.PI * (s / 2147483647)); };
  const Yb = new Float32Array(W * H), Cb = new Float32Array(W * H), Cr = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let a = 0, cb = 0, cr = 0;
    for (const [dx, dy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) { const [X, Y] = spec.toWorld(x + dx, y + dy, n), v = spec.scene(X, Y, n); a += v[0]; cb += v[1]; cr += v[2]; }
    Yb[y * W + x] = a / 4; Cb[y * W + x] = cb / 4; Cr[y * W + x] = cr / 4;
  }
  for (let i = 0; i < W * H; i++) p.y[i] = clamp(Math.round(Yb[i] * f.yScale + f.yBlack + noise[0] * g()), 0, f.max);
  for (let y = 0; y < f.ch; y++) for (let x = 0; x < f.cw; x++) {
    const i = 2 * y * W + 2 * x, cb = (Cb[i] + Cb[i + 1] + Cb[i + W] + Cb[i + W + 1]) / 4, cr = (Cr[i] + Cr[i + 1] + Cr[i + W] + Cr[i + W + 1]) / 4;
    p.u[y * f.cw + x] = clamp(Math.round(cb * f.cScale + f.cZero + noise[1] * g()), 0, f.max);
    p.v[y * f.cw + x] = clamp(Math.round(cr * f.cScale + f.cZero + noise[1] * g()), 0, f.max);
  }
  return b;
}

// 음성: CH1 = 말(자음·어미·작은 말 표시) + 지속 잡음, CH2 = 처리하지 않을 소리. clean = 잡음 없는 CH1
export function synthAudio(seconds) {
  const sp = speechLikeV2(seconds, { seed: 9, start: 0.3 });
  const quiet = sp.marks.words[1];
  for (let i = Math.round(quiet[0] * SR); i < Math.round(quiet[1] * SR); i++) sp.x[i] *= 0.25; // 작은 말(−12dB)
  const nz = steadyNoise(seconds, { level: 0.02, hum: 0.004 });
  const ch1 = Float32Array.from(sp.x, (v, i) => v + nz[i]), ch2 = Float32Array.from(sp.x, (_, i) => 0.05 * Math.sin((2 * Math.PI * 523 * i) / SR));
  const w = sp.marks.words, pauses = [];
  for (let i = 0; i + 1 < w.length; i++) if (w[i + 1][0] - w[i][1] > 0.12) pauses.push([w[i][1] + 0.04, w[i + 1][0] - 0.04]);
  if (w[0][0] > 0.2) pauses.unshift([0.05, w[0][0] - 0.04]);
  return { clean: sp.x, ch1, ch2, marks: { ...sp.marks, quiet: [quiet], loud_words: w.filter((x) => x !== quiet), pauses } };
}

// 파일 만들기(영상 ffv1 BT.709 방송 범위 + 음성 24bit). vfr: 20번째 프레임부터 40ms 추가 간격. vStart·aStart: 첫 PTS
export async function makeSynthClip(dir, spec, { name = 'synth', noise = [3, 2], vfr = false, vStart = 0, aStart = 0, sr = SR, audio = null } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const f = pixelFormat('yuv420p', spec.W, spec.H, 'tv');
  const raw = path.join(dir, `${name}.yuv`), vid = path.join(dir, `${name}_v.mkv`), out = path.join(dir, `${name}.mkv`), araw = path.join(dir, `${name}.f32`);
  const fd = fs.openSync(raw, 'w');
  for (let n = 0; n < spec.N; n++) fs.writeSync(fd, renderSynthFrame(spec, n, f, { noise }));
  fs.closeSync(fd);
  const ff = requireTool('ffmpeg'), dt = Math.round(1000 / spec.fps);
  const setpts = vfr || vStart ? ['-vf', `settb=1/1000,setpts='${Math.round(vStart * 1000)}+N*${dt}${vfr ? `+if(gte(N,20),${dt},0)` : ''}'`, '-fps_mode', 'passthrough'] : [];
  const tags = ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv'];
  let r = await run(ff, ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${spec.W}x${spec.H}`, '-framerate', String(spec.fps), ...tags, '-i', raw, ...setpts, '-c:v', 'ffv1', ...tags, vid]);
  if (r.code) throw new Error(r.stderr);
  const a = audio || synthAudio(spec.N / spec.fps), il = new Float32Array(a.ch1.length * 2);
  for (let i = 0; i < a.ch1.length; i++) { il[2 * i] = a.ch1[i]; il[2 * i + 1] = a.ch2[i]; }
  fs.writeFileSync(araw, Buffer.from(il.buffer));
  const pts = await videoTimestamps(vid), a0 = pts[0] + (aStart - vStart);
  r = await run(ff, ['-v', 'error', '-y', '-copyts', '-i', vid, '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-i', araw, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'pcm_s24le', '-filter:a', `${sr !== SR ? `aresample=${sr},` : ''}asetpts=PTS+${a0.toFixed(6)}/TB`, '-avoid_negative_ts', 'disabled', out]);
  if (r.code) throw new Error(r.stderr);
  [raw, vid, araw].forEach((x) => fs.rmSync(x, { force: true }));
  return { file: out, pts, audio: a, f };
}

// ---------------------------------------------------------------- 프로젝트(효과 값은 의미 있는 강도로 고정 — 자동 제안을 쓰지 않음)
export const SYNTH_SETTINGS = {
  audio: { algorithm: 'nrs-spectral-attenuation-2', channels: [0], highpass_hz: 80, strength: 30, wet: 100, separation: { engine: 'dfn3', mode: 'mask', strength: 80 }, level: 30 },
  // 잡음 σ3·2코드에 맞춘 강도(자동 제안과 같은 매핑: 강도 = 3σ / (0.06 × 범위) × 100)
  dn: { algorithm: 'nrs-temporal-spatial-2', strength: 70, chroma: 45, spatial: 30, temporal_radius: 1, mix: 100 },
  wb: { algorithm: 'nrs-white-balance-3', temperature: -15, tint: 5, assume_color: null, regions: [], person: { enabled: true, temperature: 10, tint: 0, mix: 100, feather: 30, expand: 20, tracking: 'shared' } },
  expo: { algorithm: 'nrs-masked-exposure-3', ev: 1.2, relight: 50, skin_mask: 100, shading: 50, highlight: 50, feather: 20, expand: 15, mix: 100 },
  stab: { algorithm: 'nrs-stabilize-3', mode: 'smooth', smoothing: 1.5, max_crop: 10, vertical: 80, headroom_protect: true, auto_intent: true, heads_absent: false, exclude_ranges: [] },
};
export const VIDEO_FX = ['dn', 'wb', 'expo', 'stab'];
export async function synthProject(file, spec, on, { analysis, settings = SYNTH_SETTINGS, noisePause = null } = {}) {
  const p = createProject('synth');
  const s = await addSource(p, file);
  p.masks.push(...structuredClone(spec.masks));
  const fx = (id) => p.clips[0].filters.find((x) => x.id === id);
  if (on.includes('audio')) Object.assign(fx('audio_restore'), { enabled: true, params: { ...fx('audio_restore').params, ...structuredClone(settings.audio), ...(noisePause && { noise_profile: { start_sec: noisePause[0], end_sec: noisePause[1] } }) } });
  if (on.includes('dn')) Object.assign(fx('video_denoise'), { enabled: true, params: structuredClone(settings.dn) });
  if (on.includes('wb')) Object.assign(fx('white_balance'), { enabled: true, params: structuredClone(settings.wb) });
  if (on.includes('expo')) Object.assign(fx('masked_exposure'), { enabled: true, mask_id: 'face1', params: { ...fx('masked_exposure').params, ...structuredClone(settings.expo) } });
  if (on.includes('stab')) Object.assign(fx('stabilize'), { enabled: true, params: { ...fx('stabilize').params, ...structuredClone(settings.stab), analysis: { ...analysis, source_sha256: s.sha256 } } });
  return p;
}

// ---------------------------------------------------------------- 측정 도구
async function rawFrames(file, f) {
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'], { binary: true });
  return Array.from({ length: r.stdout.length / f.frameSize }, (_, i) => r.stdout.subarray(i * f.frameSize, (i + 1) * f.frameSize));
}
// 원본 프레임 좌표 표시(0/1 휘도 평면) → 흔들림 변환한 출력 좌표 표시
function labelFrame(f, fn) { const b = Buffer.alloc(f.frameSize), p = planesOf(b, f); for (let y = 0; y < f.height; y++) for (let x = 0; x < f.width; x++) p.y[y * f.width + x] = fn(x + 0.5, y + 0.5) ? 200 : 0; p.u.fill(128); p.v.fill(128); return b; }
const toMask = (b, f, plan, n) => { const w = plan ? warpFrame(b, f, plan, n) : b, y = planesOf(w, f).y, m = new Uint8Array(y.length); for (let i = 0; i < y.length; i++) m[i] = y[i] > 100 ? 1 : 0; return m; };
function labels(spec, f, n, plan) {
  const inB = (b) => (x, y) => { const [X, Y] = spec.toWorld(x, y, n); return X >= b.x0 && X < b.x0 + b.w && Y >= b.y0 && Y < b.y0 + b.h; };
  const grow = (b, d) => ({ x0: b.x0 - d, y0: b.y0 - d, w: b.w + 2 * d, h: b.h + 2 * d });
  const face = (x, y) => { const [X, Y] = spec.toWorld(x, y, n); return ((X - spec.face.cx) / (spec.face.rx * 0.85)) ** 2 + ((Y - spec.face.cy) / (spec.face.ry * 0.85)) ** 2 <= 1; };
  const faceRing = (x, y) => { const [X, Y] = spec.toWorld(x, y, n), d = Math.hypot((X - spec.face.cx) / spec.face.rx, (Y - spec.face.cy) / spec.face.ry); return d > 0.9 && d < 1.12 && Y > spec.face.cy - 0.4 * spec.face.ry; };
  const L = spec.lumaBar(n), C = spec.chromaBar(n), k = spec.k;
  const trail = (cur, prevs) => (x, y) => !inB(grow(cur, 2 * k))(x, y) && prevs.some((b) => inB(b)(x, y));
  const ring = (cur, prevs) => (x, y) => inB(grow(cur, 6 * k))(x, y) && !inB(grow(cur, 2 * k))(x, y) && !prevs.some((b) => inB(grow(b, 2 * k))(x, y));
  const prevL = [1, 2].filter((d) => n - d >= 0).map((d) => spec.lumaBar(n - d)), prevC = [1, 2].filter((d) => n - d >= 0).map((d) => spec.chromaBar(n - d));
  const m = (fn) => toMask(labelFrame(f, fn), f, plan, n);
  return { face: m(face), faceRing: m(faceRing), objL: m(inB(grow(L, -1 * k))), objLring: m(ring(L, prevL)), objLtrail: m(trail(L, prevL)), objC: m(inB(grow(C, -1 * k))), objCring: m(ring(C, prevC)), objCtrail: m(trail(C, prevC)) };
}
const meanIn = (a, m, sub = 1, W = 0) => { let s = 0, c = 0; if (sub === 1) { for (let i = 0; i < a.length; i++) if (m[i]) { s += a[i]; c++; } } else { const cw = W >> 1; for (let i = 0; i < a.length; i++) { const x = i % cw, y = (i / cw) | 0; if (m[2 * y * W + 2 * x]) { s += a[i]; c++; } } } return c ? s / c : NaN; };
const rmsDiff = (a, b, m) => { let s = 0, c = 0; for (let i = 0; i < a.length; i++) if (m[i]) { s += (a[i] - b[i]) ** 2; c++; } return c ? Math.sqrt(s / c) : NaN; };
function hfGain(out, ideal, m, W) { let num = 0, den = 0; for (let i = W + 1; i < out.length - W - 1; i++) { if (!m[i]) continue; const lo = 4 * out[i] - out[i - 1] - out[i + 1] - out[i - W] - out[i + W], li = 4 * ideal[i] - ideal[i - 1] - ideal[i + 1] - ideal[i - W] - ideal[i + W]; num += lo * li; den += li * li; } return den ? num / den : NaN; }
const hueOf = (cb, cr) => (Math.atan2(cr, cb) * 180) / Math.PI;
const stats = (xs) => { const v = xs.filter(Number.isFinite); if (!v.length) return null; const mean = v.reduce((a, b) => a + b, 0) / v.length; return { mean: Math.round(mean * 1000) / 1000, min: Math.round(Math.min(...v) * 1000) / 1000, max: Math.round(Math.max(...v) * 1000) / 1000 }; };

// 영상 한 결과 측정: out 프레임 vs 이상적 결과(ideal) — 같은 흔들림 계획(plan)으로 원본 좌표 표시를 옮겨 같은 자리끼리
export function videoMetrics(spec, f, outFrames, idealFrames, srcFrames, plan) {
  const per = [];
  const W = f.width;
  for (let n = 0; n < outFrames.length; n++) {
    const L = labels(spec, f, n, plan), o = planesOf(outFrames[n], f), id = planesOf(idealFrames[n], f), sg = planesOf(plan ? warpFrame(srcFrames[n], f, plan, n) : srcFrames[n], f);
    const fu = (p) => meanIn(p.u, L.face, 2, W) - f.cZero, fv = (p) => meanIn(p.v, L.face, 2, W) - f.cZero, fy = (p) => meanIn(p.y, L.face), fyl = (p) => fy(p) - f.yBlack;
    const contrast = (p, key, obj, ring, sub) => meanIn(p[key], obj, sub, W) - meanIn(p[key], ring, sub, W);
    // 물체가 얼굴·무늬와 겹치거나 화면 밖이면 이상적 대비가 작아 비율이 뜻이 없다 — 이상적 대비가 원래(휘도 8·색 4코드)의 절반 이상인 프레임만
    const ratio = (key, obj, ring, sub, nominal) => { const ci = contrast(id, key, obj, ring, sub); return Math.abs(ci) >= nominal / 2 ? contrast(o, key, obj, ring, sub) / ci : NaN; };
    per.push({
      n,
      face_detail: hfGain(o.y, id.y, L.face, W), // 고주파(라플라시안) 투영 이득: 1 = 이상적 결과의 얼굴 디테일 그대로
      face_noise: rmsDiff(o.y, id.y, L.face), // 얼굴 잔여 오차(코드) — 밝히기로 커진 잡음 포함
      face_mean_err: fy(o) - fy(id), // 밝기(깜빡임) 오차
      face_hue_vs_src: hueOf(fu(o), fv(o)) - hueOf(fu(sg), fv(sg)), face_chroma_ratio_vs_src: Math.hypot(fu(o), fv(o)) / fyl(o) / (Math.hypot(fu(sg), fv(sg)) / fyl(sg)), // 채도(색차/휘도) 비
      face_hue_vs_ideal: hueOf(fu(o), fv(o)) - hueOf(fu(id), fv(id)),
      edge_chroma_err: (() => { const cw = W >> 1, m = new Uint8Array(o.u.length); for (let i = 0; i < m.length; i++) m[i] = L.faceRing[2 * ((i / cw) | 0) * W + 2 * (i % cw)]; return Math.hypot(rmsDiff(o.u, id.u, m), rmsDiff(o.v, id.v, m)); })(), // 얼굴 경계 색 오차(코드)
      objL_contrast: ratio('y', L.objL, L.objLring, 1, 8),
      objL_trail: meanIn(o.y, L.objLtrail) - meanIn(id.y, L.objLtrail),
      objC_contrast: ratio('u', L.objC, L.objCring, 2, 4),
      objC_trail: meanIn(o.u, L.objCtrail, 2, W) - meanIn(id.u, L.objCtrail, 2, W),
    });
  }
  const keys = Object.keys(per[0]).filter((k) => k !== 'n');
  const worst = Object.fromEntries(keys.map((k) => { let b = null; for (const r of per) if (Number.isFinite(r[k]) && (b == null || Math.abs(r[k] - (/(detail|contrast|ratio)/.test(k) ? 1 : 0)) > Math.abs(b.v - (/(detail|contrast|ratio)/.test(k) ? 1 : 0)))) b = { n: r.n, v: Math.round(r[k] * 1000) / 1000 }; return [k, b]; }));
  const fm = per.map((r) => r.face_mean_err).filter(Number.isFinite), mu = fm.reduce((a, b) => a + b, 0) / fm.length;
  return { summary: Object.fromEntries(keys.map((k) => [k, stats(per.map((r) => r[k]))])), worst, flicker_std: Math.round(Math.sqrt(fm.reduce((a, b) => a + (b - mu) ** 2, 0) / fm.length) * 1000) / 1000, per_frame: per };
}

// 머리 위 경계: 최종 렌더(잡음 없는 이상적 결과 — 같은 흔들림 계획)에서 머리 가운데 열의 배경→머리카락 경계(부화소)를 원본 위치와 비교
export function headroomPixels(spec, f, frames, plan) {
  const W = f.width, H = f.height, rows = [];
  for (let n = 0; n < frames.length; n++) {
    const [hx, hy] = spec.headTop(n);
    const c = plan.corr[n], s = Math.exp(c[3]) / plan.zoom, A = Math.cos(c[2]) * s, B = Math.sin(c[2]) * s, det = A * A + B * B;
    const px = hx - c[0] - W / 2, py = Math.max(0, hy) - c[1] - H / 2, xo = (A * px + B * py) / det + W / 2, yo = (-B * px + A * py) / det + H / 2;
    const q = clamp(Math.round(xo - 0.5), 1, W - 2), y = planesOf(frames[n], f).y;
    // 배경(위) 값과 머리카락 값의 가운데를 처음 넘는 곳
    const hair = y[Math.min(H - 1, Math.round(yo + 4 * spec.k)) * W + q], bg = y[q];
    let measured = null;
    if (yo >= 2 && Math.abs(bg - hair) > 40) { const mid = (bg + hair) / 2; let r = 0; while (r < H && (bg > hair ? y[r * W + q] > mid : y[r * W + q] < mid)) r++; measured = r === 0 ? 0 : r - 0.5 + (mid - y[(r - 1) * W + q]) / (y[r * W + q] - y[(r - 1) * W + q]); }
    rows.push({ n, src_top: hy, predicted: yo, measured, top_row: y[q] });
  }
  return rows;
}

// 음성 측정(정답 = 깨끗한 말): 구간 종류마다 말 성분 이득 g = <y,s>/<s,s>(dB), 잔여(잡음+왜곡) = |y − g s|² / |s|²(dB), 쉼은 소리 크기(dB)
export function audioMetrics(clean, y, x, marks, sr) {
  const seg = (a, b) => [Math.round(a * sr), Math.min(y.length, Math.round(b * sr))];
  const cls = {};
  for (const k of ['voiced', 'tails', 'fricatives', 'bursts', 'quiet', 'loud_words']) {
    let ys = 0, ss = 0, yy = 0, xs = 0, xx = 0;
    for (const [a, b] of marks[k]) { const [i0, i1] = seg(a, b); for (let i = i0; i < i1; i++) { const s = clean[i]; ys += y[i] * s; ss += s * s; yy += y[i] * y[i]; xs += x[i] * s; xx += x[i] * x[i]; } }
    const g = ys / ss, gx = xs / ss;
    cls[k] = { n: marks[k].length, speech_gain_db: Math.round(200 * Math.log10(Math.max(1e-9, Math.abs(g)))) / 10, residual_db: Math.round(100 * Math.log10(Math.max(1e-12, (yy - 2 * g * ys + g * g * ss) / ss))) / 10, input_residual_db: Math.round(100 * Math.log10(Math.max(1e-12, (xx - 2 * gx * xs + gx * gx * ss) / ss))) / 10 };
  }
  let py = 0, px = 0, c = 0;
  for (const [a, b] of marks.pauses) { const [i0, i1] = seg(a, b); for (let i = i0; i < i1; i++) { py += y[i] ** 2; px += x[i] ** 2; c++; } }
  cls.pauses = { n: marks.pauses.length, level_db: Math.round(100 * Math.log10(py / c)) / 10, input_level_db: Math.round(100 * Math.log10(px / c)) / 10, reduction_db: Math.round(100 * Math.log10(px / py)) / 10 };
  for (const k of ['tails', 'fricatives', 'bursts', 'quiet']) cls[k].gain_vs_voiced_db = Math.round((cls[k].speech_gain_db - cls.voiced.speech_gain_db) * 10) / 10;
  return cls;
}
// 말 구간 창마다 원본·출력 상호상관 최대 위치(샘플)
export function lagIn(a, b, s0, s1, L = 480) {
  let best = 0, bv = -Infinity;
  for (let lag = -L; lag <= L; lag++) { let s = 0; for (let i = Math.max(s0, L); i < Math.min(s1, a.length - L); i += 2) s += a[i] * b[i + lag]; if (s > bv) { bv = s; best = lag; } }
  return best;
}
async function rawAudio(file) {
  const d = await decodePcm(file);
  return d.channels;
}
// 같은 청취 음량(BS.1770 통합 라우드니스를 원본에 맞춤 — 비교 청취 전용, 출력에 쓰지 않음) WAV
async function listenCopy(src, dst, gainDb) {
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', src, '-af', `volume=${gainDb.toFixed(2)}dB`, '-c:a', 'pcm_f32le', dst]);
  if (r.code) throw new Error(r.stderr);
}

// ---------------------------------------------------------------- 전체 평가
// keep: 시험에서 렌더 결과·프로젝트를 더 확인하도록 함께 돌려준다
export async function evaluateSynth(dir, { W = 640, H = 360, N = 100, vfr = false, vStart = 0, aStart = 0, sr = SR, variants = 'full', pictures = true, log = console.log, keep = false } = {}) {
  const spec = synthSpec({ W, H, N });
  const noisy = await makeSynthClip(dir, spec, { name: 'synth', vfr, vStart, aStart, sr });
  const clean = await makeSynthClip(dir, spec, { name: 'synth_clean', noise: [0, 0], vfr, vStart, aStart, sr, audio: noisy.audio });
  const info = await inspect(noisy.file), f = noisy.f;
  const shaBefore = await sha256File(noisy.file);
  const analysis = await analyzeShake(noisy.file, info.video[0], { totalFrames: N });
  const noisePause = noisy.audio.marks.pauses.find(([a, b]) => b - a >= 0.25) || null;
  const src = await rawFrames(noisy.file, f);
  const sets = { all: ['audio', ...VIDEO_FX] };
  if (variants === 'full') { for (const k of VIDEO_FX) sets[`only_${k}`] = [k]; for (const k of ['audio', ...VIDEO_FX]) sets[`all-${k}`] = sets.all.filter((x) => x !== k); }
  else for (const k of ['audio', 'dn']) sets[`all-${k}`] = sets.all.filter((x) => x !== k);
  const analysisFails = analysis.motion.filter((m) => m[4]).length;
  const report = { analysis: { fails: analysisFails, units: analysis.motion.length }, spec: { W, H, N, fps: spec.fps, vfr, vStart, aStart, sr, noise_codes: [3, 2], truth: spec.truth }, settings: SYNTH_SETTINGS, source: { file: noisy.file, sha256: shaBefore }, renders: {}, video: {}, audio: {} };
  const outs = {};
  for (const [name, on] of Object.entries(sets)) {
    const p = await synthProject(noisy.file, spec, on, { analysis, noisePause });
    const out = path.join(dir, `${name}.mkv`);
    const t0 = performance.now();
    const rep = await renderProject(p, out, { overwrite: true, ...(name === 'all' && { removedOutput: path.join(dir, 'audio_removed_all.wav') }) });
    const vOn = on.filter((k) => VIDEO_FX.includes(k));
    const chain = vOn.length ? await videoChainSetup(p, p.clips[0], info, { strict: true, anchors: false }) : null;
    outs[name] = { p, out, rep, on, plan: chain?.steps.stabilize?.plan || null };
    report.renders[name] = { on, ms: Math.round(performance.now() - t0), frames: rep.frame_check?.output ?? null, timestamps: rep.frame_check?.timestamps ?? null, audio: rep.frame_check?.audio ?? null, separation: rep.separation?.runs?.map((r) => ({ channel: r.channel, engine: r.engine, version: r.version, cache: r.cache })) ?? null, combo: rep.video_combo && { new: rep.video_combo.new_clipped_pct, face: rep.video_combo.face, worst: rep.video_combo.frames }, headroom: outs[name].plan?.headroom && { ...outs[name].plan.headroom, limited_ranges: undefined }, excluded: outs[name].plan?.excluded ?? null, pipeline: rep.pipeline, warnings: rep.warnings.map((w) => w.code) };
    log(`렌더 ${name}: ${report.renders[name].ms}ms`);
  }
  // 이상적 결과: 깨끗한 원본 + 같은 효과에서 노이즈만 뺌(같은 흔들림 분석 → 같은 계획)
  const ideal = {};
  for (const [name, o] of Object.entries(outs)) {
    const vOn = o.on.filter((k) => VIDEO_FX.includes(k) && k !== 'dn');
    const key = vOn.join('+') || 'none';
    if (!ideal[key]) {
      if (!vOn.length) ideal[key] = await rawFrames(clean.file, f);
      else {
        const p = await synthProject(clean.file, spec, vOn, { analysis }), out = path.join(dir, `ideal_${key}.mkv`);
        await renderProject(p, out, { overwrite: true });
        ideal[key] = await rawFrames(out, f);
        // 같은 흔들림 계획인지(같은 분석·마스크·값이면 같아야 한다)
        if (vOn.includes('stab')) ideal[key].plan = (await videoChainSetup(p, p.clips[0], await inspect(clean.file), { strict: true, anchors: false })).steps.stabilize.plan;
      }
    }
    o.ideal = ideal[key];
    if (o.plan) report.renders[name].ideal_plan_same = JSON.stringify(o.plan.corr) === JSON.stringify(ideal[key].plan?.corr) && o.plan.zoom === ideal[key].plan?.zoom;
  }
  // 기준선: 효과 없는 잡음 원본 vs 깨끗한 원본(측정 자체의 바닥 — 반올림·잡음)
  const cleanFrames = await rawFrames(clean.file, f);
  report.video.source = videoMetrics(spec, f, src, cleanFrames, src, null);
  delete report.video.source.per_frame;
  for (const [name, o] of Object.entries(outs)) {
    if (!o.on.some((k) => VIDEO_FX.includes(k))) continue;
    const frames = await rawFrames(o.out, f);
    report.video[name] = videoMetrics(spec, f, frames, o.ideal, src, o.plan);
    if (o.plan) {
      // 최종 변환 식 + 최종 렌더 픽셀(이상적 결과)의 머리 위 경계
      let worst = Infinity;
      o.plan.corr.forEach((c, i) => { const hp = headroomPair(c, o.plan.zoom, o.plan.heads[i], W, H); if (hp) worst = Math.min(worst, (hp.out - hp.orig) * H); });
      const px = headroomPixels(spec, f, o.ideal, o.plan);
      const m = px.filter((r) => r.measured != null && r.src_top >= 2);
      report.video[name].headroom = { formula_worst_px: Math.round(worst * 1e6) / 1e6, pixel_measured_frames: m.length, pixel_worst_margin_px: m.length ? Math.round(Math.min(...m.map((r) => r.measured - r.src_top)) * 1000) / 1000 : null, pixel_worst_frame: m.length ? m.reduce((a, b) => (b.measured - b.src_top < a.measured - a.src_top ? b : a)).n : null, top_frames: px.filter((r) => r.src_top < 2).map((r) => ({ n: r.n, src_top: Math.round(r.src_top * 100) / 100, predicted: Math.round(r.predicted * 100) / 100, top_row: r.top_row })) };
      // 의도 동작: 진짜 구간과 자동 판정 비교, 틸트 구간에서 출력 머리 위치 이동 = 원본 이동 × 확대(보정이 의도한 움직임을 지우지 않음)
      const t = spec.truth.tilt, srcMove = spec.headTop(t[1])[1] - spec.headTop(t[0])[1], outMove = px[t[1]].predicted - px[t[0]].predicted;
      // 걷기 떨림이 얼마나 남는가: 분석한 누적 경로 − 보정, 0.25초 평균을 뺀 빠른 성분 RMS(px) — 원본(보정 0)과 비교. 의도 동작 구간은 뺀다
      const hp = (d) => { const c = []; let acc = 0; analysis.motion.forEach((m, i) => { acc = i && !m[4] ? acc + m[d] : 0; c.push(acc); }); const res = (corr) => { const out = c.map((v, i) => v - corr(i)); let e = 0, k = 0; for (let i = 3; i < out.length - 3; i++) { if (o.plan.excluded.auto.some(([a, b]) => i >= a - 3 && i <= b + 3)) continue; let m = 0; for (let j = i - 3; j <= i + 3; j++) m += out[j]; e += (out[i] - m / 7) ** 2; k++; } return Math.round(Math.sqrt(e / k) * 100) / 100; }; return { source: res(() => 0), output: res((i) => o.plan.corr[i][d]) }; };
      report.video[name].shake_residual_px = { x: hp(0), y: hp(1) };
      report.video[name].intent = { truth: spec.truth, detected: o.plan.excluded.auto, tilt_move_src_px: Math.round(srcMove * 100) / 100, tilt_move_out_px: Math.round(outMove * 100) / 100, tilt_ratio_over_zoom: Math.round((outMove / (srcMove * o.plan.zoom)) * 1000) / 1000, zoom: o.plan.zoom };
    }
    delete report.video[name].per_frame;
  }
  // 노이즈가 디테일을 얼마나 남기는가: 같은 조합에서 노이즈를 켠 것 / 끈 것(이상적 결과 기준 고주파 투영 이득의 비 — 반올림 바닥이 지워진다)
  if (report.video.all && report.video['all-dn']) report.video.denoise_detail_retention = Math.round((report.video.all.summary.face_detail.mean / report.video['all-dn'].summary.face_detail.mean) * 1000) / 1000;
  // 음성: 원본·분리만·분리+후처리(.wav)·다섯 효과 전체(출력 CH1), 같은 청취 음량 사본과 제거 성분
  const a = noisy.audio, srOut = sr;
  if (srOut === SR) {
    for (const [name, params] of [['audio_sep_only', { ...SYNTH_SETTINGS.audio, strength: 0, level: 0 }], ['audio_sep_post', SYNTH_SETTINGS.audio]]) {
      const p = createProject('a'); await addSource(p, noisy.file);
      const fx = p.clips[0].filters.find((x) => x.id === 'audio_restore');
      Object.assign(fx, { enabled: true, params: { ...fx.params, ...structuredClone(params), ...(name === 'audio_sep_post' && noisePause && { noise_profile: { start_sec: noisePause[0], end_sec: noisePause[1] } }) } });
      await renderProject(p, path.join(dir, `${name}.wav`), { overwrite: true });
    }
    const [x0] = await rawAudio(noisy.file);
    const tl = await audioTimeline(noisy.file), t0 = tl.start - tl.origin;
    const series = { orig: x0, sep_only: (await rawAudio(path.join(dir, 'audio_sep_only.wav')))[0], sep_post: (await rawAudio(path.join(dir, 'audio_sep_post.wav')))[0], all5: (await rawAudio(outs.all.out))[0] };
    const [, ch2out] = await rawAudio(outs.all.out), [, ch2src] = await rawAudio(noisy.file);
    report.audio.ch2_unchanged = ch2out.length === ch2src.length && ch2out.every((v, i) => v === ch2src[i]);
    report.audio.start_media_seconds = t0;
    report.audio.classes = Object.fromEntries(Object.entries(series).map(([k, y]) => [k, audioMetrics(a.clean, y, x0, a.marks, SR)]));
    report.audio.lags_samples = Object.fromEntries(Object.entries(series).filter(([k]) => k !== 'orig').map(([k, y]) => [k, a.marks.loud_words.slice(0, 4).map(([s, e]) => lagIn(a.clean, y, Math.round(s * SR), Math.round(e * SR)))]));
    report.audio.samples = Object.fromEntries(Object.entries(series).map(([k, y]) => [k, y.length]));
    // 같은 청취 음량 사본(원본 라우드니스에 맞춤)
    const ldir = path.join(dir, 'listen');
    fs.mkdirSync(ldir, { recursive: true });
    const lo = measureLoudness([x0], SR).integrated_lufs;
    report.audio.listen = {};
    for (const [k, file] of [['orig', noisy.file], ['sep_only', path.join(dir, 'audio_sep_only.wav')], ['sep_post', path.join(dir, 'audio_sep_post.wav')], ['all5', outs.all.out], ['removed_all5', path.join(dir, 'audio_removed_all.wav')]]) {
      const y = k === 'removed_all5' ? (await rawAudio(file))[0] : series[k];
      const l = measureLoudness([y], SR).integrated_lufs, g = k === 'removed_all5' ? 0 : lo - l;
      const dst = path.join(ldir, `${k}${k === 'removed_all5' ? '' : '_matched'}.wav`);
      const mono = path.join(ldir, `${k}.f32`); fs.writeFileSync(mono, Buffer.from(Float32Array.from(y).buffer));
      const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', mono, '-af', `volume=${g.toFixed(2)}dB`, '-c:a', 'pcm_f32le', dst]);
      fs.rmSync(mono, { force: true });
      if (r.code) throw new Error(r.stderr);
      report.audio.listen[k] = { file: dst, lufs: Math.round(l * 10) / 10, gain_db: Math.round(g * 10) / 10 };
    }
    report.audio.listened = false; // 사람이 듣지 않았다
  }
  report.source.sha256_after = await sha256File(noisy.file);
  report.source.unchanged = report.source.sha256_after === shaBefore;
  // 비교 그림: 원본 | 같은 흔들림 변환 원본 | 이상적 | 전체 | 전체에서 하나씩 끔 (프레임 3장)
  const pngs = [];
  if (pictures) for (const n of [Math.floor(N * 0.15), spec.truth.tilt[1], Math.floor(N * 0.7)]) {
    const parts = [];
    const put = async (buf, tag) => { const fp = path.join(dir, `f${n}_${tag}.png`); await rawToPng(buf, f, info.video[0], fp); parts.push(fp); };
    await put(src[n], 'orig');
    if (outs.all.plan) await put(warpFrame(src[n], f, outs.all.plan, n), 'orig_geom');
    await put(outs.all.ideal[n], 'ideal');
    for (const name of Object.keys(outs).filter((k) => k === 'all' || k.startsWith('all-'))) await put((await rawFrames(outs[name].out, f))[n], name);
    const strip = path.join(dir, `f${n}_compare.png`);
    const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', ...parts.flatMap((x) => ['-i', x]), '-filter_complex', `${parts.map((_, i) => `[${i}:v]`).join('')}hstack=${parts.length}`, strip]);
    if (!r.code) pngs.push(strip);
  }
  report.compare_png = pngs;
  return keep ? { report, outs, info, f, spec, files: { noisy: noisy.file, clean: clean.file } } : report;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const out = path.resolve(opt('--out', 'test-media/integ-synth'));
  const [W, H] = opt('--size', '640x360').split('x').map(Number);
  const t0 = performance.now();
  const rep = await evaluateSynth(out, { W, H, N: Number(opt('--frames', 100)), vfr: argv.includes('--vfr'), vStart: Number(opt('--vstart', 0)), aStart: Number(opt('--astart', 0)), sr: Number(opt('--sr', SR)), log: (...a) => console.log(new Date().toISOString().slice(11, 19), ...a) });
  rep.total_ms = Math.round(performance.now() - t0);
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(rep, null, 2));
  console.log(JSON.stringify({ out, ms: rep.total_ms, source_unchanged: rep.source.unchanged }));
}
