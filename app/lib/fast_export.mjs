// 빠른 타임라인 출력(D-168). 41분 타임라인이 50분 넘게 걸리던 것(melt 한 프로세스가 해독·변환·MPEG-2 인코드를 다 하며 CPU 2.6코어만 씀,
// 프레임당 CPU 약 120ms)을 실시간보다 빠르게.
//
//   영상: 클립(원본 파일 조각)마다 ffmpeg 해독기가 그 구간의 프레임만 정확히(시각으로 자름) 1920×1080 원시 프레임으로 내보낸다.
//         해독기를 하나씩 띄우고 그 출력을 인코더 ffmpeg 하나의 표준 입력에 직접 물린다(서버를 거치지 않음).
//   음성: 지금과 같은 출력용 MLT를 melt가 영상 없이 렌더(vn=1) — 패닝·채널 배치·음소거·복구 음성이 지금 출력과 바이트까지 같다(실측).
//         이름 있는 파이프로 서버를 거쳐 인코더의 둘째 입력으로.
//   인코더: 프리셋의 MPEG-2(export_preset.mjs ffmpegVideoArgs — melt 인수와 같은 값) + 모노 트랙 2개 + 타임코드를 바로 MXF로.
//         예전 2단계(melt MXF → ffmpeg 마무리로 16GB를 다시 쓰기, 41분에 2분)가 없다.
//
// 화면은 melt 결과와 같게 맞췄다: 방송 범위 그대로(D-138 AVC-Intra 꼬리표 무시), 필드별 크로마 변환, 1440→1920 bilinear.
// 같은 프레임의 melt 결과와 차이: 밝기 평균 0.4단계(최대 2), PSNR 52dB(실측, TEST_REPORT D-168). 원본에 없는 것을 만들지 않는다(크기·비트 깊이 변환뿐).
//
// 이 길로 확실히 같은 결과를 낼 수 있는 원본만 받는다(fastBlocker). 아니면 부르는 쪽이 예전 melt 출력으로 한다.
// 출력 도중 해독기가 모자란 프레임을 주는 등 문제가 생기면 { ok: false } — 부르는 쪽이 melt로 다시 한다(조용히 다른 결과를 내지 않는다).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { avcIntraFullTag } from '../../engine/media_io.mjs';
import { lowerPriority } from '../../engine/tools.mjs';
import { ffmpegVideoArgs, startTimecode } from './export_preset.mjs';
import { recallProbe, rememberProbe } from './probe_memo.mjs';

const FPS = '30000/1001';
const T = 1001 / 30000; // 프레임 하나(초)
export const WIDTH = 1920, HEIGHT = 1080;
export const frameBytes = (pixFmt) => WIDTH * HEIGHT * (pixFmt === 'yuv420p' ? 1.5 : 2);

// ------------------------------------------------------------------ 원본 형식(ffprobe, 기억)
// 불러올 때(library.mjs)와 같은 -show_format -show_streams JSON을 probe_memo에 남긴다 — 표시 프록시·AVC-Intra 범위 판정(D-138)도 같이 쓴다.
// 예전에는 출력 준비 때 클립마다 ffprobe(시작만 0.3~1초)를 하나씩 차례로 돌려 62클립 타임라인의 '준비 중'이 30초였다
const inflight = new Map();
export function probeVideo(ffprobe, file, { background = false } = {}) {
  const known = recallProbe(file);
  if (known) return Promise.resolve(known);
  const k = path.resolve(file);
  if (inflight.has(k)) return inflight.get(k);
  const pr = new Promise((resolve) => {
    const p = spawn(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    if (background) lowerPriority(p);
    const out = [];
    p.stdout.on('data', (d) => out.push(d));
    p.on('error', () => resolve(null));
    p.on('close', (code) => {
      let json = null;
      try { if (code === 0) json = JSON.parse(Buffer.concat(out).toString()); } catch {}
      if (json) rememberProbe(file, json);
      resolve(json);
    });
  }).finally(() => inflight.delete(k));
  inflight.set(k, pr);
  return pr;
}
// 여러 파일을 몇 개씩 동시에(없는 파일은 건너뜀)
export async function warmVideoFacts(ffprobe, files, { concurrency = 6, background = false } = {}) {
  const list = [...new Set(files.filter(Boolean).map((f) => path.resolve(f)))].filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  let next = 0;
  const worker = async () => { for (let i = next++; i < list.length; i = next++) await probeVideo(ffprobe, list[i], { background }); };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
}

const ratio = (s) => { const [a, b] = String(s || '').split('/').map(Number); return a > 0 && b > 0 ? a / b : null; };
// ffprobe JSON → 빠른 출력 판정에 쓰는 값
export function videoFacts(json) {
  const s = json?.streams?.find((x) => x.codec_type === 'video' && !x.disposition?.attached_pic);
  if (!s) return null;
  const tb = ratio(s.time_base);
  // MXF·MOV는 영상 길이가 편집 단위로 정확히 있다(duration_ts). 프레임 시간과 같은 시간 단위일 때만 정확한 프레임 수로 본다
  const exact = s.duration_ts != null && tb && Math.abs(tb - T) < 1e-9 ? Number(s.duration_ts) : Number(s.nb_frames) > 0 ? Number(s.nb_frames) : null;
  return {
    codec: s.codec_name, profile: s.profile, width: s.width, height: s.height, sar: s.sample_aspect_ratio || null,
    fps: s.r_frame_rate, avg_fps: s.avg_frame_rate, field_order: s.field_order || null, pix_fmt: s.pix_fmt,
    color_range: s.color_range || null, color_space: s.color_space || null, color_transfer: s.color_transfer || null,
    start_time: Number(s.start_time ?? json.format?.start_time ?? 0) || 0, frames: exact,
  };
}

const PIX_OK = new Set(['yuv420p', 'yuv422p', 'yuv420p10le', 'yuv422p10le']);
// 이 원본을 빠른 길로 melt와 같게 만들 수 있는가 → null(된다) | 이유(한국어)
export function fastBlocker(f) {
  if (!f) return '형식을 읽지 못함';
  if (f.fps !== FPS || (f.avg_fps && f.avg_fps !== '0/0' && f.avg_fps !== FPS)) return `프레임레이트 ${f.avg_fps || f.fps}(29.97 고정이 아님)`;
  if (!['tt', 'progressive'].includes(f.field_order)) return `필드 순서 ${f.field_order || '모름'}`;
  if (!PIX_OK.has(f.pix_fmt)) return `화소 형식 ${f.pix_fmt}`;
  const full = f.width === 1920 && f.height === 1080 && (!f.sar || f.sar === '1:1' || f.sar === '0:1');
  const anamorphic = f.width === 1440 && f.height === 1080 && f.sar === '4:3';
  if (!full && !anamorphic) return `화면 크기 ${f.width}×${f.height}${f.sar ? ` (SAR ${f.sar})` : ''}`;
  if (f.color_transfer && /2084|b67|hlg/i.test(f.color_transfer)) return `HDR(${f.color_transfer})`;
  // 색 공간 꼬리표가 없으면 melt는 자기 기준(화면 크기 등)으로 짐작해 색을 바꾼다(시험에서 1440×1080 무표시 → 색 변환). 같은 결과를 보장할 수 있는 BT.709 표시만
  if (f.color_space !== 'bt709') return `색 공간 ${f.color_space || '표시 없음'}`;
  // 전체 범위 꼬리표: AVC-Intra는 방송 범위로 읽는다(D-138, melt와 같음). 다른 코덱의 전체 범위는 melt가 눌러 담으므로 melt로
  if (f.color_range === 'pc' && !avcIntraFullTag(f.codec, f.profile, f.color_range)) return '전체 범위(pc) 영상';
  return null;
}

// 출력용 클립(server.mjs makeSequence의 items: { shot: { video: [{ file, frames }] }, range: [in, out] }) → 해독할 조각
// shot MLT와 같은 계산: 샷 프레임 f는 조각을 차례로 이은 위치. 같은 파일에서 바로 이어지는 조각은 하나로 합친다
export function planFast(items, preset, factsOf) {
  if (preset.scan !== 'tff') return { reason: `주사 방식 ${preset.scan} 프리셋` };
  if (preset.pix_fmt !== 'yuv422p' && preset.pix_fmt !== 'yuv420p') return { reason: `크로마 ${preset.pix_fmt}` };
  const segments = [];
  let total = 0;
  for (const [i, it] of items.entries()) {
    const [a, b] = it.range;
    let cum = 0;
    for (const part of it.shot.video) {
      const s0 = cum, s1 = cum + part.frames;
      cum = s1;
      const lo = Math.max(a, s0), hi = Math.min(b + 1, s1);
      if (lo >= hi) continue;
      const f = factsOf(part.file);
      const why = fastBlocker(f);
      if (why) return { reason: `${i + 1}번째 클립(${it.label || it.shot.label || path.basename(part.file)}): ${why}` };
      if (f.frames != null && f.frames < hi - s0) return { reason: `${i + 1}번째 클립: 파일의 프레임(${f.frames})이 쓰려는 위치(${hi - s0})보다 적음` };
      const from = lo - s0, last = segments.at(-1);
      if (last && last.file === part.file && last.from + last.frames === from) last.frames += hi - lo;
      else segments.push({ file: part.file, from, frames: hi - lo, start_time: f.start_time, intra: f.codec === 'h264' && /intra/i.test(f.profile || '') });
      total += hi - lo;
    }
  }
  if (!segments.length) return { reason: '클립 없음' };
  return { segments, total };
}

// 해독기 인수: 앞 키프레임으로 찾아간 뒤(-ss, 빠름) 원래 시각 그대로(-copyts) from 프레임부터 frames개만 자른다.
// -ss의 '걸친 프레임 남기기' 때문에 한 프레임 앞이 나오던 것을 피해 반 프레임 경계로 고른다(시험 FAST-seek).
// trim 필터는 끝이 파일 끝과 겹치면 마지막 프레임을 떨어뜨려(실측) select로 고른다
export function decoderArgs(seg, pixFmt) {
  const s = seg.start_time || 0;
  const seek = Math.max(0, (seg.from - 1) * T);
  const a = s + (seg.from - 0.5) * T, b = s + (seg.from + seg.frames - 0.5) * T;
  // AVC-Intra는 프레임마다 슬라이스가 여럿이라 슬라이스 스레드로 푼다: 기본(프레임 스레드 8개)은 기다리며 CPU를 프레임당 약 30ms 써서
  // 인코더 몫을 빼앗았다. 슬라이스 4개는 약 5ms(실측 D-168). 해독 결과는 스레드 방식과 상관없이 같다
  return ['-v', 'error', '-nostdin', '-nostats', '-progress', 'pipe:2', ...(seg.intra ? ['-threads', '4', '-thread_type', 'slice'] : []), '-noaccurate_seek', '-copyts', ...(seek > 0 ? ['-ss', seek.toFixed(6)] : []), '-i', seg.file,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `select=gte(t\\,${a.toFixed(6)})*lt(t\\,${b.toFixed(6)}),setparams=range=tv,scale=${WIDTH}:${HEIGHT}:interl=-1:flags=bilinear,format=${pixFmt}`,
    '-frames:v', String(seg.frames), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', pixFmt, 'pipe:1'];
}

const rawAudio = (p) => (p.audio_codec === 'pcm_s24le' ? 's24le' : 's16le');
export function encoderArgs(p, audioPipe, out) {
  const mono = (p.audio_layout || 'stereo') === 'mono_tracks';
  const field = p.scan === 'tff' ? 'tff' : p.scan === 'bff' ? 'bff' : 'prog';
  return ['-v', 'error', '-nostdin', '-y',
    '-f', 'rawvideo', '-pix_fmt', p.pix_fmt, '-s', `${WIDTH}x${HEIGHT}`, '-framerate', FPS, '-i', 'pipe:0',
    '-f', rawAudio(p), '-ar', String(p.sample_rate), '-ac', String(p.audio_channels), '-i', audioPipe,
    // 원시 프레임에는 색 표시가 없다 — 그대로 두면 출력의 BT.709·방송 범위 표시(ffmpegVideoArgs)에 맞춘다며 ffmpeg가 색을 바꾼다(시험 FAST-2: PSNR 22dB).
    // 해독기가 이미 BT.709 방송 범위 값으로 만들었으므로 표시만 붙인다(값은 그대로)
    '-filter_complex', `[0:v]setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709,setfield=${field}[v]${mono ? ';[1:a]channelsplit=channel_layout=stereo[a1][a2]' : ''}`,
    '-map', '[v]', ...(mono ? ['-map', '[a1]', '-map', '[a2]'] : ['-map', '1:a']),
    ...ffmpegVideoArgs(p), '-c:a', p.audio_codec, '-timecode', startTimecode(p), '-f', 'mxf', out];
}
export function meltAudioArgs(projectPath, p, target) {
  return [projectPath, '-consumer', `avformat:${target}`, `f=${rawAudio(p)}`, `acodec=${p.audio_codec}`, `channels=${p.audio_channels}`, `ar=${p.sample_rate}`,
    'vn=1', 'video_off=1', 'real_time=0', 'terminate_on_pause=1'];
}

// 이름 있는 파이프 하나에 연결 하나를 받는다
function pipeServer(name) {
  const srv = net.createServer();
  const conn = new Promise((resolve, reject) => { srv.once('connection', resolve); srv.once('error', reject); });
  const ready = new Promise((resolve, reject) => { srv.once('listening', resolve); srv.once('error', reject); srv.listen(name); });
  return { srv, conn, ready };
}

// 출력 하나 → { done: Promise<{ ok, log, frames, audio_samples, timings_ms }>, cancel() }
// onProgress(percent, frames) · onSpawn(proc) — 취소용(server.mjs job.proc)
export function renderFast({ ffmpeg, melt, projectPath, plan, preset, out, onProgress }) {
  const FB = frameBytes(preset.pix_fmt);
  const tag = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const pipeIn = `\\\\.\\pipe\\distill-audio-in-${tag}`, pipeOut = `\\\\.\\pipe\\distill-audio-out-${tag}`;
  const procs = new Set();
  let log = '', failed = null, cancelled = false;
  const note = (s) => { log = (log + s).slice(-6000); };
  const fail = (msg) => { if (!failed) failed = msg; killAll(); };
  const killAll = () => { for (const p of procs) { try { p.kill(); } catch {} } };
  const track = (p, name) => {
    procs.add(p);
    p.stderr?.on('data', (d) => { const t = String(d).replace(/Current Position:\s*\d+/g, '').trim(); if (t) note(`[${name}] ${t}\n`); });
    p.on('error', (e) => fail(`${name} 실행 실패: ${e.message}`));
    return new Promise((resolve) => p.on('close', (code) => { procs.delete(p); resolve(code); }));
  };
  const t0 = Date.now(), timings = {};

  const done = (async () => {
    const A = pipeServer(pipeIn), B = pipeServer(pipeOut);
    try {
      await Promise.all([A.ready, B.ready]);
      // 인코더: 영상은 표준 입력, 음성은 파이프 B
      const enc = spawn(ffmpeg, encoderArgs(preset, pipeOut, out), { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
      const encDone = track(enc, 'encode');
      enc.stdin.on('error', (e) => fail(`인코더 입력이 끊김: ${e.message}`));
      // 음성: melt → 파이프 A → 서버 → 파이프 B → 인코더
      const mlt = spawn(melt, meltAudioArgs(projectPath, preset, pipeIn), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      const meltDone = track(mlt, 'melt-audio');
      let audioBytes = 0, meltConnected = false;
      A.conn.then(() => { meltConnected = true; }, () => {});
      // melt가 음성을 보내기 전에 끝나면 인코더가 음성을 영영 기다린다 — 실패로 모두 멈춘다
      meltDone.then((code) => { if (!meltConnected && !failed) fail(`melt 음성 렌더가 시작하지 못함(종료 코드 ${code})`); });
      const relay = Promise.all([A.conn, B.conn]).then(([src, dst]) => new Promise((resolve) => {
        src.on('data', (d) => { audioBytes += d.length; if (!dst.write(d)) { src.pause(); dst.once('drain', () => src.resume()); } });
        src.on('end', () => { dst.end(); resolve(); });
        src.on('error', (e) => { fail(`음성 파이프 오류: ${e.message}`); resolve(); });
        dst.on('error', (e) => { fail(`음성 파이프 오류: ${e.message}`); resolve(); });
      }));
      // 영상: 해독기를 하나씩. 해독기의 출력이 곧 인코더의 표준 입력이다 — 서버가 받아 넘기면 8~16% 느렸다(실측 D-168).
      // 받은 프레임 수는 해독기의 진행 보고(-progress)로 세고, 조각마다 정확히 맞아야 한다(모자라면 실패 → melt로)
      let doneFrames = 0;
      for (const seg of plan.segments) {
        if (failed) break;
        const p = spawn(ffmpeg, decoderArgs(seg, preset.pix_fmt), { windowsHide: true, stdio: ['ignore', enc.stdin, 'pipe'] });
        procs.add(p);
        let got = 0, tail = '';
        p.stderr.on('data', (d) => {
          tail += d;
          const lines = tail.split(/\r?\n/);
          tail = lines.pop();
          for (const l of lines) {
            const m = /^frame=(\d+)/.exec(l);
            if (m) { got = Number(m[1]); const n = doneFrames + got; onProgress?.(Math.min(99, Math.floor((n / plan.total) * 100)), n); }
            else if (!/^[a-z_0-9]+=/.test(l) && l.trim()) note(`[decode ${path.basename(seg.file)}] ${l}\n`);
          }
        });
        const code = await new Promise((resolve) => { p.on('error', (e) => { fail(`해독기 실행 실패: ${e.message}`); resolve(-1); }); p.on('close', resolve); });
        procs.delete(p);
        if (failed) break;
        if (code !== 0 || got !== seg.frames) fail(`${path.basename(seg.file)} ${seg.from}부터 ${seg.frames}프레임을 읽지 못했습니다(받은 프레임 ${got}, 종료 코드 ${code}).`);
        doneFrames += got;
      }
      const written = doneFrames * FB;
      timings.video_feed = Date.now() - t0;
      try { enc.stdin.end(); } catch {}
      const [encCode, meltCode] = await Promise.all([encDone, meltDone]);
      await Promise.race([relay, new Promise((r) => setTimeout(r, 2000))]);
      timings.encode = Date.now() - t0;
      if (!failed && meltCode !== 0) fail(`melt 음성 렌더 실패(종료 코드 ${meltCode})`);
      if (!failed && encCode !== 0) fail(`인코더 실패(종료 코드 ${encCode})`);
      // 음성 길이: 프레임 수 × 1601.6 표본(29.97). melt가 프레임마다 정수 표본을 나누므로 ±2 표본까지
      const bps = (preset.audio_codec === 'pcm_s24le' ? 3 : 2) * preset.audio_channels;
      const samples = audioBytes / bps, want = (plan.total * preset.sample_rate * 1001) / 30000;
      if (!failed && Math.abs(samples - want) > 2) fail(`음성 길이가 영상과 다릅니다(표본 ${samples} / 기대 ${want.toFixed(1)}).`);
      if (!failed && written !== plan.total * FB) fail(`영상 프레임 수가 다릅니다(${written / FB} / ${plan.total}).`);
      return { ok: !failed && !cancelled, log: failed ? `${failed}\n${log}` : log, frames: written / FB, audio_samples: samples, timings_ms: timings };
    } catch (e) {
      fail(e.message);
      return { ok: false, log: `${failed}\n${log}`, timings_ms: timings };
    } finally {
      killAll();
      A.srv.close();
      B.srv.close();
    }
  })();
  return { done, cancel: () => { cancelled = true; fail('취소'); } };
}
