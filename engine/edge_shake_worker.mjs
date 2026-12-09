// 앞뒤 흔들림 측정 작업자(D-142): 클립 하나의 analyzeEdges를 서버 주 스레드 밖에서 돌린다(측정 계산이 화면 응답을 막지 않게).
// 받는 것 { parts, proxies, windowSec } 또는 { abort: true }. 보내는 것 { ok, analysis } 또는 { ok: false, error }
import { parentPort } from 'node:worker_threads';
import { analyzeEdges } from './edge_shake.mjs';

const ac = new AbortController();
parentPort.on('message', async (job) => {
  if (job.abort) return ac.abort();
  try {
    parentPort.postMessage({ ok: true, analysis: await analyzeEdges(job.parts, { proxies: job.proxies, windowSec: job.windowSec, signal: ac.signal }) });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: { code: ac.signal.aborted ? 'CANCELLED' : e.code || 'EDGE_SHAKE_FAILED', message: e.message } });
  }
});
