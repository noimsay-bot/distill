// 표시 프록시 구간 변환(D-106). 브라우저가 못 여는 원본을 파일 앞에서부터 한 번에 바꾸면(browser_proxy.mjs 예전 경로)
// 뒤쪽은 변환이 거기까지 와야 볼 수 있었다(3분 1080i MXF 30초, 31분이면 약 5분). FilmCraft의 재생 위치 중심 미리 읽기처럼
// 재생·탐색하는 위치의 구간(약 5초)부터 바꾸고 그 뒤 몇 구간만 미리 바꾼다. 화면은 MediaSource로 구간을 이어 붙인다(seg_player.js).
//
// 구간 i = 영상 프레임 [i·N, (i+1)·N) (N = 약 5초의 프레임 수). 화면 시각 = 프레임 번호 / fps (편집 화면의 frame/FPS와 같은 기준,
// 미디어 시각 0 = 첫 영상 PTS). 한 번의 ffmpeg로 두 파일을 만든다:
// - 영상: 원본 PTS로 정확히 그 프레임만(trim start_pts/end_pts — 초 단위 trim은 경계를 걸친 앞 프레임까지 넣는다), B 프레임 없음
//   (조각 MP4는 첫 시각을 0으로 맞추므로 B 프레임이 있으면 첫 프레임이 2프레임 늦게 놓인다). 첫 프레임 = 시각 0.
// - 음성: 구간 앞뒤로 AUDIO_MARGIN_SEC만큼 더(경계에서 끊기지 않게 — 화면이 구간 경계에서 append window로 자른다).
//   AAC 인코더 지연(1024표본) 뒤에 첫 표본이 온다(시험으로 고정). 원본 표본만 쓰고 무음을 채우지 않는다.
// 표시 전용: 출력·렌더·프로젝트에는 쓰지 않는다. VFR(고정 간격이 아님)·브라우저가 바로 재생하는 원본·이미 다 만든 전체 프록시는 예전 경로.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { avcIntraFullTag } from '../../engine/media_io.mjs';
import { lowerPriority } from '../../engine/tools.mjs';
import { recallProbe } from './probe_memo.mjs';

export const SEG_SEC = 5;
export const PART_STEP = 15; // 부분 구간(D-130)은 이 프레임 수의 배수에서 시작(키프레임 간격과 같은 약 0.5초)
// 부분 구간은 구간 끝을 이만큼 넘어 다음 구간 앞부분까지 만든다(D-131): 구간의 마지막 프레임을 볼 때 브라우저는 뒤 프레임이 더 와야 화면을 낸다.
// 다음 구간을 동시에 만들지 않아도 되고, 이어 재생할 여유도 생긴다. 키프레임 간격과 같아 다음 구간과 겹쳐 붙여도 빠지는 프레임이 없다
export const PART_OVER = PART_STEP;
export const AUDIO_MARGIN_SEC = 0.2;
export const AAC_DELAY_SAMPLES = 1024; // ffmpeg 내장 AAC 인코더의 앞 지연(initial_padding)
const SEEK_LEAD_SEC = 1; // 입력 찾기는 구간보다 1초 앞에서(그 뒤 PTS로 정확히 자른다)
// 모든 프레임이 키프레임인 원본(P2 AVC-Intra·ProRes·DNxHD 등)은 찾기가 그 프레임에 바로 선다 — 1초 앞에서 풀면 30장을 버린다(D-131).
// 음성 여유(AUDIO_MARGIN_SEC)보다는 앞이어야 음성 앞부분이 빠지지 않는다
const SEEK_LEAD_INTRA_SEC = AUDIO_MARGIN_SEC + 0.1;
const intraOnly = (v) => /intra/i.test(v.profile || '') || ['prores', 'dnxhd', 'mjpeg', 'dvvideo'].includes(v.codec_name);
// 옮겨 담기(D-137): 브라우저가 직접 푸는 H.264 인트라(P2 AVC-Intra 50/100 — 10bit 4:2:0·4:2:2)는 풀어서 다시 압축하지 않고 MXF에서 MP4 조각으로
// 옮겨 담기만 한다(-c:v copy). 모든 프레임이 키프레임이라 어느 프레임에서 잘라도 정확하고, 서버는 읽기만 한다(해독은 브라우저가 한 번 — EDIUS처럼).
// 브라우저가 실제로 그 형식을 열지 못하면 화면이 &nodirect=1로 다시 요청해 예전처럼 다시 압축한다
const DIRECT_PIX = new Set(['yuv420p', 'yuv420p10le', 'yuv422p', 'yuv422p10le']);
export const directOk = (v) => !!v && v.codec_name === 'h264' && /intra/i.test(v.profile || '') && DIRECT_PIX.has(v.pix_fmt);
const SEG_VERSION = 'seg-v1';
const MAX_RUNNING = 2;
const PREFETCH = 3; // 요청한 구간 뒤로 미리 바꿀 구간 수
// 우선순위(작을수록 먼저): 0 = 화면이 기다리는 구간, 1..PREFETCH = 바로 뒤 미리 바꾸기,
// WARM = 불러온 클립의 첫 구간(D-129), FILL = 지금 보는 클립의 나머지를 한가할 때 하나씩(D-129)
const PRIO_WARM = 50, PRIO_FILL = 90;
const THREADS = Math.max(2, Math.floor(os.cpus().length / 2));

function run(bin, args) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err = (err + d).slice(-3000)));
    p.on('close', (code) => resolve({ code, out, err }));
    p.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
  });
}
const frac = (s) => { const [n, d] = String(s || '').split('/').map(Number); return n > 0 && d > 0 ? [n, d] : null; };
const stampOf = (f) => { const st = fs.statSync(f); return `${path.resolve(f)}|${st.size}|${st.mtimeMs}`; };

// 원본 정보(구간 계산용). 경로·크기·수정 시각이 같으면 다시 읽지 않는다. null = 구간 변환 대상 아님(예전 경로)
const probeCache = new Map();
// opts.direct = false: 옮겨 담기를 쓰지 않는다(브라우저가 그 형식을 열지 못함, D-137). 결과의 direct = 옮겨 담기 대상
export async function probeSegSource(ffprobe, shot, { direct = true } = {}) {
  const base = await probeBase(ffprobe, shot);
  if (!base) return base;
  const on = direct && !shot.displayFilter && base.directable;
  return on === base.direct ? base : { ...base, direct: on };
}
// 영상과 따로 읽는 음성 파일들: shot.audioInputs(D-137 — P2 카드의 채널별 음성 MXF, 첫째 = 왼쪽, 둘째 = 오른쪽) 또는 shot.audio 하나
export const audioFiles = (shot) => (shot.audioInputs?.length ? shot.audioInputs : shot.audio ? [shot.audio] : []);
async function probeBase(ffprobe, shot) {
  const af = audioFiles(shot);
  const k = `${stampOf(shot.proxy)}|${af.map(stampOf).join('|')}`;
  if (probeCache.has(k)) return probeCache.get(k);
  // 파일마다 ffprobe 한 번(D-129 — 예전에는 영상·음성을 따로 두 번, 시작만 각 약 1초). 불러올 때 돌린 결과가 있으면 그것을 쓴다
  const q = async (f) => recallProbe(f) || run(ffprobe, ['-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name,profile,pix_fmt,color_range,field_order,r_frame_rate,avg_frame_rate,time_base,start_time,start_pts,duration,nb_frames,sample_rate:stream_disposition=attached_pic:format=duration,start_time', '-of', 'json', f]).then((r) => (r.code === 0 ? JSON.parse(r.out || '{}') : null));
  const first = (j, type) => j?.streams?.find((x) => x.codec_type === type && !x.disposition?.attached_pic);
  const [vj, aj] = await Promise.all([q(shot.proxy), af.length ? q(af[0]) : null]);
  const v = first(vj, 'video');
  if (!v) return null; // 읽지 못한 것은 기억하지 않는다(재는 중에 카드를 뺌, D-163)
  let info = null;
  const fps = frac(v?.r_frame_rate), avg = frac(v?.avg_frame_rate), tb = frac(v?.time_base);
  // 고정 간격만: r_frame_rate = avg_frame_rate. 다르면(휴대폰 VFR 등) 프레임 번호 = 시각 × fps가 성립하지 않는다
  if (v && fps && avg && tb && fps[0] * avg[1] === avg[0] * fps[1]) {
    const dur = Number(v.duration) > 0 ? Number(v.duration) : Number(vj.format?.duration);
    const frames = Number(v.nb_frames) > 0 ? Number(v.nb_frames) : Math.round(dur * fps[0] / fps[1]);
    const s0pts = Number.isFinite(Number(v.start_pts)) ? Number(v.start_pts) : 0;
    const s0 = Number.isFinite(Number(v.start_time)) ? Number(v.start_time) : 0;
    let audio = null;
    if (af.length) {
      const a = first(aj, 'audio');
      // 따로 받은 음성은 예전 전체 프록시처럼 그 파일의 시작 = 영상 시작으로 맞춘다(여러 파일이면 모두 같은 시작 — P2 채널 파일)
      if (a) audio = { input: 1, files: af.length, base: Number(a.start_time) || 0, first: 0, sr: Number(a.sample_rate) };
    } else {
      const a = first(vj, 'audio');
      // 같은 파일: 같은 시계. first = 첫 음성 표본의 화면 시각(영상보다 늦게 시작하면 > 0)
      if (a) audio = { input: 0, base: s0, first: Math.max(0, (Number(a.start_time) || 0) - s0), sr: Number(a.sample_rate) };
    }
    if (frames > 0) {
      const segFrames = Math.max(1, Math.round(SEG_SEC * fps[0] / fps[1]));
      // bps = 원본 영상의 초당 바이트(옮겨 담은 구간의 크기 — 화면이 브라우저 버퍼에 몇 초를 둘지 정한다)
      const bps = Math.round(fs.statSync(shot.proxy).size / Math.max(0.04, (frames * fps[1]) / fps[0]));
      // limited(D-138) = '전체 범위' 꼬리표를 단 AVC-Intra — 값은 방송 범위라 방송 범위로 보인다. fields = 인터레이스의 먼저 보이는 필드
      // (옮겨 담은 원본은 브라우저가 두 필드를 겹친 그대로 보여 움직이는 곳에 줄무늬가 생긴다 — 화면이 그 필드만 그린다, field_view.js)
      const fields = ['tt', 'bt'].includes(v.field_order) ? 'tff' : ['bb', 'tb'].includes(v.field_order) ? 'bff' : null;
      info = { fps, tb, s0pts, s0, frames, segFrames, segs: Math.ceil(frames / segFrames), audio, lead: intraOnly(v) ? SEEK_LEAD_INTRA_SEC : SEEK_LEAD_SEC, sliceDec: v.codec_name === 'h264' && /intra/i.test(v.profile || ''), directable: directOk(v), direct: false, bps, limited: avcIntraFullTag(v.codec_name, v.profile, v.color_range), fields };
    }
  }
  probeCache.set(k, info);
  return info;
}

// 화면이 쓰는 안내(manifest). 시각 계산은 모두 여기 값으로 화면이 다시 한다
export function segManifest(info) {
  const sec = (f) => (f * info.fps[1]) / info.fps[0];
  return {
    mode: 'seg', version: SEG_VERSION, fps_num: info.fps[0], fps_den: info.fps[1], frames: info.frames, seg_frames: info.segFrames, segs: info.segs,
    part_over: PART_OVER, duration: sec(info.frames), direct: !!info.direct, bps: info.direct ? info.bps : null, fields: info.direct ? info.fields : null,
    audio: info.audio && { margin: AUDIO_MARGIN_SEC, first: info.audio.first, delay: AAC_DELAY_SAMPLES / 48000 },
  };
}

// 구간 i 음성의 첫 표본 화면 시각(화면 seg_player.js와 같은 식)
export const audioStartOf = (m, i) => Math.max(((i * m.seg_frames * m.fps_den) / m.fps_num) - m.audio.margin, m.audio.first);

// 프레임 k의 원본 PTS 경계(앞 프레임과의 가운데) — 정수 PTS가 반올림돼 있어도 프레임 k부터 잡힌다
function ptsBound(info, k) {
  const fd = (info.fps[1] * info.tb[1]) / (info.fps[0] * info.tb[0]); // 프레임 하나의 PTS 길이
  return info.s0pts + Math.ceil((k - 0.5) * fd);
}

// from > 0: 구간 i의 from번째 프레임부터 끝까지만(부분 구간, D-130). 나머지 규칙은 같다
export function segArgs(shot, info, i, vOut, aOut, from = 0, pace = false) {
  const sec = (f) => (f * info.fps[1]) / info.fps[0];
  const k0 = i * info.segFrames + from, k1 = Math.min(info.frames, (i + 1) * info.segFrames + (from ? PART_OVER : 0));
  const t0 = sec(k0), t1 = sec(k1);
  const ss = Math.max(0, t0 - info.lead);
  // 꼬리표만 방송 범위로 고친다(D-138 — 값은 그대로, scale이 꼬리표대로 값을 누르지 않게)
  const vf = shot.displayFilter || `${info.limited ? 'setparams=range=tv,' : ''}scale=-2:540:flags=fast_bilinear,format=yuv420p`;
  const fc = [`[0:v:0]trim=start_pts=${ptsBound(info, k0)}:end_pts=${ptsBound(info, k1)},setpts=PTS-STARTPTS,${vf}[v]`];
  const a = info.audio;
  // MXF는 스트림 정보가 머리글에 있다 — 앞 5MB를 다 풀어 보는 기본 탐색 대신 0.5MB만(D-131, 시작 약 0.15초 빠름)
  const probe = /\.mxf$/i.test(shot.proxy) ? ['-probesize', '500000'] : [];
  const frag = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4'];
  // 음성 필터(원본 표본 그대로 구간 앞뒤 여유까지 자르고 48kHz 2채널로). ai = 음성을 읽는 입력 번호
  const audioChain = (ai) => {
    const as = Math.max(t0 - AUDIO_MARGIN_SEC, a.first), ae = t1 + AUDIO_MARGIN_SEC;
    // 원본 파일의 채널이 스트림 여럿에 나뉘었으면(D-127) 모두 이어 채널 번호 순서로 놓고 CH1 → 왼쪽, CH2 → 오른쪽(섞지 않음 — browser_proxy와 같음)
    const n = a.input === 0 && !shot.audio && shot.monitorStreams > 0 ? shot.monitorStreams : 0;
    // 채널별 음성 파일 여럿(D-137, P2): 입력 ai, ai+1 … 을 이어 첫째 → 왼쪽, 둘째 → 오른쪽(하나면 양쪽 같게)
    const m = a.input === 1 ? a.files || 1 : 0;
    const src = n ? `${Array.from({ length: n }, (_, k) => `[${ai}:a:${k}]`).join('')}${n > 1 ? `amerge=inputs=${n},` : ''}pan=stereo|c0=c${shot.monitorPick?.[0] ?? 0}|c1=c${shot.monitorPick?.[1] ?? 1},`
      : m > 1 ? `${Array.from({ length: m }, (_, k) => `[${ai + k}:a:0]`).join('')}amerge=inputs=${m},pan=stereo|c0=c0|c1=c1,`
      : shot.audioInputs?.length === 1 ? `[${ai}:a:0]pan=stereo|c0=c0|c1=c0,` : `[${ai}:a:0]`;
    return `${src}atrim=start=${(a.base + as).toFixed(6)}:end=${(a.base + ae).toFixed(6)},asetpts=PTS-STARTPTS,aresample=48000${shot.audioFilter ? `,${shot.audioFilter}` : ''}[a]`;
  };
  const audioOut = ['-map', '[a]', '-c:a', 'aac', '-ac', '2', '-b:a', '128k', '-vn', '-frag_duration', '250000', ...frag, aOut];
  if (info.direct && !shot.displayFilter) {
    // 옮겨 담기(D-137): 영상은 그 프레임에서 바로 찾아(모든 프레임이 키프레임 — 1/4프레임 뒤를 찾으면 MXF 시각 반올림에도 그 프레임) 프레임 수만큼 복사,
    // 첫 프레임 시각을 0으로. 음성은 같은 파일이어도 따로 연다(음성은 구간 앞 여유부터 — 영상 찾기 위치와 다르다)
    const args = ['-v', 'error', '-nostdin', '-y', '-copyts', ...probe, '-ss', (t0 + sec(0.25)).toFixed(6), '-i', shot.proxy];
    if (a) {
      for (const f of a.input === 1 ? audioFiles(shot) : [shot.proxy]) args.push(...(/\.mxf$/i.test(f) ? ['-probesize', '500000'] : []), '-ss', ss.toFixed(6), '-i', f);
      args.push('-filter_complex', audioChain(1));
    }
    // 전체 범위 꼬리표를 단 AVC-Intra(D-138)는 SPS의 꼬리표 한 비트와 MP4 색 상자만 방송 범위로(화소 그대로 — framemd5 같음)
    const lim = info.limited ? [',h264_metadata=video_full_range_flag=0', ['-color_range', 'tv']] : ['', []];
    args.push('-map', '0:v:0', '-c:v', 'copy', '-frames:v', String(k1 - k0), '-bsf:v', `setts=pts=PTS-STARTPTS:dts=DTS-STARTDTS${lim[0]}`, ...lim[1], '-an', '-write_tmcd', '0', '-frag_duration', '100000', ...frag, vOut);
    if (a) args.push(...audioOut);
    return args;
  }
  // P2 AVC-Intra의 부분 구간(옮긴 뒤 첫 화면, D-132): 프레임을 여러 장 모아 푸는 대신 한 장을 조각으로 나눠 풀고, 음성이 다른 파일이면
  // 영상은 음성 여유만큼 앞에서 풀지 않는다 → 첫 조각 0.53 → 0.40초(나오는 프레임은 같음)
  const quick = from > 0 && info.sliceDec;
  const vss = quick && a?.input !== 0 ? Math.max(0, t0 - 0.05) : ss;
  const args = ['-v', 'error', '-nostdin', '-y', '-copyts', ...(quick ? ['-thread_type', 'slice'] : []), ...(pace ? ['-readrate', '2', '-readrate_initial_burst', '1.2'] : []), ...probe, '-ss', vss.toFixed(6), '-i', shot.proxy];
  if (a) {
    if (a.input === 1) for (const f of audioFiles(shot)) args.push('-ss', ss.toFixed(6), '-i', f);
    fc.push(audioChain(a.input));
  }
  // 영상 조각은 0.1초(D-131 — 0.5초 키프레임 묶음이 다 차기를 기다리지 않고 첫 화면, 프레임은 같음).
  // -flush_packets 1: 조각마다 바로 파일에 — 만드는 중 흘려보내기(D-108)가 쓴 만큼 읽는다(내용은 같음)
  args.push('-filter_complex', fc.join(';'), '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'high', '-bf', '0',
    '-threads', String(THREADS),
    // 부분 구간은 곧 구간 전체로 바뀌는 임시 파일: 인코더가 뒤 프레임을 모으며 기다리지 않게(크기만 커지고 화질은 낮아지지 않음)
    ...(from ? ['-rc-lookahead', '0'] : []), ...(quick ? ['-x264-params', 'sliced-threads=1:sync-lookahead=0'] : []), '-crf', shot.displayFilter ? '16' : '24', // 원본에서 만드는 비교용(D-132): veryfast·15와 화질이 같고(PSNR 40.3 → 40.5dB) CPU는 약 절반, 파일은 약 1.4배
    ...(shot.displayFilter ? ['-color_range', 'tv'] : []), '-g', String(PART_STEP), '-fps_mode', 'passthrough', '-an', '-write_tmcd', '0', '-frag_duration', '100000', ...frag, vOut);
  // 음성만 있는 파일은 영상 키프레임이 없어 frag_keyframe로는 끝에 한 조각 — 0.25초마다 조각으로(만드는 중 흘려보내기, D-108. 표본·시각은 같음)
  if (a) args.push(...audioOut);
  return args;
}

// ---------------------------------------------------------------- 만들기 대기열
// 화면이 요청한 구간이 맨 앞(보통 우선순위), 미리 바꾸는 구간은 뒤(낮은 우선순위 — D-086처럼 보정 미리보기·탐색이 CPU를 먼저 쓴다).
// 같은 원본에서 새로 요청한 곳과 먼 미리 바꾸기는 버린다(이미 도는 것은 끝까지 — 결과는 캐시)
// waiters = 지금 이 구간을 기다리는 화면 요청 수. 화면이 떠나면(연결 끊김) 줄이고, 아무도 기다리지 않으면 자리를 내준다(D-130)
const jobs = new Map(); // 구간 파일 기본 경로 → { promise, resolve, prio, shot, info, i, from, dir, waiters, part }
const queue = [];
let running = 0;

const segBase = (dir, i, from = 0) => path.join(dir, String(i).padStart(5, '0') + (from ? `.f${String(from).padStart(3, '0')}` : ''));
// 만드는 중 파일(흘려보내기 D-108용). 멈추는 중인 작업의 파일은 주지 않는다 — 곧 지워지고 새로 만든다
export const segPart = (base, kind) => { const j = jobs.get(base); return j?.part && !j.preempted ? `${j.part}.${kind}.mp4` : null; };
let attempt = 0;
const segDone = (base, info) => fs.existsSync(`${base}.v.mp4`) && (!info.audio || fs.existsSync(`${base}.a.mp4`));

// 보정음을 만드는 동안 바로 뒤 구간(우선순위 1)보다 먼 미리 만들기는 쉰다(D-132 — CPU를 나눠 쓰면 보정음이 2~3배 늦다). 돌려준 함수를 부르면 끝
// first: 옮긴 자리의 첫 보정음(약 1초) — 화면이 지금 보는 구간이 NEAR_END_SEC보다 남았으면 바로 뒤 구간도 쉰다(낮은 우선순위라도 같은 코어를 나눠 써 2배 늦었다)
const NEAR_END_SEC = 2.5;
let holds = 0, firsts = 0, lastFirst = 0, lastTool = null;
// 보정음을 켜고 듣는 중이면 지금 보는 구간도 첫 1.2초만 최대한 빨리 만들고 나머지는 재생의 2배 속도로 — 남는 코어로 보정음을 먼저 만든다
const paced = (j) => j.prio === 0 && !j.info.direct && Date.now() - lastFirst < 60000; // 옮겨 담기는 CPU를 거의 쓰지 않는다
const aheadOk = () => !firsts || !here || here.left < NEAR_END_SEC;
export function holdSegs({ first = false, maxMs = 15000 } = {}) {
  holds++;
  if (first) { firsts++; lastFirst = Date.now(); }
  // 도는 것은 재생에 바로 필요한 구간 하나만 남긴다
  const keep = active.filter((x) => x.prio > 0 && !x.preempted).sort((a, b) => a.prio - b.prio || a.seq - b.seq);
  for (const j of keep) if (j.prio > 1 || j !== keep[0] || (first && !aheadOk())) stop(j);
  let off = false;
  const release = () => { if (off) return; off = true; clearTimeout(timer); holds--; if (first) firsts--; if (lastTool) pump(lastTool); };
  const timer = setTimeout(release, maxMs);
  timer.unref();
  return release;
}
// 지금 보는 구간이 재생보다 넉넉히 앞서 만들어졌을 때만 보정음에 CPU를 양보하고, 여유가 줄면 바로 되돌린다(D-133).
// 예전(D-132)에는 0.9초 뒤 무조건 낮추고 4초에 되돌렸는데, 그동안 영상이 실시간의 약 0.9배로만 나와 옮긴 자리에서 화면이 0.5~2초 멈췄다
const LEAD_YIELD = 1.5, LEAD_KEEP = 0.9; // 초
function yieldWhenAhead(p, j) {
  let t0 = 0, low = false, buf = '';
  p.stdout.on('data', (d) => {
    buf = (buf + d).slice(-400);
    const frames = Number([...buf.matchAll(/frame=\s*(\d+)\s/g)].at(-1)?.[1]) || 0;
    if (!frames) return;
    t0 ||= Date.now();
    const lead = (frames * j.info.fps[1]) / j.info.fps[0] - (Date.now() - t0) / 1000;
    if (low ? lead < LEAD_KEEP : lead > LEAD_YIELD) {
      low = !low;
      if (low) lowerPriority(p); else try { os.setPriority(p.pid, os.constants.priority.PRIORITY_NORMAL); } catch {}
    }
  });
}
const active = []; // 도는 작업
// 화면이 지금 무언가를 기다리는가(보는 구간, 옮긴 자리의 첫 보정음) — 오래 걸리는 뒤쪽 작업(흔들림 분석, D-133)이 그동안 쉰다
// 화면에 보일 구간을 원본에서 읽는 중인가(D-178 — 뒤에서 통째로 읽는 일이 쉰다). 다시 압축하는 이어 채우기는 CPU 일이라 넣지 않는다
export const segsReading = () => active.some((j) => j.prio === 0 || (j.info.direct && j.prio < PRIO_WARM));
export const screenBusy = () => firsts > 0 || active.some((j) => j.prio === 0);
// 타임라인 썸네일·파형처럼 급하지 않은 조각을 시작하기 전에 기다린다(낮은 우선순위라도 같은 코어를 나눠 써 보정음이 늦었다, D-133)
export async function screenQuiet(maxMs = 20000) {
  for (const t = Date.now(); screenBusy() && Date.now() - t < maxMs;) await new Promise((r) => setTimeout(r, 200));
}
const stop = (j) => { if (!j.preempted) { j.preempted = true; j.proc.kill(); } };
function pump(ffmpeg) {
  lastTool = ffmpeg;
  queue.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
  // 화면이 기다리는 구간(prio 0)이 오면 도는 미리 바꾸기를 멈추고 대기열 뒤로 돌린다(같은 구간은 나중에 다시)
  // D-108: 자리가 있어도 도는 미리 바꾸기는 모두 멈춘다 — 화면이 기다리는 구간이 CPU를 다 쓰게(멈춘 것은 그 구간이 끝난 뒤 다시)
  if (queue[0]?.prio === 0) for (const victim of active.filter((j) => j.prio > 0)) stop(victim);
  while (running < MAX_RUNNING && queue.length) {
    // 화면이 기다리는 구간이 도는 동안 미리 바꾸기는 시작하지 않는다(D-108 — 같이 돌면 기다리는 구간이 약 2배 느려짐). 끝나면 이어서
    if (queue[0].prio > 0 && active.some((x) => x.prio === 0)) break;
    if (holds && queue[0].prio > 0 && (queue[0].prio > 1 || running || !aheadOk())) break;
    const j = queue.shift();
    running++;
    // 시도마다 다른 이름 — 멈춘 ffmpeg의 파일과 다시 시작한 것의 파일이 섞이지 않게(D-130)
    j.part = `${j.base}.part.${++attempt}`;
    const tv = `${j.part}.v.mp4`, ta = `${j.part}.a.mp4`;
    const pace = paced(j);
    const p = spawn(ffmpeg, [...(pace ? ['-progress', 'pipe:1', '-stats_period', '0.15'] : []), ...segArgs(j.shot, j.info, j.i, tv, ta, j.from, pace)], { windowsHide: true, stdio: ['ignore', pace ? 'pipe' : 'ignore', 'pipe'] });
    if (j.prio > 0) lowerPriority(p);
    else if (pace) yieldWhenAhead(p, j);
    j.proc = p;
    active.push(j);
    let err = '';
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    let closed = false;
    const finish = (ok) => {
      if (closed) return;
      closed = true;
      running--;
      active.splice(active.indexOf(j), 1);
      if (j.preempted) {
        try { fs.rmSync(tv, { force: true }); fs.rmSync(ta, { force: true }); } catch {}
        Object.assign(j, { preempted: false, part: null, proc: null });
        // 부분 구간은 기다리는 화면이 있을 때만 쓸모가 있다(D-130)
        // 떠난 자리의 미리 만들기는 되살리지 않는다(D-132 — 옮길 때마다 멈췄다가 다시 돌아 CPU만 썼다. 남은 구간은 이어 채우기가 만든다)
        if (!j.waiters && (j.from || away(j))) { jobs.delete(j.base); j.resolve(false); } else queue.push(j);
        return pump(ffmpeg);
      }
      jobs.delete(j.base);
      // 이름 바꾸기도 실패할 수 있다(그새 원본이 바뀌어 폴더를 비움 등) — 예외로 서버를 멈추지 않고 실패로
      try {
        if (!ok) { if (j.prio >= PRIO_FILL && fill?.dir === j.dir) fill = null; throw new Error(err); } // 이어 채우기가 실패하면 그 클립은 그만(원본이 없어짐 등)
        fs.renameSync(tv, `${j.base}.v.mp4`);
        if (j.info.audio) fs.renameSync(ta, `${j.base}.a.mp4`);
        j.resolve(true);
        if (!j.from) dropParts(j.dir, j.i);
      } catch (e) {
        try { fs.rmSync(tv, { force: true }); fs.rmSync(ta, { force: true }); } catch {}
        j.resolve(false, String(e?.message || e));
      }
      pump(ffmpeg);
    };
    p.on('close', (code) => finish(code === 0));
    p.on('error', () => finish(false));
  }
  if (!running && !queue.length && !holds) fillNext(ffmpeg);
}

// ---------------------------------------------------------------- 이어 채우기(D-129)
// 예전에는 재생 위치 구간과 그 뒤 3개만 만들어, 다른 곳을 누르거나 조금 멀리 옮기면 그때마다 새로 만들기를 기다렸다(구간마다 약 3.5초).
// 이제 화면이 아무것도 기다리지 않고 대기열이 비면, 마지막으로 본 클립의 남은 구간을 재생 위치 뒤부터(끝까지 간 뒤 앞쪽) 하나씩
// 가장 낮은 우선순위로 만든다. 화면이 구간을 요청하면 도는 채우기를 멈추고(다시 대기열로) 그 구간이 먼저다(pump 규칙 그대로).
// 다른 클립을 보면 그 클립으로 바뀐다. 결과는 구간 캐시(디스크 상한 D-114)에 남아 다음에 바로 재생된다.
let fill = null; // { shot, info, dir, from }
let fillOn = false;
export function setSegFill(on) { fillOn = !!on; if (!on) fill = null; }
function fillNext(ffmpeg) {
  if (!fillOn || !fill) return;
  const { shot, info, dir, from } = fill;
  if (!fs.existsSync(dir)) { fill = null; return; }
  for (let n = 0; n < info.segs; n++) {
    const i = (from + n) % info.segs;
    const base = segBase(dir, i);
    if (segDone(base, info) || jobs.has(base)) continue;
    ensureSeg(ffmpeg, shot, info, dir, i, PRIO_FILL);
    return;
  }
  fill = null; // 다 만듦
}

// 불러온 클립의 첫 구간을 미리(D-129). 이어 채우기 대상은 바꾸지 않는다
export function warmSeg(ffmpeg, shot, info, dir) {
  return ensureSeg(ffmpeg, shot, info, dir, 0, PRIO_WARM);
}

// 구간 전체가 생기면 같은 구간의 부분 파일은 필요 없다
function dropParts(dir, i) {
  try { for (const f of fs.readdirSync(dir)) if (f.startsWith(`${path.basename(segBase(dir, i))}.f`) && !f.includes('.part.') && !jobs.has(path.join(dir, f.replace(/\.[va]\.mp4$/, '')))) fs.rmSync(path.join(dir, f), { force: true }); } catch {}
}

let seq = 0;
function ensureSeg(ffmpeg, shot, info, dir, i, prio, from = 0) {
  const base = segBase(dir, i, from);
  if (segDone(base, info)) return Promise.resolve(true);
  const j = jobs.get(base);
  if (j) {
    if (prio < j.prio) {
      j.prio = prio;
      // 이미 도는 미리 바꾸기를 화면이 기다리게 되면: 멈추지 않게(prio 0) + 보통 우선순위로
      if (prio === 0 && j.proc?.pid && !j.preempted) try { os.setPriority(j.proc.pid, os.constants.priority.PRIORITY_NORMAL); } catch {}
      pump(ffmpeg); // 대기 중이던 미리 바꾸기를 화면이 기다리게 되면 바로 시작(D-130 — 예전에는 다른 작업이 끝나야 시작했다)
    }
    return j.promise;
  }
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  const job = { base, shot, info, i, from, prio, seq: seq++, promise, resolve, dir, waiters: 0, part: null };
  jobs.set(base, job);
  queue.push(job);
  pump(ffmpeg);
  return promise;
}

let here = null; // 화면이 마지막으로 본 자리 { dir, i, left: 그 구간에서 남은 초 }
const away = (j) => here && j.prio !== PRIO_WARM && (j.prio >= PRIO_FILL || j.dir !== here.dir || j.i < here.i || j.i > here.i + PREFETCH);
function dropFarPrefetch(dir, i, left) {
  here = { dir, i, left };
  for (let q = queue.length - 1; q >= 0; q--) {
    const j = queue[q];
    if (j.dir === dir && j.prio > 0 && !j.waiters && (j.i < i || j.i > i + PREFETCH)) { queue.splice(q, 1); jobs.delete(j.base); j.resolve(false); }
  }
}

// 이 원본 구간 파일 폴더. 원본(또는 따로 받은 음성)이 폴더보다 새로우면 비운다
// info.direct(D-137)면 옮겨 담은 구간 폴더를 따로 — 다시 압축한 구간과 한 화면 버퍼에 섞이지 않게
export function segDir(shot, cacheDir, outBase, info = null) {
  // 방송 범위로 고친 구간(D-138)도 폴더를 따로(예전 꼬리표 그대로 만든 구간을 다시 쓰지 않게)
  const dir = `${outBase.replace(/_preview\.mp4$/, '')}_${SEG_VERSION}${info?.direct ? '_d' : ''}${info?.limited && !shot.displayFilter ? '_tv' : ''}`;
  const af = audioFiles(shot);
  const newest = Math.max(fs.statSync(shot.proxy).mtimeMs, ...af.map((f) => fs.statSync(f).mtimeMs));
  const mark = path.join(dir, 'source.stamp');
  const stamp = `${stampOf(shot.proxy)}|${af.map(stampOf).join('|')}|${shot.displayFilter || ''}|${shot.audioFilter || ''}`;
  let ok = false;
  try { ok = fs.readFileSync(mark, 'utf8') === stamp && fs.statSync(mark).mtimeMs >= newest; } catch {}
  if (!ok) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(mark, stamp);
  }
  return dir;
}

// 화면 요청 하나가 이 작업을 기다린다. signal이 끊기면(화면이 다른 곳으로 옮김) 기다림을 푼다(D-130):
// 아무도 기다리지 않으면 대기 중인 것은 버리고, 도는 부분 구간은 멈추고, 도는 구간 전체는 맨 뒤 우선순위로 낮춘다(새 요청이 오면 멈춤).
// 예전에는 빠르게 여러 곳을 누르면 이미 떠난 위치의 구간을 모두 차례로 만든 뒤에야 지금 위치를 만들었다
function waitOn(ffmpeg, base, signal) {
  const j = jobs.get(base);
  if (!j) return;
  j.waiters++;
  const leave = () => {
    if (jobs.get(base) !== j || --j.waiters > 0 || j.prio > 0) return;
    const q = queue.indexOf(j);
    if (q >= 0) { queue.splice(q, 1); jobs.delete(base); j.resolve(false); }
    else {
      j.prio = PRIO_FILL;
      if (j.from) stop(j); else if (j.proc) lowerPriority(j.proc);
    }
    pump(ffmpeg);
  };
  if (signal?.aborted) leave(); else signal?.addEventListener('abort', leave, { once: true });
}

// 구간 하나를 기다린다(없으면 맨 앞에서 만든다) + 그 뒤 PREFETCH개를 낮은 우선순위로. 결과 = 파일 기본 경로(실패 null)
// - from(D-130): 화면이 구간 가운데를 본다 — 구간 전체가 아직 없으면 그 프레임부터 끝까지만 먼저 만들고, 구간 전체는 뒤에서 채운다
// - ahead(D-130): 화면이 재생 위치 뒤 구간을 미리 받는 것(1, 2…) — 지금 보는 구간과 CPU를 다투지 않게 그 순서로
// - signal: 화면 연결이 끊기면 abort
export function openSeg(ffmpeg, shot, info, dir, i, { from = 0, ahead = 0, signal } = {}) {
  const left = ((info.segFrames - from) * info.fps[1]) / info.fps[0];
  if (from && segDone(segBase(dir, i), info)) from = 0;
  if (!ahead) {
    dropFarPrefetch(dir, i, left);
    // 이 클립의 남은 구간을 한가할 때 이 위치 뒤부터(D-129). 옮겨 담기(D-137)는 구간 하나가 카드 읽기만큼 빨라 미리 다 채우지 않는다
    // (원본과 같은 크기라 디스크를 많이 쓰고, 카드 리더기를 계속 읽는다)
    if (fillOn) fill = info.direct ? null : { shot, info, dir, from: i };
  }
  const base = segBase(dir, i, from);
  const p = ensureSeg(ffmpeg, shot, info, dir, i, ahead, from);
  waitOn(ffmpeg, base, signal);
  if (!ahead) {
    for (let n = 1; n <= PREFETCH && i + n < info.segs; n++) ensureSeg(ffmpeg, shot, info, dir, i + n, n);
    if (from) ensureSeg(ffmpeg, shot, info, dir, i, 2); // 재생에는 바로 뒤 구간이 먼저 — 앞으로 되돌아갈 때·다음에 볼 때를 위해 구간 전체도
  }
  return { base, from, done: p.then((ok) => (ok ? base : null)) };
}
export const requestSeg = (...args) => openSeg(...args).done;

// 시험용: 대기열 상태
export const segQueueState = () => ({ running, active: active.map((j) => ({ i: j.i, from: j.from, prio: j.prio, stopping: !!j.preempted })), queued: queue.map((j) => ({ i: j.i, from: j.from, prio: j.prio })), fill: fill && { dir: fill.dir, from: fill.from } });
