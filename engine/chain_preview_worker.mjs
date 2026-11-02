// 보정 미리보기 영상(D-094)을 메인 스레드 밖에서 만든다(인물 기준 계산·프레임 조립이 서버 응답을 막지 않게). render_worker.mjs와 같은 방식.
import { parentPort, workerData } from 'node:worker_threads';
import { renderChainPreview } from './chain_preview.mjs';
import { seedInspectCache } from './media_io.mjs';

const ac = new AbortController();
parentPort.on('message', (m) => { if (m === 'abort') ac.abort(); });
seedInspectCache(workerData.inspectSeed);
try {
  const r = await renderChainPreview(workerData.project, { ...workerData.opts, signal: ac.signal, onProgress: (f) => parentPort.postMessage({ progress: f }), onSegment: (i, file) => parentPort.postMessage({ segment: i, file }) });
  parentPort.postMessage({ ok: true, result: r });
} catch (e) {
  parentPort.postMessage({ ok: false, error: { code: e.code, message: e.message } });
}
parentPort.close();
