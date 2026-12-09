// 미디어 검사(ffprobe) — 규격을 하드코딩하지 않고 실제 파일에서 읽는다 (DEVELOPMENT_SPEC §2, F-01)
import fs from 'node:fs';
import path from 'node:path';
import { EngineError, requireTool, run } from './tools.mjs';
import { mp4VideoTiming } from './mp4_timing.mjs';
import { mkvVideoTiming } from './mkv_timing.mjs';

const ratio = (s) => {
  const [a, b] = String(s || '0/0').split('/').map(Number);
  return { num: a || 0, den: b || 0, value: b ? a / b : 0 };
};
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67']); // PQ, HLG
// D-138: P2 AVC-Intra(H.264 High 10 Intra·High 4:2:2 Intra)는 SPS에 '전체 범위' 꼬리표(video_full_range_flag=1)가 붙어 있지만 값은 방송 범위다.
// 실제 카드 12클립: 검정은 64 근처(64 아래 0.4% 이하), 흰색은 940 위로 1019까지(109% 흰색). 카메라가 함께 만든 프록시는 같은 값 비율에
// 방송 범위 꼬리표, EDIUS 출력도 방송 범위로 읽은 값이다. 꼬리표대로 읽으면 검정이 약 6% 뜨고 흰색이 약 8% 낮아진다(내보내기·복구 표시·원본 모니터)
export const avcIntraFullTag = (codec, profile, range) => codec === 'h264' && /intra/i.test(profile || '') && range === 'pc';
const bitDepthOf = (st) => {
  if (st.bits_per_raw_sample && Number(st.bits_per_raw_sample) > 0) return Number(st.bits_per_raw_sample);
  const m = String(st.pix_fmt || '').match(/p(9|10|12|14|16)/);
  return m ? Number(m[1]) : st.pix_fmt ? 8 : null;
};

// 음성 시간축(D-080): 디코드한 음성 프레임마다 표시 시각과 샘플 수로 연속성을 검사한다(원본 음성 기준 — 평탄화한 PCM을 정답으로 쓰지 않음).
// 다음 프레임의 기대 시각 = 이 프레임 시각 + 샘플 수 / 샘플레이트. 차이가 허용오차(2샘플과 컨테이너 시간 단위 중 큰 값)를 넘으면
//   gap(공백) / overlap(겹침), 시각이 앞 프레임보다 이르면 backward(역행), 시각이 없거나 숫자가 아니면 invalid, 샘플레이트가 바뀌면 rate_change.
// 디코더가 압축 음성의 priming·skip_samples를 처리한 뒤의 프레임을 보므로 그것을 공백으로 세지 않는다(실측: 휴대폰 AAC 510프레임 연속).
// PCM WAV의 시각은 바이트 위치로 정해져 공백·겹침이 있을 수 없다 → 머리글만 읽는다(D-132 — P2 음성을 합친 작업용 WAV를 파일 전체 8초씩 훑었다).
// ffmpeg가 만드는 덩이(fmt·LIST·JUNK·ds64·fact·data)만 있고 크기가 파일과 맞을 때만. 아니면 null(전체 검사)
export function wavTimeline(file) {
  const w = wavLayout(file);
  return w && { start: 0, end: w.samples / w.sr, samples: w.samples, sample_rate: w.sr, frames: 0, tolerance_seconds: 2 / w.sr, issues: [], issue_count: 0, origin: 0 };
}
// PCM WAV의 표본 자리 { sr, ch, bits, float, align, data(첫 표본 바이트 위치), samples }. PCM이 아니거나 잘린 파일이면 null
export function wavLayout(file) {
  if (path.extname(file).toLowerCase() !== '.wav') return null;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, b = Buffer.alloc(40);
    const at = (pos, n) => fs.readSync(fd, b, 0, n, pos) === n;
    if (!at(0, 12) || !['RIFF', 'RF64'].includes(b.toString('latin1', 0, 4)) || b.toString('latin1', 8, 12) !== 'WAVE') return null;
    let pos = 12, fmt = null, big = null;
    while (pos + 8 <= size && at(pos, 8)) {
      const id = b.toString('latin1', 0, 4), len = b.readUInt32LE(4), body = pos + 8;
      if (id === 'data') {
        const n = len === 0xffffffff ? big : len;
        if (!fmt || !(n > 0) || body + n > size || n % fmt.align) return null;
        const samples = n / fmt.align;
        return { ...fmt, data: body, samples };
      }
      if (id === 'fmt ') {
        if (len < 16 || !at(body, Math.min(40, len))) return null;
        const tag = b.readUInt16LE(0), sub = tag === 0xfffe && len >= 40 ? b.readUInt16LE(24) : tag;
        fmt = { sr: b.readUInt32LE(4), align: b.readUInt16LE(12), ch: b.readUInt16LE(2), bits: b.readUInt16LE(14), float: sub === 3 };
        if (![1, 3].includes(sub) || !(fmt.sr > 0) || !(fmt.align > 0)) return null;
      } else if (id === 'ds64') { if (!at(body, 16)) return null; big = Number(b.readBigUInt64LE(8)); }
      else if (!['LIST', 'JUNK', 'fact'].includes(id)) return null;
      pos = body + len + (len & 1);
    }
    return null;
  } finally { fs.closeSync(fd); }
}
const audioTimelineCache = new Map();
const audioTimelineKey = (file, streamIndex) => { const x = fs.statSync(file); return `${path.resolve(file)}|${x.size}|${x.mtimeMs}|${streamIndex}`; };
export async function audioTimeline(file, { streamIndex = 0, signal, background = false } = {}) {
  const key = audioTimelineKey(file, streamIndex);
  if (audioTimelineCache.has(key)) return structuredClone(audioTimelineCache.get(key));
  const wav = streamIndex === 0 && wavTimeline(file);
  if (wav) { audioTimelineCache.set(key, wav); return structuredClone(wav); }
  const probe = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', `a:${streamIndex}`, '-show_entries', 'stream=time_base,sample_rate:format=start_time', '-of', 'json', file], { signal });
  const pj = JSON.parse(probe.stdout || '{}'), s = pj.streams?.[0];
  if (!s) throw new EngineError('NO_AUDIO', '음성 스트림을 찾을 수 없습니다.', 3);
  const sr = Number(s.sample_rate), tb = ratio(s.time_base).value;
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', `a:${streamIndex}`, '-show_entries', 'frame=best_effort_timestamp_time,nb_samples,sample_rate', '-of', 'compact=p=0', file], { signal, background });
  if (r.code !== 0) throw new EngineError('DECODE_FAILED', `음성 시각을 읽지 못했습니다: ${r.stderr.slice(-200)}`, 5);
  const tol = Math.max(2 / sr, (tb || 0) * 1.01, 2e-6);
  const issues = [];
  let prev = null, samples = 0, start = null, end = null, frames = 0;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // 이름=값 형식(항목 순서·있는 항목이 ffprobe 판마다 다르다 — 이 판은 프레임 sample_rate를 내지 않음)
    const kv = Object.fromEntries(line.split('|').map((x) => x.split('=')));
    const n = Number(kv.nb_samples), rate = kv.sample_rate ? Number(kv.sample_rate) : sr, t = kv.best_effort_timestamp_time === 'N/A' || kv.best_effort_timestamp_time == null ? NaN : Number(kv.best_effort_timestamp_time);
    frames++;
    if (!Number.isFinite(t)) { issues.push({ kind: 'invalid', at: prev ? prev.end : 0, frame: frames - 1 }); continue; }
    if (rate !== sr) issues.push({ kind: 'rate_change', at: t, sample_rate: rate });
    if (prev) {
      const d = t - prev.end;
      if (t < prev.t - tol) issues.push({ kind: 'backward', at: t, size_ms: Math.round((prev.t - t) * 1e6) / 1e3 });
      else if (d > tol) issues.push({ kind: 'gap', at: prev.end, size_ms: Math.round(d * 1e6) / 1e3 });
      else if (d < -tol) issues.push({ kind: 'overlap', at: t, size_ms: Math.round(-d * 1e6) / 1e3 });
    }
    start ??= t;
    samples += n;
    prev = { t, end: t + n / rate };
    end = prev.end;
  }
  // origin: 형식 시작 시각(format start_time). 미디어 시각(화면 시간축·ffmpeg -ss·clipRange 기준) = PTS − origin (D-081)
  const res = { start: start ?? 0, end: end ?? 0, samples, sample_rate: sr, frames, tolerance_seconds: tol, issues: issues.slice(0, 50), issue_count: issues.length, origin: Number(pj.format?.start_time) || 0 };
  audioTimelineCache.set(key, res);
  return structuredClone(res);
}
// 미리듣기용 빠른 시간축(D-131): 위 검사는 파일 전체를 훑어 긴 카메라 파일(14GB)이면 13~40초 걸리고, 그동안 보정음을 들을 수 없었다.
// 전체 검사가 잠깐(waitMs) 안에 끝나지 않으면 첫 음성 프레임 시각과 스트림 길이만으로 먼저 답하고(pending: true), 전체 검사는 뒤에서 계속한다.
// 공백·겹침 여부는 전체 검사가 끝나야 안다 — 렌더는 언제나 전체 검사를 쓴다. 길이를 알 수 없는 형식은 전체 검사를 기다린다
// 큰 파일(FAST_BIG 넘음)은 전체 검사도 파일 전체를 읽어 사용자 조작과 디스크를 다투므로, 미리듣기 요청이 FAST_QUIET_MS 동안 없을 때(늦어도 첫 요청 뒤 FAST_LATEST_MS) 시작한다
const FAST_BIG = 1024 ** 3, FAST_QUIET_MS = 20000, FAST_LATEST_MS = 120000;
const fastBusy = new Map(), fastCache = new Map(), fastLater = new Map();
export async function audioTimelineFast(file, { streamIndex = 0, waitMs = 300, big = FAST_BIG, signal } = {}) {
  const key = audioTimelineKey(file, streamIndex);
  if (audioTimelineCache.has(key)) return structuredClone(audioTimelineCache.get(key));
  if (streamIndex === 0 && wavTimeline(file)) return audioTimeline(file);
  const scan = () => {
    clearTimeout(fastLater.get(key)?.timer);
    fastLater.delete(key);
    if (!fastBusy.has(key)) { const p = audioTimeline(file, { streamIndex, background: true }).finally(() => fastBusy.delete(key)); p.catch(() => {}); fastBusy.set(key, p); }
    return fastBusy.get(key);
  };
  if (fs.statSync(file).size > big) {
    if (!fastBusy.has(key)) {
      const l = fastLater.get(key) || { since: Date.now() };
      clearTimeout(l.timer);
      l.timer = setTimeout(scan, Math.max(0, Math.min(FAST_QUIET_MS, l.since + FAST_LATEST_MS - Date.now())));
      l.timer.unref();
      fastLater.set(key, l);
    }
  } else {
    const full = scan();
    if (!fastCache.has(key)) {
      let timer;
      const r = await Promise.race([full, new Promise((res) => { timer = setTimeout(() => res(null), waitMs); })]);
      clearTimeout(timer);
      if (r) return structuredClone(r);
    }
  }
  if (fastCache.has(key)) return structuredClone(fastCache.get(key));
  const p = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', `a:${streamIndex}`, '-read_intervals', '%+#1', '-show_entries', 'frame=best_effort_timestamp_time:stream=time_base,sample_rate,duration:format=start_time', '-of', 'json', file], { signal });
  const j = p.code === 0 ? JSON.parse(p.stdout || '{}') : {}, s = j.streams?.[0];
  const start = Number(j.frames?.[0]?.best_effort_timestamp_time), dur = Number(s?.duration), sr = Number(s?.sample_rate);
  if (!Number.isFinite(start) || !(dur > 0) || !(sr > 0)) return structuredClone(await scan());
  const samples = Math.round(dur * sr);
  const res = { start, end: start + samples / sr, samples, sample_rate: sr, frames: 0, tolerance_seconds: 2 / sr, issues: [], issue_count: 0, origin: Number(j.format?.start_time) || 0, pending: true };
  fastCache.set(key, res);
  return structuredClone(res);
}
export const AUDIO_ISSUE_LABEL = { gap: '시간 공백', overlap: '시간 겹침', backward: '시각 역행', invalid: '시각 없음', rate_change: '샘플레이트 변경' };

// 평균 FPS로 시간축을 재구성하지 않는다. 디코드 순서의 실제 표시 PTS를 사용한다.
// 먼저 디코드 없이 패킷 PTS(버려지는 패킷 제외)를 표시 순서로 정렬해 쓴다 — 4K에서 수십 배 빠르다.
// 패킷 1개 = 프레임 1개임이 확인될 때만(패킷 수 = nb_frames, 또는 nb_frames가 없으면 프로그레시브) 이 값을 쓰고,
// 필드 단위 부호화(인터레이스) 등으로 어긋날 수 있으면 실제 디코드 프레임 PTS로 되돌아간다.
const timestampCache = new Map(); // path|size|mtime → PTS 배열(같은 파일을 여러 번 열 때 다시 읽지 않는다)
export async function videoTimestamps(file, { signal } = {}) {
  const st = fs.statSync(file);
  const key = `${path.resolve(file)}|${st.size}|${st.mtimeMs}`;
  if (!timestampCache.has(key)) timestampCache.set(key, (await packetTimestamps(file, { signal })) || (await decodedTimestamps(file, { signal })));
  return timestampCache.get(key).slice();
}
async function packetTimestamps(file, { signal } = {}) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,field_order,r_frame_rate,duration:format=duration:packet=pts_time,flags', '-of', 'json', file], { signal });
  if (r.code !== 0) return null;
  const j = JSON.parse(r.stdout);
  const s = j.streams?.[0] || {};
  const pts = (j.packets || []).filter((p) => !String(p.flags || '').includes('D')).map((p) => Number(p.pts_time)).sort((a, b) => a - b);
  if (!packetsAreFrames(pts, s, j.format?.duration)) return null;
  return pts;
}
// 패킷 표시 시각 목록이 프레임 하나씩인지(디코드 없이 쓸 수 있는지). s = ffprobe 스트림(nb_frames·field_order·r_frame_rate·duration)
export function packetsAreFrames(pts, s, formatDuration) {
  const n = Number(s.nb_frames);
  let oneToOne = n > 0 ? pts.length === n : s.field_order === 'progressive';
  // 프레임 수가 헤더에 없는 인터레이스(P2 AVC-Intra MXF 등, D-116): 패킷 수 = 길이 × 프레임레이트(정수에 0.01 안)이고
  // 간격이 모두 한 프레임(±0.1ms)이면 패킷 하나 = 프레임 하나로 본다. 필드마다 패킷이면 수가 두 배·간격이 반이라 여기서 걸러져 예전처럼 디코드한다.
  // 예전에는 바로 전체 디코드로 갔다(7분 1080i AVC-Intra 286초)
  if (!oneToOne && !(n > 0) && pts.length > 1) {
    const fr = ratio(s.r_frame_rate).value, dur = Number(formatDuration ?? s.duration);
    const want = dur * fr, step = 1 / fr;
    oneToOne = fr > 0 && Number.isFinite(want) && pts.length === Math.round(want) && Math.abs(want - Math.round(want)) < 0.01
      && pts.every((p, i) => !i || Math.abs(p - pts[i - 1] - step) < 1e-4);
  }
  return oneToOne && pts.length > 0 && pts.every((p, i) => Number.isFinite(p) && (!i || p > pts[i - 1]));
}
async function decodedTimestamps(file, { signal } = {}) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', file], { signal });
  if (r.code !== 0) throw new EngineError('TIMESTAMP_UNSUPPORTED', '원본 프레임의 표시 시각을 읽지 못했습니다.', 3);
  const pts = (JSON.parse(r.stdout).frames || []).map((f) => Number(f.best_effort_timestamp_time));
  if (!pts.length || pts.some((p, i) => !Number.isFinite(p) || (i && p <= pts[i - 1])))
    throw new EngineError('TIMESTAMP_UNSUPPORTED', '누락되거나 중복·역행하는 프레임 PTS는 지원하지 않습니다.', 3);
  return pts;
}

// 패킷 PTS를 표시 순서로 정렬한다(B-frame 부호화 순서와 구분). 디코드 없이 전체 시간축 검사.
// CFR도 컨테이너 tick 반올림으로 간격이 1 tick 달라질 수 있으므로 이를 VFR로 오인하지 않는다.
// MP4/MOV는 표본 표(moov)로 같은 판정(D-110) — 해석하지 못하면 예전처럼 패킷 전체 읽기
async function packetTimingVfr(file, format, stream) {
  if (String(format?.format_name || '').split(',').includes('mov')) {
    const t = mp4VideoTiming(file, stream.id);
    if (t) return t.vfr;
  }
  // MKV/WebM는 블록 머리만 읽어 같은 판정(D-117). MTS(MPEG-TS)는 색인이 없어 지름길이 없다 — 전체 읽기 그대로
  if (String(format?.format_name || '').split(',').includes('matroska')) {
    const t = mkvVideoTiming(file);
    if (t) return t.vfr;
  }
  return variablePacketTiming(file, stream);
}

export async function variablePacketTiming(file, stream) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', String(stream.index), '-show_entries', 'packet=pts_time', '-of', 'json', file], { timeoutMs: 120000 });
  if (r.code !== 0) throw new EngineError('PROBE_FAILED', '영상 패킷의 시간축을 읽지 못했습니다.', 3);
  const pts = (JSON.parse(r.stdout).packets || []).map((p) => Number(p.pts_time)).filter(Number.isFinite).sort((a, b) => a - b);
  let min = Infinity, max = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i] - pts[i - 1];
    if (d > 0) { min = Math.min(min, d); max = Math.max(max, d); }
  }
  return max - min > (ratio(stream.time_base).value || 0.001) + 0.000002;
}

// MXF는 시간축이 고정 편집 단위(EditRate)다: ffmpeg MXF 디먹서는 패킷 시각을 편집 단위 번호로 매기고(time_base = 1/EditRate),
// VFR 영상을 MXF로 감싸도 간격 정보는 남지 않는다(D-071 시험). 그래서 전체 패킷 읽기(실제 MXF 1~49초)는 찾을 것이 없다.
// 아래가 모두 맞을 때만 전체 읽기를 건너뛴다 — 하나라도 다르면 false(전체 읽기로 판정):
// 형식이 mxf, time_base = 1/r_frame_rate = 1/avg_frame_rate(정확히), 앞 64개 패킷의 DTS가 1 tick씩 빠짐없이 늘고 PTS가 정수·중복 없음.
// 앞부분 PTS 정렬은 GOP 중간에서 잘리면 틈이 생겨(재정렬) 쓰지 않고 디코드 순서인 DTS를 본다.
export async function fixedEditUnitTiming(file, format, stream) {
  if (!String(format?.format_name || '').split(',').includes('mxf')) return false;
  const tb = ratio(stream.time_base), r = ratio(stream.r_frame_rate), a = ratio(stream.avg_frame_rate);
  if (!(tb.num > 0 && tb.den > 0 && r.num > 0 && r.den > 0 && tb.num * r.num === tb.den * r.den && a.num * r.den === a.den * r.num)) return false;
  const res = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', String(stream.index), '-read_intervals', '%+#64', '-show_entries', 'packet=pts,dts', '-of', 'json', file], { timeoutMs: 30000 });
  if (res.code !== 0) return false;
  let packets;
  try { packets = JSON.parse(res.stdout).packets || []; } catch { return false; }
  if (packets.length < 2) return false;
  const dts = packets.map((p) => Number(p.dts)), pts = packets.map((p) => Number(p.pts));
  if (dts.some((d, i) => !Number.isInteger(d) || (i && d !== dts[i - 1] + 1))) return false;
  return pts.every(Number.isInteger) && new Set(pts).size === pts.length;
}

// 같은 파일(경로·크기·수정시각)을 다시 검사하지 않는다 — 파일 추가·전환·렌더마다 불린다(ffprobe 2회, 약 0.15초)
const inspectCache = new Map();
// 원본 항목이 영상과 음성을 다른 파일로 가질 수 있다(P2: 영상 = 카드의 원본 MXF, 음성 = 채널을 합친 작업용 WAV — src.audio).
// 음성을 읽는 곳은 이 경로를, 영상을 읽는 곳은 src.path를 쓴다.
export const sourceAudioPath = (src) => src.audio?.path || src.path;
// 원본 항목의 미디어 정보: 영상은 src.path, 음성은 src.audio(있으면)
// 작업자 스레드(렌더)에 이미 읽은 미디어 정보를 넘긴다(D-055 — 렌더마다 ffprobe를 다시 돌리지 않게).
// 키에 경로·크기·수정 시각이 들어 있어 그사이 파일이 바뀌면 작업자는 이 값을 쓰지 않고 다시 읽는다
export async function inspectCacheEntries(files) {
  const out = [];
  for (const f of files) {
    if (!f) continue;
    const file = path.resolve(f);
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    const key = `${file}|${st.size}|${st.mtimeMs}`;
    if (inspectCache.has(key)) { try { out.push([key, await inspectCache.get(key)]); } catch {} }
  }
  return out;
}
export function seedInspectCache(entries) {
  for (const [k, v] of entries || []) if (!inspectCache.has(k)) inspectCache.set(k, Promise.resolve(v));
}

export async function inspectSource(src) {
  const info = await inspect(src.path);
  if (!src.audio) return info;
  const a = await inspect(src.audio.path);
  return { ...info, audio: a.audio, warnings: [...info.warnings, ...a.warnings] };
}

export async function inspect(input) {
  const file = path.resolve(input);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new EngineError('INPUT_NOT_FOUND', `파일을 찾을 수 없습니다: ${file}`, 2);
  }
  const key = `${file}|${stat.size}|${stat.mtimeMs}`;
  if (!inspectCache.has(key)) inspectCache.set(key, probeMedia(file, stat).catch((e) => { inspectCache.delete(key); throw e; }));
  return structuredClone(await inspectCache.get(key));
}
async function probeMedia(file, stat) {
  if (!stat.isFile()) throw new EngineError('INPUT_NOT_FILE', `파일이 아닙니다: ${file}`, 2);
  const ffprobe = requireTool('ffprobe');
  const r = await run(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 120000 });
  if (r.code !== 0) throw new EngineError('PROBE_FAILED', `미디어를 읽을 수 없습니다(지원하지 않는 형식일 수 있음): ${r.stderr.trim().slice(0, 300)}`, 3);
  const j = JSON.parse(r.stdout);
  const fmt = j.format || {};
  const warnings = [];
  const video = [];
  const audio = [];
  for (const st of j.streams || []) {
    if (st.codec_type === 'video' && st.disposition?.attached_pic !== 1) {
      const rFps = ratio(st.r_frame_rate);
      const aFps = ratio(st.avg_frame_rate);
      const vfr = (rFps.value > 0 && aFps.value > 0 && Math.abs(rFps.value - aFps.value) / rFps.value > 0.001) || (!(await fixedEditUnitTiming(file, fmt, st)) && await packetTimingVfr(file, fmt, st));
      const transfer = st.color_transfer || null;
      const v = {
        index: st.index,
        codec: st.codec_name,
        profile: st.profile || null,
        width: st.width,
        height: st.height,
        sample_aspect_ratio: st.sample_aspect_ratio || null,
        display_aspect_ratio: st.display_aspect_ratio || null,
        fps_num: (aFps.value ? aFps : rFps).num,
        fps_den: (aFps.value ? aFps : rFps).den,
        fps: Number(((aFps.value || rFps.value) || 0).toFixed(6)),
        vfr,
        field_order: st.field_order || 'unknown',
        pix_fmt: st.pix_fmt || null,
        bit_depth: bitDepthOf(st),
        color_space: st.color_space || null,
        color_transfer: transfer,
        color_primaries: st.color_primaries || null,
        // AVC-Intra의 '전체 범위' 꼬리표는 방송 범위로 읽는다(D-138, avcIntraFullTag). 꼬리표 그대로는 color_range_tag
        color_range: avcIntraFullTag(st.codec_name, st.profile, st.color_range) ? 'tv' : st.color_range || null,
        color_range_tag: st.color_range || null,
        hdr: HDR_TRANSFERS.has(transfer),
        nb_frames: st.nb_frames ? Number(st.nb_frames) : null,
        duration: st.duration ? Number(st.duration) : null,
        start_time: st.start_time ? Number(st.start_time) : null,
        timecode: st.tags?.timecode || null,
        rotation: Number(st.tags?.rotate || st.side_data_list?.find((d) => d.rotation != null)?.rotation || 0),
      };
      if (v.color_range !== v.color_range_tag) warnings.push({ code: 'RANGE_TAG_IGNORED', message: 'AVC-Intra 원본에 전체 범위 꼬리표가 있지만 값은 방송 범위라 방송 범위로 읽습니다(카메라 프록시·EDIUS와 같게).' });
      if (v.vfr) warnings.push({ code: 'VFR', message: '가변 프레임레이트(VFR) 영상입니다. 컷·싱크 처리 시 확인이 필요합니다.' });
      if (v.hdr) warnings.push({ code: 'HDR_UNSUPPORTED', message: `HDR 전송 특성(${transfer})입니다. 색 변환은 지원하지 않으며 임의 SDR 변환을 하지 않습니다.` });
      if (!v.color_transfer || !v.color_primaries) warnings.push({ code: 'COLOR_METADATA_MISSING', message: '색공간 메타데이터가 없습니다. 임의로 Rec.709로 가정하지 않습니다.' });
      video.push(v);
    } else if (st.codec_type === 'audio') {
      audio.push({
        index: st.index,
        codec: st.codec_name,
        sample_rate: Number(st.sample_rate) || null,
        channels: st.channels || null,
        channel_layout: st.channel_layout || null,
        sample_fmt: st.sample_fmt || null,
        bit_depth: Number(st.bits_per_raw_sample || st.bits_per_sample) || null,
        duration: st.duration ? Number(st.duration) : null,
        start_time: st.start_time ? Number(st.start_time) : null,
      });
    }
  }
  if (!video.length && !audio.length) throw new EngineError('NO_MEDIA_STREAMS', '영상·음성 스트림이 없습니다.', 3);
  return {
    path: file,
    size: stat.size,
    mtime_ms: Math.round(stat.mtimeMs),
    container: fmt.format_name || null,
    duration: fmt.duration ? Number(fmt.duration) : null,
    start_time: fmt.start_time ? Number(fmt.start_time) : null,
    bit_rate: fmt.bit_rate ? Number(fmt.bit_rate) : null,
    timecode: fmt.tags?.timecode || video[0]?.timecode || null,
    creation_time: fmt.tags?.creation_time || null,
    video,
    audio,
    warnings,
  };
}
