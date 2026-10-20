// 영상 효과 체인 작업자 스레드: 프레임 하나씩 processChainFrame을 돌려 결과를 돌려준다.
// 원본 프레임은 SharedArrayBuffer로 받아 복사하지 않고, 결과는 ArrayBuffer를 넘겨(transfer) 돌려준다.
import { parentPort, workerData } from 'node:worker_threads';
import { newChainStats, processChainFrame } from './video_render.mjs';

const chain = workerData.chain;
parentPort.on('message', ({ id, n, center, frames }) => {
  if (chain.fault === 'crash') throw new Error('시험용 작업자 고장(NRS_TEST_FAULT=worker-crash)');
  try {
    const stats = newChainStats(chain);
    const bufs = frames.map((sab) => Buffer.from(sab));
    const out = processChainFrame(chain, bufs, center, n, stats);
    // 처리 단계가 없어 원본 그대로면 복사해서 돌려준다(공유 메모리를 넘기지 않음)
    const own = !(out.buffer instanceof SharedArrayBuffer) && out.byteOffset === 0 && out.byteLength === out.buffer.byteLength;
    const ab = own ? out.buffer : Uint8Array.from(out).buffer;
    parentPort.postMessage({ id, ok: true, out: ab, stats }, [ab]);
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: { code: e.code, message: e.message } });
  }
});
