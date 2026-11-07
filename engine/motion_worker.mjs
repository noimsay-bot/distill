// 블록 정합 작업자(motion_pool.mjs, D-113): blockMotion 하나를 계산해 돌려준다(결과 배열은 transfer)
import { parentPort } from 'node:worker_threads';
import { blockMotion } from './denoise.mjs';

parentPort.on('message', ({ id, cur, nb, w, h, opts }) => {
  try {
    const m = blockMotion(cur, nb, w, h, opts);
    const mv = m.mv.buffer, sad = m.sad.buffer;
    parentPort.postMessage({ id, ok: true, m: { mv, sad, B: m.B, bw: m.bw, bh: m.bh } }, [mv, sad]);
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: { code: e.code, message: e.message } });
  }
});
