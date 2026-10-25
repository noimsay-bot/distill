// 렌더 작업자 스레드: renderProject를 메인 스레드 밖에서 돌린다(긴 음성 처리 중에도 서버가 응답하도록).
// 진행률은 메시지로 보내고, 취소는 메시지로 받아 renderProject의 signal로 넘긴다 — 임시 파일 정리는 renderProject가 한다.
import { parentPort, workerData } from 'node:worker_threads';
import { seedInspectCache } from './media_io.mjs';
import { renderProject } from './render.mjs';

const ac = new AbortController();
parentPort.on('message', (m) => { if (m === 'abort') ac.abort(); });
seedInspectCache(workerData.inspectSeed); // 메인 스레드가 이미 읽은 미디어 정보(같은 파일일 때만 쓰인다)
try {
  const report = await renderProject(workerData.project, workerData.output, { ...workerData.opts, signal: ac.signal, onProgress: (f) => parentPort.postMessage({ progress: f }), onStage: (s) => parentPort.postMessage({ stage: s }) });
  parentPort.postMessage({ ok: true, report });
} catch (e) {
  parentPort.postMessage({ ok: false, error: { code: e.code, message: e.message, exitCode: e.exitCode } });
}
parentPort.close();
