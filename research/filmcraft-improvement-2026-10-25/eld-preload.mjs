// 벤치 전용 preload(node --import): 서버 프로세스의 이벤트 루프 지연·메모리를 벤치에 알린다. 제품 코드는 바꾸지 않는다.
// IPC 채널로 주고받는다(파일 쓰기는 백신 검사 등으로 동기 쓰기가 막혀 측정값을 오염시켰다 — 실측 250ms 튐).
// 벤치 → 서버: 'reset'(측정 구간 시작), 'read'(지금 값 요청). 서버 → 벤치: { eld_ms, rss_mb, peak_rss_mb, ... }
import { monitorEventLoopDelay } from 'node:perf_hooks';

if (process.send) {
  const h = monitorEventLoopDelay({ resolution: 5 });
  h.enable();
  let peakRss = process.memoryUsage().rss;
  const poll = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 50);
  poll.unref();
  const ms = (ns) => Math.round(ns / 1e4) / 100;
  process.on('message', (m) => {
    if (m === 'reset') { h.reset(); peakRss = process.memoryUsage().rss; return; }
    if (m === 'read') {
      const mu = process.memoryUsage();
      peakRss = Math.max(peakRss, mu.rss);
      process.send({ eld_ms: { p50: ms(h.percentile(50)), p95: ms(h.percentile(95)), p99: ms(h.percentile(99)), max: ms(h.max), mean: ms(h.mean) }, rss_mb: Math.round(mu.rss / 1048576), peak_rss_mb: Math.round(peakRss / 1048576), heap_mb: Math.round(mu.heapUsed / 1048576), external_mb: Math.round(mu.external / 1048576), array_buffers_mb: Math.round(mu.arrayBuffers / 1048576) });
    }
  });
  process.channel?.unref();
}
