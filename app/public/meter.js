// 오디오 미터(FilmCraft 오른쪽 아래 자리): 지금 스피커로 나가는 재생 신호의 실측 피크(dBFS).
// 편집 모드 = 모니터 재생의 채널별 신호(음소거·비활성 반영 뒤), 복구 모드 = A/B 미리듣기로 듣는 채널.
// Web Audio AnalyserNode의 시간 영역 표본에서 최대 절댓값을 잰다(표본 피크 — 트루피크·라우드니스가 아님: 그 값은 라우드니스 탭).
// 재생하지 않으면 측정값이 없다고 표시하고 만든 값을 보이지 않는다.
window.AudioMeter = (() => {
  'use strict';
  const FLOOR = -60, HOLD_MS = 1500;
  const owners = new Map(); // owner → { analysers, labels, bufs, peaks, holds }
  let raf = 0;
  // outputs: 채널마다 AudioNode 하나. isPlaying: 지금 재생 중인지(멈춘 동안은 측정하지 않음). 같은 owner를 다시 붙이면 바꾼다
  function attach(owner, ctx, outputs, labels, isPlaying = () => true) {
    detach(owner);
    // node가 null인 칸은 이름만 보이고 측정하지 않는다(복구 미리듣기: 듣는 채널 하나만 값)
    const analysers = outputs.map((node) => {
      if (!node) return null;
      const a = ctx.createAnalyser();
      a.fftSize = 2048;
      node.connect(a);
      return a;
    });
    owners.set(owner, { ctx, isPlaying, analysers, nodes: outputs, labels, bufs: analysers.map((a) => (a ? new Float32Array(a.fftSize) : null)), peaks: analysers.map(() => -Infinity), holds: analysers.map(() => ({ v: -Infinity, at: 0 })) });
    start();
  }
  function detach(owner) {
    const o = owners.get(owner);
    if (!o) return;
    o.nodes.forEach((n, i) => { try { n?.disconnect(o.analysers[i]); } catch {} });
    owners.delete(owner);
  }
  const active = () => owners.get(window.getMode?.() === 'restore' ? 'restore' : 'edit');
  const db = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
  let idle = 0;
  function start() { clearTimeout(idle); if (!raf) raf = requestAnimationFrame(frame); }
  function frame(now) {
    raf = 0;
    const o = active(), c = document.getElementById('meterCanvas');
    if (!c) return;
    const running = !!o && o.ctx.state === 'running' && o.isPlaying();
    if (running) {
      o.analysers.forEach((a, i) => {
        if (!a) return;
        a.getFloatTimeDomainData(o.bufs[i]);
        let m = 0;
        for (const v of o.bufs[i]) { const x = Math.abs(v); if (x > m) m = x; }
        const p = db(m);
        o.peaks[i] = p;
        if (p >= o.holds[i].v || now - o.holds[i].at > HOLD_MS) o.holds[i] = { v: p, at: now };
      });
    }
    draw(c, running ? o : null);
    // 재생 중에만 화면마다 갱신, 아니면 가끔 상태만 확인(멈춘 동안 매 화면 그리지 않음)
    if (running && document.visibilityState === 'visible') raf = requestAnimationFrame(frame);
    else if (owners.size) idle = setTimeout(start, 400);
  }
  function draw(c, o) {
    const r = c.getBoundingClientRect(), d = devicePixelRatio || 1;
    if (c.width !== Math.round(r.width * d) || c.height !== Math.round(r.height * d)) { c.width = Math.max(1, Math.round(r.width * d)); c.height = Math.max(1, Math.round(r.height * d)); }
    const g = c.getContext('2d'), W = c.width / d, H = c.height / d;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    const top = 6, bottom = H - 30, scaleW = 22;
    const yOf = (v) => top + ((Math.max(FLOOR, Math.min(0, v)) / FLOOR) * (bottom - top));
    // 눈금(FilmCraft처럼 0 ~ −57 dB, 3 dB 간격 숫자는 6 dB마다)
    g.font = '9px "JetBrains Mono", monospace';
    g.fillStyle = uiColor('--meter-text');
    g.textAlign = 'right';
    for (let v = 0; v >= FLOOR; v -= 6) { const y = yOf(v); g.fillText(String(v), W - 2, y + 3); g.fillStyle = uiColor('--meter-line'); g.fillRect(0, Math.round(y), W - scaleW - 2, 1); g.fillStyle = uiColor('--meter-text'); }
    const labels = o?.labels || ['1', '2', '3', '4']; // 음성 채널은 항상 4칸(D-126)
    const n = labels.length, gap = 3, bw = Math.max(4, (W - scaleW - 4 - gap * (n - 1)) / n);
    labels.forEach((lb, i) => {
      const x = 2 + i * (bw + gap);
      g.fillStyle = uiColor('--meter-bg');
      g.fillRect(x, top, bw, bottom - top);
      if (o && o.analysers[i]) {
        const p = o.peaks[i], y = yOf(p);
        if (p > FLOOR) {
          const grd = g.createLinearGradient(0, bottom, 0, top);
          grd.addColorStop(0, uiColor('--meter-ok')); grd.addColorStop(0.7, uiColor('--meter-ok')); grd.addColorStop(0.85, uiColor('--meter-mid')); grd.addColorStop(1, uiColor('--meter-clip'));
          g.fillStyle = grd;
          g.fillRect(x, y, bw, bottom - y);
        }
        const h = o.holds[i].v;
        if (h > FLOOR) { g.fillStyle = h >= 0 ? uiColor('--meter-clip') : uiColor('--meter-hold'); g.fillRect(x, yOf(h), bw, 1.5); }
      }
      g.fillStyle = uiColor('--meter-text');
      g.textAlign = 'center';
      g.fillText(lb, x + bw / 2, bottom + 11);
      const live = o && o.analysers[i];
      g.fillStyle = live && o.holds[i].v >= 0 ? uiColor('--meter-clip') : uiColor('--meter-value');
      g.fillText(live && o.holds[i].v > -Infinity ? o.holds[i].v.toFixed(1) : '—', x + bw / 2, bottom + 23);
      g.textAlign = 'right';
    });
    const note = document.getElementById('meterNote');
    const txt = o ? '재생 신호 표본 피크 dBFS' : '재생할 때 측정';
    if (note && note.textContent !== txt) note.textContent = txt;
  }
  addEventListener('resize', start);
  window.addEventListener('modechange', start);
  window.addEventListener('themechange', start);
  // 지금 보이는 측정값(시험·확인용): 채널 이름, 표본 피크와 유지값(dBFS)
  const read = () => { const o = active(); return o ? { labels: o.labels, peak_dbfs: o.peaks.map((p) => Math.round(p * 10) / 10), hold_dbfs: o.holds.map((h) => Math.round(h.v * 10) / 10) } : null; };
  return { attach, detach, start, read };
})();
