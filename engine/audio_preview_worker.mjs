// 지속 미리듣기 작업자(D-087): 요청마다 새 스레드를 띄우지 않고 하나를 유지해 음성 시간축·원본 PCM·처리 결과를 재사용한다.
// 재사용 구분:
//  - 음성 시간축(media_io audioTimeline): 원래 모듈 캐시 — 같은 스레드라 요청 사이에 유지된다
//  - 원본 PCM: 파일(경로·크기·수정 시각) + 자른 구간 → decodePcm 결과(표본 그대로)
//  - 처리 결과: 위 PCM 키 + 음성 설정 전체 + 시작 시각 + 톤 맞추기 기준 파일 식별 → processAudio 결과
//  - 학습형 분리 엔진 결과는 separation.mjs의 기존 캐시(따로)
// 미리듣기 전용 — 렌더는 이 캐시를 쓰지 않는다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { abortHook } from './audio.mjs';
import { decodePcm } from './pcm.mjs';
import { previewAudio } from './preview.mjs';
import { ByteLru } from './preview_cache.mjs';

const cache = new ByteLru(workerData?.budgetBytes ?? 512 * 1048576);
const counters = { requests: 0, decodes: 0, processed: 0 };
const bytesOf = (chs) => chs.reduce((s, c) => s + c.byteLength, 0);
const ident = (file) => { const s = fs.statSync(file); return `${path.resolve(file)}|${s.size}|${Math.round(s.mtimeMs)}`; };
const io = {
  async decode(file, { start = null, end = null, signal, timeline = null } = {}) {
    const key = `pcm|${ident(file)}|${start}|${end}|1`; // 빠른 시간축(timeline)으로 잘라도 표본은 같다
    const hit = cache.get(key, 'pcm');
    if (hit) return hit;
    const r = await decodePcm(file, { start, end, signal, timeline });
    counters.decodes++;
    r.key = key;
    cache.set(key, r, bytesOf(r.channels), 'pcm');
    return r;
  },
  async process(parts, compute) {
    const key = `proc|${crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex')}`;
    const hit = cache.get(key, 'processed');
    if (hit) return hit;
    const done = await compute();
    counters.processed++;
    cache.set(key, done, bytesOf(done.channels) + 4096, 'processed');
    return done;
  },
};
const aborts = new Map();
// 처리는 동기 계산이라 메시지로는 중간에 멈출 수 없다 → 공유 메모리에 취소한 요청 번호를 적으면 처리 중에 보고 그만둔다(작업자·캐시는 그대로)
const cancelled = workerData?.cancelled ? new Int32Array(workerData.cancelled) : null;
let current = 0;
if (cancelled) abortHook.check = () => { if (Atomics.load(cancelled, 0) >= current) throw Object.assign(new Error('미리듣기를 취소했습니다.'), { name: 'AbortError' }); };
let chain = Promise.resolve();
parentPort.on('message', (m) => {
  if (m.type === 'cancel') { aborts.get(m.id)?.abort(); return; }
  const ac = new AbortController();
  aborts.set(m.id, ac);
  chain = chain.then(async () => {
    current = m.id;
    try {
      if (m.type === 'preview') {
        counters.requests++;
        const before = { ...counters };
        const t0 = performance.now();
        const r = await previewAudio(m.project, { ...m.opts, signal: ac.signal, io });
        r.cache = { decodes: counters.decodes - before.decodes, processed: counters.processed - before.processed, ms: Math.round(performance.now() - t0), cache_mb: Math.round(cache.bytes / 104857.6) / 10 };
        parentPort.postMessage({ id: m.id, ok: true, result: r }, r.pcm ? [...r.pcm.orig, ...r.pcm.processed].filter(Boolean).map((x) => x.buffer) : []);
      } else if (m.type === 'stats') parentPort.postMessage({ id: m.id, ok: true, result: { ...counters, cache: cache.stats() } });
      else if (m.type === 'reset') { cache.clear(); parentPort.postMessage({ id: m.id, ok: true, result: true }); }
    } catch (e) {
      // 취소로 끊긴 ffmpeg(AbortError)는 CANCELLED로 알린다
      const off = ac.signal.aborted || e.name === 'AbortError';
      parentPort.postMessage({ id: m.id, ok: false, error: off ? { code: 'CANCELLED', message: '미리듣기를 취소했습니다.', exitCode: 130 } : { code: e.code || 'PREVIEW_FAILED', message: e.message, exitCode: e.exitCode } });
    } finally { aborts.delete(m.id); }
  });
});
