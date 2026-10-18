// 미리듣기 작업자 스레드: previewAudio(디코드 → processAudio → WAV 3종)를 메인 스레드 밖에서 한 번 돌린다.
// 음성 처리(FFT 감쇠)가 수백 ms~수 초 걸려 서버가 그동안 다른 요청(영상 전송·프레임)에 답하지 못하던 것을 막는다.
import { parentPort, workerData } from 'node:worker_threads';
import { previewAudio } from './preview.mjs';

try {
  parentPort.postMessage({ ok: true, result: await previewAudio(workerData.project, workerData.opts) });
} catch (e) {
  parentPort.postMessage({ ok: false, error: { code: e.code, message: e.message, exitCode: e.exitCode } });
}
