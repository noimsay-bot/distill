// 음성 복구 미리듣기 (DEVELOPMENT_SPEC F-02 4번, §4) — 렌더와 같은 processAudio를 짧은 구간에 적용한다.
// 결과: 원음 / 처리 결과 / 제거된 성분(원음 − 결과) 3개 WAV + 화면용 파형. 레벨 보정(정규화)은 하지 않는다
// (A/B 비교 시 같은 레벨 조건 유지 — §4 작업 규칙).
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isAudioActive, needsFullContext, processAudio, removedComponent, waveformPeaks } from './audio.mjs';
import { measureLoudness } from './loudness.mjs';
import { decodePcm } from './pcm.mjs';
import { prepareMatch } from './audio_match.mjs';
import { sourceAudioPath } from './media_io.mjs';
import { clipRange } from './render.mjs';
import { prepareSeparation } from './separation.mjs';
import { EngineError } from './tools.mjs';

export const PREVIEW_MAX_SEC = 60;
const PREVIEW_SPAN_MAX = 120;
export const PREVIEW_CONTEXT_MAX_SEC = 600;

// 32비트 부동소수점 WAV (클리핑을 숨기지 않음). channels: Float32Array[]
export function writeWavF32(file, channels, sampleRate) {
  const ch = channels.length, n = channels[0].length;
  const data = Buffer.alloc(n * ch * 4);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) data.writeFloatLE(channels[c][i], (i * ch + c) * 4);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(3, 20); // WAVE_FORMAT_IEEE_FLOAT
  h.writeUInt16LE(ch, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * ch * 4, 28);
  h.writeUInt16LE(ch * 4, 32);
  h.writeUInt16LE(32, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Buffer.concat([h, data]));
  fs.renameSync(tmp, file);
}

// project의 첫 클립 audio_restore 설정으로 [start, start+duration) 구간을 처리한다.
// outDir에 orig.wav / processed.wav / removed.wav를 쓴다.
export async function previewAudio(project, { start = 0, duration = 10, outDir, signal } = {}) {
  const clip = project.clips[0];
  const src = clip && project.sources.find((s) => s.id === clip.source_id);
  if (!src) throw new EngineError('PROJECT_INVALID', '프로젝트에 원본이 없습니다.', 2);
  if (!src.metadata.has_audio) throw new EngineError('NO_AUDIO', '원본에 음성 스트림이 없습니다.', 3);
  const total = src.metadata.duration || 0;
  if (!(duration > 0) || duration > PREVIEW_MAX_SEC) throw new EngineError('BAD_PARAM', `미리듣기 길이는 0초 초과 ${PREVIEW_MAX_SEC}초 이하여야 합니다.`, 2);
  if (!(start >= 0) || start >= total) throw new EngineError('BAD_PARAM', '미리듣기 시작 위치가 원본 길이를 벗어났습니다.', 2);
  const end = Math.min(total, start + duration);
  const filter = clip.filters.find((f) => f.id === 'audio_restore');
  const params = filter.params || {};
  // 잡음 샘플(공통 + 채널별)이 구간 밖이면 모두 포함하는 범위를 처리한 뒤 구간만 잘라 낸다(렌더와 같은 잡음 프로파일)
  const nps = [params.noise_profile, ...(params.channel_params || []).map((c) => c?.noise_profile)].filter(Boolean);
  let ds = start, de = end;
  const warnings = [];
  // 학습형 분리·음량 단계(D-073): 모델 상태·말소리 레벨이 앞 문맥에 따라 달라 구간만 처리하면 렌더와 다르다 →
  // 렌더와 같은 클립 전체를 같은 방법으로 디코드·처리하고 구간만 잘라 낸다(같은 입력 → 같은 출력, 분리 엔진 결과는 캐시)
  const range = clipRange(clip, src);
  let full = null;
  if (isAudioActive(filter) && needsFullContext(params)) {
    if (range.end - range.start <= PREVIEW_CONTEXT_MAX_SEC && start >= range.start - 1e-9 && end <= range.end + 1e-9) {
      full = range;
    } else {
      ds = Math.max(range.start, start - 30);
      de = Math.min(range.end, end + 30);
      warnings.push({ code: 'PREVIEW_CONTEXT_PARTIAL', message: `클립이 ${PREVIEW_CONTEXT_MAX_SEC / 60}분보다 길어(또는 구간이 클립 밖이라) 미리듣기는 앞뒤 30초 문맥만 처리했습니다. 학습형 분리·음량 단계 결과가 렌더와 조금 다를 수 있습니다.` });
    }
  }
  if (!full && isAudioActive(filter)) {
    for (const np of nps) {
      if (np.start_sec >= start && np.end_sec <= end) continue;
      ds = Math.min(ds, np.start_sec);
      de = Math.max(de, np.end_sec);
      if (de - ds > PREVIEW_SPAN_MAX) throw new EngineError('BAD_PARAM', `잡음 샘플 구간(${np.start_sec}~${np.end_sec}초)이 미리듣기 구간에서 너무 멉니다(${PREVIEW_SPAN_MAX}초 이내). 잡음 샘플을 가까운 곳에서 다시 고르세요.`, 2);
    }
  }
  if (full) { ds = range.start; de = range.end; }
  // 클립 전체: 렌더(render.mjs)와 같은 디코드 인수(전체면 자르지 않음)
  const all = await decodePcm(sourceAudioPath(src), full ? (range.full ? { signal } : { start: range.start, end: range.end, signal }) : { start: ds, end: de, signal });
  const clipStartSec = full ? (range.full ? 0 : range.start) : ds;
  // 효과가 꺼져 있으면 처리하지 않는다(결과 = 원음, 샘플 동일)
  const done = isAudioActive(filter)
    ? processAudio(all.channels, all.sampleRate, params, {
        clipStartSec,
        matchRefs: await prepareMatch(params, sourceAudioPath(src), { channels: all.channels.length, signal }),
        separations: await prepareSeparation(params, all.channels, all.sampleRate, { signal }),
      })
    : { channels: all.channels, pipeline: ['bypass'], warnings: [], stats: null };
  const a0 = Math.round((start - (full && range.full ? 0 : ds)) * all.sampleRate), a1 = a0 + Math.round((end - start) * all.sampleRate);
  const cutTo = (chs) => chs.map((x) => x.subarray(a0, Math.min(x.length, a1)));
  const pcm = { channels: cutTo(all.channels), sampleRate: all.sampleRate };
  const res = { ...done, warnings: [...warnings, ...done.warnings], channels: cutTo(done.channels) };
  const removed = removedComponent(pcm.channels, res.channels);

  fs.mkdirSync(outDir, { recursive: true });
  const files = { orig: path.join(outDir, 'orig.wav'), processed: path.join(outDir, 'processed.wav'), removed: path.join(outDir, 'removed.wav') };
  writeWavF32(files.orig, pcm.channels, pcm.sampleRate);
  writeWavF32(files.processed, res.channels, pcm.sampleRate);
  writeWavF32(files.removed, removed, pcm.sampleRate);

  const BUCKETS = 1200;
  const loudness = { orig: measureLoudness(pcm.channels, pcm.sampleRate), processed: measureLoudness(res.channels, pcm.sampleRate) };
  const lo = loudness.orig.integrated_lufs, lp = loudness.processed.integrated_lufs;
  return {
    source_id: src.id,
    start,
    end,
    context: { start: ds, end: de, full_clip: !!full },
    // 비교 청취용 음량 맞춤(화면 재생 이득만 — 렌더 설정이 아님): 처리 결과를 원음과 같은 라우드니스로 들으려면 이만큼(dB)
    listen_match_db: Number.isFinite(lo) && Number.isFinite(lp) ? Math.round((lo - lp) * 10) / 10 : null,
    sample_rate: pcm.sampleRate,
    channels: pcm.channels.length,
    samples: pcm.channels[0].length,
    active: isAudioActive(filter),
    pipeline: res.pipeline,
    warnings: res.warnings,
    stats: res.stats,
    // 라우드니스(BS.1770-4): 원음과 결과를 같은 방식으로 측정만 한다(정규화 없음)
    loudness,
    // 화면 파형은 채널 1 기준
    // 화면 파형: 채널 1(이전 화면 호환) + 채널별
    peaks: { orig: waveformPeaks(pcm.channels[0], BUCKETS), processed: waveformPeaks(res.channels[0], BUCKETS), removed: waveformPeaks(removed[0], BUCKETS) },
    channel_peaks: pcm.channels.map((x, c) => ({ orig: waveformPeaks(x, BUCKETS), processed: waveformPeaks(res.channels[c], BUCKETS), removed: waveformPeaks(removed[c], BUCKETS) })),
    files,
  };
}

// 같은 일을 작업자 스레드에서(서버용). 결과·오류는 previewAudio와 같다. signal로 취소하면 스레드를 끝낸다.
export function previewAudioIsolated(project, { signal, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./preview_worker.mjs', import.meta.url), { workerData: { project, opts }, execArgv: [] });
    const abort = () => { w.terminate(); reject(new EngineError('CANCELLED', '미리듣기를 취소했습니다.', 130)); };
    signal?.addEventListener('abort', abort, { once: true });
    w.once('message', (m) => { signal?.removeEventListener('abort', abort); w.terminate(); m.ok ? resolve(m.result) : reject(new EngineError(m.error.code || 'PREVIEW_FAILED', m.error.message, m.error.exitCode ?? 5)); });
    w.once('error', (e) => { signal?.removeEventListener('abort', abort); reject(e); });
  });
}
