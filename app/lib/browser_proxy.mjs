// 브라우저 미리보기용 프록시. 크롬은 ProRes·DNxHD·MPEG-2·10비트/4:2:2 H.264(AVC-Intra) 등을 재생하지 못한다.
// 그런 파일이면 저해상도 H.264(8비트 4:2:0) + AAC 스테레오 MP4를 한 번 만들어 캐시한다. 표시 전용 — 출력에는 원본을 쓴다.
// 프레임 수·시간은 원본과 같게(-fps_mode passthrough) 만들어 타임라인 위치가 어긋나지 않게 한다.
//
// 만드는 동안에도 앞부분부터 볼 수 있게 한다(serveProxy): 조각(fragmented) MP4로 쓰고, 다 만들어지기 전 요청에는
// 지금까지 쓴 부분부터 이어서 흘려보낸다(길이·Range 없이 — 브라우저는 받은 데까지 재생·이동). 다 만들어진 뒤에는 보통 파일(Range 지원).
// 예전에는 클립 전체를 다 바꾼 뒤에야 보였다(55초 MPEG-2 MXF 12초, 30분이면 몇 분).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { avcIntraFullTag } from '../../engine/media_io.mjs';
import { lowerPriority } from '../../engine/tools.mjs';
import { capCacheSoon } from './cache_cap.mjs';
import { recallProbe } from './probe_memo.mjs';
import { audioFiles, openSeg, PART_STEP, probeSegSource, segDir, segManifest, segPart, warmSeg } from './proxy_segments.mjs';

const pending = new Map(); // 출력 경로 → { tmp, job }
const running = []; // 지금 만드는 ffmpeg(오래된 순)
const MAX_RUNNING = 2;
// 미리보기 변환은 CPU의 절반까지만 — 복구 미리보기·프레임 처리와 같이 돌 때 화면이 느려지지 않게
const THREADS = Math.max(2, Math.floor(os.cpus().length / 2));
function run(bin, args) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err = (err + d).slice(-3000)));
    p.on('close', (code) => resolve({ code, out, err }));
    p.on('error', (e) => resolve({ code: -1, out, err: String(e) })); // 실행 파일을 못 찾으면 close 없이 끝날 수 있다 — 기다리다 멈추지 않게
  });
}

const playableCache = new Map(); // 경로|크기|수정 시각 → bool
export async function browserPlayable(ffprobe, file) {
  const st = fs.statSync(file), k = `${file}|${st.size}|${st.mtimeMs}`;
  if (playableCache.has(k)) return playableCache.get(k);
  // 불러올 때 돌린 ffprobe 결과가 있으면 그것으로(D-129 — ffprobe 시작만 약 1초)
  const known = recallProbe(file)?.streams?.find((x) => x.codec_type === 'video' && !x.disposition?.attached_pic);
  const s = known || JSON.parse((await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'json', file])).out || '{}').streams?.[0];
  if (!s) return false; // 읽지 못한 것은 기억하지 않는다 — 재는 중에 카드를 뺐다 다시 꽂으면 다시 본다(D-163)
  const ok = !!s && ['h264', 'vp8', 'vp9', 'av1'].includes(s.codec_name) && ['yuv420p', 'yuvj420p'].includes(s.pix_fmt);
  playableCache.set(k, ok);
  return ok;
}

// 이 영상이 '전체 범위' 꼬리표를 단 AVC-Intra인가(D-138 — 값은 방송 범위라 방송 범위로 읽는다. 내보내기 MLT의 force_full_range=0)
const rangeCache = new Map();
export async function avcIntraFullFile(ffprobe, file) {
  const st = fs.statSync(file), k = `${file}|${st.size}|${st.mtimeMs}`;
  if (rangeCache.has(k)) return rangeCache.get(k);
  const known = recallProbe(file)?.streams?.find((x) => x.codec_type === 'video' && !x.disposition?.attached_pic);
  const s = known && 'color_range' in known ? known : JSON.parse((await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,profile,color_range', '-of', 'json', file])).out || '{}').streams?.[0];
  if (!s) return false; // 위와 같음(D-163)
  const yes = avcIntraFullTag(s.codec_name, s.profile, s.color_range);
  rangeCache.set(k, yes);
  return yes;
}
// 표시 필터가 없는 원본이 그런 AVC-Intra면 rangeTv — 전체 프록시도 방송 범위로 만들고(꼬리표만 고침) 캐시 이름을 따로
async function rangeShot(ffprobe, shot) {
  if (!shot?.proxy || shot.displayFilter || shot.rangeTv || !fs.existsSync(shot.proxy)) return shot;
  return (await avcIntraFullFile(ffprobe, shot.proxy).catch(() => false)) ? { ...shot, rangeTv: true } : shot;
}

// 캐시 이름에 원본 경로를 넣는다 — 샷 이름(id)만 쓰면 다른 폴더의 같은 이름 파일(A001 등)이 서로의 미리보기를 썼다
// shot.audio: 영상 파일 대신 쓸 음성 파일 — 영상에 음성이 없을 때(P2 영상 MXF) 원래 소리, 또는 음성만 복구한 결과(.wav)
// shot.audioFilter: 그 음성을 미리보기 2채널로 옮기는 ffmpeg 필터(없으면 -ac 2)
// shot.monitorStreams(D-127): 프록시(= 원본 파일)의 음성 스트림 수 — 여럿이거나 한 스트림에 채널이 3개 이상이면 모든 스트림을 이어
//   채널 번호 순서로 놓고 CH1 → 왼쪽, CH2 → 오른쪽(섞지 않음). 편집 모니터가 채널마다 끄고 켤 수 있게(P2 카메라 프록시와 같은 배치)
// shot.monitorPick(D-179): 타임라인에서 옮긴 채널 — [왼쪽, 오른쪽]에 놓을 채널 번호(없으면 CH1·CH2)
export const pickPan = (shot) => { const [l, r] = shot.monitorPick || [0, 1]; return `pan=stereo|c0=c${l}|c1=c${r}`; };
const pickFilter = (n, shot) => `${Array.from({ length: n }, (_, k) => `[0:a:${k}]`).join('')}${n > 1 ? `amerge=inputs=${n},` : ''}${pickPan(shot)}[pa]`;
const audioOk = (shot) => audioFiles(shot).every((f) => fs.existsSync(f));
const audioNewest = (shot) => Math.max(0, ...audioFiles(shot).map((f) => fs.statSync(f).mtimeMs));
const outPath = (shot, cacheDir) => path.join(cacheDir, `${shot.id}_${crypto.createHash('sha1').update(path.resolve(shot.proxy) + (shot.audio ? `|${path.resolve(shot.audio)}` : '') + (shot.audioInputs?.length ? `|in:${shot.audioInputs.map((f) => path.resolve(f)).join('|')}` : '') + (shot.audioFilter ? `|${shot.audioFilter}` : '') + (!shot.audio && shot.monitorStreams ? `|pick${shot.monitorStreams}${shot.monitorPick ? `:${shot.monitorPick.join('-')}` : ''}` : '') + (shot.displayFilter ? `|display-v2|${shot.displayFilter}` : '') + (shot.rangeTv ? '|tv' : '')).digest('hex').slice(0, 10)}_preview.mp4`);

// 상태: { file } = 바로 재생할 파일 | { tmp, job } = 만드는 중 | null = 원본 없음
export async function proxyState(shot, cacheDir, { ffmpeg, ffprobe }) {
  const src = shot.proxy;
  if (!src || !fs.existsSync(src)) return null;
  if (!audioOk(shot)) return null;
  // 재생되는 영상이라도 다른 음성을 넣어야 하면 영상은 그대로 복사하고 음성만 바꿔 묶는다
  const playable = !shot.displayFilter && await browserPlayable(ffprobe, src);
  const ins = shot.audioInputs?.length ? shot.audioInputs : null; // 채널별 음성 파일(D-137)
  const pick = !shot.audio && !ins && shot.monitorStreams > 0;
  if (playable && !shot.audio && !ins && !pick) return { file: src };
  const out = outPath(shot, cacheDir);
  const newest = Math.max(fs.statSync(src).mtimeMs, audioNewest(shot));
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= newest) return { file: out };
  if (pending.has(out)) return pending.get(out);
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmp = out.replace(/\.mp4$/, `.part${process.pid}.mp4`);
  fs.rmSync(tmp, { force: true });
  // 동시에 만드는 것은 2개까지: 클립을 연달아 누르면 가장 오래된 것을 멈춘다(다시 누르면 처음부터 다시 만든다)
  while (running.length >= MAX_RUNNING) running.shift().kill();
  const state = { tmp };
  state.job = new Promise((resolve) => {
    // ultrafast + 조각 MP4: 쓰는 동안 앞부분부터 재생 가능. GOP 15 = 0.5초마다 키프레임(이동이 정확하게)
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', src, ...(ins ? [...ins.flatMap((f) => ['-i', f]), '-filter_complex', `${ins.map((_, k) => `[${k + 1}:a:0]`).join('')}${ins.length > 1 ? `amerge=inputs=${ins.length},pan=stereo|c0=c0|c1=c1` : 'pan=stereo|c0=c0|c1=c0'}[pa]`, '-map', '0:v:0', '-map', '[pa]'] : shot.audio ? ['-i', shot.audio, '-map', '0:v:0', '-map', '1:a:0'] : pick ? ['-filter_complex', pickFilter(shot.monitorStreams, shot), '-map', '0:v:0', '-map', '[pa]'] : ['-map', '0:v:0', '-map', '0:a:0?']), ...(playable ? ['-c:v', 'copy'] : ['-vf', shot.displayFilter || `${shot.rangeTv ? 'setparams=range=tv,' : ''}scale=-2:540:flags=fast_bilinear,format=yuv420p`, '-c:v', 'libx264', '-preset', shot.displayFilter ? 'veryfast' : 'ultrafast', '-threads', String(THREADS), '-crf', shot.displayFilter ? '15' : '24', ...(shot.displayFilter ? ['-color_range', 'tv'] : []), '-g', '15', '-fps_mode', 'passthrough']), ...(shot.audioFilter ? ['-af', shot.audioFilter] : []), '-c:a', 'aac', '-ac', '2', '-b:a', '128k', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '500000', '-f', 'mp4', tmp], { windowsHide: true, stdio: 'ignore' });
    lowerPriority(p); // 백그라운드(D-086): 만드는 동안 보정 미리보기·탐색 디코드가 CPU를 먼저 쓴다
    running.push(p);
    p.on('close', (code) => {
      const i = running.indexOf(p);
      if (i >= 0) running.splice(i, 1);
      if (code !== 0) { fs.rmSync(tmp, { force: true }); return resolve(null); }
      fs.renameSync(tmp, out);
      resolve(out);
    });
    p.on('error', () => resolve(null));
  }).finally(() => pending.delete(out));
  pending.set(out, state);
  return state;
}

// 보낼 자리가 날 때까지. 그새 화면이 끊으면 drain은 오지 않는다 — close로도 풀어 열어 둔 파일을 닫게(D-130)
const drained = (res) => new Promise((r) => {
  if (res.destroyed) return r();
  const done = () => { res.off('drain', done); res.off('close', done); r(); };
  res.on('drain', done); res.on('close', done);
});

// 파일을 보내는 중에 카드나 드라이브를 빼면 읽기 오류가 난다 — 받는 쪽 연결만 끊는다. 예전에는 받아 주는 곳이 없어 서버가 통째로 꺼졌다(D-163)
export function pipeFile(res, stream) { stream.on('error', () => res.destroy()).pipe(res); }
function sendRange(req, res, file, type = 'video/mp4') {
  const size = fs.statSync(file).size;
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  const start = range?.[1] ? Number(range[1]) : 0, end = range?.[2] ? Number(range[2]) : size - 1;
  res.writeHead(range ? 206 : 200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'no-store', ...(range && { 'Content-Range': `bytes ${start}-${end}/${size}` }) });
  pipeFile(res, fs.createReadStream(file, { start, end }));
}

// 구간 변환(D-106, proxy_segments.mjs): ?seg=info = 안내(mode 'seg'이면 구간으로, 'file'이면 예전처럼 이 주소를 그대로 재생),
// ?seg=v|a&i=N = 구간 N의 영상·음성(&stream=1&from=F = 프레임 F부터, &ahead=n = 미리 받기 — D-130). 바로 재생되는 원본·다 만든 전체 프록시·고정 간격이 아닌 영상은 'file'
async function serveSeg(req, res, shot, cacheDir, { ffmpeg, ffprobe }, kind) {
  const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (!shot?.proxy || !fs.existsSync(shot.proxy) || !audioOk(shot)) return json(404, { error: '재생할 영상을 준비하지 못했습니다.', code: 'NO_VIDEO' });
  const playable = !shot.displayFilter && !shot.audioInputs?.length && await browserPlayable(ffprobe, shot.proxy);
  const out = outPath(shot, cacheDir);
  const newest = Math.max(fs.statSync(shot.proxy).mtimeMs, audioNewest(shot));
  const full = fs.existsSync(out) && fs.statSync(out).mtimeMs >= newest;
  const q = new URL(req.url, 'http://x').searchParams;
  // &nodirect=1(D-137): 브라우저가 옮겨 담은 형식(10bit·4:2:2 H.264)을 열지 못했다 — 예전처럼 다시 압축한 구간으로
  let info = playable ? null : await probeSegSource(ffprobe, shot, { direct: q.get('nodirect') !== '1' });
  // 다 만든 전체 프록시가 있어도 옮겨 담을 수 있는 원본은 옮겨 담는다(D-138) — 예전에는 그 파일(960×540로 다시 압축)이 한 번 생기면
  // '원본 화질'이 조용히 그 파일로 바뀌었다(재생 안내 요청이 한 번 실패해 화면이 이 주소를 그대로 열면 생긴다)
  if (info && !info.direct && full) info = null;
  if (kind === 'info') return json(200, info ? segManifest(info) : { mode: 'file' });
  const i = Number(q.get('i')), stream = q.get('stream') === '1', from = stream ? Number(q.get('from') || 0) : 0;
  if (!info || !Number.isInteger(i) || i < 0 || i >= info.segs || (kind === 'a' && !info.audio)) return json(400, { error: '구간 번호가 맞지 않습니다.', code: 'BAD_SEGMENT' });
  if (!Number.isInteger(from) || from < 0 || from % PART_STEP || i * info.segFrames + from >= Math.min(info.frames, (i + 1) * info.segFrames)) return json(400, { error: '구간 시작 프레임이 맞지 않습니다.', code: 'BAD_SEGMENT' });
  fs.mkdirSync(cacheDir, { recursive: true });
  const dir = segDir(shot, cacheDir, out, info);
  capCacheSoon(cacheDir, [dir, out]); // 표시 캐시 디스크 상한(D-114) — 지금 보는 원본 것은 지우지 않음
  const ac = new AbortController();
  res.on('close', () => ac.abort()); // 화면이 다른 곳으로 옮겨 연결을 끊으면 그 구간은 자리를 내준다(D-130)
  if (res.destroyed) ac.abort();
  const seg = openSeg(ffmpeg, shot, info, dir, i, { from, ahead: stream ? 0 : Math.min(9, Math.max(0, Math.floor(Number(q.get('ahead')) || 0))), signal: ac.signal });
  const type = kind === 'a' ? 'audio/mp4' : 'video/mp4';
  // &stream=1(D-108): 화면이 기다리는 구간 — 다 만들기를 기다리지 않고 ffmpeg가 쓴 조각부터 흘려보낸다(조각 MP4는 앞에서부터만 쓴다)
  // 실제로 보내는 시작 프레임은 X-Seg-From(구간 전체가 이미 있으면 0)
  if (stream) return streamSeg(res, seg, kind, type);
  const base = await seg.done;
  if (res.destroyed) return;
  if (!base) return json(500, { error: '구간을 만들지 못했습니다.', code: 'SEGMENT_FAILED' });
  sendRange(req, res, `${base}.${kind}.mp4`, type);
}

// 만드는 중인 구간 파일(.part)을 쓰이는 대로 읽어 보낸다. 끝나면(이름이 바뀌어도 열어 둔 파일 그대로) 남은 부분까지, 실패하면 끊는다
async function streamSeg(res, { base, from, done: pending }, kind, type) {
  const final = `${base}.${kind}.mp4`;
  let result;
  pending.then((b) => (result = { ok: !!b }), () => (result = { ok: false }));
  let closed = false;
  res.on('close', () => (closed = true));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let fd = null, pos = 0, ok = true;
  try {
    while (!fd && !closed) {
      if (result && !result.ok) { ok = false; break; }
      // 끝난 뒤(결과를 본 뒤)에 연 것은 다 만든 파일 — 그것도 없으면 실패. 만드는 중 파일을 못 열었는데 그새 끝났으면 다 만든 파일로 다시
      const triedFinal = !!result;
      try { const file = triedFinal ? final : segPart(base, kind); if (!file) throw new Error('아직 없음'); fd = await fs.promises.open(file, 'r'); } catch { if (triedFinal) { ok = false; break; } if (!result) await wait(20); }
    }
    if (fd) res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Seg-From': String(from) });
    const buf = Buffer.alloc(1 << 20);
    while (fd && !closed) {
      const { bytesRead } = await fd.read(buf, 0, buf.length, pos);
      if (bytesRead) {
        pos += bytesRead;
        if (!res.write(Buffer.from(buf.subarray(0, bytesRead)))) await drained(res);
      } else if (result) { ok = result.ok; break; }
      else await wait(25);
    }
  } finally {
    await fd?.close().catch(() => {});
    if (!fd && !res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ error: '구간을 만들지 못했습니다.', code: 'SEGMENT_FAILED' })); }
    else if (ok) res.end();
    else res.destroy(); // 화면은 끊긴 것을 보고 다 만든 파일로 다시 받는다
  }
}

// 미리 만들기(D-129): 클립을 불러오자마자 첫 구간을 낮은 우선순위로 만들어 둔다 — 처음 누를 때 첫 화면이 바로(약 4초 → 0.3초).
// 바로 재생되는 원본·다 만든 전체 프록시·구간 대상이 아닌 영상은 할 일 없음. 실패는 조용히 넘긴다(재생 때 다시 시도)
export async function warmProxy(shot, cacheDir, { ffmpeg, ffprobe }) {
  try {
    if (!shot?.proxy || !fs.existsSync(shot.proxy) || !audioOk(shot)) return false;
    if (!shot.displayFilter && !shot.audioInputs?.length && await browserPlayable(ffprobe, shot.proxy)) return false;
    shot = await rangeShot(ffprobe, shot);
    const out = outPath(shot, cacheDir);
    const newest = Math.max(fs.statSync(shot.proxy).mtimeMs, audioNewest(shot));
    const info = await probeSegSource(ffprobe, shot);
    if (!info || (!info.direct && fs.existsSync(out) && fs.statSync(out).mtimeMs >= newest)) return false;
    fs.mkdirSync(cacheDir, { recursive: true });
    warmSeg(ffmpeg, shot, info, segDir(shot, cacheDir, out, info));
    return true;
  } catch { return false; }
}

// HTTP로 보내기: 다 만든 파일이면 Range, 만드는 중이면 지금까지 쓴 부분부터 이어서 흘려보낸다
export async function serveProxy(req, res, shot, cacheDir, tools) {
  const seg = new URL(req.url, 'http://x').searchParams.get('seg');
  shot = await rangeShot(tools.ffprobe, shot);
  if (seg === 'info' || seg === 'v' || seg === 'a') return serveSeg(req, res, shot, cacheDir, tools, seg);
  const st = shot && (await proxyState(shot, cacheDir, tools));
  if (!st) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '재생할 영상을 준비하지 못했습니다.', code: 'NO_VIDEO' })); return; }
  if (st.file) return sendRange(req, res, st.file);
  let done = false, closed = false;
  st.job.then(() => (done = true), () => (done = true));
  res.on('close', () => (closed = true));
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let fd = null, pos = 0;
  try {
    // 변환 임시 파일이 생길 때까지 기다린다 — 변환이 끝나거나 연결이 끊길 때까지. 예전 20초 제한은 부하가 클 때(ffmpeg 시작이 늦음)
    // 변환이 아직 도는데 빈 응답을 돌려줬다(전체 시험 중 playback_quality에서 드러남, 2026-11-07)
    while (!fd && !closed) { try { fd = await fs.promises.open(st.tmp, 'r'); } catch { if (done) break; await wait(100); } }
    // 열기 전에 변환이 끝나 이름이 바뀌었으면 다 만든 파일을 처음부터(예전에는 빈 응답 — 부하 중 P2-direct 시험에서 드러남, D-108)
    if (!fd && done && !closed) try { fd = await fs.promises.open(outPath(shot, cacheDir), 'r'); } catch {}
    const buf = Buffer.alloc(1 << 20);
    while (fd && !closed) {
      const { bytesRead } = await fd.read(buf, 0, buf.length, pos);
      if (bytesRead) {
        pos += bytesRead;
        if (!res.write(Buffer.from(buf.subarray(0, bytesRead)))) await drained(res);
      } else if (done) break;
      else await wait(150);
    }
  } finally {
    await fd?.close().catch(() => {});
    res.end();
  }
}
