// 클립 앞뒤 흔들림 찾기(D-142) — 녹화 버튼을 누를 때·멈출 때 카메라가 흔들린 부분을 잘라 내자고 제안하기 위한 측정과 판정.
//
// 측정만 한다. 화면을 만들거나 고치지 않는다. 결과는 "기록된 프레임 중 앞·뒤 몇 프레임을 빼자"는 제안뿐이다(명세 §1.2 — 구간 자르기).
// 1) 읽기: 샷 처음·끝 몇 초만 320×180 회색으로 푼다(P2는 카메라 프록시, 없거나 프레임 수가 다르면 원본의 위 필드만).
// 2) 재기: 흔들림 보정과 같은 화면 전체 이동 맞춤(stabilize.mjs measureChunk — 블록 정합 → 닮음 변환)으로 프레임마다 이동·회전.
//    속도 = 이동(+회전으로 화면 가장자리가 움직인 거리) ÷ 화면 폭(%), 29.97fps 한 프레임 기준으로 맞춘다. 줌(크기)은 세지 않는다.
// 3) 판정(classifyEdge): 가장자리에서 곧바로 시작한 움직임만 본다. 연속으로 고요해지는 곳까지가 그 움직임이다.
//    방향이 자주 바뀌거나 가속이 크면 '흔들림', 한 방향으로 부드러우면 짧을 때만 '카메라 움직임'(카메라를 들거나 내림),
//    길면 '팬'(의도한 움직임일 수 있음 — 제안하지 않고 알리기만).
import { spawn } from 'node:child_process';
import { measureChunk } from './stabilize.mjs';
import { EngineError, lowerPriority, requireTool, run } from './tools.mjs';

export const EDGE_SHAKE_VERSION = 1;
export const TIMELINE_FPS = 30000 / 1001; // 편집 타임라인 프레임(app/lib/p2.mjs FPS와 같음)
const W = 320, H = 180; // 분석 크기(16:9)

// 판정 기본값(사용자가 숫자로 바꿀 수 있는 것: sensitivity·maxCutSec·minRemainSec)
export const EDGE_DEFAULTS = Object.freeze({
  windowSec: 3, // 앞·뒤에서 볼 길이(초)
  maxCutSec: 2, // 한쪽에서 자를 수 있는 가장 긴 길이(초)
  edgeSec: 0.2, // 이 안에서 시작한 움직임만 녹화 시작·멈춤 흔들림으로 본다
  calmSec: 0.3, // 이만큼 이어서 고요하면 움직임이 끝난 것
  sensitivity: 3, // 문턱 = 이 클립의 고요한 수준 × 이 값(작을수록 민감)
  floorPct: 0.5, // 문턱의 바닥값(화면 폭 %/프레임) — 삼각대처럼 아주 고요한 클립에서 잔떨림을 흔들림으로 보지 않게
  smoothMaxSec: 1, // 한 방향으로 부드러운 움직임은 이보다 짧을 때만 자르자고 한다(길면 팬일 수 있음)
  minCutFrames: 3, // 이보다 짧은 컷은 제안하지 않는다
  marginFrames: 1, // 경계에 더하는 여유
  minRemainSec: 3, // 자른 뒤 이보다 짧으면 '짧음'으로 따로 표시(제안은 한다)
});

export function edgeOptions(o = {}) {
  const r = { ...EDGE_DEFAULTS };
  const num = (k, lo, hi) => {
    if (o[k] == null) return;
    const v = Number(o[k]);
    if (!Number.isFinite(v) || v < lo || v > hi) throw new EngineError('BAD_PARAM', `${k}는 ${lo}~${hi} 사이 숫자여야 합니다.`, 2);
    r[k] = v;
  };
  num('sensitivity', 1.5, 10);
  num('maxCutSec', 0.2, 5);
  num('minRemainSec', 0, 30);
  num('windowSec', 1, 10);
  if (r.maxCutSec > r.windowSec - r.calmSec) r.windowSec = Math.min(10, r.maxCutSec + 1);
  return r;
}

const quantile = (a, q) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))];
};

// 측정 하나 [tx, ty, rot, fail](분석 화소) → 속도(화면 폭 %/타임라인 프레임). rate = 측정한 영상의 초당 프레임
export function speedOf(m, rate, w = W) {
  if (m[3]) return Infinity;
  return ((Math.hypot(m[0], m[1]) + (Math.abs(m[2]) * w) / 2) / w) * 100 * (rate / TIMELINE_FPS);
}

// 클립의 고요한 수준: 앞·뒤 측정 속도의 40% 분위수(흔들린 부분이 많아도 끌려 올라가지 않게)
export function calmLevel(windows, rate) {
  const all = [];
  for (const ms of windows) for (const m of ms) if (!m[3]) all.push(speedOf(m, rate));
  return quantile(all, 0.4);
}

// 가장자리 하나의 판정. ms = 가장자리에서 안쪽으로 차례인 측정(ms[i] = 가장자리에서 i번째와 i+1번째 화면 사이).
// 반환: null(가장자리 움직임 없음) 또는 { kind: 'shake'|'move'|'pan', cut: 뺄 화면 수(측정 영상 프레임), seconds, longer, peak, propose }
export function classifyEdge(ms, rate, calm, opts = EDGE_DEFAULTS) {
  const n = ms.length;
  if (n < 2) return null;
  const f = (s) => Math.max(1, Math.round(s * rate));
  const edgeN = f(opts.edgeSec), calmN = Math.max(2, f(opts.calmSec)), maxN = f(opts.maxCutSec);
  const hi = Math.max(opts.floorPct, opts.sensitivity * calm);
  const lo = Math.max(opts.floorPct * 0.5, opts.sensitivity * 0.5 * calm);
  const sp = ms.map((m) => speedOf(m, rate));
  let first = -1;
  for (let i = 0; i < Math.min(edgeN, n); i++) if (sp[i] > hi) { first = i; break; }
  if (first < 0) return null;
  // 움직임의 끝: 문턱 아래가 calmN개 이어지는 첫 자리. 그 뒤 낮은 문턱(lo)보다 빠른 꼬리(천천히 멈추는 부분)를 세 개까지 더 뺀다
  let e = -1, quiet = 0;
  for (let i = first; i < n && i < maxN + calmN; i++) {
    if (sp[i] > hi) quiet = 0;
    else if (++quiet >= calmN) { e = i - calmN + 1; break; }
  }
  let longer = false;
  if (e < 0) { // 최대 컷 길이(또는 볼 구간)가 끝나도록 고요해지지 않음
    e = Math.min(maxN, n);
    longer = true;
  } else for (let k = 0; k < 3 && e < Math.min(n, maxN) && sp[e] > lo; k++) e++;
  // 움직임의 성격: 경로 길이 대비 알짜 이동(곧은 정도), 경로 길이 대비 이동 변화(가속)
  let path = 0, nx = 0, ny = 0, jerk = 0, fails = 0, peak = 0;
  let px = null, py = null;
  for (let i = 0; i < e; i++) {
    const m = ms[i];
    if (m[3]) { fails++; px = py = null; continue; }
    const r = Math.hypot(m[0], m[1]);
    path += r; nx += m[0]; ny += m[1];
    if (px != null) jerk += Math.hypot(m[0] - px, m[1] - py);
    px = m[0]; py = m[1];
    peak = Math.max(peak, sp[i]);
  }
  const straight = path > 0 ? Math.hypot(nx, ny) / path : 0;
  const jerkRatio = path > 0 ? jerk / path : 1;
  const seconds = e / rate;
  let kind;
  if (fails > 0 || straight < 0.6 || jerkRatio > 0.6) kind = 'shake';
  else kind = seconds > opts.smoothMaxSec || longer ? 'pan' : 'move';
  const cut = e + opts.marginFrames;
  return {
    kind, cut, seconds: Math.round(seconds * 1000) / 1000, longer, peak: Math.round(peak * 100) / 100,
    straight: Math.round(straight * 100) / 100, jerk: Math.round(jerkRatio * 100) / 100, fails,
    propose: kind !== 'pan' && e >= opts.minCutFrames,
  };
}

// 측정 결과(analyzeEdges) → 타임라인 프레임 단위 제안. frames = 샷의 타임라인 프레임 수
// 반환 { head: { frames, kind, ... } | null, tail: ... | null, note: { head?, tail? }(제안하지 않은 팬 등), remain, short, whole }
export function proposeEdgeTrims(analysis, frames, options = {}) {
  const opts = edgeOptions(options);
  const { rate } = analysis;
  const toTl = (k) => Math.min(frames, Math.ceil((k * TIMELINE_FPS) / rate - 1e-6));
  const head = analysis.head || [], tail = analysis.tail || [];
  const calm = calmLevel([head, tail], rate);
  const out = { head: null, tail: null, note: {}, calm: Math.round(calm * 1000) / 1000 };
  for (const side of ['head', 'tail']) {
    const r = classifyEdge(side === 'head' ? head : tail, rate, calm, opts);
    if (!r) continue;
    const item = { frames: toTl(r.cut), kind: r.kind, longer: r.longer, peak: r.peak, seconds: r.seconds };
    if (r.propose) out[side] = item;
    else if (r.kind === 'pan') out.note[side] = item;
  }
  const cutH = out.head?.frames || 0, cutT = out.tail?.frames || 0;
  if (cutH + cutT >= frames) { // 클립 전체가 흔들림 — 다 자를 수는 없으므로 제안하지 않고 알린다
    out.note.all = { headFrames: cutH, tailFrames: cutT };
    out.head = out.tail = null;
  }
  out.remain = frames - (out.head?.frames || 0) - (out.tail?.frames || 0);
  out.short = !!(out.head || out.tail) && out.remain < Math.round(opts.minRemainSec * TIMELINE_FPS);
  return out;
}

// ---------------------------------------------------------------- 읽기·재기
const ratio = (s) => { const [a, b] = String(s || '').split('/').map(Number); return a > 0 && b > 0 ? a / b : 0; };

export async function probeVideo(file, { signal } = {}) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate,field_order,nb_frames,duration:format=duration', '-of', 'json', file], { signal, timeoutMs: 30000 });
  const j = JSON.parse(String(r.stdout || '{}'));
  const s = j.streams?.[0];
  if (!s) throw new EngineError('NO_VIDEO', `영상이 없습니다: ${file}`, 3);
  const rate = ratio(s.avg_frame_rate) || ratio(s.r_frame_rate);
  if (!rate) throw new EngineError('BAD_FPS', `프레임 수를 알 수 없습니다: ${file}`, 3);
  const duration = Number(s.duration) || Number(j.format?.duration) || 0;
  const interlaced = !!s.field_order && !['progressive', 'unknown'].includes(s.field_order);
  return { width: s.width, height: s.height, rate, duration, interlaced, nbFrames: Number(s.nb_frames) || Math.round(duration * rate) };
}

// 파일 앞(fromEnd=false) 또는 끝에서 seconds초(null = 전체)를 320×180 회색으로 푼다. 인터레이스는 위 필드만(필드가 섞이지 않게)
function decodeGray(file, { seconds = null, fromEnd = false, interlaced = false, signal, background = true }) {
  return new Promise((resolve, reject) => {
    const pos = seconds == null ? [] : fromEnd ? ['-sseof', `-${seconds.toFixed(3)}`] : [];
    const dur = seconds != null && !fromEnd ? ['-t', seconds.toFixed(3)] : [];
    const vf = `${interlaced ? 'field=type=top,' : ''}scale=${W}:${H}:flags=area,format=gray`;
    const p = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', ...pos, '-i', file, ...dur, '-map', '0:v:0', '-an', '-vf', vf, '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    if (background) lowerPriority(p);
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new EngineError('DECODE_FAILED', `흔들림 분석용 해독 실패(${file}): ${err.slice(-300)}`, 5));
      const buf = Buffer.concat(out);
      resolve(new Uint8Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / (W * H)) * W * H));
    });
  });
}

// 이어진 화면들의 이동 [tx, ty, rot, fail]. 분석 화소 단위(scale 1)
export function measureFrames(gray) {
  const count = gray.length / (W * H) - 1;
  if (count < 1) return [];
  const out = [];
  for (let s = 0; s < count; s += 24) { // 묶음으로(메모리 복사 없이 subarray)
    const k = Math.min(24, count - s);
    const r = measureChunk({ buf: gray.subarray(s * W * H, (s + k + 1) * W * H), count: k, w: W, h: H, scaleX: 1, scaleY: 1, shifts: new Array(k).fill(0) });
    for (const x of r) out.push(x.cut ? [0, 0, 0, 1] : [Math.round(x.m[0] * 1000) / 1000, Math.round(x.m[1] * 1000) / 1000, Math.round(x.m[2] * 1e6) / 1e6, 0]);
  }
  return out;
}

// 분석: parts = 샷을 이루는 파일들 [{ file, frames(타임라인 프레임) }](차례대로). proxies = 같은 차례의 카메라 프록시(없으면 null)
// 반환: { version, rate, source, files, head: [...], tail: [...](끝에서 안쪽으로), whole }
export async function analyzeEdges(parts, { proxies = null, windowSec = EDGE_DEFAULTS.windowSec, signal } = {}) {
  if (!parts?.length) throw new EngineError('NO_VIDEO', '분석할 영상이 없습니다.', 2);
  // 쓸 파일: 프록시가 있고 프레임 수가 그 조각과 같으면 프록시(작아서 빠름), 아니면 원본
  const pick = async (i) => {
    const px = proxies?.[i];
    if (px) {
      try {
        const v = await probeVideo(px, { signal });
        if (Math.abs(v.nbFrames - parts[i].frames) <= 1 && !v.interlaced) return { file: px, kind: 'proxy', v };
      } catch (e) { if (signal?.aborted) throw e; }
    }
    return { file: parts[i].file, kind: 'original', v: await probeVideo(parts[i].file, { signal }) };
  };
  const a = await pick(0);
  const b = parts.length > 1 ? await pick(parts.length - 1) : a;
  const totalSec = parts.reduce((s, p) => s + p.frames, 0) / TIMELINE_FPS;
  const whole = parts.length === 1 && totalSec <= 2 * windowSec + 0.5;
  let head, tail;
  if (whole) {
    const all = measureFrames(await decodeGray(a.file, { interlaced: a.v.interlaced, signal }));
    head = all;
    tail = [...all].reverse();
  } else {
    head = measureFrames(await decodeGray(a.file, { seconds: windowSec, interlaced: a.v.interlaced, signal }));
    tail = measureFrames(await decodeGray(b.file, { seconds: windowSec, fromEnd: true, interlaced: b.v.interlaced, signal })).reverse();
  }
  if (Math.abs(a.v.rate - b.v.rate) > 0.01) throw new EngineError('BAD_FPS', '앞뒤 파일의 프레임 수가 다릅니다.', 3);
  return { version: EDGE_SHAKE_VERSION, rate: a.v.rate, size: [W, H], source: a.kind === b.kind ? a.kind : 'mixed', files: [...new Set([a.file, b.file])], whole, head, tail };
}
