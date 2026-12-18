// 비파괴 렌더 (DEVELOPMENT_SPEC §5.5, F-07 일부)
// 원본 해시 검증 → 출력≠입력 확인 → 임시 파일 → ffprobe 검증 → 원자적 이동 → 감사 보고서.
// 미구현 효과가 켜져 있으면 결과를 흉내 내지 않고 실패한다(fail closed).
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AUDIO_ALGORITHM, audioProcessor, channelParams, isAudioActive, needsFullContext, separationChannels } from './audio.mjs';
import { substituteChannel, substituteDonors } from './substitute.mjs';
import { DFN_ENGINE, DFN_SHA256, DFN_VERSION, dfnSeparate } from './separation.mjs';
import { loudnessMeter } from './loudness.mjs';
import { decodePcmToChannelFiles, interleaveF32Files, readMonoF32, writeMonoF32 } from './pcm.mjs';
import { prepareMatch } from './audio_match.mjs';
import { sha256File } from './hash.mjs';
import { AUDIO_ISSUE_LABEL, audioTimeline, inspect, inspectCacheEntries, inspectSource, sourceAudioPath, videoTimestamps } from './media_io.mjs';
import { validateProject } from './project_store.mjs';
import { EngineError, requireTool, run } from './tools.mjs';
import { ENGINE_VERSION, ffmpegVersion } from './version.mjs';
import { comboSummary, frameInterlace, isVideoChainActive, renderVideoChain, videoChainSetup, videoTimeline } from './video_render.mjs';

import { planOutputs, publishOutputs, stageName } from './output_guard.mjs';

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
    // 원본 프레임 수를 기록한 프로젝트(D-080)는 그 수로 전체 구간을 판단(음성이 영상보다 길어도 전체). 예전 프로젝트는 예전 규칙
    const full = clip.in_frame === 0 && (m.video_frames ? clip.out_frame_exclusive === m.video_frames : Math.abs(clip.out_frame_exclusive / fps - (m.duration || 0)) < 1 / fps);
    return { start: clip.in_frame / fps, end: m.video_frames && full ? Math.max(clip.out_frame_exclusive / fps, m.duration || 0) : clip.out_frame_exclusive / fps, full };
  }
  const sr = m.sample_rate || 48000;
  return { start: clip.in_sample / sr, end: clip.out_sample_exclusive / sr, full: clip.in_sample === 0 && Math.abs(clip.out_sample_exclusive / sr - (m.duration || 0)) < 0.001 };
}

// 출력에 영향을 주는 의존성(D-090) — 보고서 dependencies에 적고, 재사용은 이 값이 지금 프로젝트와 완전히 같을 때만 한다.
// 주 영상·별도 음성(P2 작업 음성)·원본 출처(origin)의 경로·SHA-256·크기, 클립 구간, 효과(마스크 참조 포함)·마스크, 엔진·ffmpeg·분리 엔진 판,
// 톤 맞추기 기준 파일의 SHA-256(내용), 출력 경로. 원본 SHA-256은 프로젝트에 기록된 값 — 지금 파일과 같은지는 validateProject(deep)로 따로 확인한다
const DEPS_VERSION = 1;
const matchRefPaths = (params = {}) => [...new Set([params.match, ...(params.channel_params || []).map((c) => c?.match)].filter((m) => m?.ref_path && m.amount > 0).map((m) => path.resolve(m.ref_path)))];
export async function renderDependencies(project, output) {
  const clip = project.clips[0];
  const af = clip.filters.find((f) => f.id === 'audio_restore');
  const audioActive = isAudioActive(af), videoActive = isVideoChainActive(clip);
  const range = clipRange(clip, project.sources.find((s) => s.id === clip.source_id));
  return {
    version: DEPS_VERSION,
    engine_version: ENGINE_VERSION,
    ffmpeg_version: await ffmpegVersion(),
    output: path.resolve(output),
    sources: project.sources.map((s) => ({ id: s.id, path: path.resolve(s.path), sha256: s.sha256 ?? null, size: s.size ?? null,
      audio: s.audio ? { path: path.resolve(s.audio.path), sha256: s.audio.sha256 ?? null, size: s.audio.size ?? null } : null, origin: s.origin ?? null })),
    clip: { source_id: clip.source_id, in_frame: clip.in_frame ?? null, out_frame_exclusive: clip.out_frame_exclusive ?? null, in_sample: clip.in_sample ?? null, out_sample_exclusive: clip.out_sample_exclusive ?? null },
    range_seconds: { start: range.start, end: range.end },
    filters: clip.filters.map((f) => ({ id: f.id, enabled: f.enabled, params: f.params, mask_id: f.mask_id ?? null })),
    masks: videoActive ? project.masks : null,
    audio: audioActive ? { algorithm: af.params.algorithm || AUDIO_ALGORITHM, separation: { engine: DFN_ENGINE, version: DFN_VERSION, sha256: DFN_SHA256 },
      match_refs: await Promise.all(matchRefPaths(af.params).map(async (f) => ({ path: f, sha256: fs.existsSync(f) ? await sha256File(f) : null }))) } : null,
  };
}

const IMPLEMENTED = new Set(['audio_restore', 'masked_exposure', 'white_balance', 'video_denoise', 'stabilize']);

// 프레임 수 확인용: 출력 영상 패킷 수
async function countVideoPackets(file) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]);
  return Number(r.stdout.trim()) || 0;
}

// 영상 효과 렌더에 넣은 처리 음성 확인(D-079): 시작 시각·샘플 수·채널 수. 샘플 수는 디코드한 바이트를 세어(메모리에 담지 않음) 확인한다
export async function verifyProcessedAudio(file, audio, { signal } = {}) {
  const q = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=start_time,channels,sample_rate', '-of', 'json', file], { signal });
  const st = JSON.parse(q.stdout || '{}').streams?.[0];
  if (!st) throw new EngineError('AUDIO_SYNC_MISMATCH', '출력에 처리된 음성 스트림이 없습니다.', 5);
  // 출력도 디코드한 음성 프레임 시각으로(D-080): 시작·끝 시각이 원본 음성 시간축(audio.timeline)과 같고, 중간에 공백·겹침이 없고, 샘플 수가 같아야 한다.
  // 시작 시각과 총 샘플 수만 같아도 중간 공백이 사라진 출력이 통과했다(재현: 1초 뒤 200ms 공백 → 출력 끝 3.2초 → 3.0초)
  const out = await audioTimeline(file, { signal });
  const src = audio.timeline || { start: audio.start || 0, end: (audio.start || 0) + audio.frames / audio.sampleRate };
  const err = Math.abs(out.start - src.start), endErr = Math.abs(out.end - src.end), tol = Math.max(0.000501, out.tolerance_seconds);
  const res = { source_start_seconds: src.start, output_start_seconds: out.start, start_error_seconds: Math.round(err * 1e6) / 1e6, source_end_seconds: src.end, output_end_seconds: out.end, end_error_seconds: Math.round(endErr * 1e6) / 1e6, tolerance_seconds: tol,
    output_timeline_issues: out.issue_count, samples_source: audio.frames, samples_output: out.samples, channels_source: audio.channels, channels_output: Number(st.channels), sample_rate_output: Number(st.sample_rate) };
  if (err > tol || endErr > tol || out.issue_count || out.samples !== audio.frames || Number(st.channels) !== audio.channels || Number(st.sample_rate) !== audio.sampleRate)
    throw new EngineError('AUDIO_SYNC_MISMATCH', `처리된 음성의 시작·끝 시각·연속성·샘플 수·채널이 원본과 달라 출력하지 않았습니다: ${JSON.stringify(res)}`, 5, res);
  return res;
}

// 취소 정규화(D-099): 임시 파일을 만들기 전 단계(VFR 프레임 시각·음성 시간축 ffprobe 등)에서 끊기면 child_process의 AbortError(ABORT_ERR)가
// 그대로 올라왔다. 어느 단계에서 끊겨도 부르는 쪽(CLI 130·작업 상태 'cancelled')은 CANCELLED 하나만 본다. 임시 파일 정리는 각 단계가 이미 한다
export async function renderProject(project, output, opts = {}) {
  const temporary = [];
  try {
    return await renderProjectRun(project, output, opts, temporary);
  } catch (e) {
    if (e?.code !== 'CANCELLED' && (opts.signal?.aborted || e?.name === 'AbortError')) {
      const c = new EngineError('CANCELLED', '렌더를 취소했습니다. 부분 파일은 삭제했습니다.', 130);
      c.cause = e;
      throw c;
    }
    throw e;
  } finally {
    for (const f of temporary) { try { fs.rmSync(f, { force: true }); } catch {} }
  }
}

// onStage(이름): 지금 단계(화면의 작업 목록 표시, D-088) — inspect · audio · encode · verify · wait_source_hash · finalize · hash_after
async function renderProjectRun(project, output, { outputPlan, protectedFiles = [], reportPath, overwrite = false, signal, onProgress, onStage, removedOutput, contextClip = null } = {}, temporary) {
  const startedAt = new Date().toISOString();
  // 단계별 걸린 시간(보고서 timings_ms) — 렌더 시작 전 준비가 어디서 걸리는지 재기 위해(D-055)
  const timings = {};
  let lap = performance.now();
  const mark = (name) => { const now = performance.now(); timings[name] = Math.round((timings[name] || 0) + now - lap); lap = now; };
  const out = path.resolve(output);
  const inputs = [...protectedFiles, ...reuseGuardFiles(project), ...project.sources.flatMap((s) => (s.origin || []).map((o) => o.path))];
  const plan = planOutputs([out, removedOutput, reportPath], inputs, overwrite);
  if (outputPlan && JSON.stringify(outputPlan) !== JSON.stringify(plan))
    throw new EngineError('OUTPUT_CHANGED', '렌더 준비 중 출력 대상이 바뀌었습니다. 기존 파일을 유지합니다.', 2);
  if (project.clips.length !== 1) throw new EngineError('NOT_IMPLEMENTED', '여러 클립 렌더(컷편집)는 M4에서 지원합니다. 현재는 클립 1개만 렌더합니다.', 2);

  // 원본 확인: 없어짐·크기는 바로, SHA-256 비교(원본 전체 읽기)는 처리와 같이 돌리고 결과를 내보내기(원자적 이동) 전에 기다린다(D-055).
  // 일치하지 않으면 임시 파일을 지우고 실패 — 확인되지 않은 원본으로 만든 결과를 완성본으로 두지 않는다(예전과 같은 fail closed, 시작만 빨라짐)
  const quick = await validateProject(project, { deep: false });
  if (!quick.ok) throw new EngineError('MEDIA_MISMATCH', quick.issues.map((i) => i.message).join('\n'), 4, quick.issues);
  const hashStart = performance.now();
  const deepCheck = validateProject(project, { deep: true }).then((v) => { timings.source_hash_before = Math.round(performance.now() - hashStart); return v; });
  deepCheck.catch(() => {}); // 아래에서 기다린다 — 그 전에 다른 단계가 실패해도 처리되지 않은 거부가 되지 않게
  const before = Object.fromEntries(project.sources.map((s) => [s.id, s.sha256]));
  const deps = await renderDependencies(project, out); // 처리 전에(톤 맞추기 기준 파일은 이때의 내용으로 처리 — 끝난 뒤 다시 확인)
  mark('validate_quick');

  const clip = project.clips[0];
  const src = project.sources.find((s) => s.id === clip.source_id);
  const enabled = clip.filters.filter((f) => f.enabled);
  for (const f of enabled) if (!IMPLEMENTED.has(f.id)) throw new EngineError('NOT_IMPLEMENTED', `효과 '${f.id}'는 아직 구현되지 않았습니다. 끄고 다시 렌더하세요.`, 2);
  const audioFilter = clip.filters.find((f) => f.id === 'audio_restore');
  const audioActive = isAudioActive(audioFilter);
  const videoActive = isVideoChainActive(clip); // 노이즈·화이트밸런스·인물 노출 중 하나라도 처리

  onStage?.('inspect');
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
  // 음성 시간축 사전 검사(D-080): 처리할 음성에 공백·겹침·역행이 있으면 오래 처리하기 전에 거부한다. 음성을 이어 붙인 PCM으로 처리하면
  // 공백 뒤 소리가 앞당겨지고(영상과 어긋남) 무음으로 채우면 없던 시간이 생긴다 — 둘 다 하지 않는다. 음성 효과를 끄면 원본 음성 복사(시각 그대로)
  let audioStart = 0, audioTl = null;
  if (audioActive && info.audio.length) {
    audioTl = await audioTimeline(sourceAudioPath(src), { signal });
    if (audioTl.issue_count) {
      const i = audioTl.issues[0];
      throw new EngineError('AUDIO_TIMELINE_UNSUPPORTED', `원본 음성 시간축에 ${AUDIO_ISSUE_LABEL[i.kind]}${i.size_ms != null ? ` ${i.size_ms}ms` : ''}이(가) ${i.at.toFixed(3)}초에 있습니다${audioTl.issue_count > 1 ? `(모두 ${audioTl.issue_count}곳)` : ''}. 공백을 압축하거나 무음으로 채우면 그 뒤 소리가 영상과 어긋나거나 없던 시간이 생기므로 음성 처리를 하지 않습니다. 음성 효과를 끄면 원본 음성을 그대로 두고 영상 효과만 렌더할 수 있습니다.`, 3, { issues: audioTl.issues });
    }
  }
  // 영상 복사 + 처리 음성 경로는 음성을 0초에 둔다(시각 경로 없음) — 음성이 0초가 아닌 시각에 시작하면 미리 거부(D-080)
  if (audioActive && !videoActive && ext !== '.wav' && audioTl && Math.abs(audioTl.start) > 0.000501)
    throw new EngineError('TIMESTAMP_UNSUPPORTED', `원본 음성이 ${audioTl.start.toFixed(3)}초에 시작합니다. 영상 복사 + 처리 음성 출력은 이 시각을 보존하지 못합니다. 영상 효과를 하나 켜서(.mkv) 원래 시각 경로로 렌더하세요.`, 3);
  if (videoActive) {
    if (ext !== '.mkv') throw new EngineError('UNSUPPORTED_OUTPUT', '영상 보정 결과는 무손실 중간 파일(.mkv, FFV1)로만 렌더합니다. 출력 확장자를 .mkv로 지정하세요.', 3);
    await videoChainSetup(project, clip, info, { strict: true, anchors: false }); // 마스크·픽셀 형식·색 정보를 먼저 확인(오래 걸리는 음성 처리 전에 실패)
    audioStart = audioTl?.start ?? 0;
    const tl = await videoTimeline(src, info.video[0], clip, { audio: audioActive, audioStart, signal }); // 시간축 제한도 음성 처리 전에(D-079)
    // 부분 구간(D-107): 출력은 구간 첫 프레임 = 0초. 음성도 같은 구간을 잘라 0초에 둔다 — 음성 시간축에 공백 등이 있거나 0초에 시작하지 않으면 거부
    if (tl.partial && info.audio.length) {
      audioTl ??= await audioTimeline(sourceAudioPath(src), { signal });
      if (audioTl.issue_count || Math.abs(audioTl.start - audioTl.origin) > 0.000501)
        throw new EngineError('AUDIO_TIMELINE_UNSUPPORTED', '부분 구간 렌더는 원본 음성이 0초에 시작하고 공백·겹침이 없을 때만 음성을 같은 구간으로 자를 수 있습니다. 클립 전체 구간을 렌더하세요.', 3);
    }
  }
  mark('setup');
  const ffmpeg = requireTool('ffmpeg');
  const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:2'];
  const pipeline = [];
  const warnings = [...(src.warnings || [])];
  const trim = range.full ? [] : ['-ss', range.start.toFixed(6), '-to', range.end.toFixed(6)];

  const tmp = stageName(out);
  const removedTmp = removedOutput && stageName(removedOutput);
  if (removedTmp) temporary.push(removedTmp);
  temporary.push(tmp);
  const tempFiles = [tmp];
  const cleanup = () => tempFiles.forEach((f) => fs.rmSync(f, { force: true }));
  let audioStats = null;
  let loudness = null; // 음성 처리 시 원음·결과 라우드니스(BS.1770-4, 측정만)
  let processedAudio = null, copyAudioCheck = null, audioTime = null;
  const sepRuns = []; // 학습형 분리 실행 기록(엔진·버전·해시·지연·입력 이득·시간)
  if (audioActive) {
    if (!info.audio.length) throw new EngineError('NO_AUDIO', '원본에 음성 스트림이 없습니다.', 3);
    if (ext !== '.wav' && !range.full && !videoActive) throw new EngineError('NOT_IMPLEMENTED', '영상 효과 없이 부분 구간을 렌더하려면 음성만 .wav로 렌더하세요(영상 복사는 프레임 정확도를 보장할 수 없음). 영상 효과를 하나 켜면 .mkv로 구간 렌더합니다.', 2);
    if (ext !== '.wav' && !['.mov', '.mkv', '.mxf'].includes(ext)) throw new EngineError('UNSUPPORTED_OUTPUT', '음성 처리 결과를 영상과 결합하려면 출력 확장자를 .mov, .mkv, .mxf 중 하나로 지정하세요.', 3);
    onProgress?.(0.02);
    onStage?.('audio');
    // 긴 파일(D-049): 디코드 결과는 작업 파일로, 채널을 하나씩 읽고 처리하고 채널 파일로 쓴 뒤 인터리브한다.
    // 메모리는 채널 하나 분량. 처리·측정 순서와 바이트는 예전(전체 채널을 메모리에)과 같다
    const raw = tmp + '.audio.f32';
    const dec = `${raw}.in`;
    tempFiles.push(raw, dec);
    // 디코드는 채널별 파일로 한 번에(D-088) — 채널마다 인터리브 파일 전체를 다시 읽지 않는다(표본은 같다)
    const pcm = await decodePcmToChannelFiles(sourceAudioPath(src), dec, range.full ? { signal } : { start: range.start, end: range.end, signal }).catch((e) => { cleanup(); throw e; });
    tempFiles.push(...pcm.files);
    onProgress?.(0.2);
    mark('audio_decode');
    // 톤 맞추기(D-068) 기준은 렌더 전에 한 번(미리듣기와 같은 값)
    const matchRefs = await prepareMatch(audioFilter.params, sourceAudioPath(src), { channels: pcm.channels, signal }).catch((e) => { cleanup(); throw e; });
    // 처리 버퍼 첫 표본의 미디어 시각(D-081): 키프레임·잡음 샘플·구간 바이패스 위치 기준. 예전 0/range.start는 음성이 늦게 시작하면 그만큼 어긋났다
    const audioStartSec = pcm.startSec ?? audioTl.start - audioTl.origin;
    audioTime = { media_start_seconds: audioStartSec, media_origin_seconds: audioTl.origin, samples: pcm.frames, sample_rate: pcm.sampleRate };
    // 부분 구간 문맥(D-115): 잡음 샘플이 구간 밖이거나 앞 문맥에 따라 결과가 달라지는 처리(학습형 분리·음량 단계)면
    // 원래 클립(contextClip — 복구 화면의 작업 구간 렌더가 넘김)의 음성 전체를 그 클립 전체 렌더와 같게 디코드·처리하고 구간 표본만 잘라 쓴다
    // (미리듣기와 같은 원칙 — 전체 렌더의 그 구간과 같은 표본). contextClip이 없으면 클립 자체가 문맥(예전과 같음).
    // 잘라 낸 원본 표본이 구간만 디코드한 표본과 하나라도 다르면 거부(fail closed)
    let ctx = null;
    if (!range.full && contextClip) {
      const ap = audioFilter.params || {};
      const sr = pcm.sampleRate, endSec = audioStartSec + pcm.frames / sr;
      const nps = [ap.noise_profile, ...(ap.channel_params || []).map((c) => c?.noise_profile)].filter(Boolean);
      const outside = nps.some((np) => np.start_sec < audioStartSec - 1e-9 || np.end_sec > endSec + 1e-9);
      if (outside || needsFullContext(ap)) {
        const cr = clipRange({ ...clip, in_frame: contextClip.in_frame, out_frame_exclusive: contextClip.out_frame_exclusive }, src);
        const all = await decodePcmToChannelFiles(sourceAudioPath(src), `${dec}.ctx`, cr.full ? { signal } : { start: cr.start, end: cr.end, signal }).catch((e) => { cleanup(); throw e; });
        tempFiles.push(...all.files);
        const allStart = all.startSec ?? audioTl.start - audioTl.origin;
        const off = Math.round((audioStartSec - allStart) * sr);
        if (all.sampleRate !== sr || all.channels !== pcm.channels || off < 0 || off + pcm.frames > all.frames || Math.abs((audioStartSec - allStart) * sr - off) > 0.01) {
          cleanup();
          throw new EngineError('AUDIO_SYNC_MISMATCH', `구간 음성(${audioStartSec.toFixed(6)}초부터 ${pcm.frames}표본)을 원래 클립 음성 안에서 찾지 못했습니다.`, 5);
        }
        ctx = { ...all, startSec: allStart, off, reason: outside ? 'noise_profile' : 'full_context' };
      }
    }
    if (ctx) audioTime.context = { reason: ctx.reason, media_start_seconds: ctx.startSec, samples: ctx.frames, offset_samples: ctx.off };
    const proc = audioProcessor(pcm.sampleRate, audioFilter.params, { clipStartSec: ctx ? ctx.startSec : audioStartSec, matchRefs });
    const lin = loudnessMeter(pcm.channels, pcm.sampleRate), lout = loudnessMeter(pcm.channels, pcm.sampleRate);
    const chFiles = [], remFiles = [];
    const sepChannels = new Set(separationChannels(audioFilter.params, pcm.channels));
    // 결함 구간 대체(D-123): 받는 채널 → 주는 채널. 주는 채널 파일은 끝까지 남겨 둔다(채널을 하나씩 읽고 바로 지우므로)
    const donors = substituteDonors(audioFilter.params, pcm.channels);
    for (const [c, d] of donors) if (!(d >= 0 && d < pcm.channels) || d === c) { cleanup(); throw new EngineError('BAD_PARAM', `CH${c + 1} 대체에 쓸 채널 CH${d + 1}이 없습니다.`, 2); }
    const keepFiles = new Set(donors.values());
    try {
      for (let c = 0; c < pcm.channels; c++) {
        if (signal?.aborted) throw new EngineError('CANCELLED', '렌더를 취소했습니다. 부분 파일은 삭제했습니다.', 130);
        const x = readMonoF32(pcm.files[c], pcm.frames);
        if (!keepFiles.has(c)) fs.rmSync(pcm.files[c], { force: true });
        // 부분 구간 문맥(D-115): 처리 입력 = 원본 음성 전체, 결과는 구간 표본만
        let xin = x;
        if (ctx) {
          xin = readMonoF32(ctx.files[c], ctx.frames);
          if (!keepFiles.has(c)) fs.rmSync(ctx.files[c], { force: true });
          const part = xin.subarray(ctx.off, ctx.off + pcm.frames);
          if (!Buffer.from(part.buffer, part.byteOffset, part.byteLength).equals(Buffer.from(x.buffer, x.byteOffset, x.byteLength))) throw new EngineError('AUDIO_SYNC_MISMATCH', `구간 음성 표본이 원본 음성 전체의 같은 자리와 다릅니다(CH${c + 1}).`, 5);
        }
        // 결함 구간 대체: 미리듣기(substituteChannels)와 같은 입력·같은 함수
        let subStats = null;
        if (donors.has(c)) {
          const d = donors.get(c);
          const dx = ctx ? readMonoF32(ctx.files[d], ctx.frames) : readMonoF32(pcm.files[d], pcm.frames);
          const s = substituteChannel(xin, dx, pcm.sampleRate, channelParams(audioFilter.params, c).substitute, ctx ? ctx.startSec : audioStartSec);
          xin = s.y; subStats = s.stats;
        }
        // 학습형 분리(D-073): 이 채널의 클립 전체를 엔진에 — 미리듣기와 같은 입력(캐시)
        const sep = sepChannels.has(c) ? await dfnSeparate(xin, pcm.sampleRate, { signal }) : undefined;
        if (signal?.aborted) throw new EngineError('CANCELLED', '렌더를 취소했습니다. 부분 파일은 삭제했습니다.', 130);
        const oin = proc.channel(c, xin, sep, subStats);
        const o = ctx ? oin.subarray(ctx.off, ctx.off + pcm.frames) : oin;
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
      for (const d of keepFiles) { fs.rmSync(pcm.files[d], { force: true }); if (ctx) fs.rmSync(ctx.files[d], { force: true }); } // 남겨 둔 주는 채널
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
      // 부분 구간: 출력 0초 = 구간 시작이므로 음성도 0초에(검증 시간축도 0초~샘플 수)
      processedAudio = { raw, sampleRate: pcm.sampleRate, channels: pcm.channels, frames: pcm.frames, start: range.full ? audioStart : 0, timeline: range.full ? audioTl : null };
    } else if (ext === '.wav') {
      // 처리 결과는 32비트 부동소수점 WAV(클리핑을 숨기지 않음)
      args.push(...rawIn, '-c:a', 'pcm_f32le');
      // WAV에는 시작 시각이 없다: 첫 표본이 구간 시작과 다르면(음성이 늦게 시작) 알린다 — 보고서 audio_time에 실제 시각
      if (Math.abs(audioStartSec - range.start) > 0.0005) warnings.push({ code: 'AUDIO_START_OFFSET', message: `이 WAV의 첫 표본은 원본 ${audioStartSec.toFixed(6)}초입니다(구간 시작 ${range.start.toFixed(6)}초). WAV는 시작 시각을 담지 못하므로 영상과 맞출 때 이 차이만큼 띄워야 합니다.` });
    } else {
      // 영상은 그대로 복사, 처리된 음성만 교체 → 립싱크 유지
      args.push('-i', src.path, ...rawIn, '-map', '0:v?', '-map', '1:a', '-c:v', 'copy', '-c:a', ext === '.mxf' ? 'pcm_s24le' : 'pcm_f32le', '-map_metadata', '0');
      pipeline.unshift('video:stream-copy');
      copyAudioCheck = { sampleRate: pcm.sampleRate, channels: pcm.channels, frames: pcm.frames, start: audioStart, timeline: audioTl }; // 출력 뒤 음성 시각 확인(D-080)
    }
    if (removedOutput) {
      // 제거된 성분(원본 − 결과) 따로 듣기
      const remRaw = raw + '.removed';
      tempFiles.push(remRaw);
      interleaveF32Files(remFiles, remRaw, pcm.frames);
      remFiles.forEach((rf) => fs.rmSync(rf, { force: true }));
      const rr = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-f', 'f32le', '-ar', String(pcm.sampleRate), '-ac', String(pcm.channels), '-i', remRaw, '-c:a', 'pcm_f32le', removedTmp], { signal });
      if (rr.code !== 0) throw new EngineError('REMOVED_RENDER_FAILED', '제거된 성분 파일을 만들지 못했습니다.', 5);
    }
  } else if (videoActive && !range.full && info.audio.length) {
    // 부분 구간 + 음성 효과 없음(D-107): 패킷 복사로는 표본 단위로 자를 수 없다 — 같은 구간을 디코드해 원본 표본 형식 그대로 PCM으로(값을 바꾸지 않음)
    const raw = tmp + '.audio.f32';
    const dec = `${raw}.in`;
    tempFiles.push(raw);
    const pcm = await decodePcmToChannelFiles(sourceAudioPath(src), dec, { start: range.start, end: range.end, signal }).catch((e) => { cleanup(); throw e; });
    tempFiles.push(...pcm.files);
    try { interleaveF32Files(pcm.files, raw, pcm.frames); } catch (e) { cleanup(); throw e; }
    pcm.files.forEach((f) => fs.rmSync(f, { force: true }));
    if (Math.abs(pcm.startSec - range.start) > 0.5 / pcm.sampleRate + 1e-9) { cleanup(); throw new EngineError('AUDIO_SYNC_MISMATCH', `잘라 낸 음성 첫 표본(${pcm.startSec.toFixed(6)}초)이 구간 시작(${range.start.toFixed(6)}초)과 맞지 않습니다.`, 5); }
    const codec = pcmCodecFor(info.audio[0]);
    processedAudio = { raw, sampleRate: pcm.sampleRate, channels: pcm.channels, frames: pcm.frames, start: 0, timeline: null, codec, label: `audio:source-pcm range-trim (처리 없음, ${codec})` };
    audioTime = { media_start_seconds: pcm.startSec, media_origin_seconds: audioTl.origin, samples: pcm.frames, sample_rate: pcm.sampleRate };
    mark('audio_decode');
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
  onStage?.('encode');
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
  onStage?.('verify');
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
    // 부분 구간(D-107): 출력 = 클립 구간 프레임 수 그대로여야 한다
    if (!range.full) {
      frameCheck.range_frames = { in: clip.in_frame, out_exclusive: clip.out_frame_exclusive };
      if (outFrames !== clip.out_frame_exclusive - clip.in_frame) {
        cleanup();
        throw new EngineError('FRAME_COUNT_MISMATCH', `출력 프레임 수(${outFrames})가 클립 구간(${clip.out_frame_exclusive - clip.in_frame})과 다릅니다.`, 5, frameCheck);
      }
    }
    // 필드 단위로 부호화된 원본은 패킷 수가 프레임 수와 다를 수 있어 경고만 한다
    else if (frameCheck.source_packets !== outFrames) warnings.push({ code: 'SOURCE_PACKET_COUNT', message: `원본 영상 패킷 수(${frameCheck.source_packets})와 출력 프레임 수(${outFrames})가 다릅니다. 필드 부호화 원본이 아니면 확인이 필요합니다.` });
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
        frameCheck.timestamps = { source: 'decoded-frame-PTS', frames: pts.length, max_error_seconds: maxError, tolerance_seconds: 0.000501 };
      } catch (e) {
        cleanup();
        throw e;
      }
    }
    if (videoResult.sourcePts && !processedAudio) {
      try {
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
        frameCheck.timestamps.audio_packets_verified = a.length;
      } catch (e) {
        cleanup();
        throw e;
      }
    }
    if (processedAudio) {
      // 처리된 음성(D-079): 표시 시각 = 원본 음성 첫 샘플 시각, 샘플 수·채널 수 = 원본 디코드(자르기·늘이기·채움 없음)
      try {
        frameCheck.audio = await verifyProcessedAudio(tmp, processedAudio, { signal });
      } catch (e) {
        cleanup();
        throw e;
      }
    }
  }
  if (copyAudioCheck) {
    // 영상 스트림 복사 + 처리 음성(D-080): 원본 음성 시간축(시작·끝·연속)과 같은지 확인하고 다르면 내보내지 않는다
    try { frameCheck = { audio: await verifyProcessedAudio(tmp, copyAudioCheck, { signal }) }; } catch (e) { cleanup(); throw e; }
  }
  mark('verify_output');
  onStage?.('wait_source_hash');
  const v = await deepCheck.catch((e) => { cleanup(); throw e; });
  // 확인되지 않은 원본으로 만든 제거 성분 파일도 남기지 않는다
  const dropAll = () => { cleanup(); };
  if (!v.ok) { dropAll(); throw new EngineError('MEDIA_MISMATCH', v.issues.map((i) => i.message).join('\n'), 4, v.issues); }
  // 톤 맞추기 기준 파일이 처리하는 동안 바뀌었으면 보고서의 의존성이 출력과 맞지 않는다 — 내보내지 않는다
  if (deps.audio?.match_refs.length && JSON.stringify((await renderDependencies(project, out)).audio.match_refs) !== JSON.stringify(deps.audio.match_refs)) {
    dropAll();
    throw new EngineError('MEDIA_MISMATCH', '렌더하는 동안 톤 맞추기 기준 음성 파일이 바뀌었습니다. 다시 렌더하세요.', 4);
  }
  mark('wait_source_hash');
  onStage?.('finalize');
  tempFiles.slice(1).forEach((f) => fs.rmSync(f, { force: true }));

  onStage?.('hash_after');
  // 원본 무결성 사후 확인 (T-11) — 원본과 출력 해시를 같이 읽는다(서로 다른 파일, 보통 다른 디스크)
  const after = {};
  const [outSha] = await Promise.all([
    sha256File(tmp),
    ...project.sources.map(async (s) => { after[s.id] = await sha256File(s.path); }),
  ]);
  // 음성이 다른 파일인 원본: 그 파일도 그대로인지
  for (const s of project.sources) if (s.audio && (await sha256File(s.audio.path)) !== s.audio.sha256) after[s.id] = `${after[s.id]} (음성 파일 바뀜)`;
  mark('hash_after');
  const report = {
    tool: 'DISTILL engine',
    engine_version: ENGINE_VERSION,
    ffmpeg_version: await ffmpegVersion(),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    project_name: project.project_name,
    no_generation: true,
    sources: project.sources.map((s) => ({ id: s.id, path: s.path, sha256_before: before[s.id], sha256_after: after[s.id], unchanged: before[s.id] === after[s.id] })),
    range_seconds: { start: range.start, end: range.end },
    range_frames: clip.in_frame != null ? { in: clip.in_frame, out_exclusive: clip.out_frame_exclusive, full: range.full } : undefined, // 부분 구간이면 출력 0초 = 원본 프레임 in(D-107)
    filters: clip.filters.map((f) => ({ id: f.id, enabled: f.enabled, params: f.params })),
    pipeline,
    audio_time: audioTime, // 처리 음성 첫 표본의 미디어 시각(D-081)
    audio_algorithm: audioActive ? audioFilter.params.algorithm || AUDIO_ALGORITHM : null,
    audio_stats: audioStats,
    ...(sepRuns.length && { separation: { status: 'research', note: '학습형 음성 분리(DeepFilterNet3) — 연구용, 제품 기본 경로 아님(D-073)', runs: sepRuns } }),
    loudness,
    video_stats: videoResult?.stats ?? null,
    video_combo: videoResult ? comboSummary(videoResult.stats?.combo) : null, // 효과 조합 검사(D-079): 원본부터 잘린 곳·새로 잘린 곳(WB·노출 단계별)·얼굴 색 기운·밝기 배율
    masks: videoResult ? project.masks : undefined,
    frame_check: frameCheck,
    output: { path: out, sha256: outSha, container: outInfo.container, duration: outInfo.duration, video: outInfo.video, audio: outInfo.audio },
    warnings,
    dependencies: deps, // 재사용 판단용 의존성(D-090)
    // video_detail(D-088): encode 안의 메인 스레드 대기 — 디코더·처리 작업자·인코더 중 어디서 기다렸는지와 프레임 조립 복사량
    timings_ms: { ...timings, ...(videoResult?.timings && { video_detail: videoResult.timings }) },
  };
  if (!report.sources.every((s) => s.unchanged)) throw new EngineError('SOURCE_MODIFIED', '렌더 중 원본이 변경되었습니다!', 4, report);
  const entries = [];
  if (reportPath) {
    const rp = stageName(reportPath);
    temporary.push(rp);
    fs.writeFileSync(rp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    entries.push([rp, reportPath]);
  }
  if (removedTmp && audioActive) entries.push([removedTmp, removedOutput]);
  entries.push([tmp, out]);
  publishOutputs(plan, entries, inputs, signal);
  return report;
}

// 재사용 검사 구간의 입력 파일 안정성(D-093). 해시는 읽은 순간의 내용만 보증하므로, 검사 시작(의존성 해시 전)과 성공 직전에
// 주 영상·별도 음성·톤 맞추기 기준 파일의 상태 지문 = 장치·파일 번호(교체 검출)·크기·내용 변경 시각·메타데이터 변경 시각·생성 시각(나노초)을 비교한다.
// 크기만 같다고 같은 파일로 보지 않는다. 출처(origin) 카드 파일은 여기에 넣지 않는다(재사용·렌더 모두 다시 해시하지 않음 — D-090 범위).
// 내용 변경 시각이 검사 시작 RECENT_WRITE_MS 안(또는 미래)이면 지금 쓰이는 중일 수 있고, 시각 해상도(NTFS 틱 ~16ms, FAT 2초) 안의 쓰기는
// 시각이 같을 수 있어 지문을 믿지 않는다 → 나머지 확인(바뀐 원본은 MEDIA_MISMATCH)은 그대로 하고, 통과해도 재사용하지 않고 렌더(null).
const RECENT_WRITE_MS = 2500;
const reuseGuardFiles = (project) => {
  const af = project.clips[0].filters.find((f) => f.id === 'audio_restore');
  return [...new Set([...project.sources.flatMap((s) => [s.path, s.audio?.path]).filter(Boolean).map((f) => path.resolve(f)), ...(isAudioActive(af) ? matchRefPaths(af.params) : [])])];
};
async function fileStates(files) {
  return Promise.all(files.map(async (file) => {
    try {
      const s = await fs.promises.stat(file, { bigint: true });
      return { file, mtime_ms: Number(s.mtimeNs / 1000000n), key: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join(':') };
    } catch { return { file, key: null }; }
  }));
}

// 변경 없는 복구 결과 재사용(D-089): 출력 파일과 그 보고서가 있고, 보고서가 같은 원본(SHA-256, 사후 확인 '변경 없음')·같은 효과·마스크·구간·엔진·ffmpeg 판으로
// 만든 것이며, 지금 출력 파일의 SHA-256이 보고서 값과 같으면 그 보고서를 돌려준다(다시 렌더하지 않음). 하나라도 다르거나 읽지 못하면 null(예전처럼 렌더).
// 의존성(D-090)은 보고서 dependencies와 renderDependencies가 완전히 같아야 한다 — 없는(예전) 보고서는 재사용하지 않는다(같다고 가정하지 않음).
// 의존성이 같으면 렌더와 같은 원본 확인(validateProject deep: 주 영상·별도 음성의 크기·SHA-256을 지금 파일에서)을 한다. 실패하면 null이 아니라
// MEDIA_MISMATCH(렌더와 같은 거부) — 바뀐 원본에 맞춰 해시를 고치거나 예전 출력을 성공으로 돌려주지 않는다. 취소되면 CANCELLED(결과를 돌려주지 않음).
// 제거 성분 파일까지 바라는 렌더는 재사용하지 않는다(그 파일의 해시를 보고서에 두지 않음)
// 검사 순서(D-093): 파일 상태 지문 → 의존성(기준 파일 해시) → 출력 SHA-256 → 원본 SHA-256(deep) → 기준 파일 다시 해시 → 지문 다시 → 성공.
// 원본 해시를 출력 해시 뒤에 두어 원본을 읽은 뒤 성공까지의 간격을 줄이고, 그 전체 구간의 변경·삭제·교체는 지문 비교로 MEDIA_MISMATCH.
export async function reusableRender(project, output, reportPath, { removedOutput, signal } = {}) {
  const cancelled = () => { if (signal?.aborted) throw new EngineError('CANCELLED', '렌더를 취소했습니다.', 130); };
  const mismatch = (issues) => new EngineError('MEDIA_MISMATCH', issues.map((i) => i.message).join('\n'), 4, issues);
  const out = path.resolve(output);
  let r, deps, before, recent;
  try {
    if (removedOutput || project.clips.length !== 1) return null;
    const rp = path.resolve(reportPath);
    if (!fs.existsSync(out) || !fs.existsSync(rp)) return null;
    r = JSON.parse(fs.readFileSync(rp, 'utf8'));
    if (!r.dependencies || path.resolve(r.output?.path || '') !== out || !r.output.sha256) return null;
    if (!project.sources.every((s) => s.sha256) || !r.sources?.every((s) => s.unchanged)) return null;
    const startedAt = Date.now();
    before = await fileStates(reuseGuardFiles(project));
    recent = before.some((s) => s.key && s.mtime_ms > startedAt - RECENT_WRITE_MS); // 방금(또는 미래 시각에) 쓰인 파일 — 확인은 그대로 하되 성공 대신 렌더
    deps = JSON.stringify(await renderDependencies(project, out));
    if (JSON.stringify(r.dependencies) !== deps) return null;
  } catch { return null; }
  cancelled();
  let outSha = null;
  try { outSha = await sha256File(out); } catch {}
  cancelled();
  if (outSha !== r.output.sha256) return null; // 출력 파일이 그 뒤 바뀌었으면 다시 만든다(렌더가 원본을 다시 확인)
  // 해시하는 도중 없어진 파일(읽기 오류)도 원본 불일치로
  const v = await validateProject(project, { deep: true }).catch((e) => {
    if (e instanceof EngineError) throw e;
    return { ok: false, issues: [{ code: 'SOURCE_UNREADABLE', message: `재사용 확인 중 원본을 읽지 못했습니다: ${e.message}` }] };
  });
  cancelled();
  if (!v.ok) throw mismatch(v.issues);
  // 톤 맞추기 기준 파일은 의존성 해시 뒤 오래 기다렸다 — 내용을 다시 읽어 같아야 한다
  let depsAfter = null;
  try { depsAfter = JSON.stringify(await renderDependencies(project, out)); } catch {}
  cancelled();
  if (depsAfter !== deps) throw mismatch([{ code: 'SOURCE_CHANGED', message: '재사용 확인 중 톤 맞추기 기준 파일이 바뀌었거나 읽을 수 없습니다.' }]);
  const after = await fileStates(before.map((s) => s.file));
  const changed = before.filter((s, i) => !s.key || s.key !== after[i].key);
  if (changed.length) throw mismatch(changed.map((s) => ({ code: 'SOURCE_CHANGED_DURING_CHECK', path: s.file, message: `재사용 확인 중 파일이 바뀌었거나(내용·교체) 없어졌습니다: ${s.file}` })));
  cancelled();
  if (recent) return null; // 해시는 맞지만 지문이 시각 해상도 안의 쓰기를 못 볼 수 있다 — 재사용하지 않고 렌더(렌더가 원본을 다시 확인)
  return { ...r, reused: { at: new Date().toISOString(), note: '같은 원본·같은 설정으로 만든 결과가 이미 있어 다시 렌더하지 않았습니다(원본 SHA-256·출력 SHA-256 다시 확인, 확인하는 동안 원본 파일 상태 변화 없음).' } };
}

// 같은 렌더를 작업자 스레드에서(서버용). 결과·오류는 renderProject와 같다.
export async function renderProjectIsolated(project, output, { signal, onProgress, onStage, ...opts } = {}) {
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
      if ('stage' in m) return onStage?.(m.stage);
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
