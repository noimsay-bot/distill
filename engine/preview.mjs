// 음성 복구 미리듣기 (DEVELOPMENT_SPEC F-02 4번, §4) — 렌더와 같은 processAudio를 짧은 구간에 적용한다.
// 결과: 원음 / 처리 결과 / 제거된 성분(원음 − 결과) 3개 WAV + 화면용 파형. 레벨 보정(정규화)은 하지 않는다
// (A/B 비교 시 같은 레벨 조건 유지 — §4 작업 규칙).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { isAudioActive, needsFullContext, processAudio, removedComponent, waveformPeaks } from './audio.mjs';
import { measureLoudnessPair } from './loudness.mjs';
import { decodePcm } from './pcm.mjs';
import { prepareMatch } from './audio_match.mjs';
import { AUDIO_ISSUE_LABEL, audioTimelineFast, sourceAudioPath } from './media_io.mjs';
import { clipRange } from './render.mjs';
import { prepareSeparation } from './separation.mjs';
import { substituteChannels } from './substitute.mjs';
import { EngineError } from './tools.mjs';

export const PREVIEW_MAX_SEC = 60;
const PREVIEW_SPAN_MAX = 120;
const NP_PAD_SEC = 0.1; // 구간 밖 잡음 샘플을 디코드할 때 앞뒤 여유
const SPLICE_CTX_SEC = 2; // 먼 잡음 샘플 조각을 붙일 때 본 구간 앞 문맥
export const PREVIEW_CONTEXT_MAX_SEC = 600;

// 32비트 부동소수점 WAV (클리핑을 숨기지 않음). channels: Float32Array[]
export function writeWavF32(file, channels, sampleRate) {
  const ch = channels.length, n = channels[0].length;
  const all = new Float32Array(n * ch); // 리틀 엔디언(이 앱이 도는 x64·arm64)
  for (let c = 0; c < ch; c++) { const x = channels[c]; for (let i = 0, p = c; i < n; i++, p += ch) all[p] = x[i]; }
  const data = Buffer.from(all.buffer);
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
// io(D-087, 선택 — 지속 미리듣기 작업자): { decode(file, opts) = 캐시한 decodePcm, process(key, compute) = 같은 입력·같은 설정의 처리 결과 재사용 }.
// spanMax(초): 잡음 샘플까지 이어서 처리할 최대 길이. 화면이 스스로 만드는 미리듣기는 짧게 잡아 어디로 옮겨도 준비 시간이 같게 한다(D-131)
// 없으면 예전처럼 매번 디코드·처리한다. 처리 계산(processAudio)과 자르는 위치는 어느 쪽이든 같다
// inline(D-133): WAV 파일을 쓰지 않고 표본을 결과의 pcm { orig, processed }에 담는다(채널별 Float32Array, 원음과 같은 채널은 processed가 null).
// 화면이 이어 듣는 창은 옮길 때마다 새로 만드는데, 새 파일을 쓰고 다시 여는 사이에 1~2초씩 기다리는 일이 있었다(백신 검사·브라우저 연결 수)
// measure(D-133): true = 라우드니스 전부, 'match' = 듣기 음량 맞춤 값(listen_match_db)만, false = 재지 않음(이어지는 창은 첫 창의 값을 쓴다)
export async function previewAudio(project, { start = 0, duration = 10, outDir, signal, io = null, spanMax = PREVIEW_SPAN_MAX, measure = true, inline = false } = {}) {
  const timing = {}; // 단계별 시간(ms) — 느릴 때 어디서 기다리는지
  let lap = performance.now();
  const mark = (k) => { const n = performance.now(); timing[k] = Math.round(n - lap); lap = n; };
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
  // 음성 시간축(D-080): 공백·겹침이 있으면 이 미리듣기는 이어 붙인 샘플이라 그 뒤가 화면 시각과 어긋나고, 렌더는 음성 처리를 거부한다
  if (isAudioActive(filter)) {
    const tl = await audioTimelineFast(sourceAudioPath(src), { signal }).catch(() => null);
    if (tl?.issue_count) warnings.push({ code: 'AUDIO_TIMELINE_UNSUPPORTED', message: `원본 음성 시간축에 ${AUDIO_ISSUE_LABEL[tl.issues[0].kind]}이(가) ${tl.issues[0].at.toFixed(3)}초에 있습니다(모두 ${tl.issue_count}곳). 미리듣기는 샘플을 이어 붙여 그 뒤가 영상 시각과 어긋나며, 렌더는 음성 처리를 하지 않습니다.` });
  }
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
  // 가까운 잡음 샘플은 이어서 디코드하고, 이어 읽으면 PREVIEW_SPAN_MAX를 넘는 먼 잡음 샘플은 그 조각만 따로 디코드해 앞에 붙인다(far).
  // 예전에는 먼 잡음 샘플이면 미리듣기를 거부해, 긴 클립의 뒤쪽에서는 복구음을 들을 수 없었다(원본 소리만 나옴)
  const far = [];
  if (!full && isAudioActive(filter)) {
    const dist = (np) => Math.max(start - np.start_sec, np.end_sec - end, 0);
    for (const np of [...nps].sort((a, b) => dist(a) - dist(b))) {
      if (np.start_sec >= start && np.end_sec <= end) continue;
      // 앞뒤로 조금 더 디코드한다: 디코드 끝을 잡음 샘플 끝에 딱 맞추면 AAC 디코드가 표본 1개 적게 나올 때(checkFrames 허용) 잡음 샘플 끝이 버퍼 밖이 되어 미리듣기가 거부됐다
      const s = Math.max(0, Math.min(ds, np.start_sec - NP_PAD_SEC)), e = Math.min(total, Math.max(de, np.end_sec + NP_PAD_SEC));
      if (e - s > spanMax) { far.push(np); continue; }
      ds = s; de = e;
    }
    // 본 구간 앞뒤에 문맥을 둔다: 뒤는 붙인 경계가 들을 구간에 닿지 않게, 앞은 적응 처리가 자리 잡게(없으면 첫 1초가 클립 전체 처리와 −9dB 차이)
    // 먼 잡음 샘플이 없어도 같다(D-131): 이어 듣기는 창마다 따로 처리해 이어 붙이므로 창 앞뒤가 클립 전체 처리와 같아야 이음새가 들리지 않는다
    ds = Math.max(0, Math.min(ds, start - SPLICE_CTX_SEC)); de = Math.min(total, Math.max(de, end + SPLICE_CTX_SEC));
  }
  if (full) { ds = range.start; de = range.end; }
  // 시간 기준(D-081, pcm.mjs): 버퍼 표본 i = 미디어 시각 all.startSec + i/sr. 예전에는 디코드 첫 표본을 요청 시작(전체면 0초)으로 보아
  // 음성이 0.3초에 시작하면 0.700초의 소리가 0.400초에 들렸다(렌더는 원래 시각). 음성 앞·뒤 구간은 비워 둔다(무음을 채우지 않음).
  const audioFile = sourceAudioPath(src);
  const audio = await audioTimelineFast(audioFile, { signal });
  const aStart = audio.start - audio.origin, aEnd = audio.end - audio.origin;
  const want = { start: Math.max(start, aStart), end: Math.min(end, aEnd) };
  if (!(want.end > want.start)) throw new EngineError('NO_AUDIO_IN_RANGE', `${start.toFixed(3)}~${end.toFixed(3)}초에는 원본 음성이 없습니다(음성은 ${aStart.toFixed(3)}~${aEnd.toFixed(3)}초).`, 2);
  if (want.start > start + 0.0005 || want.end < end - 0.0005) warnings.push({ code: 'AUDIO_PARTLY_ABSENT', message: `원본 음성은 ${aStart.toFixed(3)}~${aEnd.toFixed(3)}초에만 있습니다. 미리듣기는 ${want.start.toFixed(3)}~${want.end.toFixed(3)}초이고 그 밖은 음성이 없는 구간입니다(무음으로 채우지 않음).` });
  // 클립 전체: 렌더(render.mjs)와 같은 디코드 인수(전체면 자르지 않음)
  const decodeArgs = full ? (range.full ? {} : { start: range.start, end: range.end }) : { start: ds, end: de };
  const timeline = audio.pending ? audio : null; // 전체 검사가 끝나지 않았을 때만 빠른 시간축으로 자른다
  const decode = (args) => (io ? io.decode(audioFile, { ...args, signal, timeline }) : decodePcm(audioFile, { ...args, signal, timeline }));
  mark('timeline');
  let all = await decode(decodeArgs);
  let procParams = params;
  if (far.length) ({ all, procParams } = await spliceNoise(all, far, params, { decode, total, aStart, warnings, spanMax }));
  mark('decode');
  const clipStartSec = all.startSec ?? aStart; // 버퍼 첫 표본의 미디어 시각(키프레임·잡음 샘플 위치도 이 기준)
  // 효과가 꺼져 있으면 처리하지 않는다(결과 = 원음, 샘플 동일)
  // 결함 구간 대체(D-123)를 먼저 — 분리 엔진도 대체한 채널을 받는다(렌더와 같은 입력)
  const compute = async () => {
    signal?.throwIfAborted(); // 디코드하는 동안 다른 곳으로 옮겼으면 처리하지 않는다
    const substituted = substituteChannels(all.channels, all.sampleRate, procParams, clipStartSec);
    return processAudio(all.channels, all.sampleRate, procParams, {
      clipStartSec,
      substituted,
      matchRefs: await prepareMatch(params, audioFile, { channels: all.channels.length, signal, decode: io?.decode }),
      separations: await prepareSeparation(params, substituted.channels, all.sampleRate, { signal }),
    });
  };
  // 처리 결과 재사용 키: 같은 원본 PCM(io.decode가 정한 키)·같은 설정·같은 시작 시각. 톤 맞추기 기준 파일은 크기·수정 시각까지
  const done = !isAudioActive(filter)
    ? { channels: all.channels, pipeline: ['bypass'], warnings: [], stats: null }
    : io ? await io.process([all.key, procParams, clipStartSec, matchStamp(params)], compute) : await compute();
  mark('process');
  const a0 = Math.max(0, Math.round((want.start - clipStartSec) * all.sampleRate)), a1 = Math.min(all.channels[0].length, a0 + Math.round((want.end - want.start) * all.sampleRate));
  const bufStart = clipStartSec + a0 / all.sampleRate; // 화면 재생 위치 = bufStart + 재생한 표본 / sr
  const cutTo = (chs) => chs.map((x) => x.subarray(a0, a1));
  const pcm = { channels: cutTo(all.channels), sampleRate: all.sampleRate };
  const res = { ...done, warnings: [...warnings, ...done.warnings], channels: cutTo(done.channels) };
  if (!(a1 > a0)) throw new EngineError('NO_AUDIO_IN_RANGE', '미리듣기 구간에 디코드된 음성 표본이 없습니다.', 2);
  const removed = removedComponent(pcm.channels, res.channels);

  let files = null, out = null;
  if (inline) {
    out = { orig: pcm.channels.map((x) => x.slice()), processed: res.channels.map((x, c) => (x.buffer === pcm.channels[c].buffer && x.byteOffset === pcm.channels[c].byteOffset ? null : x.slice())) };
  } else {
    fs.mkdirSync(outDir, { recursive: true });
    files = { orig: path.join(outDir, 'orig.wav'), processed: path.join(outDir, 'processed.wav'), removed: path.join(outDir, 'removed.wav') };
    writeWavF32(files.orig, pcm.channels, pcm.sampleRate);
    writeWavF32(files.processed, res.channels, pcm.sampleRate);
    writeWavF32(files.removed, removed, pcm.sampleRate);
  }

  mark('write');
  const BUCKETS = 1200;
  const matchDb = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? Math.round((a - b) * 10) / 10 : null;
  const channelMatch = [];
  const [orig, processed] = measure ? measureLoudnessPair(pcm.channels, res.channels, pcm.sampleRate, {
    truePeak: measure !== 'match',
    onChannel: (c, a, b) => { channelMatch[c] = matchDb(a, b); },
  }) : [];
  const loudness = measure && measure !== 'match' ? { orig, processed } : null;
  const lo = orig?.integrated_lufs, lp = processed?.integrated_lufs;
  mark('measure');
  return {
    timing,
    source_id: src.id,
    // start·end: 버퍼가 덮는 미디어 시각(첫 표본·마지막 표본 다음). 화면은 start + 재생 위치로 시각을 정한다.
    // 요청 구간에 음성이 없는 부분이 있으면 requested와 다르다(음성 없는 시간은 버퍼에 없음)
    start: bufStart,
    end: bufStart + (a1 - a0) / all.sampleRate,
    requested: { start, end },
    audio_span: { start: aStart, end: aEnd },
    context: { start: ds, end: de, full_clip: !!full, buffer_start: clipStartSec },
    // 비교 청취용 음량 맞춤(화면 재생 이득만 — 렌더 설정이 아님): 처리 결과를 원음과 같은 라우드니스로 들으려면 이만큼(dB)
    listen_match_db: matchDb(lo, lp),
    listen_match_by_channel_db: measure ? channelMatch : null,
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
    ...(out && { pcm: out }),
  };
}

// 먼 잡음 샘플 조각을 본 구간 뒤에 붙인다: 버퍼 = [본 구간][조각1][조각2]…. 본 구간 표본의 시각은 그대로(키프레임·바이패스 구간도
// 원래 시각 그대로 맞는다)이고, 잡음 샘플 위치만 붙인 자리(본 구간 뒤 시각 — 늘 0 이상)로 옮긴 설정으로 처리한다.
// 원본 표본을 이어 붙일 뿐 새 표본을 만들지 않는다. 경계는 SPLICE_CTX_SEC 문맥 뒤라 들을 구간에는 닿지 않는다(클립 끝 구간 제외)
async function spliceNoise(main, far, params, { decode, total, aStart, warnings, spanMax }) {
  const npKey = (np) => `${np.start_sec}|${np.end_sec}`;
  const pieces = [];
  for (const np of far) {
    if (pieces.some((p) => p.k === npKey(np))) continue;
    pieces.push({ k: npKey(np), np, pcm: await decode({ start: Math.max(0, np.start_sec - NP_PAD_SEC), end: Math.min(total, np.end_sec + NP_PAD_SEC) }) });
  }
  const sr = main.sampleRate;
  const n0 = main.channels[0].length, v0 = main.startSec ?? aStart;
  const moved = new Map();
  let off = n0;
  for (const p of pieces) {
    const ps = p.pcm.startSec ?? aStart, at = v0 + off / sr;
    moved.set(p.k, { start_sec: at + (p.np.start_sec - ps), end_sec: at + (p.np.end_sec - ps) });
    off += p.pcm.channels[0].length;
  }
  const channels = main.channels.map((x, c) => {
    const y = new Float32Array(off);
    y.set(x, 0);
    let o = n0;
    for (const p of pieces) { y.set(p.pcm.channels[c], o); o += p.pcm.channels[c].length; }
    return y;
  });
  const mv = (np) => (np && moved.get(npKey(np))) || np;
  const procParams = { ...params, noise_profile: mv(params.noise_profile), ...(params.channel_params && { channel_params: params.channel_params.map((cp) => cp && { ...cp, noise_profile: mv(cp.noise_profile) }) }) };
  warnings.push({ code: 'PREVIEW_NOISE_SPLICED', message: `잡음 샘플(${pieces.map((p) => `${p.np.start_sec}~${p.np.end_sec}초`).join(', ')})이 이 구간에서 ${spanMax}초보다 멀어 그 부분만 따로 읽어 뒤에 붙여 처리했습니다. 같은 원본 표본으로 잡음을 재지만 앞 문맥이 달라 렌더와 표본 단위로 같지는 않습니다.` });
  return { all: { channels, sampleRate: sr, startSec: v0, key: [...pieces.map((p) => p.pcm.key), main.key].join('+') }, procParams };
}

// 톤 맞추기 기준 파일의 식별(경로·크기·수정 시각) — 처리 결과 재사용 키에 넣는다(기준 파일이 바뀌면 다시 처리)
function matchStamp(params) {
  const refs = [params.match, ...(params.channel_params || []).map((c) => c?.match)].filter((m) => m?.ref_path).map((m) => path.resolve(m.ref_path));
  return [...new Set(refs)].map((f) => { try { const s = fs.statSync(f); return `${f}|${s.size}|${Math.round(s.mtimeMs)}`; } catch { return `${f}|missing`; } });
}

// 지속 미리듣기 작업자(D-087)의 앞단 — 서버가 하나 만들어 쓴다. 한 번에 하나만 처리하고, 기다리는 동안 새 요청이 오면 기다리던 것은 버린다(SUPERSEDED).
// 취소: 디코드 중이면 ffmpeg를 끊고, 처리 중이면 공유 메모리로 알려 그만두게 한다. 1.5초 안에 멈추지 않으면 작업자를 끝낸다(캐시는 처음부터).
export function createAudioPreviewClient({ budgetBytes = audioCacheBudget() } = {}) {
  const cancelled = new SharedArrayBuffer(4), cancelFlag = new Int32Array(cancelled); // 이 번호까지의 요청은 처리 중이라도 그만둔다
  let worker = null, seq = 0, inflight = null, queued = null;
  const pending = new Map();
  const stats = { worker_restarts: 0, superseded: 0, cancelled: 0 };
  function ensure() {
    if (worker) return worker;
    const w = new Worker(new URL('./audio_preview_worker.mjs', import.meta.url), { workerData: { budgetBytes, cancelled }, execArgv: [] });
    w.on('message', (m) => {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (!pending.size) w.unref();
      if (inflight === m.id) { inflight = null; pump(); }
      m.ok ? p.resolve(m.result) : p.reject(new EngineError(m.error.code || 'PREVIEW_FAILED', m.error.message, m.error.exitCode ?? 5));
    });
    const fail = (why) => {
      if (worker !== w) return;
      worker = null; inflight = null;
      const e = new EngineError('PREVIEW_WORKER_FAILED', `미리듣기 작업자가 멈췄습니다: ${why}`, 5);
      for (const [, p] of pending) p.reject(e);
      pending.clear();
      pump();
    };
    w.on('error', (e) => fail(e.message));
    w.on('exit', (code) => fail(`종료 코드 ${code}`));
    if (seq) stats.worker_restarts++;
    return (worker = w);
  }
  function pump() {
    if (inflight != null || !queued) return;
    const q = queued;
    queued = null;
    const id = ++seq;
    inflight = id;
    pending.set(id, q);
    const w = ensure();
    w.ref();
    w.postMessage({ id, type: 'preview', project: q.project, opts: q.opts });
  }
  return {
    preview(project, opts) {
      return new Promise((resolve, reject) => {
        if (queued) { stats.superseded++; queued.reject(new EngineError('SUPERSEDED', '더 새 미리듣기 요청이 있어 이 요청은 건너뛰었습니다.', 2)); }
        queued = { project: { ...project, history: [] }, opts, resolve, reject };
        pump();
      });
    },
    // 처리 중이면 공유 메모리로 바로 그만두게 한다(D-131). 그래도 1.5초 안에 멈추지 않으면 작업자를 끝낸다 —
    // 끝내면 뒤에서 도는 음성 시각 전체 검사와 캐시까지 잃어 다음 미리듣기가 늦어지므로 마지막 수단이다
    cancel() {
      if (queued) { stats.cancelled++; queued.reject(new EngineError('CANCELLED', '미리듣기를 취소했습니다.', 130)); queued = null; }
      const id = inflight, w = worker;
      if (id == null || !w) return;
      stats.cancelled++;
      Atomics.store(cancelFlag, 0, id);
      w.postMessage({ type: 'cancel', id });
      setTimeout(() => { if (inflight === id && worker === w) { worker = null; inflight = null; const p = pending.get(id); pending.delete(id); p?.reject(new EngineError('CANCELLED', '미리듣기를 취소했습니다.', 130)); w.terminate(); pump(); } }, 1500).unref();
    },
    stats: () => new Promise((resolve) => {
      if (!worker) return resolve({ client: { ...stats }, worker: null });
      const id = ++seq;
      pending.set(id, { resolve: (r) => resolve({ client: { ...stats }, worker: r }), reject: () => resolve({ client: { ...stats }, worker: null }) });
      worker.ref();
      worker.postMessage({ id, type: 'stats' });
    }),
    async close() { this.cancel(); const w = worker; worker = null; for (const [, p] of pending) p.reject(new EngineError('CANCELLED', '미리듣기를 닫았습니다.', 130)); pending.clear(); if (w) await w.terminate(); },
  };
}
// 미리듣기 캐시 상한: NRS_AUDIO_CACHE_MB, 없으면 메모리의 4%(최소 256MB, 최대 768MB). 10분 4채널 48kHz PCM 한 벌이 약 460MB
export function audioCacheBudget() {
  const env = Number(process.env.NRS_AUDIO_CACHE_MB);
  return Math.round((env > 0 ? env : Math.max(256, Math.min(768, (os.totalmem() / 1048576) * 0.04))) * 1048576);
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
