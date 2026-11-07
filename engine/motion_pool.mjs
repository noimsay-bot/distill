// 노이즈 v2 블록 정합을 여러 작업자 스레드로 나눠 계산(D-113) — 정지 프레임 미리보기 전용.
// 이웃 프레임마다 정합은 서로 독립(현재 휘도 + 그 이웃 휘도 + 필드 처리만)이라 동시에 찾아도 결과가 같다(같은 함수·같은 입력).
// 렌더는 프레임 단위로 이미 작업자를 나눠 쓰므로 이것을 쓰지 않는다.
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { blockMotion } from './denoise.mjs';

export function createMotionPool({ size = Math.max(1, Math.min(4, (os.availableParallelism?.() ?? os.cpus().length) - 1)) } = {}) {
  const workers = [];
  const idle = [];
  const queue = [];
  let seq = 0, closed = false;
  const pending = new Map();
  function spawn() {
    const w = new Worker(new URL('./motion_worker.mjs', import.meta.url), { execArgv: [] });
    w.on('message', ({ id, ok, m, error }) => {
      const p = pending.get(id);
      pending.delete(id);
      w.unref(); // 쉬는 작업자는 프로세스를 붙잡지 않는다
      idle.push(w);
      pump();
      if (!p) return;
      if (ok) p.resolve({ mv: new Int16Array(m.mv), sad: new Float32Array(m.sad), B: m.B, bw: m.bw, bh: m.bh });
      else p.reject(Object.assign(new Error(error.message), { code: error.code }));
    });
    w.on('error', (e) => {
      // 작업자가 죽으면 그 작업자에 걸린 요청은 이 스레드에서 다시 계산한다(결과 같음)
      const i = workers.indexOf(w);
      if (i >= 0) workers.splice(i, 1);
      for (const [id, p] of pending) if (p.worker === w) { pending.delete(id); try { p.resolve(p.local()); } catch (x) { p.reject(x); } }
      void e;
      pump();
    });
    w.unref(); // 이벤트를 단 뒤에(먼저 하면 'message' 등록이 다시 붙잡아 프로세스가 끝나지 않았다)
    workers.push(w);
    idle.push(w);
  }
  function pump() {
    while (queue.length && (idle.length || workers.length < size)) {
      if (!idle.length) spawn();
      const w = idle.pop();
      const job = queue.shift();
      job.p.worker = w;
      w.ref(); // 일하는 동안은 붙잡는다(기다리는 중에 프로세스가 끝나지 않게)
      pending.set(job.id, job.p);
      w.postMessage(job.msg, job.transfer);
    }
  }
  // cur·nb: 휘도 평면(형식 배열). 복사해서 넘긴다(원본 프레임 버퍼는 그대로)
  function run(cur, nb, w, h, opts = {}) {
    if (closed || size < 1) return Promise.resolve(blockMotion(cur, nb, w, h, opts));
    const a = cur.slice(), b = nb.slice();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const p = { resolve, reject, worker: null, local: () => blockMotion(cur, nb, w, h, opts) };
      queue.push({ id, p, msg: { id, cur: a, nb: b, w, h, opts }, transfer: [a.buffer, b.buffer] });
      pump();
    });
  }
  return {
    run,
    get size() { return size; },
    close() { closed = true; for (const w of workers) w.terminate(); workers.length = 0; idle.length = 0; },
  };
}
