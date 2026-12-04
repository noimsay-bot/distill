// 흔들림 분석 작업자(D-133): 이어진 화면 묶음의 이동을 계산해 돌려준다. 계산은 stabilize.mjs의 measureChunk 그대로
import { parentPort } from 'node:worker_threads';
import { measureChunk } from './stabilize.mjs';

parentPort.on('message', (job) => {
  try {
    parentPort.postMessage({ id: job.id, out: measureChunk(job) });
  } catch (e) {
    parentPort.postMessage({ id: job.id, error: { code: e.code, message: e.message } });
  }
});
