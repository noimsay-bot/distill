// 얼굴 자동 마스크 (DEVELOPMENT_SPEC F-03 "영역 추적 보조 — 마스킹만 수행") — 'nrs-face-track-1'
//
// - 얼굴 위치 찾기: Windows 내장 Windows.Media.FaceAnalysis.FaceDetector(운영체제 구성 요소, 기기 안에서만 동작).
//   얼굴의 사각 위치만 받는다. 신원 판별·특징점·표정 분석을 하지 않고, 결과는 마스크 모양으로만 쓴다.
//   픽셀을 만들거나 바꾸지 않는다(보정은 기존 노출 효과가 원본 픽셀로 한다).
// - 검출용 영상: ffmpeg로 줄인 회색 프레임. 역광으로 어두운 얼굴도 찾도록 검출용 사본에만 밝기 감마를 건다(원본·결과와 무관).
// - 추적: 기준 프레임에서 고른 얼굴(클릭한 지점을 포함하는 얼굴, 없으면 가장 큰 얼굴)에서 앞뒤로 같은 얼굴을 이어 붙인다
//   (겹침 IoU 또는 중심 거리). 못 찾으면 마지막 위치를 유지하고 그 구간을 "추적 유실"로 알린다 — 틀린 대상에 옮겨 붙지 않는다.
// - 마스크: 얼굴 사각형 → 이마·턱까지 덮는 타원 키프레임. 흔들림을 줄이려고 3점 중앙값 + 3점 평균으로 다듬는다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EngineError, requireTool } from './tools.mjs';

export const FACE_ALGORITHM = 'nrs-face-track-1';
const DW = 960; // 검출 폭(px)

export const faceDetectorAvailable = () => process.platform === 'win32';

// ---------------------------------------------------------------- Windows 얼굴 검출(PowerShell 5.1 + WinRT)
// 입력: 회색 프레임을 이어 붙인 raw 파일(w×h 바이트씩), 출력: 줄마다 "번호 x,y,w,h;x,y,w,h"
const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Media.FaceAnalysis.FaceDetector, Windows.Media, ContentType = WindowsRuntime]
[void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); [void]$task.Wait(-1); $task.Result }
$path = $env:NRS_FACE_RAW; $w = [int]$env:NRS_FACE_W; $h = [int]$env:NRS_FACE_H
$det = Await ([Windows.Media.FaceAnalysis.FaceDetector]::CreateAsync()) ([Windows.Media.FaceAnalysis.FaceDetector])
$min = New-Object Windows.Graphics.Imaging.BitmapBounds
$size = $w * $h
$fs = [IO.File]::OpenRead($path)
$seg = New-Object byte[] $size
$i = 0
$listType = [System.Collections.Generic.IList[Windows.Media.FaceAnalysis.DetectedFace]]
while ($fs.Read($seg, 0, $size) -eq $size) {
  $buf = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($seg)
  $bmp = [Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer($buf, [Windows.Graphics.Imaging.BitmapPixelFormat]::Gray8, $w, $h)
  $faces = Await ($det.DetectFacesAsync($bmp)) $listType
  $parts = @($faces | ForEach-Object { '{0},{1},{2},{3}' -f $_.FaceBox.X, $_.FaceBox.Y, $_.FaceBox.Width, $_.FaceBox.Height })
  [Console]::Out.WriteLine("$i " + ($parts -join ';'))
  $bmp.Dispose()
  $i++
}
$fs.Close()
`;

// raw: 회색 프레임(w×h 바이트씩)을 이어 붙인 파일, count: 프레임 수. 반환: 프레임마다 [{x, y, w, h}] (검출 영상 px)
export async function detectFacesFile(raw, count, w, h, { signal, onProgress } = {}) {
  if (!faceDetectorAvailable()) throw new EngineError('FACE_UNSUPPORTED', '얼굴 자동 마스크는 Windows에서만 지원합니다(Windows 내장 얼굴 검출기 사용).', 3);
  const res = Array.from({ length: count }, () => []);
  if (!count) return res;
  let got = 0;
  // 스크립트는 파일로 실행한다(-Command - 로 표준입력에 넣으면 여러 줄 구문이 실행되지 않고 조용히 끝난다)
  const script = raw + '.ps1';
  fs.writeFileSync(script, PS_SCRIPT);
  try {
    await new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal,
        env: { ...process.env, NRS_FACE_RAW: raw, NRS_FACE_W: String(w), NRS_FACE_H: String(h) },
      });
      let pend = '', se = '';
      const line = (l) => {
        const m = l.match(/^(\d+) ?(.*)$/);
        if (!m || Number(m[1]) >= count) return;
        const i = Number(m[1]);
        got++;
        res[i] = m[2] ? m[2].split(';').map((t) => { const [x, y, bw, bh] = t.split(',').map(Number); return { x, y, w: bw, h: bh }; }).filter((q) => q.w > 0 && q.h > 0) : [];
        onProgress?.((i + 1) / count);
      };
      p.stdout.on('data', (d) => { pend += d; const ls = pend.split(/\r?\n/); pend = ls.pop(); ls.forEach(line); });
      p.stderr.on('data', (d) => (se = (se + d).slice(-2000)));
      p.on('error', reject);
      p.on('close', (code) => { if (pend) line(pend); code === 0 ? resolve() : reject(new EngineError('FACE_DETECT_FAILED', `얼굴 검출 실패: ${se.trim().slice(-400) || code}`, 5)); });
    });
  } finally {
    fs.rmSync(script, { force: true });
  }
  // 줄이 하나도 오지 않았으면 검출기가 실행되지 않은 것 — 얼굴 없음으로 보지 않는다
  if (!got) throw new EngineError('FACE_DETECT_FAILED', '얼굴 검출기가 결과를 내지 않았습니다.', 5);
  return res;
}

// 메모리 프레임용(시험·한 장): 임시 파일로 써서 검출
export async function detectFaces(frames, w, h, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-face-'));
  try {
    const raw = path.join(dir, 'frames.gray');
    fs.writeFileSync(raw, Buffer.concat(frames.map((x) => Buffer.from(x.buffer, x.byteOffset, x.byteLength))));
    return await detectFacesFile(raw, frames.length, w, h, opts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 검출용 밝기 보정: 중앙값을 약 45%로 올리는 감마(밝은 화면은 그대로). 검출에만 쓰는 사본이다.
export function detectionGamma(img) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < img.length; i += 7) hist[img[i]]++;
  let n = 0, total = 0;
  for (const c of hist) total += c;
  let med = 0;
  for (; med < 255; med++) { n += hist[med]; if (n >= total / 2) break; }
  const m = Math.max(4, med) / 255;
  const g = Math.max(0.35, Math.min(1, Math.log(0.45) / Math.log(m)));
  if (g >= 0.999) return img;
  const lut = Uint8Array.from({ length: 256 }, (_, v) => Math.round(255 * (v / 255) ** g));
  return img.map((v) => lut[v]);
}

// 원본을 줄인 회색 프레임을 step 간격으로 읽는다(프레임 번호 = 디코드 순서, 마스크 키프레임과 같은 번호)
function grayFrames(file, v, step, maxFrames, onFrame, signal) {
  return new Promise((resolve, reject) => {
    const dh = Math.max(16, Math.round((v.height * DW) / v.width / 4) * 4);
    const vf = `select='not(mod(n\\,${step}))',scale=${DW}:${dh}:flags=area,format=gray`;
    const args = ['-v', 'error', '-nostdin', '-i', file, '-map', `0:${v.index}`, '-vf', vf, '-fps_mode', 'passthrough', '-frames:v', String(maxFrames), '-f', 'rawvideo', 'pipe:1'];
    const p = spawn(requireTool('ffmpeg'), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    const size = DW * dh;
    let pend = Buffer.alloc(0), err = '', k = 0;
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    p.stdout.on('data', (d) => {
      pend = pend.length ? Buffer.concat([pend, d]) : d;
      while (pend.length >= size) {
        onFrame(k * step, new Uint8Array(pend.subarray(0, size)));
        pend = pend.subarray(size);
        k++;
      }
    });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ w: DW, h: dh }) : reject(new EngineError('DECODE_FAILED', `얼굴 검출용 디코드 실패: ${err.slice(-300)}`, 5))));
  });
}

// 흔들림 헤드룸 보호용(D-077): 클립 전체에서 얼굴 상자만 찾는다(모든 사람, 신원 판별 없음). 반환 { detector, step, samples: [{ n, boxes: [[x, y, w, h] 0~1] }] }
// 검출하지 못한 표본은 boxes = [] — 흔들림 계획은 이것을 '인물 없음'이 아니라 '확인 불가'로 다룬다
export async function detectHeads(file, v, { totalFrames = 0, signal, onProgress } = {}) {
  const fps = v.fps_num && v.fps_den ? v.fps_num / v.fps_den : 30;
  const MAX = 900, step = Math.max(1, Math.round(fps / 6), totalFrames ? Math.ceil(totalFrames / MAX) : 1);
  const samples = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-head-'));
  try {
    const raw = path.join(dir, 'frames.gray');
    const fd = fs.openSync(raw, 'w');
    let dims;
    try {
      dims = await grayFrames(file, v, step, MAX, (n, img) => { samples.push({ n, boxes: [] }); fs.writeSync(fd, detectionGamma(img)); }, signal);
    } finally { fs.closeSync(fd); }
    const r = await detectFacesFile(raw, samples.length, dims.w, dims.h, { signal, onProgress });
    r.forEach((boxes, i) => (samples[i].boxes = boxes.map((b) => [b.x / dims.w, b.y / dims.h, b.w / dims.w, b.h / dims.h].map((x) => Math.round(x * 1e4) / 1e4))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { detector: `${FACE_ALGORITHM} Windows.Media.FaceAnalysis`, step, samples };
}

// ---------------------------------------------------------------- 추적
const iou = (a, b) => {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  const i = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  return i / (a.w * a.h + b.w * b.h - i);
};
// 이전 상자와 같은 얼굴로 볼 만한 후보: 겹침 0.2 이상, 또는 중심이 반경 안이고 크기 비가 1.6배 이내.
// 반경 = 얼굴 폭 × (0.5 + 0.1 × 놓친 횟수), 최대 1.5배 — 잠깐 돌아선 얼굴은 다시 잡고, 멀리 있는 다른 사람은 잡지 않는다
function associate(prev, cands, miss = 0) {
  const R = prev.w * Math.min(1.5, 0.5 + 0.1 * miss);
  let best = null, bs = 0;
  for (const c of cands) {
    const d = Math.hypot(c.x + c.w / 2 - (prev.x + prev.w / 2), c.y + c.h / 2 - (prev.y + prev.h / 2));
    const ratio = Math.max(c.w / prev.w, prev.w / c.w);
    const score = Math.max(iou(prev, c), d < R && ratio < 1.6 ? 0.2 + 0.3 * (1 - d / R) : 0);
    if (score > bs) { bs = score; best = c; }
  }
  return bs >= 0.2 ? best : null;
}

// samples: [{n, boxes}] (프레임 번호 오름차순), ref: 기준 프레임 번호, point: [x, y] 검출 영상 px | null
// maxGap: 이만큼(샘플 수, 약 2초) 넘게 놓치면 더 찾지 않고 마지막 위치를 유지한다
export function trackFace(samples, ref, point, { maxGap = 12 } = {}) {
  if (!samples.length) return null;
  // 기준: ref에 가장 가까운 샘플부터 얼굴이 있는 샘플을 찾는다(앞뒤로 번갈아)
  let r0 = 0;
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i].n - ref) < Math.abs(samples[r0].n - ref)) r0 = i;
  const pick = (boxes) => {
    if (!boxes.length) return null;
    if (point) {
      const inside = boxes.filter((b) => point[0] >= b.x && point[0] <= b.x + b.w && point[1] >= b.y - b.h * 0.3 && point[1] <= b.y + b.h * 1.3);
      if (inside.length) return inside.sort((a, b) => b.w - a.w)[0];
      return [...boxes].sort((a, b) => Math.hypot(a.x + a.w / 2 - point[0], a.y + a.h / 2 - point[1]) - Math.hypot(b.x + b.w / 2 - point[0], b.y + b.h / 2 - point[1]))[0];
    }
    return [...boxes].sort((a, b) => b.w * b.h - a.w * a.h)[0];
  };
  let start = -1;
  for (let d = 0; d < samples.length && start < 0; d++) for (const i of [r0 - d, r0 + d]) if (i >= 0 && i < samples.length && samples[i].boxes.length && start < 0) start = i;
  if (start < 0) return null;
  const track = samples.map((s) => ({ n: s.n, box: null, hit: false }));
  track[start] = { n: samples[start].n, box: pick(samples[start].boxes), hit: true };
  for (const dir of [1, -1]) {
    let prev = track[start].box, miss = 0;
    for (let i = start + dir; i >= 0 && i < samples.length; i += dir) {
      const m = miss <= maxGap ? associate(prev, samples[i].boxes, miss) : null;
      if (m) { track[i] = { n: samples[i].n, box: m, hit: true }; prev = m; miss = 0; }
      else { track[i] = { n: samples[i].n, box: prev, hit: false }; miss++; }
    }
  }
  return { track, start };
}

// 상자 값 다듬기: 맞은 샘플끼리 3점 중앙값 → 3점 평균. 유실 샘플은 마지막 다듬은 값을 유지
export function smoothTrack(track) {
  const hits = track.map((t, i) => (t.hit ? i : -1)).filter((i) => i >= 0);
  const keys = ['x', 'y', 'w', 'h'];
  const med = hits.map((i, k) => Object.fromEntries(keys.map((key) => {
    const vals = [hits[k - 1], i, hits[k + 1]].filter((j) => j != null).map((j) => track[j].box[key]).sort((a, b) => a - b);
    return [key, vals[Math.floor(vals.length / 2)]];
  })));
  const avg = med.map((b, k) => Object.fromEntries(keys.map((key) => {
    const vals = [med[k - 1], b, med[k + 1]].filter(Boolean).map((x) => x[key]);
    return [key, vals.reduce((s, v) => s + v, 0) / vals.length];
  })));
  const out = track.map((t) => ({ ...t }));
  hits.forEach((i, k) => (out[i].box = avg[k]));
  // 유실 구간: 바로 앞(없으면 뒤)의 다듬은 값
  let last = null;
  for (const t of out) { if (t.hit) last = t.box; else if (last) t.box = last; }
  last = null;
  for (let i = out.length - 1; i >= 0; i--) { if (out[i].hit) last = out[i].box; else if (!hits.some((j) => j < i) && last) out[i].box = last; }
  return out;
}

// 얼굴 상자 → 타원(정규화). 상자는 눈썹~턱 정도라 이마·턱이 들어가게 키운다
export const boxToEllipse = (b, W, H) => ({ cx: (b.x + b.w / 2) / W, cy: (b.y + b.h * 0.45) / H, rx: (b.w * 0.62) / W, ry: (b.h * 0.78) / H, angle: 0 });

// ---------------------------------------------------------------- 전체: 원본 → 타원 마스크 키프레임 제안
// 반환: { keyframes, confidence, lost_ranges:[[n0,n1]], feather_px, faces_at_ref, step, samples, warnings }
export async function autoFaceMask(file, v, { ref = 0, point = null, totalFrames = 0, signal, onProgress } = {}) {
  const fps = v.fps_num && v.fps_den ? v.fps_num / v.fps_den : 30;
  // 초당 약 6번 검출, 긴 클립은 간격을 늘려 최대 900장(검출용 임시 파일 최대 약 390MB)
  const MAX = 900;
  const step = Math.max(1, Math.round(fps / 6), totalFrames ? Math.ceil(totalFrames / MAX) : 1);
  const samples = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-face-'));
  let dims;
  try {
    const raw = path.join(dir, 'frames.gray');
    const fd = fs.openSync(raw, 'w');
    try {
      dims = await grayFrames(file, v, step, MAX, (n, img) => {
        samples.push({ n, boxes: [] });
        fs.writeSync(fd, detectionGamma(img));
        if (totalFrames) onProgress?.(Math.min(0.3, (0.3 * n) / totalFrames));
      }, signal);
    } finally { fs.closeSync(fd); }
    const r = await detectFacesFile(raw, samples.length, dims.w, dims.h, { signal, onProgress: (x) => onProgress?.(0.3 + 0.7 * x) });
    r.forEach((boxes, i) => (samples[i].boxes = boxes));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const pt = point ? [point[0] * dims.w, point[1] * dims.h] : null;
  const t = trackFace(samples, ref, pt);
  if (!t) throw new EngineError('FACE_NOT_FOUND', '얼굴을 찾지 못했습니다. 정면에 가까운 얼굴이 보이는 프레임에서 다시 시도하거나, 타원·다각형·마법봉으로 직접 지정하세요.', 2);
  const sm = smoothTrack(t.track);
  // 키프레임: 맞은 샘플 2개마다 하나(약 0.33초 간격) + 처음/끝 + 유실 경계
  const keyframes = [];
  const lost = [];
  let lostStart = null;
  sm.forEach((s, i) => {
    if (!s.hit) { if (lostStart == null) lostStart = s.n; }
    else if (lostStart != null) { lost.push([lostStart, s.n - 1]); lostStart = null; }
    const edge = i === 0 || i === sm.length - 1 || s.hit !== sm[i - 1]?.hit || s.hit !== sm[i + 1]?.hit;
    if (s.box && (edge || i % 2 === 0)) keyframes.push({ frame: s.n, ...boxToEllipse(s.box, dims.w, dims.h) });
  });
  if (lostStart != null) lost.push([lostStart, (totalFrames || sm.at(-1).n + step) - 1]);
  const hits = sm.filter((s) => s.hit).length;
  const confidence = Math.round((100 * hits) / sm.length);
  const refBox = sm[t.start].box;
  // 경계(D-061): 얼굴 폭의 50%로 부드럽게, 25%만큼 넓혀 이마·머리카락·목까지 — 타원 테두리(후광)가 보이지 않게
  const faceW = (refBox.w * v.width) / dims.w;
  const featherPx = Math.min(500, Math.round(faceW * 0.5)), expandPx = Math.min(200, Math.round(faceW * 0.4)); // 인물 모양 마스크가 피부만 남기므로 넉넉히(D-063)
  const warnings = [];
  if (lost.length) warnings.push({ code: 'TRACKING_LOST', message: `얼굴을 놓친 구간 ${lost.length}곳(${lost.slice(0, 3).map(([a, b]) => `${a}~${b}`).join(', ')}${lost.length > 3 ? ' …' : ''} 프레임): 마지막 위치를 유지했습니다. 그 구간에서 마스크를 확인하고 직접 고치세요.` });
  if (samples[t.start].boxes.length > 1) warnings.push({ code: 'MULTIPLE_FACES', message: `기준 프레임에 얼굴이 ${samples[t.start].boxes.length}개 있습니다. ${point ? '클릭한 위치의 얼굴' : '가장 큰 얼굴'}을 골랐습니다. 다른 사람이면 그 얼굴을 클릭해 다시 실행하세요.` });
  if (confidence < 60) warnings.push({ code: 'LOW_CONFIDENCE', message: `검출 성공률 ${confidence}%로 낮습니다. 옆얼굴·가림·어두움 때문일 수 있습니다. 결과를 꼭 확인하세요.` });
  return { algorithm: FACE_ALGORITHM, keyframes, confidence, lost_ranges: lost, feather_px: featherPx, expand_px: expandPx, faces_at_ref: samples[t.start].boxes.length, step, samples: samples.length, warnings };
}

// ---------------------------------------------------------------- 클립 고정 노출(2026-11-11): 대표 프레임 몇 장에서 얼굴 자리 하나
// frames: [{ y: 휘도 평면(8·10bit 코드), width, height, max }] — 원본 프레임의 Y 평면. 검출용 회색 사본(폭 960, 면적 평균)에만 감마를 건다.
// 프레임마다 가장 큰 얼굴을 고르고, 서로 같은 자리(중심 거리 < 얼굴 폭)인 것들의 상자 중앙값을 타원 하나로 돌려준다.
// 반환 { ellipse(정규화), hits, samples, faces_max } 또는 null(얼굴 없음). 추적하지 않는다 — 인물이 거의 움직이지 않는 인터뷰용
export async function staticFaceEllipse(frames, opts = {}) {
  if (!frames.length) return null;
  const { width: W, height: H } = frames[0];
  const dw = Math.min(DW, W), dh = Math.max(16, Math.round((H * dw) / W));
  const grays = frames.map(({ y, max }) => {
    const g = new Uint8Array(dw * dh), sx = W / dw, sy = H / dh, k = 255 / max;
    for (let j = 0; j < dh; j++) {
      const y0 = Math.floor(j * sy), y1 = Math.max(y0 + 1, Math.floor((j + 1) * sy));
      for (let i = 0; i < dw; i++) {
        const x0 = Math.floor(i * sx), x1 = Math.max(x0 + 1, Math.floor((i + 1) * sx));
        let s = 0;
        for (let Y = y0; Y < y1; Y++) for (let X = x0; X < x1; X++) s += y[Y * W + X];
        g[j * dw + i] = Math.min(255, Math.round((s / ((y1 - y0) * (x1 - x0))) * k));
      }
    }
    return detectionGamma(g);
  });
  const res = await detectFaces(grays, dw, dh, opts);
  const big = res.map((boxes) => [...boxes].sort((a, b) => b.w * b.h - a.w * a.h)[0]).filter(Boolean);
  if (!big.length) return null;
  const med = (a) => [...a].sort((p, q) => p - q)[a.length >> 1];
  const ref = { x: med(big.map((b) => b.x + b.w / 2)), y: med(big.map((b) => b.y + b.h / 2)), w: med(big.map((b) => b.w)) };
  const same = big.filter((b) => Math.hypot(b.x + b.w / 2 - ref.x, b.y + b.h / 2 - ref.y) < ref.w);
  const use = same.length ? same : big;
  const box = { x: med(use.map((b) => b.x)), y: med(use.map((b) => b.y)), w: med(use.map((b) => b.w)), h: med(use.map((b) => b.h)) };
  const r4 = (x) => Math.round(x * 1e4) / 1e4, e = boxToEllipse(box, dw, dh);
  return { ellipse: { cx: r4(e.cx), cy: r4(e.cy), rx: r4(e.rx), ry: r4(e.ry), angle: 0 }, hits: use.length, samples: frames.length, faces_max: Math.max(...res.map((b) => b.length)) };
}
