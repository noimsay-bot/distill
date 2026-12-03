// 정지 프레임 미리보기 작업자(frame_worker.mjs) 앞단 — 서버 메인 스레드에서 쓴다(D-085).
// 프레임 요청은 한 번에 하나만 보내고, 기다리는 동안 새 요청이 오면 기다리던 것은 버린다(SUPERSEDED) — 마지막 화면만 의미가 있다.
// 작업자가 죽으면 기다리던 요청을 모두 실패로 돌려주고 다음 요청 때 새로 띄운다(캐시는 처음부터).
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { EngineError } from './tools.mjs';

// 캐시 상한: NRS_PREVIEW_CACHE_MB, 없으면 메모리의 6%(최소 256MB, 최대 1GB). 4K 10bit 4:2:2 한 장이 약 33MB라 장 수가 아닌 바이트로 정한다
export function previewCacheBudget() {
  const env = Number(process.env.NRS_PREVIEW_CACHE_MB);
  const mb = env > 0 ? env : Math.max(256, Math.min(1024, Math.round((os.totalmem() / 1048576) * 0.06)));
  return Math.round(mb * 1048576);
}

export function createFramePreviewClient({ budgetBytes = previewCacheBudget(), test = false } = {}) {
  let worker = null, seq = 0;
  const pending = new Map(); // id → { resolve, reject, type }
  let inflight = null; // 작업자에 보낸 프레임 요청 id
  let queued = null; // { msg, resolve, reject } — 아직 보내지 않은 프레임 요청(가장 최근 것 하나)
  const stats = { sent: 0, superseded: 0, cancelled: 0, worker_restarts: 0, worker_failures: 0 };

  function ensure() {
    if (worker) return worker;
    const w = new Worker(new URL('./frame_worker.mjs', import.meta.url), { workerData: { budgetBytes, test, reuse: process.env.NRS_PREVIEW_REUSE !== '0' } });
    w.on('message', (m) => {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (p.type === 'frame' && inflight === m.id) { inflight = null; pump(); }
      if (!pending.size) w.unref(); // 기다리는 요청이 없으면 프로세스 종료를 막지 않는다
      if (m.ok) p.resolve(m.result);
      else p.reject(new EngineError(m.error.code, m.error.message, m.error.exitCode ?? 5));
    });
    const fail = (why) => {
      if (worker !== w) return;
      worker = null;
      stats.worker_failures++;
      const e = new EngineError('PREVIEW_WORKER_FAILED', `미리보기 작업자가 멈췄습니다: ${why}. 다시 요청하면 새로 시작합니다.`, 5);
      for (const [, p] of pending) p.reject(e);
      pending.clear();
      inflight = null;
      pump();
    };
    w.on('error', (e) => fail(e.message));
    w.on('exit', (code) => fail(`종료 코드 ${code}`));
    w.unref();
    if (stats.sent) stats.worker_restarts++;
    return (worker = w);
  }
  function send(msg, type) {
    const id = ++seq;
    return { id, promise: new Promise((resolve, reject) => { pending.set(id, { resolve, reject, type }); const w = ensure(); w.ref(); w.postMessage({ ...msg, id }); stats.sent++; }) };
  }
  function pump() {
    if (inflight != null || !queued) return;
    const q = queued;
    queued = null;
    const { id, promise } = send(q.msg, 'frame');
    inflight = id;
    promise.then(q.resolve, q.reject);
  }
  // 프로젝트 사본(작업 이력은 빼고)을 보낸다 — 보내는 동안 화면에서 값을 바꿔도 이 요청에는 영향 없음
  function frame(project, n, { info, matte = null, maxWidth = null } = {}) {
    return new Promise((resolve, reject) => {
      if (queued) { stats.superseded++; queued.reject(new EngineError('SUPERSEDED', '더 새 프레임 요청이 있어 이 요청은 건너뛰었습니다.', 2)); }
      queued = { msg: { type: 'frame', project: { ...project, history: [] }, n, info, opts: { matte, maxWidth } }, resolve, reject };
      pump();
    });
  }
  const call = (msg, type) => send(msg, type).promise;
  return {
    frame,
    // key: 대상 프레임 결과 키(frame()이 돌려준 key) — 작업자가 다른 프레임이면 STALE로 거절한다
    scope: (which, kind, key = null) => call({ type: 'scope', which, kind, key }, 'scope'),
    // 재생용 흔들림 보정 값(D-131, video_render.stabLivePlan)
    stab: (project, info) => call({ type: 'stab', project: { ...project, history: [] }, info }, 'stab'),
    stats: async () => ({ client: { ...stats }, worker: worker ? await call({ type: 'stats' }, 'stats') : null }),
    // 파일 전환·취소: 기다리는 요청은 버리고 진행 중인 요청의 ffmpeg는 끊는다. clearCache면 캐시도 비운다
    cancel() {
      if (queued) { stats.cancelled++; queued.reject(new EngineError('CANCELLED', '미리보기를 취소했습니다.', 130)); queued = null; }
      if (inflight != null && worker) { stats.cancelled++; worker.postMessage({ type: 'cancel', id: inflight }); }
      if (worker) for (const [id, p] of pending) if (p.type === 'scope') { stats.cancelled++; worker.postMessage({ type: 'cancel', id }); } // 스코프용 원본 디코드도 끊는다
    },
    reset({ clearCache = false } = {}) { this.cancel(); return worker ? call({ type: 'reset', clearCache }, 'reset') : Promise.resolve(true); },
    // 종료: 작업자 안의 디코더(ffmpeg)를 먼저 닫고(원본 파일을 잡고 있지 않게) 작업자를 끝낸다
    async close() {
      this.cancel();
      if (worker) await Promise.race([call({ type: 'reset', clearCache: true }, 'reset').catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
      const w = worker; worker = null;
      for (const [, p] of pending) p.reject(new EngineError('CANCELLED', '미리보기를 닫았습니다.', 130));
      pending.clear(); inflight = null; queued = null;
      if (w) await w.terminate();
    },
    _crash() { ensure().postMessage({ type: 'crash' }); }, // 시험 전용(test=true일 때만 작업자가 반응)
  };
}
