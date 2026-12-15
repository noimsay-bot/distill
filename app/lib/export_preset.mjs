// 타임라인 MPEG-2 출력 프리셋과 출력 검증(ffprobe) 보고서. DEVELOPMENT_SPEC F-07 / M4.
// - 기본 프리셋은 실제 인제스트된 JTBC 정제본 파일(EDIUS 출력, D-031)을 ffprobe·MXF 라벨로 분석한 형식에 맞춘다:
//   OP1a MXF · MPEG-2 4:2:2P@HL 50Mbps CBR(XDCAM HD422) · 1080i 29.97 TFF · GOP 15(B 2) · VBV 17,825,792bit ·
//   PCM 16bit 48kHz 모노 트랙 2개(CH1 음성 · CH2 현장음) · 드롭프레임 타임코드 00:00:00;00.
//   방송사 송출 규격 문서는 여전히 없다 — 고정 '송출 프리셋'으로 부르지 않는다.
// - 사용자 프리셋: 비트레이트·GOP·B프레임·주사 방식(필드 순서)·크로마·오디오 비트 깊이·오디오 트랙 구성·타임코드 방식을 바꿀 수 있다.
//   해상도·프레임레이트는 프로젝트 프로파일(1920×1080 29.97, p2.mjs PROFILE_XML)을 따른다(melt에 width/height를 주면 끝에서 멈춤 — 실측).
//   오디오는 2채널(CH1 음성 · CH2 현장음) 배치만 만든다 — 4채널 출력은 규격 확인 전 지원하지 않는다. 48kHz 고정.
// - 출력은 두 단계다: ① melt가 타임라인을 MPEG-2 + 스테레오 PCM MXF로 인코드 ② ffmpeg 마무리(finalizeMxf):
//   영상은 스트림 복사(다시 인코드하지 않음), 스테레오를 모노 트랙 2개로 샘플 그대로 나누고, 타임코드를 쓴다.
// - 설치된 ffmpeg(Shotcut 번들 — melt와 같은 라이브러리)가 실제로 지원하는 크로마·코덱인지 확인하고, 지원하지 않으면 출력하지 않는다.
// - 출력 뒤 ffprobe로 다시 읽어 프리셋·타임라인 길이와 대조한 보고서(<출력>.export_report.json)를 쓴다. 메타데이터만 담는다.
// - 레퍼런스에 있는 빈 SMPTE 436M ANC 데이터 트랙(프레임마다 ANC 0개)은 만들지 않는다: 설치된 ffmpeg로는 내용 없는 ANC 트랙을 만들 수 없고,
//   가짜 ANC(자막 등) 데이터를 넣지 않는다(D-031).
import fs from 'node:fs';
import { EngineError, run } from '../../engine/tools.mjs';

export const PROFILE = { width: 1920, height: 1080, fps_num: 30000, fps_den: 1001 };
export const DEFAULT_PRESET = Object.freeze({
  id: 'edius-jtbc-xdcam50', name: 'JTBC 정제본 인제스트 형식 (기본)', builtin: true,
  video_bitrate_mbps: 50, gop: 15, b_frames: 2, scan: 'tff', pix_fmt: 'yuv422p', audio_codec: 'pcm_s16le', audio_channels: 2, sample_rate: 48000,
  audio_layout: 'mono_tracks', drop_frame: true,
});
const SCANS = { tff: '인터레이스 TFF', bff: '인터레이스 BFF', progressive: '프로그레시브' };
const PIX = { yuv422p: '4:2:2', yuv420p: '4:2:0' };
const ACODEC = { pcm_s16le: 'PCM 16bit', pcm_s24le: 'PCM 24bit' };
const LAYOUT = { mono_tracks: '모노 트랙 2개', stereo: '스테레오 트랙 1개' };
const VBV_50M = 17825792; // 레퍼런스 MPEG-2 시퀀스 헤더의 VBV 버퍼(bit) = 1088 × 16384. 다른 비트레이트는 비례
export const startTimecode = (p) => (p.drop_frame ? '00:00:00;00' : '00:00:00:00');

const bad = (msg) => { throw new EngineError('BAD_PRESET', msg, 2); };
// 화면·설정에서 온 값을 검사해 정규화한다(모르는 키는 버린다). 예전에 저장한 프리셋(트랙 구성·타임코드 없음)은 예전 출력과 같게 스테레오·논드롭
export function validatePreset(p) {
  if (!p || typeof p !== 'object') bad('프리셋 형식이 올바르지 않습니다.');
  const name = String(p.name ?? '').trim();
  if (!name || name.length > 60) bad('프리셋 이름을 1~60자로 입력하세요.');
  const int = (v, lo, hi, what) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) bad(`${what}는 ${lo}~${hi} 사이 정수여야 합니다.`); return n; };
  const out = {
    id: String(p.id || '').match(/^[a-z0-9-]{1,40}$/) ? String(p.id) : `user-${Date.now().toString(36)}`,
    name,
    builtin: false,
    video_bitrate_mbps: int(p.video_bitrate_mbps, 10, 80, '영상 비트레이트(Mbps)'),
    gop: int(p.gop, 1, 30, 'GOP 길이'),
    b_frames: int(p.b_frames, 0, 2, 'B프레임 수'),
    scan: p.scan,
    pix_fmt: p.pix_fmt,
    audio_codec: p.audio_codec,
    audio_channels: int(p.audio_channels ?? 2, 2, 2, '오디오 채널 수(지금은 2채널만)'),
    sample_rate: int(p.sample_rate ?? 48000, 48000, 48000, '샘플레이트(48kHz만)'),
    audio_layout: p.audio_layout ?? 'stereo',
    drop_frame: p.drop_frame ?? false,
  };
  if (!SCANS[out.scan]) bad('주사 방식은 tff·bff·progressive 중 하나여야 합니다.');
  if (!PIX[out.pix_fmt]) bad('크로마는 yuv422p·yuv420p 중 하나여야 합니다.');
  if (!ACODEC[out.audio_codec]) bad('오디오 형식은 pcm_s16le·pcm_s24le 중 하나여야 합니다.');
  if (!LAYOUT[out.audio_layout]) bad('오디오 트랙 구성은 mono_tracks·stereo 중 하나여야 합니다.');
  if (typeof out.drop_frame !== 'boolean') bad('타임코드 방식(드롭프레임 여부)이 올바르지 않습니다.');
  if (out.b_frames >= out.gop) bad('B프레임 수는 GOP 길이보다 작아야 합니다.');
  return out;
}
// XDCAM HD422 50M 1080i(xd5e)와 정확히 같은 조건일 때만 XDCAM 식별자를 단다. 다른 조합에 임의의 XDCAM 식별자를 붙이지 않는다
export const isXdcam422 = (p) => p.pix_fmt === 'yuv422p' && p.video_bitrate_mbps === 50 && p.scan === 'tff';
export const describePreset = (p) => `MPEG-2 ${p.video_bitrate_mbps}Mbps CBR · ${PIX[p.pix_fmt]} · GOP ${p.gop}(B ${p.b_frames}) · MXF · 1080 29.97 ${SCANS[p.scan]} · ${ACODEC[p.audio_codec]} 48kHz ${LAYOUT[p.audio_layout || 'stereo']} · TC ${startTimecode(p)}${isXdcam422(p) ? ' · XDCAM HD422' : ''}`;
export const vbvBits = (p) => Math.round(VBV_50M * p.video_bitrate_mbps / 50);

// melt avformat consumer 인수(1단계: 스테레오 PCM 한 트랙으로 인코드)
// DC 정밀도(D-168): melt는 'dc=10'을 무시해 8비트로 나왔다(EDIUS 정제본은 10비트) — melt에서는 intra_dc_precision=2(= 10비트)라야 먹는다.
// 인터레이스는 교차 스캔(alternate_scan, EDIUS 정제본과 같음). 같은 장면 비교에서 두 가지를 다 켜야 PSNR·SSIM 모두 EDIUS 이상이었다
export function presetArgs(p) {
  const mb = p.video_bitrate_mbps, il = p.scan !== 'progressive';
  return [
    'f=mxf', 'vcodec=mpeg2video',
    ...(il ? [`top_field_first=${p.scan === 'tff' ? 1 : 0}`, 'progressive=0'] : ['progressive=1']),
    `pix_fmt=${p.pix_fmt}`,
    `minrate=${mb}M`, `maxrate=${mb}M`, `vb=${mb}M`, 'intra_dc_precision=2', ...(il ? ['alternate_scan=1'] : []), 'intra_vlc=1', 'non_linear_quant=1',
    'lmin=1*QP2LAMBDA', 'rc_max_vbv_use=1', 'rc_min_vbv_use=1', 'qmin=1', 'qmax=12',
    `bufsize=${vbvBits(p)}`, `g=${p.gop}`, `bf=${p.b_frames}`,
    ...(isXdcam422(p) ? ['vtag=xd5e'] : []),
    `acodec=${p.audio_codec}`, `channels=${p.audio_channels}`, `ar=${p.sample_rate}`,
  ];
}

// 같은 영상 인코드를 ffmpeg 명령줄로(빠른 출력 D-168 — fast_export.mjs). melt 인수와 값이 같아야 한다(시험 PRESET-args)
// 인터레이스 DCT·움직임 찾기(ildct·ilme)는 melt가 progressive=0이면 켜는 것과 같다. 색 정보는 melt 출력과 같게 BT.709·방송 범위
export function ffmpegVideoArgs(p) {
  const mb = p.video_bitrate_mbps, il = p.scan !== 'progressive';
  return [
    '-c:v', 'mpeg2video', '-pix_fmt', p.pix_fmt, ...(il ? ['-flags', '+ildct+ilme', '-alternate_scan', '1'] : []),
    '-b:v', `${mb}M`, '-minrate', `${mb}M`, '-maxrate', `${mb}M`, '-dc', '10', '-intra_vlc', '1', '-non_linear_quant', '1',
    '-lmin', '1*QP2LAMBDA', '-rc_max_vbv_use', '1', '-rc_min_vbv_use', '1', '-qmin', '1', '-qmax', '12',
    '-bufsize', String(vbvBits(p)), '-g', String(p.gop), '-bf', String(p.b_frames),
    ...(isXdcam422(p) ? ['-tag:v', 'xd5e'] : []),
    '-aspect', '16:9', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
  ];
}

// 2단계 마무리 인수: 영상 스트림 복사, 오디오 트랙 구성, 타임코드. PCM을 같은 비트 깊이로 나누므로 샘플 값은 그대로다
export function finalizeArgs(p, src, out) {
  const audio = (p.audio_layout || 'stereo') === 'mono_tracks'
    ? ['-filter_complex', '[0:a:0]channelsplit=channel_layout=stereo[a1][a2]', '-map', '[a1]', '-map', '[a2]', '-c:a', p.audio_codec]
    : ['-map', '0:a:0', '-c:a', 'copy'];
  return ['-v', 'error', '-nostdin', '-y', '-i', src, '-map', '0:v:0', '-c:v', 'copy', ...audio, '-timecode', startTimecode(p), '-f', 'mxf', out];
}
export async function finalizeMxf(src, out, p, { ffmpeg, signal } = {}) {
  const r = await run(ffmpeg, finalizeArgs(p, src, out), { signal });
  if (r.code !== 0) throw new EngineError('FINALIZE_FAILED', `출력 마무리(트랙 구성·타임코드)에 실패했습니다: ${r.stderr.slice(-400)}`, 5);
}

// 설치된 ffmpeg가 지원하는 것(한 번만 확인)
let capsCache = null;
export async function ffmpegCaps(ffmpeg) {
  if (capsCache?.ffmpeg === ffmpeg) return capsCache;
  const enc = (await run(ffmpeg, ['-hide_banner', '-h', 'encoder=mpeg2video'])).stdout;
  const mux = (await run(ffmpeg, ['-hide_banner', '-h', 'muxer=mxf'])).stdout;
  const list = (await run(ffmpeg, ['-hide_banner', '-encoders'])).stdout;
  const flt = (await run(ffmpeg, ['-hide_banner', '-h', 'filter=channelsplit'])).stdout;
  const pix = (enc.match(/Supported pixel formats:([^\n]*)/) || [, ''])[1].trim().split(/\s+/).filter(Boolean);
  capsCache = {
    ffmpeg, mpeg2video: /Encoder mpeg2video/.test(enc), mxf: /Muxer mxf/.test(mux), pix_fmts: pix, channelsplit: /Filter channelsplit/.test(flt),
    audio_codecs: Object.keys(ACODEC).filter((c) => new RegExp(`\\s${c}\\s`).test(list)),
  };
  return capsCache;
}
export function checkSupported(p, caps) {
  const miss = [];
  if (!caps.mpeg2video) miss.push('MPEG-2 인코더');
  if (!caps.mxf) miss.push('MXF 포맷');
  if (!caps.pix_fmts.includes(p.pix_fmt)) miss.push(`크로마 ${p.pix_fmt}`);
  if (!caps.audio_codecs.includes(p.audio_codec)) miss.push(`오디오 ${p.audio_codec}`);
  if (p.audio_layout === 'mono_tracks' && !caps.channelsplit) miss.push('채널 나누기(channelsplit)');
  if (miss.length) throw new EngineError('PRESET_UNSUPPORTED', `설치된 ffmpeg가 지원하지 않습니다: ${miss.join(', ')}. 다른 값을 고르세요(몰래 다른 형식으로 바꾸지 않습니다).`, 3);
}

// MPEG-2 picture coding extension(시작 코드 00 00 01 B5, 위 4비트 = 8)을 읽는다 — ffprobe로는 DC 정밀도·스캔 방식이 보이지 않는다(D-168).
// MXF(프레임 감싸기)에서도 영상 바이트가 그대로 들어 있어 파일 앞부분에서 찾는다
const PCE = Buffer.from([0, 0, 1, 0xb5]);
export function mpeg2PictureExts(buf, max = 60) {
  const out = [];
  for (let i = buf.indexOf(PCE); i >= 0 && i + 9 <= buf.length && out.length < max; i = buf.indexOf(PCE, i + 4)) {
    const b = buf.subarray(i + 4);
    if (b[0] >> 4 !== 8) continue;
    out.push({ intra_dc_precision: 8 + ((b[2] >> 2) & 3), picture_structure: b[2] & 3, top_field_first: b[3] >> 7, frame_pred_frame_dct: (b[3] >> 6) & 1, q_scale_type: (b[3] >> 4) & 1, intra_vlc_format: (b[3] >> 3) & 1, alternate_scan: (b[3] >> 2) & 1, progressive_frame: b[4] >> 7 });
  }
  return out;
}
function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(bytes); return b.subarray(0, fs.readSync(fd, b, 0, bytes, 0)); } finally { fs.closeSync(fd); }
}

// 출력 검증: ffprobe로 다시 읽어 프리셋·기대 길이와 대조. 각 항목 ok | fail | unknown
// 빠른 검증(D-168): 16GB 파일을 끝까지 다시 읽지 않는다(41분 출력에서 42초). GOP는 앞 450프레임, 프레임 수는 MXF 머리의 길이(muxer가 쓴 프레임 수)와
// 끝 부분의 마지막 영상 패킷 위치를 둘 다 본다. 인코드 설정(DC 정밀도·스캔·필드 순서)은 앞부분 MPEG-2 머리로
export async function verifyExport(file, p, { ffprobe, expectedFrames }) {
  const r = await run(ffprobe, ['-v', 'error', '-show_entries', 'format=format_name,duration,bit_rate:format_tags=timecode,operational_pattern_ul:stream=index,codec_type,codec_name,profile,width,height,pix_fmt,field_order,r_frame_rate,bit_rate,sample_rate,channels,duration,duration_ts,time_base:stream_side_data=buffer_size', '-of', 'json', file]);
  if (r.code !== 0) throw new EngineError('VERIFY_FAILED', `출력 파일을 읽지 못했습니다: ${r.stderr.slice(-300)}`, 5);
  const j = JSON.parse(r.stdout || '{}');
  const v = j.streams?.find((s) => s.codec_type === 'video');
  const as = (j.streams || []).filter((s) => s.codec_type === 'audio'), a = as[0];
  const fps0 = PROFILE.fps_num / PROFILE.fps_den;
  // 키프레임 간격(GOP): 앞 450프레임(30 GOP). 첫 GOP는 열린 GOP라 짧을 수 있어 둘째부터 가장 많은 간격을 쓴다
  const pk = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#450', '-show_entries', 'packet=flags', '-of', 'csv=p=0', file]);
  const flags = String(pk.stdout).split(/\r?\n/).filter(Boolean);
  // 프레임 수: MXF 머리의 영상 길이(편집 단위) + 끝 1.5초의 패킷 중 가장 늦은 위치
  const tb = String(v?.time_base || '').split('/').map(Number), tbSec = tb[1] ? tb[0] / tb[1] : NaN;
  const headerFrames = Number.isFinite(Number(v?.duration_ts)) && tbSec ? Math.round((Number(v.duration_ts) * tbSec) * fps0) : null;
  const tailFrom = Math.max(0, expectedFrames / fps0 - 1.5);
  const tl = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', `${tailFrom.toFixed(3)}%`, '-show_entries', 'packet=pts', '-of', 'csv=p=0', file]);
  const pts = String(tl.stdout).split(/\r?\n/).filter((x) => /^\d+$/.test(x.trim())).map(Number);
  const tailFrames = pts.length && tbSec ? Math.round(Math.max(...pts) * tbSec * fps0) + 1 : null;
  const frameCount = headerFrames != null && tailFrames != null && headerFrames !== tailFrames ? `${headerFrames}(머리) / ${tailFrames}(끝)` : headerFrames ?? tailFrames;
  let exts = [];
  try { exts = mpeg2PictureExts(readHead(file, 8 << 20)); } catch {}
  const keys = flags.map((f, i) => (f.startsWith('K') ? i : -1)).filter((i) => i >= 0);
  const gaps = keys.slice(1).map((k, i) => k - keys[i]).slice(1);
  const count = new Map();
  for (const g of gaps) count.set(g, (count.get(g) || 0) + 1);
  const gop = gaps.length ? [...count].sort((x, y) => y[1] - x[1])[0][0] : null;
  const fps = PROFILE.fps_num / PROFILE.fps_den;
  const vdur = Number(v?.duration ?? j.format?.duration), adur = Math.max(...as.map((s) => Number(s.duration)));
  const scanOf = (fo) => ({ tt: 'tff', bb: 'bff', progressive: 'progressive' }[fo] ?? null);
  const layout = p.audio_layout || 'stereo';
  const wantTracks = layout === 'mono_tracks' ? `${p.audio_channels}×1ch` : `1×${p.audio_channels}ch`;
  const gotTracks = as.length ? (as.every((s) => s.channels === as[0].channels) ? `${as.length}×${as[0].channels}ch` : as.map((s) => `${s.channels}ch`).join('+')) : null;
  const vbv = v?.side_data_list?.find((d) => d.buffer_size != null)?.buffer_size;
  const checks = [];
  const add = (key, label, expected, actual, ok) => checks.push({ key, label, expected, actual: actual ?? null, status: actual == null || actual === '' || Number.isNaN(actual) ? 'unknown' : ok ? 'ok' : 'fail' });
  add('container', '컨테이너', 'mxf', j.format?.format_name, String(j.format?.format_name).split(',').includes('mxf'));
  add('op', 'MXF 운용 패턴', 'OP1a', j.format?.tags?.operational_pattern_ul && (/\.0d010201\.0101/.test(j.format.tags.operational_pattern_ul) ? 'OP1a' : j.format.tags.operational_pattern_ul), /\.0d010201\.0101/.test(j.format?.tags?.operational_pattern_ul || ''));
  add('vcodec', '영상 코덱', 'mpeg2video', v?.codec_name, v?.codec_name === 'mpeg2video');
  add('size', '해상도', `${PROFILE.width}x${PROFILE.height}`, v && `${v.width}x${v.height}`, v?.width === PROFILE.width && v?.height === PROFILE.height);
  add('fps', '프레임레이트', `${PROFILE.fps_num}/${PROFILE.fps_den}`, v?.r_frame_rate, v?.r_frame_rate === `${PROFILE.fps_num}/${PROFILE.fps_den}`);
  add('scan', '주사 방식', p.scan, scanOf(v?.field_order) ?? v?.field_order, scanOf(v?.field_order) === p.scan);
  add('pix_fmt', '크로마', p.pix_fmt, v?.pix_fmt, v?.pix_fmt === p.pix_fmt);
  const vbr = Number(v?.bit_rate) / 1e6;
  add('bitrate', '영상 비트레이트(Mbps, 헤더)', p.video_bitrate_mbps, Number.isFinite(vbr) ? vbr : null, Math.abs(vbr - p.video_bitrate_mbps) <= p.video_bitrate_mbps * 0.05);
  // VBV 버퍼는 MPEG-2 헤더에 16384bit 단위로 기록된다
  add('vbv', 'VBV 버퍼(bit)', vbvBits(p), vbv ?? null, Math.abs(vbv - vbvBits(p)) < 16384);
  add('gop', 'GOP 길이(키프레임 간격)', p.gop, gop, gop === p.gop);
  add('frames', '영상 프레임 수', expectedFrames, frameCount, headerFrames === expectedFrames && tailFrames === expectedFrames);
  add('vduration', '영상 길이(초)', +(expectedFrames / fps).toFixed(3), Number.isFinite(vdur) ? +vdur.toFixed(3) : null, Math.abs(vdur - expectedFrames / fps) <= 1 / fps + 1e-3);
  add('atracks', '오디오 트랙 구성', wantTracks, gotTracks, gotTracks === wantTracks);
  add('acodec', '오디오 형식', p.audio_codec, a && [...new Set(as.map((s) => s.codec_name))].join('+'), as.length && as.every((s) => s.codec_name === p.audio_codec));
  add('sample_rate', '샘플레이트', p.sample_rate, a ? Number(a.sample_rate) : null, as.length && as.every((s) => Number(s.sample_rate) === p.sample_rate));
  add('timecode', '시작 타임코드', startTimecode(p), j.format?.tags?.timecode, j.format?.tags?.timecode === startTimecode(p));
  // 인코드 세부 설정(D-168): DC 정밀도 10비트, 인터레이스면 교차 스캔·필드 순서. 앞부분 MPEG-2 머리 여러 장이 모두 같아야 한다
  const uniq = (k) => [...new Set(exts.map((e) => e[k]))];
  const il = p.scan !== 'progressive';
  add('dc', 'DC 정밀도(비트)', 10, exts.length ? uniq('intra_dc_precision').join('/') : null, exts.length && uniq('intra_dc_precision').every((x) => x === 10));
  add('alt_scan', '계수 스캔', il ? '교차(alternate)' : '지그재그', exts.length ? uniq('alternate_scan').map((x) => (x ? '교차(alternate)' : '지그재그')).join('/') : null, exts.length && uniq('alternate_scan').every((x) => x === (il ? 1 : 0)));
  if (il) add('tff_flag', '그림 머리 필드 순서', p.scan, exts.length ? uniq('top_field_first').map((x) => (x ? 'tff' : 'bff')).join('/') : null, exts.length && uniq('top_field_first').every((x) => x === (p.scan === 'tff' ? 1 : 0)));
  add('av_sync', '음성·영상 길이 차(초)', `≤ ${(1 / fps).toFixed(3)}`, Number.isFinite(adur) && Number.isFinite(vdur) ? +(adur - vdur).toFixed(4) : null, Math.abs(adur - vdur) <= 1 / fps + 1e-3);
  const fails = checks.filter((c) => c.status === 'fail').length, unknown = checks.filter((c) => c.status === 'unknown').length;
  return { ok: !fails && !unknown, fails, unknown, checks, profile: v?.profile ?? null };
}
