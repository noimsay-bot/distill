// 표시 프록시 구간 재생(D-106). 서버가 ?seg=info에 mode 'seg'로 답하면 MediaSource로 구간(약 5초)을 이어 붙인다:
// 찾기·재생하는 위치의 구간을 먼저 받고, 재생 중에는 앞으로 2구간을 미리 받는다. 'file'이거나 실패하면 예전처럼 video.src = 주소.
// 구간 i: 영상 = 프레임 [i·N, (i+1)·N), 첫 프레임 시각 0 → timestampOffset = i·N/fps (화면의 frame/FPS와 같은 기준).
// 음성 = 구간 앞뒤 여유 포함, 첫 표본은 AAC 지연 뒤 → timestampOffset = (음성 시작 − 지연), append window = [구간 시작, 다음 구간 시작)
// 로 잘라 구간 경계에서 소리가 겹치거나 비지 않는다. 받은 구간이 많아지면 재생 위치에서 먼 부분을 버린다(브라우저 메모리 상한).
// 화면이 기다리는 구간의 영상(첫 화면·먼 탐색)은 서버가 만드는 중에 쓴 조각부터 흘려받아 바로 붙인다(D-108, &stream=1).
(() => {
  const VTYPE = 'video/mp4; codecs="avc1.640028"', ATYPE = 'audio/mp4; codecs="mp4a.40.2"';
  const ok = !!window.MediaSource && MediaSource.isTypeSupported(VTYPE) && MediaSource.isTypeSupported(ATYPE);
  const KEEP_BEHIND = 30, KEEP_AHEAD = 90, MAX_SPAN = 150; // 초
  const AHEAD = 2;
  const players = new WeakMap();

  // 실제 영상 형식(avcC의 프로파일·레벨) — 구간이 만든 그대로를 SourceBuffer에 알린다
  function avcCodec(buf) {
    const b = new Uint8Array(buf);
    for (let i = 4; i + 8 < b.length; i++) {
      if (b[i] === 0x61 && b[i + 1] === 0x76 && b[i + 2] === 0x63 && b[i + 3] === 0x43) {
        const h = (x) => x.toString(16).padStart(2, '0');
        return `video/mp4; codecs="avc1.${h(b[i + 5])}${h(b[i + 6])}${h(b[i + 7])}"`;
      }
    }
    return VTYPE;
  }
  const sep = (url) => (url.includes('?') ? '&' : '?');

  class SegPlayer {
    constructor(video, url, m) {
      Object.assign(this, { video, url, m, dead: false, have: { v: new Set(), a: new Set() }, queued: new Set(), inflight: new Map(), ops: [], busy: { v: false, a: false }, focus: -1 });
      this.segSec = (m.seg_frames * m.fps_den) / m.fps_num;
      this.ms = new MediaSource();
      this.objUrl = URL.createObjectURL(this.ms);
      this.onEv = () => this.tick();
      this.ready = new Promise((resolve) => (this.readyResolve = resolve));
      this.ms.addEventListener('sourceopen', () => this.open(), { once: true });
      video.src = this.objUrl;
      for (const e of ['seeking', 'timeupdate', 'waiting', 'play']) video.addEventListener(e, this.onEv);
    }
    t0(i) { return (i * this.m.seg_frames * this.m.fps_den) / this.m.fps_num; }
    segAt(t) { return Math.max(0, Math.min(this.m.segs - 1, Math.floor((t + 1e-6) / this.segSec))); }
    async open() {
      try {
        this.ms.duration = this.m.duration;
        const i = (this.focus = this.segAt(this.video.currentTime || this.startAt || 0));
        // 첫 구간은 다 만들기를 기다리지 않고 앞 조각부터 붙인다(D-108) — 형식(avcC)이 보일 때까지만 먼저 읽는다
        const st = await this.stream('v', i);
        if (this.dead) { st.reader.cancel().catch(() => {}); return; }
        this.sbv = this.ms.addSourceBuffer(avcCodec(st.head));
        this.sbv.mode = 'segments';
        if (this.m.audio) { this.sba = this.ms.addSourceBuffer(ATYPE); this.sba.mode = 'segments'; }
        this.enqueue('v', i, null, st);
        this.want(i);
        this.readyResolve();
        this.tick();
      } catch (e) { this.fail(e); }
    }
    async get(kind, i) {
      const k = `${kind}${i}`;
      if (!this.inflight.has(k)) {
        this.inflight.set(k, fetch(`${this.url}${sep(this.url)}seg=${kind}&i=${i}`).then(async (r) => {
          if (!r.ok) throw new Error(`구간 ${kind}${i}: ${r.status}`);
          return r.arrayBuffer();
        }).finally(() => this.inflight.delete(k)));
      }
      return this.inflight.get(k);
    }
    // 만드는 중인 구간을 조각이 생기는 대로 받는다(D-108). head = 형식 상자(avcC)가 보일 때까지 모은 앞부분
    async stream(kind, i) {
      const r = await fetch(`${this.url}${sep(this.url)}seg=${kind}&i=${i}&stream=1`);
      if (!r.ok || !r.body) throw new Error(`구간 ${kind}${i}: ${r.status}`);
      const reader = r.body.getReader();
      let head = new Uint8Array(0), done = false;
      while (kind === 'v' && !done && avcCodec(head) === VTYPE && head.length < (1 << 22)) {
        const x = await reader.read();
        done = x.done;
        if (x.value) { const n = new Uint8Array(head.length + x.value.length); n.set(head); n.set(x.value, head.length); head = n; }
      }
      return { reader, head, done };
    }
    want(i) {
      if (i < 0 || i >= this.m.segs || this.dead) return;
      // 화면이 지금 기다리는 구간(재생·찾기 위치)은 영상·음성 모두 흘려받기 — 화면은 두 버퍼가 모두 그 시각을 가져야 프레임을 보인다
      const now = i === this.focus;
      for (const kind of this.m.audio ? ['v', 'a'] : ['v']) {
        // queued = 받아서 붙이기를 기다리거나 붙이는 중(그동안 다시 받지 않는다)
        if (this.have[kind].has(i) || this.inflight.has(`${kind}${i}`) || this.queued.has(`${kind}${i}`)) continue;
        if (now) {
          const k = `${kind}${i}`;
          this.queued.add(k);
          this.stream(kind, i).then((st) => { this.queued.delete(k); this.enqueue(kind, i, null, st); }, (e) => { this.queued.delete(k); this.fail(e); });
          continue;
        }
        this.get(kind, i).then((buf) => this.enqueue(kind, i, buf), (e) => this.fail(e));
      }
    }
    enqueue(kind, i, buf, st) {
      if (this.dead || this.have[kind].has(i)) { st?.reader.cancel().catch(() => {}); return; }
      this.queued.add(`${kind}${i}`);
      this.ops.push({ kind, i, buf, st });
      this.run();
    }
    // 흘려받는 구간 붙이기: 앞부분 → 조각마다. 중간에 끊기면 붙인 것을 지우고 다 만든 파일을 한 번에 받아 붙인다
    async appendStream(sb, op) {
      try {
        if (op.st.head.length) await this.append(sb, op.st.head);
        for (let done = op.st.done; !done && !this.dead;) {
          const x = await op.st.reader.read();
          done = x.done;
          if (x.value?.length) await this.append(sb, x.value);
        }
      } catch (e) {
        if (this.dead || e.name === 'QuotaExceededError') throw e;
        op.st.reader.cancel().catch(() => {});
        const off = sb.timestampOffset, ws = sb.appendWindowStart, we = sb.appendWindowEnd;
        try { sb.abort(); } catch {}
        await this.remove(sb, this.t0(op.i), op.i + 1 < this.m.segs ? this.t0(op.i + 1) : this.m.duration + 1);
        sb.appendWindowEnd = Infinity; sb.appendWindowStart = ws; sb.appendWindowEnd = we; sb.timestampOffset = off;
        await this.append(sb, await this.get(op.kind, op.i));
      }
    }
    // SourceBuffer마다 따로 한 번에 하나(updateend까지 기다림) — 흘려받는 영상이 끝나기를 음성이 기다리지 않게(D-108). 시각 설정은 붙이기 바로 전에
    run() { for (const kind of ['v', 'a']) this.runKind(kind); }
    async runKind(kind) {
      if (this.busy[kind] || this.dead) return;
      this.busy[kind] = true;
      try {
        for (;;) {
          const mine = this.ops.filter((o) => o.kind === kind);
          if (!mine.length || this.dead) break;
          const ct = this.video.currentTime;
          mine.sort((a, b) => Math.abs(this.t0(a.i) - ct) - Math.abs(this.t0(b.i) - ct));
          const op = mine[0];
          this.ops.splice(this.ops.indexOf(op), 1);
          if (this.have[op.kind].has(op.i)) { this.queued.delete(`${op.kind}${op.i}`); continue; }
          const sb = op.kind === 'v' ? this.sbv : this.sba;
          if (op.kind === 'v') {
            sb.appendWindowStart = 0; sb.appendWindowEnd = Infinity;
            sb.timestampOffset = this.t0(op.i);
          } else {
            const a = this.m.audio;
            const start = Math.max(this.t0(op.i) - a.margin, a.first);
            sb.appendWindowEnd = Infinity;
            sb.appendWindowStart = this.t0(op.i);
            sb.appendWindowEnd = op.i + 1 < this.m.segs ? this.t0(op.i + 1) : this.m.duration + 1;
            sb.timestampOffset = start - a.delay;
          }
          if (op.st) await this.appendStream(sb, op);
          else {
            try {
              await this.append(sb, op.buf);
            } catch (e) {
              if (e.name !== 'QuotaExceededError') throw e;
              await this.evict(kind, true);
              await this.append(sb, op.buf);
            }
          }
          this.have[op.kind].add(op.i);
          this.queued.delete(`${op.kind}${op.i}`);
          await this.evict(kind, false);
          this.maybeEnd();
        }
      } catch (e) { this.fail(e); }
      this.busy[kind] = false;
    }
    append(sb, buf) {
      return new Promise((resolve, reject) => {
        const done = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', bad); resolve(); };
        const bad = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', bad); reject(new Error('구간 붙이기 실패')); };
        sb.addEventListener('updateend', done);
        sb.addEventListener('error', bad);
        if (this.ms.readyState === 'ended') { /* 다시 붙이면 열린 상태로 돌아간다 */ }
        sb.appendBuffer(buf);
      });
    }
    remove(sb, a, b) {
      return new Promise((resolve) => { if (b <= a) return resolve(); sb.addEventListener('updateend', resolve, { once: true }); sb.remove(a, b); });
    }
    // 재생 위치에서 먼 구간을 버린다(받은 길이가 MAX_SPAN을 넘거나 브라우저가 거부할 때)
    // 버퍼(kind)마다 따로 — 다른 버퍼가 붙이는 중이어도 건드리지 않는다
    async evict(kind, force) {
      const span = [...this.have[kind]].length * this.segSec;
      if (!force && span <= MAX_SPAN) return;
      const ct = this.video.currentTime;
      const lo = this.segAt(Math.max(0, ct - (force ? 10 : KEEP_BEHIND))), hi = this.segAt(ct + (force ? 30 : KEEP_AHEAD));
      const sb = kind === 'v' ? this.sbv : this.sba;
      if (!sb) return;
      for (const i of [...this.have[kind]]) {
        if (i >= lo && i <= hi) continue;
        await this.remove(sb, this.t0(i), i + 1 < this.m.segs ? this.t0(i + 1) : this.m.duration + 1);
        this.have[kind].delete(i);
      }
    }
    maybeEnd() {
      const last = this.m.segs - 1;
      if (this.ms.readyState !== 'open' || !this.have.v.has(last) || (this.m.audio && !this.have.a.has(last)) || this.ops.length) return;
      if (this.sbv.updating || this.sba?.updating) return;
      try { this.ms.endOfStream(); } catch {}
    }
    tick() {
      if (this.dead || !this.sbv) return;
      const v = this.video, i = (this.focus = this.segAt(v.currentTime));
      this.want(i);
      // 구간 끝 가까이 또는 재생 중이면 다음 구간들
      if (!v.paused || v.currentTime - this.t0(i) > this.segSec - 1.5) for (let n = 1; n <= AHEAD; n++) this.want(i + n);
    }
    fail(e) {
      if (this.dead) return;
      console.warn('구간 재생 실패 — 전체 프록시로 바꿈', e);
      const t = this.video.currentTime;
      this.destroy();
      this.video.src = this.url;
      if (t > 0) this.video.addEventListener('loadedmetadata', () => { this.video.currentTime = t; }, { once: true });
    }
    destroy() {
      this.dead = true;
      for (const e of ['seeking', 'timeupdate', 'waiting', 'play']) this.video.removeEventListener(e, this.onEv);
      URL.revokeObjectURL(this.objUrl);
      players.delete(this.video);
      this.readyResolve?.();
    }
  }

  // video에 프록시 주소를 붙인다. at = 처음 보일 시각(초, 그 구간부터 받음). 같은 주소면 아무것도 하지 않는다
  window.attachProxyVideo = async (video, url, { at = 0 } = {}) => {
    const cur = players.get(video);
    if (video.dataset.proxyUrl === url && (cur || video.getAttribute('src') === url)) return;
    cur?.destroy();
    video.dataset.proxyUrl = url;
    let m = null;
    if (ok) { try { const r = await fetch(`${url}${sep(url)}seg=info`); if (r.ok) m = await r.json(); } catch {} }
    if (video.dataset.proxyUrl !== url) return; // 기다리는 동안 다른 주소로 바뀜
    if (m?.mode !== 'seg') { video.src = url; return; }
    const p = new SegPlayer(video, url, m);
    p.startAt = at;
    players.set(video, p);
  };
  window.detachProxyVideo = (video) => {
    players.get(video)?.destroy();
    delete video.dataset.proxyUrl;
    video.removeAttribute('src');
    video.load();
  };
  window.segPlayerState = (video) => { const p = players.get(video); return p && { segs: p.m.segs, v: [...p.have.v].sort((a, b) => a - b), a: [...p.have.a].sort((a, b) => a - b), pending: p.ops.length, inflight: [...p.inflight.keys()] }; };
})();
