// 다섯 효과 통합 품질 평가 — 정답을 아는 합성 자료(D-081). 실제 화질·음질 판정이 아니라 정답과 비교하는 회귀 측정이다.
//   node tools/integ-synth.mjs [--out 폴더] [--size 640x360] [--frames 100] [--vfr] [--vstart 초] [--astart 초] [--sr 48000]
// 자료: 역광으로 어두운 얼굴(머리카락 포함 머리 위 경계를 앎) · 피부결 · 세밀한 무늬 · 저대비 휘도 막대와 색만 다른 막대가 움직임 ·
//       저조도 잡음(휘도 σ3·색 σ2 코드) · 걷기 흔들림 + 의도한 틸트(머리가 화면 위로 다가감)·팬·줌 / 음성: 자음·어미·작은 말·쉼 표시가 있는
//       말 같은 합성음 + 지속 잡음(CH1), 처리하지 않을 CH2.
// 같은 장면을 잡음 없이도 만든다(clean). 이상적 결과 = 깨끗한 원본에 노이즈를 뺀 같은 효과(같은 흔들림 분석·마스크·값) — 그것과 비교한다.
// 렌더: 전체 · 효과별 단독 · 전체에서 하나씩 끔 · 음성 분리만/분리+후처리(.wav). 실제 학습형 분리(DeepFilterNet3)를 이 평가에서만 켠다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pixelFormat, planesOf, maskShapeAt, rasterizeMask } from '../engine/exposure.mjs';
import { SR, speechLikeV2, steadyNoise } from '../engine/fixtures.mjs';
import { sha256File } from '../engine/hash.mjs';
import { measureLoudness } from '../engine/loudness.mjs';
import { audioTimeline, inspect, videoTimestamps } from '../engine/media_io.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { analyzeShake, warpFrame } from '../engine/stabilize.mjs';
import { headroomPair, STAB_ALGORITHM_V4 } from '../engine/stabilize_v2.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { rawToPng, videoChainSetup } from '../engine/video_render.mjs';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
// ---------------------------------------------------------------- 장면(세계 좌표, 정규화 Y′·Cb·Cr) + 카메라
// crossing(D-083): 두 번째 사람이 15~45프레임에 일어선다 — 머리 위가 첫 번째 사람보다 높아져 높이가 교차하고, 틸트 뒤에는 원본부터 화면 위로 잘린다
export function synthSpec({ W = 640, H = 360, N = 100, fps = 25, crossing = false } = {}) {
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
  const face2 = { cx: 0.2 * W, cy: 165 * k, rx: 30 * k, ry: 40 * k }; // 두 번째 사람(창 앞 역광, 자동 검출 경로에서만 보호 대상)
  const face2At = (n) => { const u = clamp((n - 15) / 30, 0, 1); return crossing ? { ...face2, cy: face2.cy - 115 * k * (3 * u * u - 2 * u * u * u) } : face2; };
  // 작은 화면에서도 휘도 막대 4px·색 막대 색 표본 2개 폭 이상
  const lumaBar = (n) => ({ x0: 380 * k + 3 * k * n, y0: 230 * k, w: Math.max(4, 6 * k), h: 40 * k });
  // 색 막대는 프레임마다 5k px — 2.5k px일 때는 이전 자리가 지금 막대와 거의 겹쳐 잔상을 잴 표본이 없었다(D-082 검증기 시험)
  const chromaBar = (n) => ({ x0: 560 * k - 5 * k * n, y0: 280 * k, w: Math.max(4, 4 * k), h: 30 * k });
  // 불규칙 질감(값 잡음, 격자 5k px 쌍선형) — 벽·창이 너무 고르면 흔들림 분석이 실패한다(640×360에서 100프레임 중 83개 실패 확인)
  const hsh = (i, j) => { let v = Math.imul(i + 1013, 73856093) ^ Math.imul(j + 7919, 19349663); v ^= v >>> 13; v = Math.imul(v, 1274126177); return ((v >>> 0) % 1000) / 1000 - 0.5; };
  const vnoise = (X, Y) => { const g = 5 * k, x = X / g, y = Y / g, i = Math.floor(x), j = Math.floor(y), u = x - i, w = y - j; return (hsh(i, j) * (1 - u) + hsh(i + 1, j) * u) * (1 - w) + (hsh(i, j + 1) * (1 - u) + hsh(i + 1, j + 1) * u) * w; };
  const inBox = (X, Y, b) => X >= b.x0 && X < b.x0 + b.w && Y >= b.y0 && Y < b.y0 + b.h;
  // 세계 점의 Y′, Cb, Cr(n: 프레임 — 움직이는 물체)
  const scene = (X, Y, n) => {
    const u = (X - face.cx) / face.rx, v = (Y - face.cy) / face.ry, r = Math.hypot(u, v);
    // 머리카락: 얼굴 위 모자 모양(위 끝 = headTopW — 머리 보호 마스크 위 끝과 같다)
    if (Y < face.cy - 0.55 * face.ry && ((X - face.cx) / (face.rx * 1.08)) ** 2 + ((Y - (face.cy - 0.62 * face.ry)) / (face.cy - 0.62 * face.ry - headTopW)) ** 2 <= 1) return [0.05 + 0.01 * Math.sin(X * 2.1), 0.0, 0.0];
    const F2 = face2At(n), u2 = (X - F2.cx) / F2.rx, v2 = (Y - F2.cy) / F2.ry;
    if (Y < F2.cy - 0.55 * F2.ry && (u2 / 1.08) ** 2 + ((Y - (F2.cy - 0.62 * F2.ry)) / (0.68 * F2.ry)) ** 2 <= 1) return [0.06, 0.0, 0.0];
    if (Math.hypot(u2, v2) <= 1) return [0.13 + 0.02 * Math.sin(X * 1.1) * Math.sin(Y * 1.3), -0.03, 0.04];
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
  // 자동 검출 기록(얼굴 상자 [왼쪽, 위, 폭, 높이] 0~1, 5프레임마다) — 두 사람, 70프레임부터 끝까지 검출 유실(확인 불가)
  const box = (F, n) => { const c = cam[n], [x, y] = toFrame(F.cx, F.cy, n); return [(x - F.rx * c.s) / W, (y - F.ry * c.s) / H, (2 * F.rx * c.s) / W, (2 * F.ry * c.s) / H]; };
  const autoHeads = { detector: 'synthetic-truth', step: 5, samples: Array.from({ length: Math.ceil(N / 5) }, (_, j) => ({ n: 5 * j, boxes: 5 * j >= 0.7 * N ? [] : [box(face, 5 * j), box(face2At(5 * j), 5 * j)] })) };
  // 보호 대상 인물(실제 출력 헤드룸 검사, D-083): 세계 좌표 머리 위(머리카락 끝 = cy − 1.3ry)와, 머리 가운데 세로줄의 안쪽 경계 둘 — 원본 경계 위에 배경 줄이 없을 때
  // 원본 → 출력 세로 대응을 이 둘로 잰다. pol: 아래로 갈 때 +1 = 어두움 → 밝음, −1 = 밝음 → 어두움. p1: 머리카락 → 이마, 피부 → 입 / p2: 머리카락 → 얼굴, 얼굴 → 뒤(창·벽)
  const people = [
    { id: 'p1', at: () => face, features: (F) => [[F.cy - 0.55 * F.ry, 1, 0.15], [F.cy - 0.12 * F.ry, 1, 0.1, 0.35], [F.cy + 0.38 * F.ry, -1, 0.25]] },
    { id: 'p2', at: face2At, features: (F) => [[F.cy - 0.55 * F.ry, 1, 0.6], [F.cy + F.ry, 1, 0.12]] },
  ];
  return { W, H, N, fps, k, cam, face, face2, face2At, crossing, people, autoHeads, headTopW, scene, toWorld, toFrame, masks, headTop, lumaBar, chromaBar, truth: { tilt: [31, 50], pan: [61, 75], zoom: [86, 99] } }; // truth: 움직임이 실제로 있는 프레임(motion[n] = n−1 → n)
}

// 2×2 표본 평균(가장자리 계단 줄임)으로 프레임 하나 → yuv420p Buffer. noise: [σY, σC] 코드
// ss: 화소당 표본 4개(2×2) 또는 1개(4K처럼 큰 화면 — 4개면 만드는 데 너무 오래 걸린다)
export function renderSynthFrame(spec, n, f, { noise = [0, 0], seed = 1, ss = 4 } = {}) {
  const b = Buffer.alloc(f.frameSize), p = planesOf(b, f), { W, H } = spec;
  let s = (seed * 7919 + n * 104729) % 2147483647 || 1;
  const g = () => { s = (s * 16807) % 2147483647; const a = s / 2147483647; s = (s * 16807) % 2147483647; return Math.sqrt(-2 * Math.log(Math.max(1e-9, a))) * Math.cos(2 * Math.PI * (s / 2147483647)); };
  const Yb = new Float32Array(W * H), Cb = new Float32Array(W * H), Cr = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let a = 0, cb = 0, cr = 0;
    for (const [dx, dy] of ss === 1 ? [[0.5, 0.5]] : [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) { const [X, Y] = spec.toWorld(x + dx, y + dy, n), v = spec.scene(X, Y, n); a += v[0]; cb += v[1]; cr += v[2]; }
    Yb[y * W + x] = a / ss; Cb[y * W + x] = cb / ss; Cr[y * W + x] = cr / ss;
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
  for (let n = 0; n < spec.N; n++) fs.writeSync(fd, renderSynthFrame(spec, n, f, { noise, ss: spec.W > 2000 ? 1 : 4 }));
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
  stab: { algorithm: 'nrs-stabilize-3', mode: 'smooth', smoothing: 1.5, max_crop: 10, vertical: 80, headroom_protect: true, auto_intent: true, heads_absent: false, exclude_ranges: [[12, 18]] }, // 수동 보정 제외 12~18(걷기 구간)
};
export const VIDEO_FX = ['dn', 'wb', 'expo', 'stab'];
// autoHeads: 머리 보호 마스크(head1) 대신 자동 검출 기록(두 사람, 뒷부분 검출 유실)으로 — 확인 불가 구간은 '머리가 맨 위'로 다룬다(D-077)
export async function synthProject(file, spec, on, { analysis, settings = SYNTH_SETTINGS, noisePause = null, autoHeads = false } = {}) {
  const p = createProject('synth');
  const s = await addSource(p, file);
  p.masks.push(...structuredClone(spec.masks).filter((m) => !(autoHeads && m.id === 'head1')));
  if (autoHeads) analysis = { ...analysis, heads: spec.autoHeads };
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
  // 머리카락(머리 위 경계 바로 아래 ~ 얼굴 위), 글씨 같은 2px 무늬, 벽 질감(직물 대신) — 움직이는 막대 자리는 뺀다
  const hair = (x, y) => { const [X, Y] = spec.toWorld(x, y, n), F = spec.face, cy = F.cy - 0.62 * F.ry, ry = cy - spec.headTopW; return Y < cy && Y > spec.headTopW + 2 * k && ((X - F.cx) / (F.rx * 0.9)) ** 2 + ((Y - cy) / ry) ** 2 <= 0.8; };
  const text = (x, y) => { const [X, Y] = spec.toWorld(x, y, n); return X >= 44 * k && X < 136 * k && Y >= 254 * k && Y < 296 * k; };
  const wall = (x, y) => { const [X, Y] = spec.toWorld(x, y, n); return X >= 250 * k && X < 340 * k && Y >= 210 * k && Y < 330 * k && !inB(grow(L, 4 * k))(x, y) && !prevL.some((b) => inB(grow(b, 4 * k))(x, y)); };
  const m = (fn) => toMask(labelFrame(f, fn), f, plan, n);
  return { hair: m(hair), text: m(text), wall: m(wall), face: m(face), faceRing: m(faceRing), objL: m(inB(grow(L, -1 * k))), objLring: m(ring(L, prevL)), objLtrail: m(trail(L, prevL)), objC: m(inB(grow(C, -1 * k))), objCring: m(ring(C, prevC)), objCtrail: m(trail(C, prevC)) };
}
const meanIn = (a, m, sub = 1, W = 0) => { let s = 0, c = 0; if (sub === 1) { for (let i = 0; i < a.length; i++) if (m[i]) { s += a[i]; c++; } } else { const cw = W >> 1; for (let i = 0; i < a.length; i++) { const x = i % cw, y = (i / cw) | 0; if (m[2 * y * W + 2 * x]) { s += a[i]; c++; } } } return c ? s / c : NaN; };
const rmsDiff = (a, b, m) => { let s = 0, c = 0; for (let i = 0; i < a.length; i++) if (m[i]) { s += (a[i] - b[i]) ** 2; c++; } return c ? Math.sqrt(s / c) : NaN; };
function hfGain(out, ideal, m, W) { let num = 0, den = 0; for (let i = W + 1; i < out.length - W - 1; i++) { if (!m[i]) continue; const lo = 4 * out[i] - out[i - 1] - out[i + 1] - out[i - W] - out[i + W], li = 4 * ideal[i] - ideal[i - 1] - ideal[i + 1] - ideal[i - W] - ideal[i + W]; num += lo * li; den += li * li; } return den ? num / den : NaN; }
// 이상적 결과의 고주파(라플라시안) 에너지 — 화소당 RMS(코드). 디테일이 없는 평탄 영역(이득 비가 뜻 없음)을 '출력에서 디테일이 사라짐'과 구분한다(D-083)
function hfRef(ideal, m, W) { let den = 0, c = 0; for (let i = W + 1; i < ideal.length - W - 1; i++) { if (!m[i]) continue; const li = 4 * ideal[i] - ideal[i - 1] - ideal[i + 1] - ideal[i - W] - ideal[i + W]; den += li * li; c++; } return c ? Math.sqrt(den / c) : NaN; }
// 잔상 영역 오차(D-083): 픽셀별 절대 오차 평균·RMS와 표본 수 — 같은 프레임 안 양·음 오차가 상쇄되지 않는다.
//   휘도 |Δy|. 색차는 Cb·Cr를 함께: 색차 벡터 크기 √(Δu² + Δv²)(한 채널만 보면 다른 채널 잔상을 놓친다). 4:2:0 색 표본 = 휘도 2×2마다 하나
function errStats(o, id, m, sub = 1, W = 0) {
  let sa = 0, s2 = 0, c = 0;
  const add = (e2) => { sa += Math.sqrt(e2); s2 += e2; c++; };
  if (sub === 1) { for (let i = 0; i < o.y.length; i++) if (m[i]) add((o.y[i] - id.y[i]) ** 2); }
  else { const cw = W >> 1; for (let i = 0; i < o.u.length; i++) if (m[2 * ((i / cw) | 0) * W + 2 * (i % cw)]) add((o.u[i] - id.u[i]) ** 2 + (o.v[i] - id.v[i]) ** 2); }
  return c ? { mae: sa / c, rms: Math.sqrt(s2 / c), n: c } : { mae: NaN, rms: NaN, n: 0 };
}
const hueOf = (cb, cr) => (Math.atan2(cr, cb) * 180) / Math.PI;
const stats = (xs) => { const v = xs.filter(Number.isFinite); if (!v.length) return null; const mean = v.reduce((a, b) => a + b, 0) / v.length; return { mean: Math.round(mean * 1000) / 1000, min: Math.round(Math.min(...v) * 1000) / 1000, max: Math.round(Math.max(...v) * 1000) / 1000 }; };

// 영상 한 결과 측정: out 프레임 vs 이상적 결과(ideal) — 같은 흔들림 계획(plan)으로 원본 좌표 표시를 옮겨 같은 자리끼리
// pts(D-083): { out, ideal, src? } 프레임별 표시 시각(초). 주면 프레임마다 t를 적고, 같은 번호인데 시각이 반 프레임 넘게 다르면 그 프레임은 지표 없이
// misaligned로 남긴다(배열 자리만 같은 다른 프레임끼리 비교하지 않는다). 프레임 수가 다르면 오류.
export function videoMetrics(spec, f, outFrames, idealFrames, srcFrames, plan, { pts = null } = {}) {
  const per = [];
  const W = f.width;
  if (outFrames.length !== idealFrames.length || outFrames.length !== srcFrames.length) throw new Error(`프레임 수가 다름: 출력 ${outFrames.length} · 이상적 ${idealFrames.length} · 원본 ${srcFrames.length}`);
  for (let n = 0; n < outFrames.length; n++) {
    if (pts && !(Math.abs(pts.out[n] - pts.ideal[n]) <= 0.5 / spec.fps && (!pts.src || Math.abs(pts.out[n] - pts.src[n]) <= 0.5 / spec.fps))) { per.push({ n, t: pts.out[n] ?? null, misaligned: true }); continue; }
    const L = labels(spec, f, n, plan), o = planesOf(outFrames[n], f), id = planesOf(idealFrames[n], f), sg = planesOf(plan ? warpFrame(srcFrames[n], f, plan, n) : srcFrames[n], f);
    const fu = (p) => meanIn(p.u, L.face, 2, W) - f.cZero, fv = (p) => meanIn(p.v, L.face, 2, W) - f.cZero, fy = (p) => meanIn(p.y, L.face), fyl = (p) => fy(p) - f.yBlack;
    const contrast = (p, key, obj, ring, sub) => meanIn(p[key], obj, sub, W) - meanIn(p[key], ring, sub, W);
    // 물체가 얼굴·무늬와 겹치거나 화면 밖이면 이상적 대비가 작아 비율이 뜻이 없다 — 이상적 대비가 원래(휘도 8·색 4코드)의 절반 이상인 프레임만
    const valid = (m, min) => { let c = 0; for (let i = 0; i < m.length; i++) c += m[i]; return c >= min * Math.max(1, spec.k * spec.k); };
    const ratio = (key, obj, ring, sub, nominal) => { const ci = contrast(id, key, obj, ring, sub); return Math.abs(ci) >= nominal / 2 ? contrast(o, key, obj, ring, sub) / ci : NaN; };
    const eL = valid(L.objLtrail, 20) ? errStats(o, id, L.objLtrail) : null, eC = valid(L.objCtrail, 40) ? errStats(o, id, L.objCtrail, 2, W) : null;
    per.push({
      n,
      ...(pts && { t: Math.round(pts.out[n] * 1e6) / 1e6 }),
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
      // 프레임별 지표(D-082): 영역별 디테일, 이전 자리 오차. 표본이 모자라면(화면 밖·가림·작음) NaN = 무효로 센다.
      // |평균 오차|(_abs: Cb, _abs_v: Cr)는 고르게 한쪽으로 남은 잔상에 민감하지만 같은 프레임 안 양·음 오차가 상쇄된다 — 판정은 픽셀별 절대 오차 평균·RMS(_mae·_rms)를 함께 쓴다(D-083)
      objL_trail_abs: eL ? Math.abs(meanIn(o.y, L.objLtrail) - meanIn(id.y, L.objLtrail)) : NaN,
      objL_trail_mae: eL ? eL.mae : NaN, objL_trail_rms: eL ? eL.rms : NaN, objL_trail_px: eL ? eL.n : 0,
      objC_trail_abs: eC ? Math.abs(meanIn(o.u, L.objCtrail, 2, W) - meanIn(id.u, L.objCtrail, 2, W)) : NaN,
      objC_trail_abs_v: eC ? Math.abs(meanIn(o.v, L.objCtrail, 2, W) - meanIn(id.v, L.objCtrail, 2, W)) : NaN,
      objC_trail_mae: eC ? eC.mae : NaN, objC_trail_rms: eC ? eC.rms : NaN, objC_trail_px: eC ? eC.n : 0,
      face_detail_ref: hfRef(id.y, L.face, W),
      hair_detail: valid(L.hair, 30) ? hfGain(o.y, id.y, L.hair, W) : NaN, hair_detail_ref: valid(L.hair, 30) ? hfRef(id.y, L.hair, W) : NaN,
      text_detail: valid(L.text, 30) ? hfGain(o.y, id.y, L.text, W) : NaN, text_detail_ref: valid(L.text, 30) ? hfRef(id.y, L.text, W) : NaN,
      wall_detail: valid(L.wall, 30) ? hfGain(o.y, id.y, L.wall, W) : NaN, wall_detail_ref: valid(L.wall, 30) ? hfRef(id.y, L.wall, W) : NaN,
    });
  }
  const keys = [...new Set(per.flatMap((r) => Object.keys(r)))].filter((k) => !['n', 't', 'misaligned'].includes(k) && !/_px$|_ref$/.test(k));
  const worst = Object.fromEntries(keys.map((k) => { let b = null; for (const r of per) if (Number.isFinite(r[k]) && (b == null || Math.abs(r[k] - (/(detail|contrast|ratio)/.test(k) ? 1 : 0)) > Math.abs(b.v - (/(detail|contrast|ratio)/.test(k) ? 1 : 0)))) b = { n: r.n, v: Math.round(r[k] * 1000) / 1000 }; return [k, b]; }));
  const fm = per.map((r) => r.face_mean_err).filter(Number.isFinite), mu = fm.reduce((a, b) => a + b, 0) / fm.length;
  return { summary: Object.fromEntries(keys.map((k) => [k, stats(per.map((r) => r[k]))])), worst, flicker_std: Math.round(Math.sqrt(fm.reduce((a, b) => a + (b - mu) ** 2, 0) / fm.length) * 1000) / 1000, per_frame: per };
}

// 프레임별 판정(D-082) — 평균에 묻히지 않게. series: videoMetrics의 per_frame, base: 같은 조합에서 노이즈만 끈 결과(같은 흔들림 변환·같은 자리)의 per_frame.
//   잔상: 문제 = 값 > 기준선 최댓값 + 0.5코드 — 기준선 최댓값 = 잡음·재표본만으로 생기는 정상 최악값(같은 자리·같은 흔들림 변환), 0.5코드 = 반올림 한 단계.
//     지표(D-083): 픽셀별 절대 오차 평균·RMS(휘도, 색차 벡터 Cb·Cr — 부호 상쇄 없음)를 판정에 쓰고, 고르게 한쪽으로 남은 잔상에 민감한 |평균 오차|(휘도·Cb·Cr 따로)도 함께 본다.
//     근거(320×180 검증기 시험, 잡음 σ3·2 기준선): 정상 잡음 20 실현 × 58프레임 × 4지표 중 문제 1개(0.02%), 혼합 부호 잔상은 휘도 ±4~5·색 ±4~6코드부터 잡힌다
//     (그보다 작은 혼합 부호 잔상은 기준선 잡음에 묻힌다 — 한계로 기록, 고른 잔상은 |평균 오차|가 약 2코드부터 잡음).
//   디테일(고주파 투영 이득): 문제 = 전체/기준선 비 < 0.6(한 프레임 고주파 40% 손실 = 눈에 띄는 번짐).
//   대비(물체/둘레): 문제 = 값 < min(0.5, 기준선 최솟값 − 0.2).
//   비교 표본(D-083) = 출력값·같은 번호(n) 기준 프레임의 값·비교 지표(디테일 비)가 모두 유한하고 두 프레임 시각(t, 있으면)이 같을 때만. 아니면 미측정 사유를 센다:
//     output_invalid · flat_reference(이상적 결과에 디테일이 없음 — 디테일 소실 아님) · base_missing · base_invalid · zero_baseline(기준 디테일 ≈ 0 — 비가 뜻 없음) ·
//     ratio_invalid · time_mismatch · misaligned(출력·이상적 결과 시각 불일치). 배열 자리가 아니라 프레임 번호로 짝짓는다.
//   합격 = 비교 표본 ≥ 50% · 문제 프레임 ≤ 비교 표본의 3% · 연속 2프레임 이상 문제 없음. 비교 표본 < 50%면 '미측정'(합격 아님). 미측정 연속 구간도 적는다.
export const FRAME_RULES = {
  objL_trail_mae: { kind: 'ghost' }, objL_trail_rms: { kind: 'ghost' }, objL_trail_abs: { kind: 'ghost' },
  objC_trail_mae: { kind: 'ghost' }, objC_trail_rms: { kind: 'ghost' }, objC_trail_abs: { kind: 'ghost' }, objC_trail_abs_v: { kind: 'ghost' },
  face_detail: { kind: 'detail' }, hair_detail: { kind: 'detail' }, text_detail: { kind: 'detail' }, wall_detail: { kind: 'detail' },
  objL_contrast: { kind: 'contrast' }, objC_contrast: { kind: 'contrast' },
};
const FLAT_REF = 0.5; // 이상적 결과 라플라시안 RMS(코드) 이하 = 평탄(디테일 없음)
const MIN_BASE_DETAIL = 0.05; // 기준 디테일 이득이 이보다 작으면 비가 뜻 없음
const toRanges = (ns) => { const out = []; for (const i of ns) { const l = out.at(-1); if (l && l[1] === i - 1) l[1] = i; else out.push([i, i]); } return out; };
export function frameGate(series, base, rules = FRAME_RULES, { tTol = 0.02 } = {}) {
  const out = {}, byN = new Map(base.map((r) => [r.n, r]));
  for (const [key, { kind }] of Object.entries(rules)) {
    const b = base.filter((r) => !r.misaligned).map((r) => r[key]).filter(Number.isFinite);
    const bmax = b.length ? Math.max(...b) : NaN, bmin = b.length ? Math.min(...b) : NaN;
    const thr = kind === 'ghost' ? bmax + 0.5 : kind === 'contrast' ? Math.min(0.5, bmin - 0.2) : 0.6;
    const rows = series.map((r) => {
      const x = r[key], q = byN.get(r.n), bv = q?.[key];
      let why = null, val = x;
      if (r.misaligned) why = 'misaligned';
      else if (!q) why = 'base_missing';
      else if (q.misaligned) why = 'base_misaligned';
      else if (r.t != null && q.t != null && !(Math.abs(r.t - q.t) <= tTol)) why = 'time_mismatch';
      else if (!Number.isFinite(x)) why = kind === 'detail' && Number.isFinite(r[`${key}_ref`]) && r[`${key}_ref`] <= FLAT_REF ? 'flat_reference' : 'output_invalid';
      else if (!Number.isFinite(bv)) why = 'base_invalid';
      else if (kind === 'detail') { if (!(Math.abs(bv) >= MIN_BASE_DETAIL)) why = 'zero_baseline'; else { val = x / bv; if (!Number.isFinite(val)) why = 'ratio_invalid'; } }
      if (!why && !b.length) why = 'base_invalid';
      return { n: r.n, why, val, bad: !why && (kind === 'ghost' ? val > thr : val < thr) };
    });
    const ok = rows.filter((r) => !r.why);
    let run = 0, longest = 0;
    for (const r of rows) { run = r.bad ? run + 1 : 0; longest = Math.max(longest, run); }
    const badFrames = rows.filter((r) => r.bad).map((r) => r.n), unm = rows.filter((r) => r.why);
    const unmRanges = toRanges(unm.map((r) => r.n));
    const sorted = [...ok].sort((p, q) => (kind === 'ghost' ? q.val - p.val : p.val - q.val));
    const status = ok.length < rows.length / 2 ? 'unmeasured' : longest >= 2 || badFrames.length > Math.max(0, Math.floor(0.03 * ok.length)) ? 'fail' : 'pass';
    out[key] = {
      status, valid: ok.length, frames: rows.length, bad: badFrames.length, longest_run: longest, ranges: toRanges(badFrames),
      worst5: sorted.slice(0, 5).map((r) => [r.n, Math.round(r.val * 1000) / 1000]), compared: kind === 'detail' ? 'ratio_to_base' : 'value',
      threshold: Math.round(thr * 1000) / 1000, baseline: kind === 'ghost' ? { max: bmax } : { min: bmin },
      valid_range: ok.length ? [ok[0].n, ok.at(-1).n] : null,
      unmeasured: unm.length, unmeasured_reasons: Object.fromEntries([...new Set(unm.map((r) => r.why))].map((w) => [w, unm.filter((r) => r.why === w).length])),
      unmeasured_ranges: unmRanges, longest_unmeasured: unmRanges.reduce((m, [a, c]) => Math.max(m, c - a + 1), 0),
    };
  }
  return out;
}

// 실제 최종 출력의 머리 위 경계(D-082): 다섯 효과를 모두 거친 렌더를 디코드해 잰다(ideal은 비교 기준일 뿐 대신하지 않는다).
//   머리 가운데 ±R 열마다 먼저 위쪽 전체(0 ~ 예측 + 8k줄)에서 가장 큰 밝음→어두움 계단(배경 → 머리카락)을 찾고 — 예측 위치 둘레만 보면 실제로 잘려
//   경계가 위로 올라간 출력을 측정 창이 놓쳐 저신뢰로 숨겼다(검증기 시험에서 찾음) — 그 계단 위·아래 줄의 중앙값으로 절반 높이 교차를 부화소로 찾고 열들의 중앙값.
//   경계가 화면 맨 위까지 밀려 위에 배경 줄이 없는데 원본은 경계가 2px 넘게 아래였고 첫 줄이 머리카락 값에 가까우면 손실(boundary_above_frame).
//   불확실도 σ_pos = 열별 교차의 표준편차/√열 수. 오차 범위 = max(0.15px, 3σ_pos) — 0.15px는 잡음 없는 재표본에서 측정한 교차 위치 오차(tests/headroom_v3: 측정 − 식 ≤ 0.1px).
//   손실 = 측정 < 원본 경계 − 오차 범위. 오차 범위는 측정 오차일 뿐이고 실제 손실 허용치는 없다(0px). plan이 없으면(흔들림 끔) 항등 변환 — plan은 찾을 열 위치에만 쓴다.
// D-083: 첫 번째 인물만 재고, 원본 경계가 화면 위 2px 안이면 빼고도 전체 합격이 될 수 있었다 — 고침:
//   · 모든 인물(spec.people — 두 번째 인물이 더 위에 있거나 높이가 교차하는 경우 포함)을 따로 잰다(인물·프레임별 결과).
//   · 경계 위에 배경 줄이 모자라면(원본부터 위에 닿거나 잘림, 출력에서 위로 밀림) 다른 방법: 머리 가운데 세로줄의 안쪽 경계 두 개(spec.people.features —
//     원본 위치는 정답 장면에서 앎)를 출력 픽셀에서 찾아 원본 → 출력 세로 대응 y′ = a·y + b를 재고, 원본 머리 위(위가 잘렸으면 원본 0줄 = 보이던 맨 위)가
//     출력 어디로 갔는지 계산한다. 경계가 하나만 보이면 같은 프레임 다른 인물에서 잰 배율 a(흔들림 보정은 화면 전체 닮음 변환)를 쓴다.
//     불확실도 = 두 경계 측정 σ를 외삽 가중치로 전파, 오차 범위 = max(0.15px × 가중치 크기, 3σ). 두 방법이 다 되는 프레임에서 차이를 기록해 두 번째 방법을 검증한다.
//   · 두 방법 모두 안 되면 그 인물·프레임은 '미측정'(사유 기록) — 손실이 하나라도 있으면 실패, 보호 대상에 미측정이 하나라도 있으면 전체 '미측정'(합격 아님).
//   · 원본에 인물이 아예 안 보이는 프레임(얼굴 아래 끝이 화면 위)은 지킬 헤드룸이 없어 not_in_source로 따로 센다.
// targets: 잴 인물(기본 = 장면의 인물 전부, spec.people). D-084: 수동 경로에서 두 번째 인물을 판정에서 뺐던 protectedIds를 없앴다 — 수동 마스크 선택은 다른 인물의
// 손실·미측정을 무시할 근거가 아니다. 일부 인물만 재면(targets ⊂ 전부) 손실이 없어도 'partial'(전체 보존 합격 아님).
// 안쪽 경계의 대비 하한(배경 잡음 배수). 머리 위 경계(6배)보다 낮다 — 입 경계는 노출 효과가 없으면 8~12코드뿐이라 6배면 잡음 σ1.5에서 자주 빠졌다.
// 4배로 정상 출력(잡음 0·1.5·3, 두 장면, 2,800 인물·프레임) 손실 오판 0, 원본 대비 오차 RMS 0.03~0.21px(최대 0.76px — 오차 범위 안)
const MINC_B = 4;
// 옮긴 창에서 쓸 수 있는 경계 기울기 상한(열당 줄). 머리카락 윗선·얼굴 아래 끝은 옆으로 갈수록 가팔라진다(머리 폭 0.9배에서 1.7~2.7) — 가운데 열 보정 뒤에도
// 남는 열 대응·곡률 오차가 기울기에 비례. 옮긴 창은 머리 위 경계에만 쓴다. 검증기 시험: 기울기 ≈0.6(머리카락 윗선, 가운데에서 0.56배) 정상 측정·3px 손실 검출
const MAX_SLOPE = 1.0;
export function headroomOutput(spec, f, frames, plan, { R = Math.max(3, Math.round(4 * spec.k)), targets = spec.people.map((p) => p.id), srcFrames = null } = {}) {
  const W = f.width, H = f.height, k = spec.k;
  const med = (a) => { const s = [...a].sort((p, q) => p - q); return s.length ? s[s.length >> 1] : NaN; };
  const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
  const rb = Math.max(2, Math.round(2 * k)), rh = Math.max(3, Math.round(3 * k)), rg = Math.max(3, Math.round(4 * k));
  // 원본 점 → 출력 위치(plan 식 — 찾을 위치만)
  const fwd = (n, xs, ys) => { const c = plan ? plan.corr[n] : [0, 0, 0, 0], z = plan ? plan.zoom : 1, s = Math.exp(c[3]) / z, A = Math.cos(c[2]) * s, B = Math.sin(c[2]) * s, det = A * A + B * B, px = xs - c[0] - W / 2, py = ys - c[1] - H / 2; return [(A * px + B * py) / det + W / 2, (-B * px + A * py) / det + H / 2]; };
  // 한 열들에서 세로 계단(pol: +1 아래가 밝음, −1 아래가 어두움)을 [r0, r1] 안에서 가장 큰 곳으로 찾고, 위·아래 중앙값의 절반 높이 교차(부화소)를 열마다 → 중앙값·σ
  const stepAt = (y, xo, r0, r1, pol, Rq = R, minC = 6) => {
    const xs = [], noise = [];
    r0 = Math.max(1, Math.round(r0)); r1 = Math.min(H - 3, Math.round(r1));
    if (r1 < r0) return { why: 'window_outside_frame' };
    // 계단 줄은 열들을 평균한 단면에서 정한다 — 열마다 따로 고르면 넓은 창에서 피부결 같은 질감 계단을 잡는 열이 생겨 중앙값이 0.5~1px 치우쳤다(640×360 검증기 시험)
    const qs = []; for (let q = Math.round(xo) - Rq; q <= Math.round(xo) + Rq; q++) if (q >= 1 && q < W - 1) qs.push(q);
    if (!qs.length) return { why: 'too_few_columns', cols: 0 };
    const avg = (r) => { let s = 0; for (const q of qs) s += y[Math.max(0, Math.min(H - 1, r)) * W + q]; return s / qs.length; };
    let best = -Infinity, rs0 = -1;
    for (let r = r0; r <= r1; r++) { const d = pol * ((avg(r) + avg(r + 1)) / 2 - (avg(r - 2) + avg(r - 1)) / 2); if (d > best) { best = d; rs0 = r; } }
    for (const q of qs) {
      const col = (r) => y[Math.max(0, Math.min(H - 1, r)) * W + q];
      // 이 열의 계단: 평균 단면 계단 ±1줄 안에서
      let bq = -Infinity, rs = -1;
      for (let r = Math.max(1, rs0 - 1); r <= Math.min(H - 3, rs0 + 1); r++) { const d = pol * ((col(r) + col(r + 1)) / 2 - (col(r - 2) + col(r - 1)) / 2); if (d > bq) { bq = d; rs = r; } }
      if (rs < 1 + rb) continue; // 계단 위에 배경 줄이 모자람
      const up = [], dn = [];
      for (let r = Math.max(0, rs - rg - rb); r <= rs - rb; r++) up.push(col(r));
      for (let r = rs; r < Math.min(H, rs + rh); r++) dn.push(col(r));
      for (let r = Math.max(1, rs - rg - rb); r <= rs - rb; r++) noise.push(Math.abs(col(r) - col(r - 1)));
      const a = med(up), b = med(dn), mid = (a + b) / 2;
      if (!(pol * (b - a) > 0)) continue;
      let r = Math.max(1, rs - rb);
      while (r < rs + rh && pol * (col(r) - mid) < 0) r++;
      if (r >= rs + rh || col(r) === col(r - 1)) continue;
      xs.push({ q, x: r - 0.5 + (mid - col(r - 1)) / (col(r) - col(r - 1)), contrast: pol * (b - a) });
    }
    if (xs.length < 5) return { why: 'too_few_columns', cols: xs.length };
    const sn = noise.length ? (med(noise) * 1.4826) / Math.SQRT2 : NaN, contrast = med(xs.map((e) => e.contrast));
    if (!(contrast >= minC * Math.max(sn, 0.5))) return { why: 'low_contrast', contrast };
    const m = med(xs.map((e) => e.x)), sd = Math.sqrt(xs.reduce((a, e) => a + (e.x - m) ** 2, 0) / xs.length);
    // 경계 기울기(열당 줄, 최소제곱) — 옮긴 창에서 가파른 경계(머리 옆쪽)는 열 대응 오차가 세로 오차로 커져 쓰지 않는다(D-084)
    const qm = xs.reduce((a, e) => a + e.q, 0) / xs.length, xm = xs.reduce((a, e) => a + e.x, 0) / xs.length, sxx = xs.reduce((a, e) => a + (e.q - qm) ** 2, 0);
    // 창 가운데는 정수 열(round(xo))이라 기울어진 경계에서는 부화소 가운데 xo의 값과 최대 0.5 × 기울기 차이 — 기울기로 보정
    const slope = sxx ? xs.reduce((a, e) => a + (e.q - qm) * (e.x - xm), 0) / sxx : 0;
    return { y: m + slope * (xo - Math.round(xo)), sigma: sd / Math.sqrt(xs.length), cols: xs.length, contrast, slope };
  };
  const res = Object.fromEntries(targets.map((id) => [id, []]));
  for (let n = 0; n < frames.length; n++) {
    const y = planesOf(frames[n], f).y, per = {};
    for (const id of targets) {
      const P = spec.people.find((p) => p.id === id), F = P.at(n);
      const [hx, hy] = spec.toFrame(F.cx, F.cy - 1.3 * F.ry, n), t0 = Math.max(0, hy), [xo, yo] = fwd(n, hx, t0);
      const row = { n, src_top: r3(hy), predicted: r3(yo), status: 'unmeasured', method: null, measured: null, sigma_px: null, tolerance_px: null, loss_px: null, reason: null };
      per[id] = { row, P, F, hx, hy, t0, xo, yo };
      // 원본 화면 밖으로 완전히 나감(머리카락 포함 머리·얼굴 상자가 화면과 겹치지 않음) — 지킬 헤드룸 없음. 일부라도 보이면 재고, 못 재면 미측정
      { const [x0, y0] = spec.toFrame(F.cx - 1.1 * F.rx, F.cy - 1.3 * F.ry, n), [x1, y1] = spec.toFrame(F.cx + 1.1 * F.rx, F.cy + F.ry, n); if (y1 <= 0 || y0 >= H || x1 <= 0 || x0 >= W) { row.status = 'not_in_source'; row.reason = y1 <= 0 ? 'person_above_frame_in_source' : 'person_outside_frame_in_source'; continue; } }
      const sy = srcFrames ? planesOf(srcFrames[n], f).y : null;
      const sc = plan ? plan.zoom * Math.exp(-plan.corr[n][3]) : 1, rxo = F.rx * spec.cam[n].s * sc; // 출력 px / 원본 px, 출력에서 얼굴 가로 반지름
      // 열 창이 화면 가장자리에 걸려 열이 모자라면(D-084 — 줌·팬으로 머리가 화면 왼쪽 끝에 걸린 두 번째 사람, 원본에도 머리 윗부분은 보임) 창을 화면 안의 머리 쪽으로
      // 옮기고, 원본도 대응 열(이동량 ÷ 배율)에서 같은 방법으로 잰다. 옮긴 열에서는 머리 윗선이 가운데보다 낮으므로 정답 머리 위가 아니라 그 열의 원본 측정과 비교한다.
      // 이동은 머리카락 폭(1.08 × 얼굴 반지름)의 0.9배까지(D-084: 0.6배로는 줌 끝에서 머리 가운데가 화면 밖인 프레임을 못 쟀다), 원본·출력 창 모두 화면 안이어야 한다.
      // 원본 대응 열은 변환을 거꾸로 풀어 정확히 찾는다(출력 열 → 원본 열, 위치 찾기에만 변환식을 씀)
      const srcColOf = (X, yS, x0) => { let xs = x0; for (let it = 0; it < 4; it++) xs += (X - fwd(n, xs, yS)[0]) / sc; return xs; };
      const shiftWin = (xOut, xSrc, Rq, yS = H / 2) => {
        const lo = Math.round(xOut) - Rq, hi = Math.round(xOut) + Rq, d = lo < 1 ? 1 - lo : hi > W - 2 ? W - 2 - hi : 0;
        if (!d || Math.abs(d) > 0.9 * 1.08 * rxo) return null;
        const xs2 = srcColOf(xOut + d, yS, xSrc + d / sc), Rs = Math.max(R, Math.round(Rq / sc));
        return Math.round(xs2) - Rs >= 1 && Math.round(xs2) + Rs <= W - 2 ? { xo: xOut + d, xs: xs2, Rs, d } : null;
      };
      // 1) 배경 → 머리카락 경계(위쪽 전체에서 가장 큰 밝음→어두움 계단). 원본 경계 위에 배경 줄이 rb+1줄보다 적으면 쓰지 않음.
      //    원본 프레임이 있으면 같은 열의 원본 경계도 재 둔다(ref — 옮긴 창의 비교 기준, 그리고 경계·안쪽 경계 쌍으로 배율을 잴 때 원본 쪽 위치)
      if (hy >= rb + 1) {
        let s = stepAt(y, xo, 1, yo + 8 * k, -1), ref = sy ? stepAt(sy, hx, 1, hy + 8 * k, -1) : null, shift = 0;
        if (s.why === 'too_few_columns' && sy) {
          const w = shiftWin(xo, hx, R, t0);
          if (w) { s = stepAt(y, w.xo, 1, yo + 8 * k + 0.2 * F.ry * spec.cam[n].s * sc, -1); ref = stepAt(sy, w.xs, 1, hy + 8 * k + 0.2 * F.ry * spec.cam[n].s, -1, w.Rs); shift = w.d; if (ref.y == null) s = { why: `source_${ref.why}` }; else if (s.y != null && Math.max(Math.abs(s.slope), Math.abs(ref.slope)) > MAX_SLOPE) s = { why: 'steep_edge_in_shifted_window' }; }
        }
        if (s.y != null && s.y - rb >= 1) Object.assign(per[id], { A: { ...s, ref: ref?.y ?? null, refSigma: ref?.sigma ?? 0, shift } }); else per[id].Awhy = s.why || 'boundary_at_frame_top';
      } else per[id].Awhy = 'no_background_above_source_boundary';
      // 2) 안쪽 경계 두 개. 원본 위치는 원본 프레임(srcFrames — 깨끗한 원본)에서 같은 방법으로 잰다(정답 위치 ± 2 + 2k줄에서): 합성 장면의 계단(2×2 표본)·피부결이 만드는
      //    측정 치우침이 원본과 출력에 같이 있어 대응 y′ = a·y + b에서 상쇄된다(정답 위치를 그대로 쓰면 잡음 없이도 최대 0.74px 틀렸다 — 320×180 검증기 시험).
      //    srcFrames가 없으면 이 방법을 쓰지 않는다(no_source_frames — 정답 위치만으로는 치우침이 오차 범위를 넘었다).
      //    출력에서 찾는 창: 변환식이 예측한 출력 위치 ± (0.06H + 2k)(찾을 위치만 — 판정은 픽셀). 원본 위치 ± 0.12H로 넓게 찾으면 옆의 더 강한 경계(얼굴 아래 끝 등)를 잡아
      //    엉뚱한 값이나 거짓 '정상'을 냈다(검증기 시험: 머리를 지운 출력이 ok로 나옴). 잡은 경계는 원본과 같은 방향이고 대비 비가 0.25~5(노출 효과 범위)여야 하며,
      //    두 경계의 배율은 변환식 배율과 5% 안이어야 한다 — 아니면 그 경계는 쓰지 않는다.
      //    D-084: 경계마다 가로 위치 dx(얼굴 반지름 배수)를 둘 수 있다(첫 번째 사람 눈 아래 경계 — 입 경계보다 대비가 두 배쯤 커 노이즈 끈 출력에서도 잡힌다).
      //    둘째 경계부터는 이미 잡은 첫 경계 측정값 + 변환식 간격 ± (5% 간격 + 2k)에서 찾는다(옆 경계 오인을 줄임 — 첫 경계가 실제로 밀렸으면 함께 따라감).
      const fs2 = P.features(F).map(([Yw, pol, hw, dx = 0]) => ({ ys: spec.toFrame(F.cx, Yw, n)[1], xs: spec.toFrame(F.cx + dx * F.rx, Yw, n)[0], pol, RqS: Math.max(R, Math.round(hw * F.rx * spec.cam[n].s)), Rq: Math.max(R, Math.round(hw * F.rx * spec.cam[n].s * sc)) }));
      const got = [], why = [];
      for (const ft of sy ? fs2 : []) {
        if (!(ft.ys > rb + 1 && ft.ys < H - 3)) { why.push('edge_outside_source'); continue; }
        // 안쪽 경계는 열 창을 옆으로 옮기지 않는다(D-084): 곡선 경계(얼굴 아래 끝)는 옆 열에서 원본 위치가 가운데 정답과 달라(교차 장면 98프레임 ≈7px) 원본 탐색 창 ± (2 + 2k)를
        // 벗어나 엉뚱한 계단을 잡았다 — 변환식 그대로 warp한 프레임(실제 손실 0)에서도 4.9px '손실'이 나옴. 화면 밖 열은 빼고 남은 열이 5개 미만이면 미측정
        const xf = fwd(n, ft.xs, ft.ys)[0];
        const q = stepAt(sy, ft.xs, ft.ys - 2 - 2 * k, ft.ys + 2 + 2 * k, ft.pol, ft.RqS, MINC_B);
        if (q.y == null) { why.push(`source_${q.why}`); continue; }
        const ys = q.y, yp = fwd(n, ft.xs, ys)[1], g0 = got[0];
        const c0 = g0 ? g0.yo + (yp - g0.yp) : yp, w = g0 ? 0.05 * Math.abs(yp - g0.yp) + 2 * k : 0.06 * H + 2 * k;
        const s = stepAt(y, xf, c0 - w, c0 + w, ft.pol, ft.Rq, MINC_B);
        if (s.y == null) { why.push(`output_${s.why}`); continue; }
        const cr = s.contrast / q.contrast;
        if (!(cr >= 0.25 && cr <= 5)) { why.push('contrast_mismatch'); continue; }
        got.push({ ys, yo: s.y, yp, sigma: Math.hypot(s.sigma, q.sigma), slope: Math.max(Math.abs(s.slope), Math.abs(q.slope)) });
      }
      got.sort((a, b) => a.ys - b.ys); // 위 → 아래. 배율은 가장 먼 두 경계(맨 위·맨 아래), 외삽은 맨 위 경계에서
      per[id].Bf = got; per[id].Bwhy = why;
    }
    // 프레임 배율 a: 두 경계가 다 잡히고 변환식 배율과 맞는 인물 중 배율 σ가 가장 작은 것(한 경계만 잡힌 인물에 쓴다). σ_a = √(σ₁² + σ₂²)/간격 — 외삽 거리만큼 불확실도에 넣는다
    const scaleOk = (p) => { const g1 = p.Bf[0], g2 = p.Bf.at(-1), a = (g2.yo - g1.yo) / (g2.ys - g1.ys), ap = (g2.yp - g1.yp) / (g2.ys - g1.ys); return Math.abs(a / ap - 1) <= 0.05; };
    const scales = Object.values(per).filter((p) => p.Bf?.length >= 2 && scaleOk(p)).map((p) => { const g1 = p.Bf[0], g2 = p.Bf.at(-1), d = g2.ys - g1.ys; return { a: (g2.yo - g1.yo) / d, sa: Math.hypot(g1.sigma, g2.sigma) / Math.abs(d), d: Math.abs(d), from: 'inner_edges' }; });
    // D-084: 머리 위 경계가 보이는 인물은 (경계, 안쪽 경계) 쌍으로도 배율을 잰다 — 원본·출력 모두 픽셀(경계의 원본 위치 ref = 깨끗한 원본에서 같은 방법), 같은 세로줄.
    // 노이즈를 끈 출력(잡음 σ3)에서는 첫 번째 사람의 입 경계가 자주 안 잡혀(대비 부족) 배율이 없었는데, 두 번째 사람은 경계와 머리카락 → 얼굴 경계가 강하다
    for (const p of Object.values(per)) {
      if (!p.A || p.A.ref == null || p.A.shift || !p.Bf?.length) continue;
      for (const g of p.Bf) {
        const d = g.ys - p.A.ref, a = (g.yo - p.A.y) / d, ap = (g.yp - fwd(n, p.hx, p.A.ref)[1]) / d;
        if (Math.abs(d) >= 8 * k && Math.abs(a / ap - 1) <= 0.05) scales.push({ a, sa: Math.hypot(p.A.sigma, p.A.refSigma, g.sigma) / Math.abs(d), d: Math.abs(d), from: 'boundary+inner_edge' });
      }
    }
    scales.sort((p, q) => p.sa - q.sa);
    const aFrame = scales[0] ?? null;
    for (const id of targets) {
      const p = per[id], row = p.row;
      if (row.status === 'not_in_source') { res[id].push(row); continue; }
      let B = null;
      if (p.Bf?.length >= 2 && !scaleOk(p)) p.Bwhy.push('scale_inconsistent');
      else if (p.Bf?.length) {
        const g1 = p.Bf[0], g2 = p.Bf.length > 1 ? p.Bf.at(-1) : undefined, a = g2 ? (g2.yo - g1.yo) / (g2.ys - g1.ys) : aFrame?.a;
        if (Number.isFinite(a)) {
          const est = g1.yo + a * (p.t0 - g1.ys);
          let sig, fl;
          if (g2) { const r = (p.t0 - g1.ys) / (g2.ys - g1.ys); sig = Math.sqrt((1 - r) ** 2 * g1.sigma ** 2 + r ** 2 * g2.sigma ** 2); fl = 0.15 * Math.hypot(1 - r, r); }
          else { const d = Math.abs(p.t0 - g1.ys); sig = Math.hypot(g1.sigma, d * aFrame.sa); fl = 0.15 * Math.hypot(1, (d * Math.SQRT2) / aFrame.d); } // 배율을 다른 인물에서 가져옴 — 그 배율 오차를 외삽 거리로
          B = { y: est, sigma: sig, floor: fl, a, features: p.Bf.length, scaleFrom: g2 ? 'own_inner_edges' : aFrame.from };
        }
      }
      row.method = p.A ? 'boundary' : B ? 'inner_edges' : null;
      // 옮긴 창(shift ≠ 0)은 원본도 그 열에서 쟀으므로 비교 기준 = 그 원본 측정(ref), 불확실도 = 두 측정 σ를 합침
      if (p.A) { const sg = p.A.shift ? Math.hypot(p.A.sigma, p.A.refSigma) : p.A.sigma; row.measured = r3(p.A.y); row.sigma_px = r3(sg); row.tolerance_px = r3(Math.max(p.A.shift ? 0.15 * Math.SQRT2 : 0.15, 3 * sg)); if (p.A.shift) { row.method_detail = 'boundary_shifted'; row.column_shift_px = p.A.shift; row.ref_top = r3(p.A.ref); } }
      else if (B) { row.measured = r3(B.y); row.sigma_px = r3(B.sigma); row.tolerance_px = r3(Math.max(B.floor, 3 * B.sigma)); row.scale = r3(B.a); row.edges = B.features; row.scale_from = B.scaleFrom; row.edge_slopes = p.Bf.map((g) => r3(g.slope)); }
      if (B) { row.inner_edges_est = r3(B.y); row.inner_edges_sigma = r3(B.sigma); }
      if (p.A && B && !p.A.shift) row.inner_edges_minus_boundary = r3(B.y - p.A.y); // 두 방법 일치 확인(옮긴 창은 비교 기준이 달라 뺌)
      if (row.measured == null) { row.reason = [p.Awhy, !srcFrames ? 'no_source_frames' : p.Bwhy.includes('scale_inconsistent') ? 'scale_inconsistent' : p.Bf?.length ? 'scale_unavailable' : `inner_edges_not_found(${[...new Set(p.Bwhy)].join(',')})`].filter(Boolean).join('+'); res[id].push(row); continue; }
      const lossPx = (p.A?.shift ? p.A.ref : p.t0) - row.measured;
      row.loss_px = r3(Math.max(0, lossPx));
      row.status = lossPx > row.tolerance_px ? 'loss' : 'ok';
      res[id].push(row);
    }
  }
  // 안쪽 경계 방법의 실측 오차(D-083): 같은 출력·같은 인물에서 두 방법이 다 된 프레임의 |차이| 최댓값. 실제 다섯 효과 렌더에서는 이 차이가 1px 넘게 나왔다
  // (노출·재표본이 경계 둘레 밝기를 바꿈 — 검증기 시험 장면보다 큼). 손실 > max(오차 범위, 실측 오차)면 손실, 오차 범위는 넘지만 실측 오차 안이면 '불확실' = 미측정
  // (손실일 수도 있어 합격으로 세지 않는다). 두 방법이 함께 된 프레임이 10개 미만이면 실측 오차를 모르므로 오차 범위를 넘는 것은 모두 불확실.
  for (const id of targets) {
    const ag = res[id].map((r) => r.inner_edges_minus_boundary).filter((v) => v != null), eCal = ag.length >= 10 ? Math.max(...ag.map(Math.abs)) : Infinity;
    for (const r of res[id]) if (r.method === 'inner_edges' && r.status === 'loss' && !(r.loss_px > eCal)) { r.status = 'unmeasured'; r.reason = 'within_inner_edges_error'; r.inner_edges_error_px = Number.isFinite(eCal) ? r3(eCal) : null; }
  }
  const sumT = (id) => {
    const rows = res[id], st = (s) => rows.filter((r) => r.status === s), loss = st('loss'), un = st('unmeasured'), ok = st('ok'), agree = rows.map((r) => r.inner_edges_minus_boundary).filter((v) => v != null);
    const measured = rows.filter((r) => r.measured != null), gone = st('not_in_source');
    return {
      // 모든 프레임에서 원본에 안 보이면 not_in_source(지킬 헤드룸 없음) — 화면 안에서 못 잰 것(unmeasured)과 구분
      status: loss.length ? 'fail' : gone.length === rows.length ? 'not_in_source' : un.length || !ok.length ? 'unmeasured' : 'pass',
      ok: ok.length, loss: loss.map((r) => r.n), unmeasured: un.map((r) => r.n), unmeasured_ranges: toRanges(un.map((r) => r.n)), not_in_source: gone.length, not_in_source_ranges: toRanges(gone.map((r) => r.n)),
      by_method: { boundary: rows.filter((r) => r.method === 'boundary').length, inner_edges: rows.filter((r) => r.method === 'inner_edges').length },
      worst_margin_px: measured.length ? r3(Math.min(...measured.map((r) => r.measured - Math.max(0, r.src_top)))) : null,
      max_loss_px: loss.length ? Math.max(...loss.map((r) => r.loss_px)) : 0,
      reasons: Object.fromEntries([...new Set(un.map((r) => r.reason))].map((x) => [x, un.filter((r) => r.reason === x).length])),
      method_agreement_px: agree.length ? { n: agree.length, mean: r3(agree.reduce((a, b) => a + b, 0) / agree.length), max_abs: r3(Math.max(...agree.map(Math.abs))) } : null,
      rows,
    };
  };
  // 전체 판정(D-084): 잰 인물 모두 — 한 명이라도 손실이면 실패, 화면 안에서 못 잰 인물·프레임이 있으면 미측정. 일부 인물만 쟀으면 손실이 없어도 'partial'(합격 아님)
  const T = Object.fromEntries(targets.map((id) => [id, sumT(id)])), P = Object.values(T), all = spec.people.every((p) => targets.includes(p.id));
  const lossN = [...new Set(P.flatMap((t) => t.loss))].sort((a, b) => a - b), unN = P.reduce((a, t) => a + t.unmeasured.length, 0), okN = P.reduce((a, t) => a + t.ok, 0);
  const wm = P.map((t) => t.worst_margin_px).filter((v) => v != null);
  return {
    status: lossN.length ? 'fail' : unN || !okN ? 'unmeasured' : all ? 'pass' : 'partial', all_people: all, people: targets,
    ok: okN, loss: lossN, unmeasured: unN, measurable: P.reduce((a, t) => a + t.rows.length - t.not_in_source, 0), not_in_source: P.reduce((a, t) => a + t.not_in_source, 0),
    worst_margin_px: wm.length ? Math.min(...wm) : null, reasons: Object.fromEntries(Object.entries(T).flatMap(([id, t]) => Object.entries(t.reasons).map(([r, c]) => [`${id}:${r}`, c]))),
    targets: T,
  };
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
// crossing: 두 번째 사람이 일어서 첫 번째보다 위로(synthSpec) — 다인물·높이 교차·원본부터 잘린 머리를 실제 최종 출력 경로에서 본다(D-083)
export async function evaluateSynth(dir, { stabV4 = false, W = 640, H = 360, N = 100, vfr = false, vStart = 0, aStart = 0, sr = SR, variants = 'full', pictures = true, metrics = true, log = console.log, keep = false, crossing = false } = {}) {
  const settings = structuredClone(SYNTH_SETTINGS);
  if (stabV4) settings.stab.algorithm = STAB_ALGORITHM_V4;
  const spec = synthSpec({ W, H, N, crossing });
  const noisy = await makeSynthClip(dir, spec, { name: 'synth', vfr, vStart, aStart, sr });
  const clean = await makeSynthClip(dir, spec, { name: 'synth_clean', noise: [0, 0], vfr, vStart, aStart, sr, audio: noisy.audio });
  const info = await inspect(noisy.file), f = noisy.f;
  const shaBefore = await sha256File(noisy.file);
  const analysis = await analyzeShake(noisy.file, info.video[0], { totalFrames: N });
  const noisePause = noisy.audio.marks.pauses.find(([a, b]) => b - a >= 0.25) || null;
  const src = await rawFrames(noisy.file, f);
  const sets = { all: ['audio', ...VIDEO_FX] };
  if (variants === 'full') { for (const k of VIDEO_FX) sets[`only_${k}`] = [k]; for (const k of ['audio', ...VIDEO_FX]) sets[`all-${k}`] = sets.all.filter((x) => x !== k); }
  else if (variants === 'headroom') sets['all-dn'] = sets.all.filter((x) => x !== 'dn');
  else for (const k of ['audio', 'dn']) sets[`all-${k}`] = sets.all.filter((x) => x !== k);
  if (variants !== 'light') sets.all_autoheads = sets.all.filter((x) => x !== 'audio'); // 두 사람 + 검출 유실(자동 검출 경로)
  const autoOf = (name) => name === 'all_autoheads' || name === 'base_all_autoheads';
  // 프레임별 판정의 기준선(D-083): 노이즈를 켠 조합마다 같은 영상 조합에서 노이즈만 끈 렌더(같은 흔들림 변환·같은 자리). 이미 있으면 그것, 없으면 base_<이름>을 더 렌더
  // (음성은 영상 지표와 무관해 뺀다). 영상 효과가 노이즈뿐이면 기준선 = 효과 없는 잡음 원본
  const vidKey = (name, on) => on.filter((k) => VIDEO_FX.includes(k)).sort().join('+') + (autoOf(name) ? '@auto' : '');
  const baseOf = {};
  if (metrics) for (const [name, on] of Object.entries(sets)) {
    if (!on.includes('dn')) continue;
    const want = on.filter((k) => VIDEO_FX.includes(k) && k !== 'dn');
    if (!want.length) { baseOf[name] = 'source'; continue; }
    const key = vidKey(name, want), hit = Object.entries(sets).find(([nm, o]) => !o.includes('dn') && vidKey(nm, o) === key);
    if (hit) baseOf[name] = hit[0]; else { sets[`base_${name}`] = want; baseOf[name] = `base_${name}`; }
  }
  const analysisFails = analysis.motion.filter((m) => m[4]).length;
  const report = { analysis: { fails: analysisFails, units: analysis.motion.length }, spec: { W, H, N, fps: spec.fps, vfr, vStart, aStart, sr, noise_codes: [3, 2], truth: spec.truth, crossing }, settings, source: { file: noisy.file, sha256: shaBefore }, renders: {}, video: {}, audio: {}, frame_gate_baselines: baseOf };
  const outs = {};
  for (const [name, on] of Object.entries(sets)) {
    const p = await synthProject(noisy.file, spec, on, { settings, analysis, noisePause, autoHeads: autoOf(name) });
    const out = path.join(dir, `${name}.mkv`);
    const t0 = performance.now();
    const rep = await renderProject(p, out, { overwrite: true, ...(name === 'all' && { removedOutput: path.join(dir, 'audio_removed_all.wav') }) });
    const vOn = on.filter((k) => VIDEO_FX.includes(k));
    const chain = vOn.length ? await videoChainSetup(p, p.clips[0], info, { strict: true, anchors: false }) : null;
    outs[name] = { p, out, rep, on, plan: chain?.steps.stabilize?.plan || null, pts: await videoTimestamps(out) };
    report.renders[name] = { on, ms: Math.round(performance.now() - t0), frames: rep.frame_check?.output ?? null, timestamps: rep.frame_check?.timestamps ?? null, audio: rep.frame_check?.audio ?? null, separation: rep.separation?.runs?.map((r) => ({ channel: r.channel, engine: r.engine, version: r.version, cache: r.cache })) ?? null, combo: rep.video_combo && { new: rep.video_combo.new_clipped_pct, face: rep.video_combo.face, worst: rep.video_combo.frames }, headroom: outs[name].plan?.headroom && { ...outs[name].plan.headroom, limited_ranges: undefined }, excluded: outs[name].plan?.excluded ?? null, pipeline: rep.pipeline, warnings: rep.warnings.map((w) => w.code) };
    log(`렌더 ${name}: ${report.renders[name].ms}ms`);
  }
  // 이상적 결과: 깨끗한 원본 + 같은 효과에서 노이즈만 뺌(같은 흔들림 분석 → 같은 계획)
  const ideal = {};
  for (const [name, o] of Object.entries(outs)) {
    const vOn = o.on.filter((k) => VIDEO_FX.includes(k) && k !== 'dn');
    const key = (vOn.join('+') || 'none') + (autoOf(name) ? '@auto' : '');
    if (!ideal[key]) {
      if (!vOn.length) { ideal[key] = await rawFrames(clean.file, f); ideal[key].pts = await videoTimestamps(clean.file); }
      else {
        const p = await synthProject(clean.file, spec, vOn, { settings, analysis, autoHeads: autoOf(name) }), out = path.join(dir, `ideal_${key}.mkv`);
        await renderProject(p, out, { overwrite: true });
        ideal[key] = await rawFrames(out, f);
        ideal[key].pts = await videoTimestamps(out);
        // 같은 흔들림 계획인지(같은 분석·마스크·값이면 같아야 한다)
        if (vOn.includes('stab')) ideal[key].plan = (await videoChainSetup(p, p.clips[0], await inspect(clean.file), { strict: true, anchors: false })).steps.stabilize.plan;
      }
    }
    o.ideal = ideal[key];
    if (o.plan) report.renders[name].ideal_plan_same = JSON.stringify(o.plan.corr) === JSON.stringify(ideal[key].plan?.corr) && o.plan.zoom === ideal[key].plan?.zoom;
  }
  // 기준선: 효과 없는 잡음 원본 vs 깨끗한 원본(측정 자체의 바닥 — 반올림·잡음)
  const cleanFrames = await rawFrames(clean.file, f);
  // 실제 최종 출력 헤드룸 검사 — 렌더 판정과 시험(손상 사본 확인)이 같은 호출을 쓰게 한 곳에(D-084)
  const outputHeadroom = (frames, plan) => headroomOutput(spec, f, frames, plan, { srcFrames: cleanFrames });
  // metrics=false: 큰 화면(1080p·4K) 헤드룸 확인용 — 영역별 화질 지표(프레임마다 영역 표시를 그림)는 건너뛰고 헤드룸·의도 동작만
  const srcPts = await videoTimestamps(noisy.file), cleanPts = await videoTimestamps(clean.file);
  let srcSeries = null;
  if (metrics) { report.video.source = videoMetrics(spec, f, src, cleanFrames, src, null, { pts: { out: srcPts, ideal: cleanPts, src: srcPts } }); srcSeries = report.video.source.per_frame; delete report.video.source.per_frame; }
  for (const [name, o] of Object.entries(outs)) {
    if (!o.on.some((k) => VIDEO_FX.includes(k))) continue;
    const frames = await rawFrames(o.out, f);
    report.video[name] = metrics ? videoMetrics(spec, f, frames, o.ideal, src, o.plan, { pts: { out: o.pts, ideal: o.ideal.pts, src: srcPts } }) : {};
    if (o.plan) {
      // 최종 변환 식 + 최종 렌더 픽셀(이상적 결과)의 머리 위 경계
      let worst = Infinity;
      o.plan.corr.forEach((c, i) => { const hp = headroomPair(c, o.plan.zoom, o.plan.heads[i], W, H); if (hp) worst = Math.min(worst, (hp.out - hp.orig) * H); });
      const px = headroomPixels(spec, f, o.ideal, o.plan);
      const m = px.filter((r) => r.measured != null && r.src_top >= 2);
      // 실제 최종 출력(D-082) — 이 렌더 파일을 디코드한 프레임으로. ideal 측정은 비교용으로 따로 남긴다.
      // 인물마다(D-083), 판정 대상 = 장면의 인물 전부(D-084 — 수동 경로도 두 번째 사람의 손실·미측정을 전체 판정에 넣는다)
      report.video[name].headroom_output = outputHeadroom(frames, o.plan);
      // 검증기 자체 점검(D-084): 깨끗한 원본을 같은 변환식으로 warp한 프레임 — 기하가 변환식 그대로라 실제 손실 0. 여기서 손실이 나오면 측정 결함(오탐)
      { const g = outputHeadroom(cleanFrames.map((b, i) => warpFrame(b, f, o.plan, i)), o.plan); report.video[name].headroom_geometry_check = { status: g.status, loss: g.loss, unmeasured: g.unmeasured, by_target: Object.fromEntries(Object.entries(g.targets).map(([id, t]) => [id, { loss: t.loss, unmeasured: t.unmeasured_ranges }])) }; }
      report.video[name].headroom = { formula_violations: o.plan.headroom.violations, formula_lost_units: o.plan.headroom.lost_units, formula_worst_px: Math.round(worst * 1e6) / 1e6, pixel_measured_frames: m.length, pixel_worst_margin_px: m.length ? Math.round(Math.min(...m.map((r) => r.measured - r.src_top)) * 1000) / 1000 : null, pixel_worst_frame: m.length ? m.reduce((a, b) => (b.measured - b.src_top < a.measured - a.src_top ? b : a)).n : null, top_frames: px.filter((r) => r.src_top < 2).map((r) => ({ n: r.n, src_top: Math.round(r.src_top * 100) / 100, predicted: Math.round(r.predicted * 100) / 100, top_row: r.top_row })) };
      // 의도 동작: 진짜 구간과 자동 판정 비교, 틸트 구간에서 출력 머리 위치 이동 = 원본 이동 × 확대(보정이 의도한 움직임을 지우지 않음)
      const t = spec.truth.tilt, srcMove = spec.headTop(t[1])[1] - spec.headTop(t[0])[1], outMove = px[t[1]].predicted - px[t[0]].predicted;
      // 걷기 떨림이 얼마나 남는가: 분석한 누적 경로 − 보정, 0.25초 평균을 뺀 빠른 성분 RMS(px) — 원본(보정 0)과 비교. 의도 동작 구간은 뺀다
      const hp = (d) => { const c = []; let acc = 0; analysis.motion.forEach((m, i) => { acc = i && !m[4] ? acc + m[d] : 0; c.push(acc); }); const res = (corr) => { const out = c.map((v, i) => v - corr(i)); let e = 0, k = 0; for (let i = 3; i < out.length - 3; i++) { if (o.plan.excluded.auto.some(([a, b]) => i >= a - 3 && i <= b + 3)) continue; let m = 0; for (let j = i - 3; j <= i + 3; j++) m += out[j]; e += (out[i] - m / 7) ** 2; k++; } return Math.round(Math.sqrt(e / k) * 100) / 100; }; return { source: res(() => 0), output: res((i) => o.plan.corr[i][d]) }; };
      report.video[name].shake_residual_px = { x: hp(0), y: hp(1) };
      report.video[name].intent = { truth: spec.truth, detected: o.plan.excluded.auto, tilt_move_src_px: Math.round(srcMove * 100) / 100, tilt_move_out_px: Math.round(outMove * 100) / 100, tilt_ratio_over_zoom: Math.round((outMove / (srcMove * o.plan.zoom)) * 1000) / 1000, zoom: o.plan.zoom };
    }
  }
  // 프레임별 판정(D-082): 전체 vs 같은 조합에서 노이즈만 끈 결과(같은 흔들림 변환·같은 자리, 잡음만의 정상 최악값)
  // D-083: 노이즈를 켠 모든 조합(전체·단독·하나씩 끔·자동 검출)을 각자의 기준선과. frame_gates = 전체(예전 이름 유지)
  report.video.frame_gates_by_variant = {};
  for (const [name, b] of Object.entries(baseOf)) {
    const s = report.video[name]?.per_frame, bs = b === 'source' ? srcSeries : report.video[b]?.per_frame;
    report.video.frame_gates_by_variant[name] = s && bs ? { baseline: b, gates: frameGate(s, bs) } : { baseline: b, gates: null, why: 'series_missing' };
  }
  if (report.video.frame_gates_by_variant.all?.gates) report.video.frame_gates = report.video.frame_gates_by_variant.all.gates;
  // 노이즈가 디테일을 얼마나 남기는가: 같은 조합에서 노이즈를 켠 것 / 끈 것(이상적 결과 기준 고주파 투영 이득의 비 — 반올림 바닥이 지워진다)
  if (report.video.all?.summary && report.video['all-dn']?.summary) report.video.denoise_detail_retention = Math.round((report.video.all.summary.face_detail.mean / report.video['all-dn'].summary.face_detail.mean) * 1000) / 1000;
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
  return keep ? { report, outs, info, f, spec, files: { noisy: noisy.file, clean: clean.file }, outputHeadroom, decode: (file) => rawFrames(file, f) } : report;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const out = path.resolve(opt('--out', 'test-media/integ-synth'));
  // 이전 결과를 덮어쓰지 않는다(D-083) — 같은 폴더에 report.json이 있으면 멈춤. 새 폴더를 주거나 --overwrite
  if (fs.existsSync(path.join(out, 'report.json')) && !argv.includes('--overwrite')) { console.error(`이미 결과가 있음: ${path.join(out, 'report.json')} — 다른 --out을 주거나 --overwrite`); process.exit(2); }
  const [W, H] = opt('--size', '640x360').split('x').map(Number);
  const t0 = performance.now();
  // 실행 기록: 명령·코드 버전(git 커밋 + 미커밋 여부 + 이 평가 도구 SHA-256)·Node
  const self = fileURLToPath(import.meta.url), git = async (...a) => (await run('git', ['-C', path.resolve(path.dirname(self), '..'), ...a])).stdout.toString().trim();
  const runInfo = { argv, at: new Date().toISOString(), node: process.version, git_head: await git('rev-parse', 'HEAD').catch(() => null), git_dirty: (await git('status', '--porcelain').catch(() => '')).length > 0, integ_synth_sha256: await sha256File(self) };
  const rep = await evaluateSynth(out, { stabV4: argv.includes('--stab-v4'), W, H, N: Number(opt('--frames', 100)), variants: opt('--variants', 'full'), metrics: !argv.includes('--no-metrics'), pictures: !argv.includes('--no-pictures'), vfr: argv.includes('--vfr'), vStart: Number(opt('--vstart', 0)), aStart: Number(opt('--astart', 0)), sr: Number(opt('--sr', SR)), crossing: argv.includes('--crossing'), log: (...a) => console.log(new Date().toISOString().slice(11, 19), ...a) });
  rep.run = runInfo;
  rep.total_ms = Math.round(performance.now() - t0);
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(rep, null, 2));
  console.log(JSON.stringify({ out, ms: rep.total_ms, source_unchanged: rep.source.unchanged }));
}
