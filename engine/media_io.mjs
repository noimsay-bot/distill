// 미디어 검사(ffprobe) — 규격을 하드코딩하지 않고 실제 파일에서 읽는다 (DEVELOPMENT_SPEC §2, F-01)
import fs from 'node:fs';
import path from 'node:path';
import { EngineError, requireTool, run } from './tools.mjs';

const ratio = (s) => {
  const [a, b] = String(s || '0/0').split('/').map(Number);
  return { num: a || 0, den: b || 0, value: b ? a / b : 0 };
};
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67']); // PQ, HLG
const bitDepthOf = (st) => {
  if (st.bits_per_raw_sample && Number(st.bits_per_raw_sample) > 0) return Number(st.bits_per_raw_sample);
  const m = String(st.pix_fmt || '').match(/p(9|10|12|14|16)/);
  return m ? Number(m[1]) : st.pix_fmt ? 8 : null;
};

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
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,field_order:packet=pts_time,flags', '-of', 'json', file], { signal });
  if (r.code !== 0) return null;
  const j = JSON.parse(r.stdout);
  const s = j.streams?.[0] || {};
  const pts = (j.packets || []).filter((p) => !String(p.flags || '').includes('D')).map((p) => Number(p.pts_time)).sort((a, b) => a - b);
  const n = Number(s.nb_frames);
  const oneToOne = n > 0 ? pts.length === n : s.field_order === 'progressive';
  if (!oneToOne || !pts.length || pts.some((p, i) => !Number.isFinite(p) || (i && p <= pts[i - 1]))) return null;
  return pts;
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
      const vfr = (rFps.value > 0 && aFps.value > 0 && Math.abs(rFps.value - aFps.value) / rFps.value > 0.001) || (!(await fixedEditUnitTiming(file, fmt, st)) && await variablePacketTiming(file, st));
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
        color_range: st.color_range || null,
        hdr: HDR_TRANSFERS.has(transfer),
        nb_frames: st.nb_frames ? Number(st.nb_frames) : null,
        duration: st.duration ? Number(st.duration) : null,
        start_time: st.start_time ? Number(st.start_time) : null,
        timecode: st.tags?.timecode || null,
        rotation: Number(st.tags?.rotate || st.side_data_list?.find((d) => d.rotation != null)?.rotation || 0),
      };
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
