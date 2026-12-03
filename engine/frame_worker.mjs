// 정지 프레임 미리보기 작업자 스레드(D-085): 서버 메인 스레드 밖에서 디코드·보정·PNG·히스토그램·스코프를 한다.
// 메시지는 하나씩 차례로 처리한다(디코더 세션·캐시를 함께 쓰므로). 취소 메시지는 그 요청의 ffmpeg를 끊는다.
import { parentPort, workerData } from 'node:worker_threads';
import { createFramePreview } from './frame_preview.mjs';
import { stabLivePlan } from './video_render.mjs';

const svc = createFramePreview({ budgetBytes: workerData?.budgetBytes, reuse: workerData?.reuse !== false });
const aborts = new Map(); // id → AbortController
let chain = Promise.resolve();

const reply = (id, ok, payload) => parentPort.postMessage(ok ? { id, ok, result: payload } : { id, ok, error: { code: payload.code || 'INTERNAL', message: payload.message, exitCode: payload.exitCode } });

parentPort.on('message', (m) => {
  if (m.type === 'cancel') { aborts.get(m.id)?.abort(); return; }
  if (m.type === 'crash' && workerData?.test) throw new Error('시험용 작업자 오류'); // 시험 전용: 작업자 오류 처리 확인
  const ac = new AbortController();
  if (m.id != null) aborts.set(m.id, ac);
  chain = chain.then(async () => {
    try {
      if (ac.signal.aborted) throw Object.assign(new Error('미리보기를 취소했습니다.'), { code: 'CANCELLED', exitCode: 130 });
      if (m.type === 'frame') {
        const r = await svc.render(m.project, m.n, { ...m.opts, info: m.info, signal: ac.signal });
        reply(m.id, true, r);
      } else if (m.type === 'scope') {
        const sc = await svc.scopes(m.which, { signal: ac.signal, resultKey: m.key ?? null });
        reply(m.id, true, { summary: sc.summary, png: sc[m.kind] || null });
      } else if (m.type === 'stab') {
        const r = await stabLivePlan(m.project, m.info);
        parentPort.postMessage({ id: m.id, ok: true, result: r }, [r.corr.buffer]);
      } else if (m.type === 'reset') {
        svc.reset({ clearCache: !!m.clearCache });
        reply(m.id, true, true);
      } else if (m.type === 'stats') reply(m.id, true, svc.stats());
    } catch (e) {
      reply(m.id, false, ac.signal.aborted || e.name === 'AbortError' ? { code: 'CANCELLED', message: '미리보기를 취소했습니다.', exitCode: 130 } : e); // 취소로 끊긴 ffmpeg도 CANCELLED
    } finally { aborts.delete(m.id); }
  });
});
