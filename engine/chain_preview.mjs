// 재생용 보정 미리보기 영상(D-094): 작업 구간(최대 CHAIN_PREVIEW_MAX_SEC초)을 최종 렌더와 같은 영상 효과 체인으로 처리해
// 화면 크기의 H.264로 만든다. 복구 화면은 재생할 때 원본 옆에서 이 영상을 같은 시각으로 함께 재생한다(정지 프레임이 아니라 움직임 비교 — 흔들림 등).
// - 처리: videoChainSetup(strict: 렌더와 같은 검사·인물 기준) + processChainFrame(작업자 풀). 프레임 n의 시간축 이웃은 렌더와 같은 범위
//   (max(0, n−R) ~ min(끝, n+R))를 디코드해 넘기므로 처리된 픽셀은 같은 프레임의 렌더 결과와 같다. 새 픽셀·프레임을 만들지 않는다.
// - 표시 전용: 축소·4:2:0·H.264(손실) 변환은 화면에 보이기 위한 것이고 렌더 결과·프로젝트에는 쓰지 않는다. 음성은 넣지 않는다(A/B 미리듣기가 따로).
// - 프레임 순서·개수 그대로(fps_mode passthrough, 복제·삭제 없음). 영상 효과가 없으면 만들지 않는다(원본을 보정본처럼 보이지 않게).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { inspectCacheEntries, inspectSource } from './media_io.mjs';
import { EngineError, requireTool } from './tools.mjs';
import { colorArgs, createPool, displaySize, isVideoChainActive, setparamsFilter, videoChainSetup, workerCount } from './video_render.mjs';

export const CHAIN_PREVIEW_MAX_SEC = 15;
export const CHAIN_PREVIEW_VERSION = 3;

// 표시 전용. 서로 다른 시점의 인터레이스 줄을 축소하면서 섞으면 움직이는 윤곽이 두 개로 보인다.
// 각 원본 프레임의 첫 번째 기록 필드만 표시한다(시간축 혼합·새 중간 프레임 없음).
// H.264는 브라우저/하드웨어가 일관되게 표시하는 limited range로 값과 태그를 함께 변환한다.
// 최종 렌더·무손실 시험 경로는 원본 두 필드·색 범위를 그대로 유지한다.
export function chainPreviewDisplayFilter(v, il, size) {
  const filters = [];
  if (il.interlaced) filters.push(`field=${il.top_field_first ? 'top' : 'bottom'}`);
  const range = v.color_range === 'pc' || v.pix_fmt?.startsWith('yuvj') ? 'pc' : 'tv';
  filters.push(`scale=${size.width}:${size.height}:flags=area:in_range=${range}:out_range=tv`, 'format=yuv420p', 'setparams=field_mode=prog:range=limited');
  // 1440×1080 SAR 4:3 등 비정방형 픽셀의 화면 비율도 보존한다.
  const sar = /^(\d+):(\d+)$/.exec(v.sample_aspect_ratio || '1:1');
  if (sar && Number(sar[1]) > 0 && Number(sar[2]) > 0) filters.push(`setsar=${sar[1]}/${sar[2]}`);
  return filters.join(',');
}

// start: 첫 프레임 번호, count: 프레임 수. 반환 { file, start, count, fps_num, fps_den, width, height, skipped }
// lossless(시험용): 표시 변환 없이 처리 결과를 원래 픽셀 형식 그대로 FFV1(.mkv)로 — 렌더·정지 미리보기와 픽셀 비교에 쓴다
// segFrames(D-112, 길이 제한 없는 재생용): segFrames 프레임마다 따로 끝맺은 조각 MP4(MediaSource용, 각 첫 프레임 시각 0) `${output}${번호}.mp4` —
//   번호는 segIndex부터. 처리·디코드는 한 번 이어서(구간 경계의 시간축 이웃도 렌더와 같은 범위), 인코더만 조각마다 새로. 다 만든 조각마다 onSegment(번호, 파일)
export async function renderChainPreview(project, { start, count, output, maxWidth = 960, info = null, signal, onProgress, lossless = false, segFrames = 0, segIndex = 0, onSegment = null } = {}) {
  const clip = project.clips[0];
  const src = project.sources.find((s) => s.id === clip.source_id);
  if (!isVideoChainActive(clip)) throw new EngineError('NO_VIDEO_EFFECT', '켜진 영상 효과가 없어 보정 미리보기 영상을 만들지 않습니다.', 2);
  info ??= await inspectSource(src);
  const v = info.video[0];
  if (!v) throw new EngineError('NO_VIDEO', '원본에 영상 스트림이 없습니다.', 3);
  const total = clip.out_frame_exclusive ?? 0;
  if (!Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count < 1 || (total && start + count > total))
    throw new EngineError('BAD_PARAM', `미리보기 구간이 올바르지 않습니다(프레임 ${start} + ${count}, 전체 ${total}).`, 2);
  const maxFrames = Math.ceil(CHAIN_PREVIEW_MAX_SEC * v.fps_num / v.fps_den);
  if (!segFrames && count > maxFrames) throw new EngineError('BAD_PARAM', `보정 미리보기 영상은 ${CHAIN_PREVIEW_MAX_SEC}초까지 만듭니다. 작업 구간(I~O)을 줄이세요.`, 2);
  const chain = await videoChainSetup(project, clip, info, { strict: true, signal });
  const { f, radius: R } = chain;
  const end = start + count; // 처리할 마지막 프레임 + 1
  const lo = Math.max(0, start - R);
  const want = end + R - lo; // 디코드할 프레임 수(영상 끝이면 있는 만큼)
  const disp = displaySize(f.width, f.height, maxWidth);
  const ffmpeg = requireTool('ffmpeg');
  const out = path.resolve(output);
  if (segFrames && lossless) throw new EngineError('BAD_PARAM', '조각 보정 영상은 표시용(H.264)만 만듭니다.', 2);
  let segNo = segIndex;
  const segFile = (i) => `${out}${i}.mp4`;
  let tmp = segFrames ? `${segFile(segNo)}.part${process.pid}` : `${out}.part${process.pid}${lossless ? '.mkv' : '.mp4'}`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const seek = !v.vfr && lo > 0 ? ['-ss', (((lo - 0.5) * v.fps_den) / v.fps_num).toFixed(6)] : [];
  const select = v.vfr ? ['-vf', `select=gte(n\\,${lo})`] : [];
  const decArgs = ['-v', 'error', '-nostdin', ...seek, '-i', src.path, '-map', `0:${v.index}`, ...select, '-frames:v', String(want), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'];
  // 조각: B-프레임 없이(첫 프레임 표시 시각 = 0 — 화면이 조각 시작 시각으로만 옮겨 붙인다, 표시 프록시 조각과 같음)
  const container = segFrames ? ['-bf', '0', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4'] : ['-movflags', '+faststart', '-f', 'mp4'];
  const encArgs = (dst) => ['-v', 'error', '-nostdin', '-y', '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${f.width}x${f.height}`, '-framerate', `${v.fps_num}/${v.fps_den}`, ...colorArgs(v), '-i', 'pipe:0',
    ...(lossless ? [...setparamsFilter(v, chain.il.interlaced ? chain.il.top_field_first ? 'tff' : 'bff' : 'prog'), '-c:v', 'ffv1', '-level', '3', ...colorArgs(v), '-fps_mode', 'passthrough', '-an', '-f', 'matroska', dst]
      : ['-vf', chainPreviewDisplayFilter(v, chain.il, disp), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', ...colorArgs({ ...v, color_range: 'tv' }), '-g', '15', '-fps_mode', 'passthrough', '-an', ...container, dst])];

  const pool = createPool(chain, workerCount());
  let dec, enc, encClosed, decErr = '', encErr = '';
  const openEnc = () => {
    enc = spawn(ffmpeg, encArgs(tmp), { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    enc.stderr.on('data', (d) => (encErr = (encErr + d).slice(-4000)));
    encClosed = new Promise((r) => enc.on('close', r));
    enc.stdin.on('error', () => {});
  };
  try {
    dec = spawn(ffmpeg, decArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    openEnc();
  } catch (e) {
    dec?.kill();
    await pool.close();
    throw e;
  }
  dec.stderr.on('data', (d) => (decErr = (decErr + d).slice(-4000)));
  const decClosed = new Promise((r) => dec.on('close', r));
  const kill = () => { dec.kill(); enc.kill(); };
  signal?.addEventListener('abort', kill, { once: true });
  // 조각 하나 끝맺기: 인코더를 닫고 이름을 바꾼 뒤 알린다(받는 쪽은 다 쓴 파일만 본다)
  const finishSeg = async () => {
    enc.stdin.end();
    const ec = await encClosed;
    if (signal?.aborted) throw cancelled();
    if (ec !== 0) throw new EngineError('PREVIEW_FAILED', `보정 미리보기 조각 ${segNo}을 만들지 못했습니다. ${encErr.slice(-300)}`, 5);
    fs.renameSync(tmp, segFile(segNo));
    onSegment?.(segNo, segFile(segNo));
    segNo++;
    tmp = `${segFile(segNo)}.part${process.pid}`;
  };

  const win = new Map(); // 절대 프레임 번호 → 원본(공유 메모리)
  const results = new Map();
  let decoded = lo, next = start, written = 0, eof = false;
  const maxInflight = Math.max(2, pool.size * 2);
  const dispatch = (n) => {
    const last = eof ? decoded - 1 : Infinity;
    const a = Math.max(lo, n - R), b = Math.min(last, n + R);
    const frames = [];
    for (let k = a; k <= b; k++) frames.push(win.get(k));
    const r = pool.run(n, frames, n - a);
    r.catch(() => {});
    results.set(n, r);
    win.delete(n - R);
  };
  const cancelled = () => new EngineError('CANCELLED', '보정 미리보기 영상 만들기를 취소했습니다.', 130);
  const writeNext = async () => {
    if (signal?.aborted) throw cancelled();
    if (segFrames && written > 0 && written % segFrames === 0) { await finishSeg(); openEnc(); }
    const n = start + written;
    const r = await results.get(n);
    results.delete(n);
    if (signal?.aborted) throw cancelled();
    if (enc.stdin.destroyed) throw new EngineError('PREVIEW_FAILED', `미리보기 인코더가 먼저 끝났습니다. ${encErr.slice(-300)}`, 5);
    // 인코더가 끝나면(취소·오류) drain이 오지 않는다 — close도 함께 기다린다
    if (!enc.stdin.write(r.out)) await new Promise((res) => {
      const go = () => { enc.stdin.off('drain', go); enc.stdin.off('close', go); signal?.removeEventListener('abort', go); res(); };
      enc.stdin.on('drain', go); enc.stdin.on('close', go); signal?.addEventListener('abort', go);
      if (enc.stdin.destroyed) go();
    });
    written++;
    onProgress?.(Math.min(0.99, written / count));
  };
  const pump = async () => {
    while (next < end && next < decoded && (eof || next + R < decoded)) {
      while (next - (start + written) >= maxInflight) await writeNext();
      dispatch(next++);
    }
  };
  let cur = null, curView = null, curOff = 0;
  try {
    for await (const chunk of dec.stdout) {
      for (let o = 0; o < chunk.length;) {
        if (!cur) { cur = new SharedArrayBuffer(f.frameSize); curView = new Uint8Array(cur); curOff = 0; }
        const n = Math.min(chunk.length - o, f.frameSize - curOff);
        curView.set(chunk.subarray(o, o + n), curOff);
        curOff += n; o += n;
        if (curOff === f.frameSize) { win.set(decoded++, cur); cur = null; await pump(); }
      }
    }
    eof = true;
    if (!signal?.aborted) {
      await pump();
      while (start + written < next) await writeNext();
    }
  } catch (e) {
    kill();
    await Promise.all([pool.close(), decClosed, encClosed]);
    signal?.removeEventListener('abort', kill);
    fs.rmSync(tmp, { force: true });
    throw signal?.aborted ? cancelled() : e;
  }
  await pool.close();
  if (segFrames && written === count && !signal?.aborted) {
    try { await finishSeg(); } catch (e) { fs.rmSync(tmp, { force: true }); signal?.removeEventListener('abort', kill); dec.kill(); await decClosed; throw e; }
    const dc = await decClosed;
    signal?.removeEventListener('abort', kill);
    if (dc !== 0) throw new EngineError('PREVIEW_FAILED', `보정 미리보기 영상을 만들지 못했습니다. ${decErr.trim().slice(-300)}`, 5);
    return { segments: [segIndex, segNo], start, count, fps_num: v.fps_num, fps_den: v.fps_den, width: disp.width, height: disp.height, skipped: chain.skipped, version: CHAIN_PREVIEW_VERSION };
  }
  enc.stdin.end();
  const [dc, ec] = await Promise.all([decClosed, encClosed]);
  signal?.removeEventListener('abort', kill);
  if (signal?.aborted) { fs.rmSync(tmp, { force: true }); throw cancelled(); }
  if (dc !== 0 || ec !== 0 || written !== count) {
    fs.rmSync(tmp, { force: true });
    throw new EngineError('PREVIEW_FAILED', `보정 미리보기 영상을 만들지 못했습니다(프레임 ${written}/${count}). ${`${decErr}\n${encErr}`.trim().slice(-300)}`, 5);
  }
  fs.renameSync(tmp, out);
  return { file: out, start, count, fps_num: v.fps_num, fps_den: v.fps_den, width: disp.width, height: disp.height, skipped: chain.skipped, version: CHAIN_PREVIEW_VERSION };
}

// 같은 일을 작업자 스레드에서(서버용). signal 취소 → 작업자에 abort, 결과·오류는 renderChainPreview와 같다.
export async function renderChainPreviewIsolated(project, { signal, onProgress, onSegment, ...opts } = {}) {
  const inspectSeed = await inspectCacheEntries(project.sources.flatMap((s) => [s.path, s.audio?.path]));
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./chain_preview_worker.mjs', import.meta.url), { workerData: { project, opts, inspectSeed }, execArgv: [] });
    const abort = () => w.postMessage('abort');
    signal?.addEventListener('abort', abort, { once: true });
    let settled = false;
    const done = () => { settled = true; signal?.removeEventListener('abort', abort); };
    w.on('message', (m) => {
      if ('progress' in m) return onProgress?.(m.progress);
      if ('segment' in m) return onSegment?.(m.segment, m.file);
      done();
      m.ok ? resolve(m.result) : reject(new EngineError(m.error.code || 'PREVIEW_FAILED', m.error.message, 5));
      w.terminate();
    });
    w.once('error', (e) => { if (settled) return; done(); reject(e); });
    w.once('exit', (code) => { if (settled) return; done(); reject(new EngineError('PREVIEW_FAILED', `보정 미리보기 작업자가 결과 없이 끝났습니다(코드 ${code}).`, 5)); });
  });
}
