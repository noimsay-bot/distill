// A′ 실험: 기존 엔진(읽기 전용 import)을 FilmCraft 쪽 MediaSource에 공급하는 지속 sidecar.
// - 원본 모드: 우리 DecoderSession(ffmpeg 하나로 이어 읽기)으로 원래 Y'CbCr 평면을 그대로 넘긴다(RGB 변환 없음).
// - 복구 모드: 기존 previewSetup → processChainFrame 결과(같은 형식의 평면)를 넘긴다. 결과 캐시는 바이트 상한 LRU.
// - 음성: 원본 각 음성 스트림을 열 때 한 번 f32로 디코드해 두고(24bit 이하 표본은 값 그대로), 요청 구간을 f32 평면으로 넘긴다.
// - 시간축 계약(Codex 재검토 S4): 미디어 시각 0 = 첫 영상 프레임 PTS. 음성은 자기 첫 PTS와의 차이만큼 옮겨 넘긴다(시작 offset 보존).
//   프레임 수 = 실제 영상 프레임 PTS 개수(컨테이너 길이×fps가 아님). 음성 PTS 공백·겹침, 영상 PTS가 고정 간격이 아닌 원본,
//   별도 음성 파일(P2 sources[].audio)은 열 때 거부한다 — 지원 범위: CFR·내장 음성·공백 없음.
// 제품 코드(app/·engine/)는 바꾸지 않는다. 127.0.0.1에서만 듣고, 연결마다 토큰(환경 변수)을 확인한다.
// 프로토콜: 요청 = JSON 한 줄. 응답 = u32LE 머리 길이 + 머리 JSON + 본문(머리.bytes 바이트).
// 사용: APRIME_TOKEN=<hex> node sidecar.mjs [port=0]  → 표준출력 첫 줄 {"port":…}
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { audioTimeline, inspect, videoTimestamps } from '../../../engine/media_io.mjs';
import { pixelFormat } from '../../../engine/exposure.mjs';
import { ByteLru, DecoderSession } from '../../../engine/preview_cache.mjs';
import { decodeFrames, frameInterlace, previewSetup, processChainFrame } from '../../../engine/video_render.mjs';
import { requireTool } from '../../../engine/tools.mjs';
import { timecodeFrames } from './timecode.mjs';

const TOKEN = process.env.APRIME_TOKEN || '';
if (TOKEN.length < 32) { console.error('APRIME_TOKEN(32자 이상) 필요'); process.exit(2); }
const BUDGET = Number(process.env.APRIME_CACHE_MB || 768) * 1048576;
const MAX_SKIP = 48, LOOKAHEAD = 8;

const cache = new ByteLru(BUDGET);
const handles = new Map(); // id → handle
const counters = { requests: 0, frame_requests: 0, frames_decoded: 0, decode_spawns: 0, session_reuse: 0, frame_cache_hits: 0, result_cache_hits: 0, processed: 0, cancelled: 0, audio_requests: 0, bytes_sent: 0, decode_ms: 0, process_ms: 0 };

// ffprobe 결과 → FilmCraft 쪽에 넘길 정보(필드 순서·SAR·색·TC는 FilmCraft 자료형에 없는 것까지 그대로 함께 보낸다)
function describe(info, v, il) {
  const [pn, pd] = (v.sample_aspect_ratio && v.sample_aspect_ratio !== '0:1' ? v.sample_aspect_ratio : '1:1').split(':').map(Number);
  const m = /^yuv(420|422|444)p(10le)?$/.exec(v.pix_fmt);
  return {
    width: v.width, height: v.height, fps_num: v.fps_num, fps_den: v.fps_den,
    pix_fmt: v.pix_fmt, planar: !!m, chroma: m?.[1] ?? null, bits: m?.[2] ? 10 : 8,
    par: [pn || 1, pd || 1], color_range: v.color_range ?? null, color_space: v.color_space ?? null, color_primaries: v.color_primaries ?? null, color_transfer: v.color_transfer ?? null,
    field_order: v.field_order ?? null, interlaced: il.interlaced, top_field_first: il.top_field_first ?? null,
    timecode: info.timecode ?? null, start_timecode_frames: timecodeFrames(info.timecode, v.fps_num, v.fps_den), duration: info.duration, codec: v.codec,
    audio: info.audio.map((a) => ({ index: a.index, channels: a.channels, sample_rate: a.sample_rate, codec: a.codec, layout: a.channel_layout ?? null })),
  };
}

async function decodeAudio(file, a) {
  // 스트림 하나 전체를 f32 인터리브로(원래 채널 수·표본률 그대로, 섞지 않음. s16으로 낮추지 않는다)
  return new Promise((resolve, reject) => {
    const p = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', file, '-map', `0:${a.index}`, '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = []; let err = '';
    p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (c) => (c === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`음성 디코드 실패: ${err.slice(-200)}`))));
  });
}

async function open({ path: file, mode = 'orig', project: projectPath = null, assume709 = false }) {
  const t0 = performance.now();
  const st = fs.statSync(file);
  const info = await inspect(file);
  const v = info.video[0];
  if (!v) throw Object.assign(new Error('영상 스트림 없음'), { code: 'NO_VIDEO' });
  const il = await frameInterlace(file);
  const d = describe(info, v, il);
  // 지원 범위를 넘으면 조용히 바꾸지 않고 거부(FilmCraft는 planar Y'CbCr 8/10bit 420/422/444만 받게 한다)
  if (!d.planar) throw Object.assign(new Error(`지원하지 않는 픽셀 형식 ${v.pix_fmt}(평면 Y'CbCr 8/10bit만)`), { code: 'UNSUPPORTED_PIX_FMT' });
  if (v.vfr) throw Object.assign(new Error('가변 프레임 간격(VFR) 원본은 이 실험 공급자에서 거부'), { code: 'UNSUPPORTED_VFR' });
  if (!(v.color_range === 'tv' || (v.color_range == null && !v.pix_fmt.startsWith('yuvj')))) throw Object.assign(new Error(`색 범위 ${v.color_range}는 이 실험에서 거부`), { code: 'UNSUPPORTED_RANGE' });
  const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
  let project = null, clip = null;
  if (mode === 'restored') {
    project = JSON.parse(fs.readFileSync(projectPath, 'utf8')); // 기존 프로젝트 JSON(읽기만)
    clip = project.clips[0];
    const src = project.sources.find((s) => s.id === clip.source_id);
    if (path.resolve(src.path) !== path.resolve(file)) throw Object.assign(new Error('프로젝트 원본과 연 파일이 다름'), { code: 'MEDIA_MISMATCH' });
    if (src.audio) throw Object.assign(new Error('별도 음성 파일(sources[].audio)은 이 실험 공급자가 읽지 않는다'), { code: 'UNSUPPORTED_SEPARATE_AUDIO' });
    if (assume709) for (const x of clip.filters) if (x.id === 'white_balance') x.params = { ...x.params, assume_color: 'bt709' };
  }
  // 영상 시간축: 실제 프레임 PTS. 개수가 곧 프레임 수이고, 고정 간격(반 프레임 안)이 아니면 거부한다
  const vts = await videoTimestamps(file);
  const step = v.fps_den / v.fps_num, v0 = vts[0];
  const bad = vts.findIndex((t, i) => Math.abs(t - v0 - i * step) > step / 2);
  if (bad >= 0) throw Object.assign(new Error(`영상 프레임 ${bad}의 PTS(${vts[bad]}s)가 고정 간격 시간축에서 벗어남`), { code: 'UNSUPPORTED_TIMEBASE' });
  const audio = [];
  for (const [k, a] of info.audio.entries()) {
    const tl = await audioTimeline(file, { streamIndex: k });
    if (tl.issue_count) throw Object.assign(new Error(`음성 ${k} 시간축 ${tl.issues[0].kind} ${tl.issues[0].size_ms ?? ''}ms @${tl.issues[0].at}s 외 ${tl.issue_count - 1}곳`), { code: 'UNSUPPORTED_AUDIO_TIMELINE' });
    const pcm = await decodeAudio(file, a);
    if (pcm.length !== tl.samples * a.channels * 4) throw Object.assign(new Error(`음성 ${k} 디코드 표본 수가 시간축(${tl.samples})과 다름`), { code: 'AUDIO_COUNT_MISMATCH' });
    // 표본 0의 미디어 시각 = 음성 첫 PTS − 첫 영상 PTS. 미디어 표본 s → pcm 표본 s − offset
    const offset = Math.round((tl.start - v0) * a.sample_rate);
    audio.push({ ...a, pcm, offset, start_s: tl.start });
  }
  const id = crypto.randomUUID();
  const ident = `${path.resolve(file)}|${st.size}|${Math.round(st.mtimeMs)}`;
  const total = vts.length;
  const fx = project ? crypto.createHash('sha1').update(JSON.stringify([clip.filters, project.masks])).digest('hex').slice(0, 16) : 'orig';
  const contract = { media_time_zero_s: v0, frames_from: 'video_pts', audio: audio.map((a) => ({ index: a.index, start_s: a.start_s, offset_samples: a.offset, sample_format: 'f32 (decoded, not downsampled)' })), separate_audio: 'rejected', supported: 'CFR video, embedded audio without PTS gaps' };
  const h = { id, file, mode, info, v, f, il, d: { ...d, frames: total, contract }, ident, total, project, clip, fx, audio, session: null, chain: Promise.resolve() };
  handles.set(id, h);
  return { handle: id, info: h.d, open_ms: Math.round(performance.now() - t0) };
}

// 원본 프레임 a..b(캐시에 없는 것만 디코드). 같은 핸들의 디코드는 한 줄로(직렬) 처리한다
const fkey = (h, m) => `${h.ident}|${h.v.index}|${h.v.pix_fmt}|n${m}`;
async function rawFrames(h, start, count, signal) {
  const out = new Array(count);
  let lo = -1, hi = -1;
  for (let i = 0; i < count; i++) { const b = cache.get(fkey(h, start + i), 'frame'); if (b) { out[i] = b; counters.frame_cache_hits++; } else { if (lo < 0) lo = i; hi = i; } }
  if (lo < 0) return out;
  const a = start + lo, b = start + hi;
  const s = h.session;
  const cont = s && !s.dead && s.next <= a && a - s.next <= MAX_SKIP;
  if (!cont) { s?.close(); h.session = new DecoderSession(h.file, h.v, h.f, a, { onSpawn: () => counters.decode_spawns++ }); } else counters.session_reuse++;
  const end = Math.min(h.total - 1, b + LOOKAHEAD);
  const t0 = performance.now();
  while (h.session && h.session.next <= end) {
    if (signal.aborted) { h.session.close(); h.session = null; throw Object.assign(new Error('취소'), { code: 'CANCELLED' }); }
    const idx = h.session.next;
    const buf = await h.session.read();
    if (!buf) break;
    counters.frames_decoded++;
    if (idx >= a) cache.set(fkey(h, idx), buf, buf.length, 'frame');
    if (idx >= start && idx < start + count) out[idx - start] = buf;
  }
  counters.decode_ms += performance.now() - t0;
  return out;
}

async function frame(h, n, signal) {
  if (!(n >= 0 && n < h.total)) throw Object.assign(new Error(`프레임 ${n} 범위 밖(0..${h.total - 1})`), { code: 'RANGE' });
  const timing = {};
  let t = performance.now();
  if (h.mode === 'orig') {
    const [buf] = await rawFrames(h, n, 1, signal);
    if (!buf) throw Object.assign(new Error(`프레임 ${n} 디코드 실패`), { code: 'DECODE_FAILED' });
    timing.decode = performance.now() - t;
    return { buf, timing, cached: false };
  }
  const rk = `${fkey(h, n)}|res|${h.fx}`;
  const hit = cache.get(rk, 'result');
  if (hit) { counters.result_cache_hits++; return { buf: hit, timing, cached: true }; }
  const io = {
    frames: async (s, c) => ({ frames: (await rawFrames(h, s, c, signal)).filter(Boolean), f: h.f }),
    decode: async (m) => ({ buf: (await rawFrames(h, m, 1, signal))[0], f: h.f }),
    memo: { key: (m) => fkey(h, m), get: (k) => cache.get(k, 'anchor'), set: (k, a) => cache.set(k, a, 65536, 'anchor') },
  };
  const { chain, frames, center, stats, active, orig } = await previewSetup(h.project, n, { info: h.info, io, signal });
  timing.setup = performance.now() - t; t = performance.now();
  if (signal.aborted) throw Object.assign(new Error('취소'), { code: 'CANCELLED' });
  const out = active ? processChainFrame(chain, frames, center, n, stats) : orig;
  timing.process = performance.now() - t;
  counters.processed++; counters.process_ms += timing.process;
  cache.set(rk, out, out.length, 'result');
  return { buf: out, timing, cached: false, applied: active, skipped: chain.skipped };
}

function audio(h, { stream = 0, start, frames, rate }) {
  const a = h.audio[stream];
  if (!a) throw Object.assign(new Error('음성 스트림 없음'), { code: 'NO_STREAM' });
  if (rate !== a.sample_rate) throw Object.assign(new Error(`표본률 변환 요청(${a.sample_rate}→${rate})은 이 실험에서 거부`), { code: 'RATE' });
  const ch = a.channels, total = a.pcm.length / (4 * ch);
  const body = Buffer.alloc(ch * frames * 4);
  for (let c = 0; c < ch; c++) for (let i = 0; i < frames; i++) {
    const s = start + i - a.offset; // 음성이 영상보다 늦게 시작하면 앞부분은 무음(0)
    const x = s >= 0 && s < total ? a.pcm.readFloatLE((s * ch + c) * 4) : 0;
    body.writeFloatLE(x, (c * frames + i) * 4);
  }
  return { body, channels: ch };
}

function send(sock, head, body = null) {
  const hj = Buffer.from(JSON.stringify({ ...head, bytes: body ? body.length : 0 }));
  const len = Buffer.alloc(4); len.writeUInt32LE(hj.length);
  sock.write(body ? Buffer.concat([len, hj, body]) : Buffer.concat([len, hj]));
  counters.bytes_sent += 4 + hj.length + (body?.length || 0);
}

const server = net.createServer((sock) => {
  sock.setNoDelay(true);
  let acc = '', authed = false;
  const ac = new AbortController(); // 연결이 끊기면(FilmCraft가 취소로 끊음) 이 연결의 작업을 멈춘다
  sock.on('close', () => ac.abort());
  sock.on('error', () => ac.abort());
  let queue = Promise.resolve();
  sock.on('data', (d) => {
    acc += d;
    let i;
    while ((i = acc.indexOf('\n')) >= 0) {
      const line = acc.slice(0, i); acc = acc.slice(i + 1);
      if (!line.trim()) continue;
      let req;
      try { req = JSON.parse(line); } catch { sock.destroy(); return; }
      if (!authed) { if (req.token !== TOKEN) { sock.destroy(); return; } authed = true; }
      queue = queue.then(() => handle(sock, req, ac.signal));
    }
  });
});

async function handle(sock, req, signal) {
  counters.requests++;
  const t0 = performance.now();
  try {
    if (req.op === 'hello') return send(sock, { ok: true, pid: process.pid });
    if (req.op === 'open') return send(sock, { ok: true, ...(await open(req)) });
    if (req.op === 'stats') return send(sock, { ok: true, counters: { ...counters, decode_ms: Math.round(counters.decode_ms), process_ms: Math.round(counters.process_ms) }, cache: cache.stats(), rss_mb: Math.round(process.memoryUsage().rss / 1048576), cpu: process.cpuUsage() });
    if (req.op === 'invalidate') { cache.deleteWhere((k) => k.includes('|res|')); return send(sock, { ok: true }); }
    if (req.op === 'close') { const h = handles.get(req.handle); h?.session?.close(); handles.delete(req.handle); cache.deleteWhere((k) => h && k.startsWith(h.ident)); return send(sock, { ok: true }); }
    const h = handles.get(req.handle);
    if (!h) throw Object.assign(new Error('알 수 없는 핸들'), { code: 'NO_HANDLE' });
    if (req.op === 'frame') {
      counters.frame_requests++;
      // 같은 핸들의 디코더는 하나 — 동시 요청은 핸들 단위로 줄 세운다
      const r = await (h.chain = h.chain.then(() => frame(h, req.n, signal), () => frame(h, req.n, signal)));
      return send(sock, { ok: true, n: req.n, pts_num: req.n * h.v.fps_den, pts_den: h.v.fps_num, cached: r.cached, applied: r.applied ?? null, timing: Object.fromEntries(Object.entries(r.timing).map(([k, x]) => [k, Math.round(x * 10) / 10])), total_ms: Math.round((performance.now() - t0) * 10) / 10 }, r.buf);
    }
    if (req.op === 'audio') { counters.audio_requests++; const r = audio(h, req); return send(sock, { ok: true, channels: r.channels, frames: req.frames }, r.body); }
    throw Object.assign(new Error(`알 수 없는 요청 ${req.op}`), { code: 'BAD_OP' });
  } catch (e) {
    if (e.code === 'CANCELLED' || signal.aborted) counters.cancelled++;
    if (!sock.destroyed) send(sock, { ok: false, code: e.code || 'ERROR', error: e.message });
  }
}

server.listen(Number(process.argv[2] || 0), '127.0.0.1', () => {
  console.log(JSON.stringify({ port: server.address().port, pid: process.pid }));
});
process.on('SIGTERM', () => process.exit(0));
// 부모가 표준입력을 닫으면 같이 끝난다(남는 프로세스 방지)
process.stdin.on('end', () => { for (const h of handles.values()) h.session?.close(); process.exit(0); });
process.stdin.resume();
void decodeFrames;
