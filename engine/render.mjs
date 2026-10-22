// 비파괴 렌더 (DEVELOPMENT_SPEC §5.5, F-07 일부)
// 원본 해시 검증 → 출력≠입력 확인 → 임시 파일 → ffprobe 검증 → 원자적 이동 → 감사 보고서.
// 미구현 효과가 켜져 있으면 결과를 흉내 내지 않고 실패한다(fail closed).
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AUDIO_ALGORITHM, audioProcessor, isAudioActive, separationChannels } from './audio.mjs';
import { dfnSeparate } from './separation.mjs';
import { loudnessMeter } from './loudness.mjs';
import { decodePcmToFile, interleaveF32Files, readChannelF32, writeMonoF32 } from './pcm.mjs';
import { prepareMatch } from './audio_match.mjs';
import { sha256File } from './hash.mjs';
import { inspect, inspectCacheEntries, inspectSource, sourceAudioPath, videoTimestamps } from './media_io.mjs';
import { validateProject } from './project_store.mjs';
import { EngineError, requireTool, run } from './tools.mjs';
import { ENGINE_VERSION, ffmpegVersion } from './version.mjs';
import { frameInterlace, isVideoChainActive, renderVideoChain, videoChainSetup } from './video_render.mjs';

const sameFile = (a, b) => {
  const na = path.resolve(a), nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
};

// 원본 샘플 형식을 보존하는 PCM 코덱 (재양자화 없이 동일 신호)
export function pcmCodecFor(audioStream) {
  const fmt = String(audioStream?.sample_fmt || '');
  const bits = audioStream?.bit_depth || 0;
  if (fmt.startsWith('flt')) return 'pcm_f32le';
  if (fmt.startsWith('dbl')) return 'pcm_f64le';
  if (fmt.startsWith('s32')) return bits && bits <= 24 ? 'pcm_s24le' : 'pcm_s32le';
  if (fmt.startsWith('u8')) return 'pcm_u8';
  return 'pcm_s16le';
}

export function clipRange(clip, src) {
  const m = src.metadata;
  if (clip.in_frame != null) {
    const fps = m.fps_num / m.fps_den;
    return { start: clip.in_frame / fps, end: clip.out_frame_exclusive / fps, full: clip.in_frame === 0 && Math.abs(clip.out_frame_exclusive / fps - (m.duration || 0)) < 1 / fps };
  }
  const sr = m.sample_rate || 48000;
  return { start: clip.in_sample / sr, end: clip.out_sample_exclusive / sr, full: clip.in_sample === 0 && Math.abs(clip.out_sample_exclusive / sr - (m.duration || 0)) < 0.001 };
}

const IMPLEMENTED = new Set(['audio_restore', 'masked_exposure', 'white_balance', 'video_denoise', 'stabilize']);

// 프레임 수 확인용: 출력 영상 패킷 수
async function countVideoPackets(file) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]);
  return Number(r.stdout.trim()) || 0;
}

export async function renderProject(project, output, { reportPath, overwrite = false, signal, onProgress, removedOutput } = {}) {
  const startedAt = new Date().toISOString();
  // 단계별 걸린 시간(보고서 timings_ms) — 렌더 시작 전 준비가 어디서 걸리는지 재기 위해(D-055)
  const timings = {};
  let lap = performance.now();
  const mark = (name) => { const now = performance.now(); timings[name] = Math.round((timings[name] || 0) + now - lap); lap = now; };
  const out = path.resolve(output);
  for (const s of project.sources) if (sameFile(s.path, out)) throw new EngineError('OUTPUT_IS_SOURCE', '출력 경로가 원본과 같습니다. 원본은 덮어쓸 수 없습니다.', 2);
  if (fs.existsSync(out) && !overwrite) throw new EngineError('OUTPUT_EXISTS', `출력 파일이 이미 있습니다: ${out} (--overwrite로 교체)`, 2);
  if (project.clips.length !== 1) throw new EngineError('NOT_IMPLEMENTED', '여러 클립 렌더(컷편집)는 M4에서 지원합니다. 현재는 클립 1개만 렌더합니다.', 2);

  // 원본 확인: 없어짐·크기는 바로, SHA-256 비교(원본 전체 읽기)는 처리와 같이 돌리고 결과를 내보내기(원자적 이동) 전에 기다린다(D-055).
  // 일치하지 않으면 임시 파일을 지우고 실패 — 확인되지 않은 원본으로 만든 결과를 완성본으로 두지 않는다(예전과 같은 fail closed, 시작만 빨라짐)
  const quick = await validateProject(project, { deep: false });
  if (!quick.ok) throw new EngineError('MEDIA_MISMATCH', quick.issues.map((i) => i.message).join('\n'), 4, quick.issues);
  const hashStart = performance.now();
  const deepCheck = validateProject(project, { deep: true }).then((v) => { timings.source_hash_before = Math.round(performance.now() - hashStart); return v; });
  deepCheck.catch(() => {}); // 아래에서 기다린다 — 그 전에 다른 단계가 실패해도 처리되지 않은 거부가 되지 않게
  const before = Object.fromEntries(project.sources.map((s) => [s.id, s.sha256]));
  mark('validate_quick');

  const clip = project.clips[0];
  const src = project.sources.find((s) => s.id === clip.source_id);
  const enabled = clip.filters.filter((f) => f.enabled);
  for (const f of enabled) if (!IMPLEMENTED.has(f.id)) throw new EngineError('NOT_IMPLEMENTED', `효과 '${f.id}'는 아직 구현되지 않았습니다. 끄고 다시 렌더하세요.`, 2);
  const audioFilter = clip.filters.find((f) => f.id === 'audio_restore');
  const audioActive = isAudioActive(audioFilter);
  const videoActive = isVideoChainActive(clip); // 노이즈·화이트밸런스·인물 노출 중 하나라도 처리

  const info = await inspectSource(src);
  mark('inspect');
  const range = clipRange(clip, src);
  if (videoActive && info.video[0]?.vfr) {
    const pts = await videoTimestamps(src.path, { signal });
    range.full = clip.in_frame === 0 && clip.out_frame_exclusive === pts.length;
    range.start = 0;
    range.end = info.duration ?? pts.at(-1);
  }
  const ext = path.extname(out).toLowerCase();
  if (videoActive) {
    if (!range.full) throw new EngineError('NOT_IMPLEMENTED', '부분 구간 영상 렌더는 M4에서 지원합니다.', 2);
    if (ext !== '.mkv') throw new EngineError('UNSUPPORTED_OUTPUT', '영상 보정 결과는 무손실 중간 파일(.mkv, FFV1)로만 렌더합니다. 출력 확장자를 .mkv로 지정하세요.', 3);
    await videoChainSetup(project, clip, info, { strict: true, anchors: false }); // 마스크·픽셀 형식·색 정보를 먼저 확인(오래 걸리는 음성 처리 전에 실패)
  }
  mark('setup');
  const ffmpeg = requireTool('ffmpeg');
  const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:2'];
  const pipeline = [];
  const warnings = [...(src.warnings || [])];
  const trim = range.full ? [] : ['-ss', range.start.toFixed(6), '-to', range.end.toFixed(6)];

  const tmp = path.join(path.dirname(out), `.${path.basename(out, ext)}.part${process.pid}${ext}`);
  const tempFiles = [tmp];
  const cleanup = () => tempFiles.forEach((f) => fs.rmSync(f, { force: true }));
  let audioStats = null;
  let loudness = null; // 음성 처리 시 원음·결과 라우드니스(BS.1770-4, 측정만)
  let processedAudio = null;
  const sepRuns = []; // 학습형 분리 실행 기록(엔진·버전·해시·지연·입력 이득·시간)
  if (audioActive) {
    if (!info.audio.length) throw new EngineError('NO_AUDIO', '원본에 음성 스트림이 없습니다.', 3);
    if (ext !== '.wav' && !range.full) throw new EngineError('NOT_IMPLEMENTED', '부분 구간 영상 렌더는 M4(재인코딩 출력)에서 지원합니다. 음성만 .wav로 렌더하세요.', 2);
    if (ext !== '.wav' && !['.mov', '.mkv', '.mxf'].includes(ext)) throw new EngineError('UNSUPPORTED_OUTPUT', '음성 처리 결과를 영상과 결합하려면 출력 확장자를 .mov, .mkv, .mxf 중 하나로 지정하세요.', 3);
    onProgress?.(0.02);
    // 긴 파일(D-049): 디코드 결과는 작업 파일로, 채널을 하나씩 읽고 처리하고 채널 파일로 쓴 뒤 인터리브한다.
    // 메모리는 채널 하나 분량. 처리·측정 순서와 바이트는 예전(전체 채널을 메모리에)과 같다
    const raw = path.join(path.dirname(out), `.${path.basename(out, ext)}.audio${process.pid}.f32`);
    const dec = `${raw}.in`;
    tempFiles.push(raw, dec);
    const pcm = await decodePcmToFile(sourceAudioPath(src), dec, range.full ? { signal } : { start: range.start, end: range.end, signal }).catch((e) => { cleanup(); throw e; });
    onProgress?.(0.2);
    mark('audio_decode');
    // 톤 맞추기(D-068) 기준은 렌더 전에 한 번(미리듣기와 같은 값)
    const matchRefs = await prepareMatch(audioFilter.params, sourceAudioPath(src), { channels: pcm.channels, signal }).catch((e) => { cleanup(); throw e; });
    const proc = audioProcessor(pcm.sampleRate, audioFilter.params, { clipStartSec: range.full ? 0 : range.start, matchRefs });
    const lin = loudnessMeter(pcm.channels, pcm.sampleRate), lout = loudnessMeter(pcm.channels, pcm.sampleRate);
    const chFiles = [], remFiles = [];
    const sepChannels = new Set(separationChannels(audioFilter.params, pcm.channels));
    try {
      for (let c = 0; c < pcm.channels; c++) {
        if (signal?.aborted) throw new EngineError('CANCELLED', '렌더를 취소했습니다. 부분 파일은 삭제했습니다.', 130);
        const x = readChannelF32(dec, c, pcm.channels, pcm.frames);
        // 학습형 분리(D-073): 이 채널의 클립 전체를 엔진에 — 미리듣기와 같은 입력(캐시)
        const sep = sepChannels.has(c) ? await dfnSeparate(x, pcm.sampleRate, { signal }) : undefined;
        if (signal?.aborted) throw new EngineError('CANCELLED', '렌더를 취소했습니다. 부분 파일은 삭제했습니다.', 130);
        const o = proc.channel(c, x, sep);
        if (sep) sepRuns.push({ channel: c + 1, ...sep.info });
        lin.add(c, x);
        lout.add(c, o);
        const cf = `${raw}.ch${c}`;
        tempFiles.push(cf); chFiles.push(cf);
        writeMonoF32(cf, o);
        if (removedOutput) {
          // 제거된 성분(원본 − 결과) — removedComponent와 같은 식
          const rf = `${raw}.rem${c}`;
          tempFiles.push(rf); remFiles.push(rf);
          writeMonoF32(rf, Float32Array.from(x, (v, i) => v - o[i]));
        }
        onProgress?.(0.2 + (0.5 * (c + 1)) / pcm.channels);
      }
      fs.rmSync(dec, { force: true });
      interleaveF32Files(chFiles, raw, pcm.frames);
      chFiles.forEach((cf) => fs.rmSync(cf, { force: true })); // 디스크도 바로 비운다
    } catch (e) { cleanup(); throw e; }
    const res = proc.finish();
    mark('audio_process');
    pipeline.push(...res.pipeline);
    warnings.push(...res.warnings);
    audioStats = res.stats;
    loudness = { source: lin.result(), output: lout.result() };
    const rawIn = ['-f', 'f32le', '-ar', String(pcm.sampleRate), '-ac', String(pcm.channels), '-i', raw];
    if (videoActive) {
      // 영상 프레임 처리 인코더가 이 음성을 함께 넣는다
      processedAudio = { raw, sampleRate: pcm.sampleRate, channels: pcm.channels };
    } else if (ext === '.wav') {
      // 처리 결과는 32비트 부동소수점 WAV(클리핑을 숨기지 않음)
      args.push(...rawIn, '-c:a', 'pcm_f32le');
    } else {
      // 영상은 그대로 복사, 처리된 음성만 교체 → 립싱크 유지
      args.push('-i', src.path, ...rawIn, '-map', '0:v?', '-map', '1:a', '-c:v', 'copy', '-c:a', ext === '.mxf' ? 'pcm_s24le' : 'pcm_f32le', '-map_metadata', '0');
      pipeline.unshift('video:stream-copy');
    }
    if (removedOutput) {
      // 제거된 성분(원본 − 결과) 따로 듣기
      const remRaw = raw + '.removed';
      tempFiles.push(remRaw);
      interleaveF32Files(remFiles, remRaw, pcm.frames);
      remFiles.forEach((rf) => fs.rmSync(rf, { force: true }));
      const rr = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-f', 'f32le', '-ar', String(pcm.sampleRate), '-ac', String(pcm.channels), '-i', remRaw, '-c:a', 'pcm_f32le', path.resolve(removedOutput)]);
      if (rr.code !== 0) warnings.push({ code: 'REMOVED_RENDER_FAILED', message: '제거된 성분 파일을 만들지 못했습니다.' });
    }
  } else if (videoActive) {
    // 음성은 원본 스트림 복사(renderVideoChain)
  } else if (ext === '.wav') {
    if (!info.audio.length) throw new EngineError('NO_AUDIO', '원본에 음성 스트림이 없습니다.', 3);
    args.push(...trim, '-i', sourceAudioPath(src), '-map', '0:a:0', '-vn', '-c:a', pcmCodecFor(info.audio[0]));
    pipeline.push('bypass:pcm-copy');
  } else {
    if (!range.full) throw new EngineError('NOT_IMPLEMENTED', '부분 구간의 원본 복사는 프레임 정확도를 보장할 수 없어 M4(재인코딩 출력)에서 지원합니다.', 2);
    if (src.audio) args.push('-i', src.path, '-i', src.audio.path, '-map', '0:v', '-map', '1:a', '-c', 'copy', '-map_metadata', '0');
    else args.push('-i', src.path, '-map', '0', '-c', 'copy', '-map_metadata', '0');
    pipeline.push('bypass:stream-copy');
  }

  args.push(tmp);
  mark('audio_removed');
  const total = range.end - range.start;
  let videoResult = null;
  const r = videoActive
    ? (videoResult = await renderVideoChain({ src, info, project, clip, tmp, audio: processedAudio, signal, onProgress }).catch((e) => { cleanup(); throw e; }))
    : await run(ffmpeg, args, {
        signal,
        onStderr: (s) => {
          const m = s.match(/out_time_us=(\d+)/g);
          if (m && onProgress && total > 0) onProgress(Math.min(1, Number(m.at(-1).split('=')[1]) / 1e6 / total));
        },
      }).catch((e) => ({ code: -1, stderr: String(e), aborted: e.name === 'AbortError' }));
  mark('encode');
  if (videoResult) {
    pipeline.push(...videoResult.pipeline);
    warnings.push(...videoResult.warnings);
  }
  if (signal?.aborted || r.aborted) {
    cleanup();
    throw new EngineError('CANCELLED', '렌더를 취소했습니다. 부분 파일은 삭제했습니다.', 130);
  }
  if (r.code !== 0) {
    cleanup();
    throw new EngineError('RENDER_FAILED', `렌더 실패: ${r.stderr.trim().slice(-600)}`, 5);
  }
  // 결과 검증 후 원자적 이동
  let outInfo;
  try {
    outInfo = await inspect(tmp);
  } catch (e) {
    cleanup();
    throw new EngineError('RENDER_INVALID', `출력 검증 실패: ${e.message}`, 5);
  }
  if (Math.abs((outInfo.duration || 0) - total) > Math.max(0.05, 2 / (info.video[0]?.fps || 25))) warnings.push({ code: 'DURATION_MISMATCH', message: `출력 길이(${outInfo.duration}s)가 기대값(${total.toFixed(3)}s)과 다릅니다.` });
  // 프레임 처리 렌더: 출력 프레임 수 = 디코드한 프레임 수 (T-07). 다르면 완성본으로 내보내지 않는다
  let frameCheck = null;
  if (videoResult) {
    const outFrames = await countVideoPackets(tmp);
    frameCheck = { decoded: videoResult.frames, output: outFrames, source_packets: await countVideoPackets(src.path) };
    // 필드 단위로 부호화된 원본은 패킷 수가 프레임 수와 다를 수 있어 경고만 한다
    if (frameCheck.source_packets !== outFrames) warnings.push({ code: 'SOURCE_PACKET_COUNT', message: `원본 영상 패킷 수(${frameCheck.source_packets})와 출력 프레임 수(${outFrames})가 다릅니다. 필드 부호화 원본이 아니면 확인이 필요합니다.` });
    frameCheck.interlace_source = await frameInterlace(src.path);
    frameCheck.interlace_output = await frameInterlace(tmp);
    if (JSON.stringify(frameCheck.interlace_source) !== JSON.stringify(frameCheck.interlace_output)) {
      cleanup();
      throw new EngineError('FIELD_ORDER_MISMATCH', `출력의 인터레이스/필드 순서가 원본과 다릅니다: ${JSON.stringify(frameCheck.interlace_output)} ≠ ${JSON.stringify(frameCheck.interlace_source)}`, 5, frameCheck);
    }
    if (outFrames !== videoResult.frames) {
      cleanup();
      throw new EngineError('FRAME_COUNT_MISMATCH', `출력 프레임 수(${outFrames})가 원본(${frameCheck.source_packets})·처리(${videoResult.frames})와 다릅니다.`, 5, frameCheck);
    }
    if (videoResult.sourcePts) {
      try {
        const outPts = await videoTimestamps(tmp, { signal });
        const pts = videoResult.sourcePts;
        let maxError = 0;
        for (let i = 0; i < pts.length; i++) maxError = Math.max(maxError, Math.abs(outPts[i] - pts[i]));
        if (outPts.length !== pts.length || !Number.isFinite(maxError) || maxError > 0.000501)
          throw new EngineError('TIMESTAMP_MISMATCH', '출력 프레임의 원본 표시 시각·순서 검증에 실패했습니다.', 5);
        // 스트림 복사 음성은 패킷 내용·순서와 PTS를 모두 확인한다(음성 추가/누락·싱크 변경 금지).
        const packets = async (file) => {
          const q = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'a', '-show_packets', '-show_data_hash', 'sha256', '-show_entries', 'packet=stream_index,pts_time,data_hash', '-of', 'json', file], { signal });
          if (q.code !== 0) throw new EngineError('TIMESTAMP_MISMATCH', '음성 패킷 검증에 실패했습니다.', 5);
          return JSON.parse(q.stdout).packets || [];
        };
        // 음성이 다른 파일인 원본(P2: 영상 MXF + 작업용 음성 WAV)은 그 음성 파일과 비교한다 — 영상 MXF에는 음성 패킷이 없다
        const [a, b] = await Promise.all([packets(sourceAudioPath(src)), packets(tmp)]);
        if (a.length !== b.length || a.some((p, i) => p.data_hash !== b[i].data_hash || !Number.isFinite(Number(p.pts_time)) || !Number.isFinite(Number(b[i].pts_time)) || Math.abs(Number(p.pts_time) - Number(b[i].pts_time)) > 0.000501))
          throw new EngineError('TIMESTAMP_MISMATCH', '원본 음성 패킷·표시 시각이 달라 출력하지 않았습니다.', 5);
        frameCheck.timestamps = { source: 'decoded-frame-PTS', frames: pts.length, max_error_seconds: maxError, tolerance_seconds: 0.000501, audio_packets_verified: a.length };
      } catch (e) {
        cleanup();
        throw e;
      }
    }
  }
  mark('verify_output');
  const v = await deepCheck.catch((e) => { cleanup(); if (removedOutput) fs.rmSync(path.resolve(removedOutput), { force: true }); throw e; });
  // 확인되지 않은 원본으로 만든 제거 성분 파일도 남기지 않는다
  const dropAll = () => { cleanup(); if (removedOutput) fs.rmSync(path.resolve(removedOutput), { force: true }); };
  if (!v.ok) { dropAll(); throw new EngineError('MEDIA_MISMATCH', v.issues.map((i) => i.message).join('\n'), 4, v.issues); }
  mark('wait_source_hash');
  if (overwrite && fs.existsSync(out)) fs.rmSync(out);
  fs.renameSync(tmp, out);
  tempFiles.slice(1).forEach((f) => fs.rmSync(f, { force: true }));

  // 원본 무결성 사후 확인 (T-11) — 원본과 출력 해시를 같이 읽는다(서로 다른 파일, 보통 다른 디스크)
  const after = {};
  const [outSha] = await Promise.all([
    sha256File(out),
    ...project.sources.map(async (s) => { after[s.id] = await sha256File(s.path); }),
  ]);
  // 음성이 다른 파일인 원본: 그 파일도 그대로인지
  for (const s of project.sources) if (s.audio && (await sha256File(s.audio.path)) !== s.audio.sha256) after[s.id] = `${after[s.id]} (음성 파일 바뀜)`;
  mark('hash_after');
  const report = {
    tool: 'News Restoration Studio engine',
    engine_version: ENGINE_VERSION,
    ffmpeg_version: await ffmpegVersion(),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    project_name: project.project_name,
    no_generation: true,
    sources: project.sources.map((s) => ({ id: s.id, path: s.path, sha256_before: before[s.id], sha256_after: after[s.id], unchanged: before[s.id] === after[s.id] })),
    range_seconds: { start: range.start, end: range.end },
    filters: clip.filters.map((f) => ({ id: f.id, enabled: f.enabled, params: f.params })),
    pipeline,
    audio_algorithm: audioActive ? audioFilter.params.algorithm || AUDIO_ALGORITHM : null,
    audio_stats: audioStats,
    ...(sepRuns.length && { separation: { status: 'research', note: '학습형 음성 분리(DeepFilterNet3) — 연구용, 제품 기본 경로 아님(D-073)', runs: sepRuns } }),
    loudness,
    video_stats: videoResult?.stats ?? null,
    masks: videoResult ? project.masks : undefined,
    frame_check: frameCheck,
    output: { path: out, sha256: outSha, container: outInfo.container, duration: outInfo.duration, video: outInfo.video, audio: outInfo.audio },
    warnings,
    timings_ms: timings,
  };
  if (!report.sources.every((s) => s.unchanged)) throw new EngineError('SOURCE_MODIFIED', '렌더 중 원본이 변경되었습니다!', 4, report);
  if (reportPath) {
    const rp = path.resolve(reportPath);
    fs.writeFileSync(`${rp}.tmp`, JSON.stringify(report, null, 2) + '\n');
    fs.renameSync(`${rp}.tmp`, rp);
  }
  return report;
}

// 같은 렌더를 작업자 스레드에서(서버용). 결과·오류는 renderProject와 같다.
export async function renderProjectIsolated(project, output, { signal, onProgress, ...opts } = {}) {
  const inspectSeed = await inspectCacheEntries(project.sources.flatMap((s) => [s.path, s.audio?.path]));
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./render_worker.mjs', import.meta.url), { workerData: { project, output, opts, inspectSeed }, execArgv: [] });
    const abort = () => w.postMessage('abort');
    signal?.addEventListener('abort', abort, { once: true });
    let settled = false;
    const done = () => {
      settled = true;
      signal?.removeEventListener('abort', abort);
    };
    w.on('message', (m) => {
      if ('progress' in m) return onProgress?.(m.progress);
      done();
      m.ok ? resolve(m.report) : reject(new EngineError(m.error.code || 'RENDER_FAILED', m.error.message, m.error.exitCode ?? 5));
      // 결과는 이미 받았다. 작업자에 무엇이 남았든(타이머·자식 프로세스 핸들) 스레드를 끝내 서버·시험 프로세스가 멈추지 않게 한다(D-051).
      w.terminate();
    });
    w.once('error', (e) => { if (settled) return; done(); reject(e); });
    // 결과 메시지 없이 끝난 작업자(강제 종료 등)도 작업을 실패로 끝낸다
    w.once('exit', (code) => { if (settled) return; done(); reject(new EngineError('RENDER_FAILED', `렌더 작업자가 결과 없이 끝났습니다(코드 ${code}).`, 5)); });
  });
}
