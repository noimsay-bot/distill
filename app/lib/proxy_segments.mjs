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
import { lowerPriority } from '../../engine/tools.mjs';

export const SEG_SEC = 5;
export const AUDIO_MARGIN_SEC = 0.2;
export const AAC_DELAY_SAMPLES = 1024; // ffmpeg 내장 AAC 인코더의 앞 지연(initial_padding)
const SEEK_LEAD_SEC = 1; // 입력 찾기는 구간보다 1초 앞에서(그 뒤 PTS로 정확히 자른다)
const SEG_VERSION = 'seg-v1';
const MAX_RUNNING = 2;
const PREFETCH = 3; // 요청한 구간 뒤로 미리 바꿀 구간 수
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
export async function probeSegSource(ffprobe, shot) {
  const k = `${stampOf(shot.proxy)}|${shot.audio ? stampOf(shot.audio) : ''}`;
  if (probeCache.has(k)) return probeCache.get(k);
  const q = (f, sel) => run(ffprobe, ['-v', 'error', '-select_streams', sel, '-show_entries', 'stream=index,codec_type,r_frame_rate,avg_frame_rate,time_base,start_time,start_pts,duration,nb_frames,sample_rate:format=duration,start_time', '-of', 'json', f]).then((r) => (r.code === 0 ? JSON.parse(r.out || '{}') : null));
  const vj = await q(shot.proxy, 'v:0');
  const v = vj?.streams?.[0];
  let info = null;
  const fps = frac(v?.r_frame_rate), avg = frac(v?.avg_frame_rate), tb = frac(v?.time_base);
  // 고정 간격만: r_frame_rate = avg_frame_rate. 다르면(휴대폰 VFR 등) 프레임 번호 = 시각 × fps가 성립하지 않는다
  if (v && fps && avg && tb && fps[0] * avg[1] === avg[0] * fps[1]) {
    const dur = Number(v.duration) > 0 ? Number(v.duration) : Number(vj.format?.duration);
    const frames = Number(v.nb_frames) > 0 ? Number(v.nb_frames) : Math.round(dur * fps[0] / fps[1]);
    const s0pts = Number.isFinite(Number(v.start_pts)) ? Number(v.start_pts) : 0;
    const s0 = Number.isFinite(Number(v.start_time)) ? Number(v.start_time) : 0;
    let audio = null;
    if (shot.audio) {
      const a = (await q(shot.audio, 'a:0'))?.streams?.[0];
      // 따로 받은 음성은 예전 전체 프록시처럼 그 파일의 시작 = 영상 시작으로 맞춘다
      if (a) audio = { input: 1, base: Number(a.start_time) || 0, first: 0, sr: Number(a.sample_rate) };
    } else {
      const a = (await q(shot.proxy, 'a:0'))?.streams?.[0];
      // 같은 파일: 같은 시계. first = 첫 음성 표본의 화면 시각(영상보다 늦게 시작하면 > 0)
      if (a) audio = { input: 0, base: s0, first: Math.max(0, (Number(a.start_time) || 0) - s0), sr: Number(a.sample_rate) };
    }
    if (frames > 0) {
      const segFrames = Math.max(1, Math.round(SEG_SEC * fps[0] / fps[1]));
      info = { fps, tb, s0pts, s0, frames, segFrames, segs: Math.ceil(frames / segFrames), audio };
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
    duration: sec(info.frames),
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

export function segArgs(shot, info, i, vOut, aOut) {
  const sec = (f) => (f * info.fps[1]) / info.fps[0];
  const k0 = i * info.segFrames, k1 = Math.min(info.frames, k0 + info.segFrames);
  const t0 = sec(k0), t1 = sec(k1);
  const ss = Math.max(0, t0 - SEEK_LEAD_SEC);
  const vf = shot.displayFilter || 'scale=-2:540:flags=fast_bilinear,format=yuv420p';
  const fc = [`[0:v:0]trim=start_pts=${ptsBound(info, k0)}:end_pts=${ptsBound(info, k1)},setpts=PTS-STARTPTS,${vf}[v]`];
  const a = info.audio;
  const args = ['-v', 'error', '-nostdin', '-y', '-copyts', '-ss', ss.toFixed(6), '-i', shot.proxy];
  if (a) {
    if (a.input === 1) args.push('-ss', ss.toFixed(6), '-i', shot.audio);
    const as = Math.max(t0 - AUDIO_MARGIN_SEC, a.first), ae = t1 + AUDIO_MARGIN_SEC;
    fc.push(`[${a.input}:a:0]atrim=start=${(a.base + as).toFixed(6)}:end=${(a.base + ae).toFixed(6)},asetpts=PTS-STARTPTS,aresample=48000${shot.audioFilter ? `,${shot.audioFilter}` : ''}[a]`);
  }
  // -flush_packets 1: 조각(0.5초)마다 바로 파일에 — 만드는 중 흘려보내기(D-108)가 쓴 만큼 읽는다(내용은 같음)
  const frag = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4'];
  args.push('-filter_complex', fc.join(';'), '-map', '[v]', '-c:v', 'libx264', '-preset', shot.displayFilter ? 'veryfast' : 'ultrafast', '-profile:v', 'high', '-bf', '0',
    '-threads', String(THREADS), '-crf', shot.displayFilter ? '15' : '24', ...(shot.displayFilter ? ['-color_range', 'tv'] : []), '-g', '15', '-fps_mode', 'passthrough', '-an', '-write_tmcd', '0', ...frag, vOut);
  // 음성만 있는 파일은 영상 키프레임이 없어 frag_keyframe로는 끝에 한 조각 — 0.25초마다 조각으로(만드는 중 흘려보내기, D-108. 표본·시각은 같음)
  if (a) args.push('-map', '[a]', '-c:a', 'aac', '-ac', '2', '-b:a', '128k', '-vn', '-frag_duration', '250000', ...frag, aOut);
  return args;
}

// ---------------------------------------------------------------- 만들기 대기열
// 화면이 요청한 구간이 맨 앞(보통 우선순위), 미리 바꾸는 구간은 뒤(낮은 우선순위 — D-086처럼 보정 미리보기·탐색이 CPU를 먼저 쓴다).
// 같은 원본에서 새로 요청한 곳과 먼 미리 바꾸기는 버린다(이미 도는 것은 끝까지 — 결과는 캐시)
const jobs = new Map(); // 구간 파일 기본 경로 → { promise, resolve, prio, shot, info, i, dir, started }
const queue = [];
let running = 0;

const segBase = (dir, i) => path.join(dir, String(i).padStart(5, '0'));
// 만드는 중(part)·다 만든(final) 파일 — 만드는 중 흘려보내기(D-108)용
export const segPaths = (dir, i, kind) => { const b = segBase(dir, i); return { part: `${b}.part.${kind}.mp4`, final: `${b}.${kind}.mp4` }; };
const segDone = (base, info) => fs.existsSync(`${base}.v.mp4`) && (!info.audio || fs.existsSync(`${base}.a.mp4`));

const active = []; // 도는 작업
function pump(ffmpeg) {
  queue.sort((a, b) => a.prio - b.prio || a.seq - b.seq);
  // 화면이 기다리는 구간(prio 0)이 오면 도는 미리 바꾸기를 멈추고 대기열 뒤로 돌린다(같은 구간은 나중에 다시)
  // D-108: 자리가 있어도 도는 미리 바꾸기는 모두 멈춘다 — 화면이 기다리는 구간이 CPU를 다 쓰게(멈춘 것은 그 구간이 끝난 뒤 다시)
  if (queue[0]?.prio === 0) for (const victim of active.filter((j) => j.prio > 0 && !j.preempted)) { victim.preempted = true; victim.proc.kill(); }
  while (running < MAX_RUNNING && queue.length) {
    // 화면이 기다리는 구간이 도는 동안 미리 바꾸기는 시작하지 않는다(D-108 — 같이 돌면 기다리는 구간이 약 2배 느려짐). 끝나면 이어서
    if (queue[0].prio > 0 && active.some((x) => x.prio === 0)) break;
    const j = queue.shift();
    running++;
    j.started = true;
    const tv = `${j.base}.part.v.mp4`, ta = `${j.base}.part.a.mp4`;
    const p = spawn(ffmpeg, segArgs(j.shot, j.info, j.i, tv, ta), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    if (j.prio > 0) lowerPriority(p);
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
        Object.assign(j, { preempted: false, started: false, proc: null });
        queue.push(j);
        return pump(ffmpeg);
      }
      jobs.delete(j.base);
      // 이름 바꾸기도 실패할 수 있다(그새 원본이 바뀌어 폴더를 비움 등) — 예외로 서버를 멈추지 않고 실패로
      try {
        if (!ok) throw new Error(err);
        fs.renameSync(tv, `${j.base}.v.mp4`);
        if (j.info.audio) fs.renameSync(ta, `${j.base}.a.mp4`);
        j.resolve(true);
      } catch (e) {
        try { fs.rmSync(tv, { force: true }); fs.rmSync(ta, { force: true }); } catch {}
        j.resolve(false, String(e?.message || e));
      }
      pump(ffmpeg);
    };
    p.on('close', (code) => finish(code === 0));
    p.on('error', () => finish(false));
  }
}

let seq = 0;
function ensureSeg(ffmpeg, shot, info, dir, i, prio) {
  const base = segBase(dir, i);
  if (segDone(base, info)) return Promise.resolve(true);
  const j = jobs.get(base);
  if (j) {
    if (prio < j.prio) {
      j.prio = prio;
      // 이미 도는 미리 바꾸기를 화면이 기다리게 되면: 멈추지 않게(prio 0) + 보통 우선순위로
      if (prio === 0 && j.proc?.pid) try { os.setPriority(j.proc.pid, os.constants.priority.PRIORITY_NORMAL); } catch {}
    }
    return j.promise;
  }
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  const job = { base, shot, info, i, prio, seq: seq++, promise, resolve, started: false, dir };
  jobs.set(base, job);
  queue.push(job);
  pump(ffmpeg);
  return promise;
}

function dropFarPrefetch(dir, i) {
  for (let q = queue.length - 1; q >= 0; q--) {
    const j = queue[q];
    if (j.dir === dir && j.prio > 0 && (j.i < i || j.i > i + PREFETCH)) { queue.splice(q, 1); jobs.delete(j.base); j.resolve(false); }
  }
}

// 이 원본 구간 파일 폴더. 원본(또는 따로 받은 음성)이 폴더보다 새로우면 비운다
export function segDir(shot, cacheDir, outBase) {
  const dir = `${outBase.replace(/_preview\.mp4$/, '')}_${SEG_VERSION}`;
  const newest = Math.max(fs.statSync(shot.proxy).mtimeMs, shot.audio ? fs.statSync(shot.audio).mtimeMs : 0);
  const mark = path.join(dir, 'source.stamp');
  const stamp = `${stampOf(shot.proxy)}|${shot.audio ? stampOf(shot.audio) : ''}|${shot.displayFilter || ''}|${shot.audioFilter || ''}`;
  let ok = false;
  try { ok = fs.readFileSync(mark, 'utf8') === stamp && fs.statSync(mark).mtimeMs >= newest; } catch {}
  if (!ok) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(mark, stamp);
  }
  return dir;
}

// 구간 하나를 기다린다(없으면 맨 앞에서 만든다) + 그 뒤 PREFETCH개를 낮은 우선순위로
export async function requestSeg(ffmpeg, shot, info, dir, i) {
  dropFarPrefetch(dir, i);
  const p = ensureSeg(ffmpeg, shot, info, dir, i, 0);
  for (let n = 1; n <= PREFETCH && i + n < info.segs; n++) ensureSeg(ffmpeg, shot, info, dir, i + n, n);
  return (await p) ? segBase(dir, i) : null;
}

// 시험용: 대기열 상태
export const segQueueState = () => ({ running, active: active.map((j) => ({ i: j.i, prio: j.prio })), queued: queue.map((j) => ({ i: j.i, prio: j.prio })) });
