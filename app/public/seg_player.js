// 표시 프록시 구간 재생(D-106). 서버가 ?seg=info에 mode 'seg'로 답하면 MediaSource로 구간(약 5초)을 이어 붙인다:
// 찾기·재생하는 위치의 구간을 먼저 받고, 재생 중에는 앞으로 2구간을 미리 받는다. 'file'이거나 실패하면 예전처럼 video.src = 주소.
// 구간 i: 영상 = 프레임 [i·N, (i+1)·N), 첫 프레임 시각 0 → timestampOffset = i·N/fps (화면의 frame/FPS와 같은 기준).
// 음성 = 구간 앞뒤 여유 포함, 첫 표본은 AAC 지연 뒤 → timestampOffset = (음성 시작 − 지연), append window = [구간 시작, 다음 구간 시작)
// 로 잘라 구간 경계에서 소리가 겹치거나 비지 않는다. 받은 구간이 많아지면 재생 위치에서 먼 부분을 버린다(브라우저 메모리 상한).
// 화면이 기다리는 구간의 영상(첫 화면·먼 탐색)은 서버가 만드는 중에 쓴 조각부터 흘려받아 바로 붙인다(D-108, &stream=1).
// 구간 가운데로 옮기면 그 프레임부터(D-130, &from=F, 15프레임 단위) 받는다 — 구간 앞부분이 다 될 때까지 기다리지 않는다.
// 그렇게 받은 구간은 part(시작 프레임)로 기억하고, 그 앞을 보거나 이어서 재생해 들어올 때 구간 전체를 받는다.
// 다른 곳으로 옮기면 더는 보지 않는 구간의 요청을 끊는다(서버도 그 구간을 멈추고 지금 위치를 먼저 만든다).
(() => {
  const VTYPE = 'video/mp4; codecs="avc1.640028"', ATYPE = 'audio/mp4; codecs="mp4a.40.2"';
  const ok = !!window.MediaSource && MediaSource.isTypeSupported(VTYPE) && MediaSource.isTypeSupported(ATYPE);
  const KEEP_BEHIND = 30, KEEP_AHEAD = 90, MAX_SPAN = 150; // 초
  const AHEAD = 2;
  const STEP = 15, NEAR = 45; // 프레임: 부분 구간 시작 단위, 받는 중인 것을 그대로 기다릴 거리
  const NEXT_SEC = 2.5; // 초: 재생 중 구간 끝이 이보다 가까우면 바로 뒤 구간을 흘려받기 시작한다(D-133 — 2초로는 막 옮긴 자리에서 CPU가 바쁠 때 1초쯤 늦었다)
  const TAIL = 0.35; // 초: 구간 끝이 이보다 가까우면 바로 뒤 구간도 — 브라우저는 뒤 프레임이 몇 개 더 와야 화면을 낸다(부분 구간은 뒤 프레임이 들어 있다)
  const SNAP = 0.1; // 초: 받은 범위 바로 앞으로 옮기면 크롬은 기다리지 않고 범위의 첫 프레임(다른 프레임)을 보인다
  const players = new WeakMap();
  // 옮겨 담은 원본(D-137, m.direct)을 이 브라우저가 열지 못한 주소 — 그 뒤로는 &nodirect=1(다시 압축한 구간)로 받는다
  const noDirect = new Set();
  const VBUF = 100e6; // 바이트: 영상 버퍼에 둘 양(크롬 상한 약 150MB보다 작게)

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
    constructor(video, url, m, orig = url) {
      Object.assign(this, { video, url, orig, m, dead: false, have: { v: new Set(), a: new Set() }, part: { v: new Map(), a: new Map() }, touched: { v: new Set(), a: new Set() }, cover: { v: new Map(), a: new Map() }, lost: 0, streams: new Map(), aborts: new Map(), queued: new Set(), inflight: new Map(), ops: [], busy: { v: false, a: false }, focus: -1 });
      this.segSec = (m.seg_frames * m.fps_den) / m.fps_num;
      // 옮겨 담은 원본(D-137)은 초당 수 MB — 다시 압축한 표시 영상(약 0.6MB)처럼 150초를 두면 브라우저 버퍼가 넘친다. 둘 수 있는 만큼만
      const bps = m.direct && m.bps > 0 ? m.bps : 0;
      this.maxSpan = bps ? Math.max(3 * this.segSec, Math.min(MAX_SPAN, VBUF / bps)) : MAX_SPAN;
      this.keepBehind = bps ? Math.min(KEEP_BEHIND, Math.max(this.segSec, this.maxSpan * 0.3)) : KEEP_BEHIND;
      this.keepAhead = bps ? Math.min(KEEP_AHEAD, Math.max(this.segSec, this.maxSpan * 0.6)) : KEEP_AHEAD;
      this.onErr = () => { if (this.m.direct && this.video.error) this.fail(new Error(`영상 해독 실패(${this.video.error.code})`)); };
      video.addEventListener('error', this.onErr);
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
    frames(i) { return Math.min(this.m.seg_frames, this.m.frames ? this.m.frames - i * this.m.seg_frames : this.m.seg_frames); }
    // 시각 t가 구간 i의 몇 번째 프레임인지(없는 끝 프레임은 마지막 프레임)
    need(i, t) { return Math.max(0, Math.min(this.frames(i) - 1, Math.floor(((t - this.t0(i)) * this.m.fps_num) / this.m.fps_den + 1e-3))); }
    at(i, from) { return this.t0(i) + (from * this.m.fps_den) / this.m.fps_num; }
    async open() {
      try {
        this.ms.duration = this.m.duration;
        const t = this.video.currentTime || this.startAt || 0, i = (this.focus = this.segAt(t));
        // 첫 구간은 다 만들기를 기다리지 않고 앞 조각부터 붙인다(D-108) — 형식(avcC)이 보일 때까지만 먼저 읽는다
        const st = await this.stream('v', i, this.need(i, t));
        if (this.dead) { st.cancel(); return; }
        const type = avcCodec(st.head);
        if (this.m.direct && !MediaSource.isTypeSupported(type)) { st.cancel(); throw new Error(`이 브라우저가 열지 못하는 형식: ${type}`); }
        this.sbv = this.ms.addSourceBuffer(type);
        this.sbv.mode = 'segments';
        if (this.m.audio) { this.sba = this.ms.addSourceBuffer(ATYPE); this.sba.mode = 'segments'; }
        this.enqueue('v', i, null, st);
        this.want(i, this.need(i, t));
        this.readyResolve();
        this.tick();
      } catch (e) { this.fail(e); }
    }
    async get(kind, i, ahead = 0) {
      const k = `${kind}${i}`;
      if (!this.inflight.has(k)) {
        const ac = new AbortController();
        this.aborts.set(k, ac);
        const p = fetch(`${this.url}${sep(this.url)}seg=${kind}&i=${i}${ahead ? `&ahead=${ahead}` : ''}`, { signal: ac.signal }).then(async (r) => {
          if (!r.ok) throw new Error(`구간 ${kind}${i}: ${r.status}`);
          return r.arrayBuffer();
        }).finally(() => { if (this.inflight.get(k) === p) { this.inflight.delete(k); this.aborts.delete(k); } }); // 끊고 새로 받는 것은 지우지 않는다
        this.inflight.set(k, p);
      }
      return this.inflight.get(k);
    }
    // 만드는 중인 구간을 조각이 생기는 대로 받는다(D-108). head = 형식 상자(avcC)가 보일 때까지 모은 앞부분
    // need = 보려는 프레임 → 그 프레임이 든 15프레임 묶음부터(D-130). 실제 시작은 서버가 X-Seg-From으로 알린다(구간 전체가 있으면 0)
    async stream(kind, i, need = 0) {
      const k = `${kind}${i}`, ac = new AbortController();
      // 보려는 프레임보다 적어도 한 프레임 앞에서 시작(브라우저 시각은 마이크로초로 잘려 경계 바로 앞이 될 수 있다).
      // 프레임 수를 모르는 안내(보정 영상 조각)는 구간 처음부터
      const from = this.m.frames ? Math.floor(Math.max(0, need - 1) / STEP) * STEP : 0;
      const st = { kind, i, from, head: new Uint8Array(0), done: false, cancelled: false, cancel: () => { st.cancelled = true; ac.abort(); if (this.streams.get(k) === st) this.streams.delete(k); } };
      this.streams.set(k, st);
      try {
        const open = (f) => fetch(`${this.url}${sep(this.url)}seg=${kind}&i=${i}&stream=1${f ? `&from=${f}` : ''}`, { signal: ac.signal });
        let r = await open(from);
        if (!r.ok && from) r = await open(0);
        if (!r.ok || !r.body) throw new Error(`구간 ${kind}${i}: ${r.status}`);
        st.from = Number(r.headers.get('X-Seg-From')) || 0;
        st.reader = r.body.getReader();
        while (kind === 'v' && !st.done && avcCodec(st.head) === VTYPE && st.head.length < (1 << 22)) {
          const x = await st.reader.read();
          st.done = x.done;
          if (x.value) { const n = new Uint8Array(st.head.length + x.value.length); n.set(st.head); n.set(x.value, st.head.length); st.head = n; }
        }
        return st;
      } catch (e) { if (this.streams.get(k) === st) this.streams.delete(k); throw e; }
    }
    // need = 지금 보려는 프레임(화면이 기다리는 구간), null = 미리 받기(구간 전체)
    want(i, need = null, ahead = 1) {
      if (i < 0 || i >= this.m.segs || this.dead) return;
      // 화면이 지금 기다리는 구간(재생·찾기 위치)은 영상·음성 모두 흘려받기 — 화면은 두 버퍼가 모두 그 시각을 가져야 프레임을 보인다
      for (const kind of this.m.audio ? ['v', 'a'] : ['v']) {
        const k = `${kind}${i}`;
        if (this.have[kind].has(i) || this.queued.has(k)) continue; // queued = 받아서 붙이기를 기다리거나 붙이는 중(그동안 다시 받지 않는다)
        if (need != null) {
          if (this.part[kind].get(i) < need) continue; // 보려는 곳부터 끝까지 이미 있음
          // 미리 받던 중이어도 흘려받는다(먼저 온 쪽을 쓴다) — 다 만들 때까지 기다리지 않게
          this.queued.add(k);
          this.stream(kind, i, need).then((st) => { if (st.cancelled) return; this.queued.delete(k); this.enqueue(kind, i, null, st); }, (e) => { if (e.name === 'AbortError') return; this.queued.delete(k); this.fail(e); });
          continue;
        }
      }
      if (need == null) this.fetchAhead(i, ahead);
    }
    // 미리 받기는 한 번에 요청 하나만(D-132): 브라우저는 한 서버에 연결을 6개까지만 연다. 만드는 데 몇 초 걸리는 구간(P2)을 영상·소리 × 2구간씩 기다리면
    // 연결이 다 차서 지금 볼 영상과 보정음 요청이 6~7초씩 줄을 섰다. 영상과 소리는 서버가 함께 만들므로 영상을 받은 뒤 소리는 바로 온다.
    // 뒤 구간을 미리 만드는 일은 서버가 스스로 한다(요청하지 않아도 이어 만든다)
    async fetchAhead(i, ahead) {
      if (this.aheadBusy) return;
      const kinds = (this.m.audio ? ['v', 'a'] : ['v']).filter((k) => !this.have[k].has(i) && !this.queued.has(`${k}${i}`));
      if (!kinds.length) return;
      this.aheadBusy = true;
      try { for (const k of kinds) if (!this.have[k].has(i) && !this.queued.has(`${k}${i}`)) this.enqueue(k, i, await this.get(k, i, ahead)); }
      catch (e) { if (e.name !== 'AbortError') this.fail(e); }
      this.aheadBusy = false;
      if (!this.dead) this.tick();
    }
    left(i) { return this.t0(i) + this.segSec - this.video.currentTime; }
    buffered(kind, t) { const b = (kind === 'v' ? this.sbv : this.sba)?.buffered; for (let n = 0; n < (b?.length || 0); n++) if (b.start(n) <= t && t < b.end(n)) return true; return false; }
    // 구간 i가 실제 버퍼에 들어 있는 길이(초)
    covered(kind, i) {
      const b = (kind === 'v' ? this.sbv : this.sba)?.buffered, t0 = this.t0(i), t1 = this.t0(i + 1);
      let s = 0;
      for (let n = 0; n < (b?.length || 0); n++) s += Math.max(0, Math.min(t1, b.end(n)) - Math.max(t0, b.start(n)));
      return s;
    }
    // 크롬은 버퍼가 차면(영상 150MB — 표시 영상 약 45초) 붙이는 중에 먼 부분을 알리지 않고 지운다. 받았다는 기록만 남으면 그 자리로 돌아갔을 때
    // 다시 받지 않아 화면이 끝없이 기다린다(D-133) — 붙였을 때보다 줄어든 구간은 받지 않은 것으로 되돌린다
    checkLost() {
      for (const kind of this.sba ? ['v', 'a'] : ['v']) for (const [i, was] of [...this.cover[kind]]) {
        if (this.queued.has(`${kind}${i}`) || this.covered(kind, i) > was - 0.1) continue;
        this.cover[kind].delete(i); this.have[kind].delete(i); this.part[kind].delete(i);
        this.lost++;
      }
    }
    // 흘려받는 중인 구간이 지금 어디까지 왔는지(구간 안 프레임)
    reached(st) {
      const sb = st.kind === 'v' ? this.sbv : this.sba, b = sb?.buffered, t = this.at(st.i, st.from);
      for (let n = 0; n < (b?.length || 0); n++) if (b.start(n) <= t + 0.1 && t < b.end(n)) return Math.max(st.from, this.need(st.i, b.end(n)));
      return st.from;
    }
    // 옮긴 뒤(D-130): 보지 않게 된 구간의 요청을 끊는다. 같은 구간이어도 보려는 프레임 앞부터가 아니거나 한참 뒤면 그 위치부터 다시 받는다
    dropStale(i, need) {
      for (const [k, st] of [...this.streams]) {
        if (st.i === i + 1 && !st.from && (!this.video.paused || this.left(i) < TAIL)) continue; // 이어 보일 바로 뒤 구간
        if (st.i === i && (st.from < need || !st.from) && (need - this.reached(st) <= NEAR || !this.m.frames || this.buffered(st.kind, this.video.currentTime))) continue;
        st.cancel();
        this.queued.delete(k);
        const q = this.ops.findIndex((o) => o.st === st);
        if (q >= 0) this.ops.splice(q, 1);
      }
      for (const [k, ac] of [...this.aborts]) {
        const j = Number(k.slice(1));
        if (j < i || j > i + AHEAD) { ac.abort(); this.inflight.delete(k); this.aborts.delete(k); }
      }
    }
    enqueue(kind, i, buf, st) {
      if (this.dead || this.have[kind].has(i)) { st?.cancel(); return; }
      this.queued.add(`${kind}${i}`);
      this.ops.push({ kind, i, buf, st });
      this.run();
    }
    // 붙이기 전 시각 설정. from = 구간 안 시작 프레임
    place(sb, kind, i, from) {
      sb.appendWindowStart = 0; sb.appendWindowEnd = Infinity;
      if (kind === 'v') { sb.timestampOffset = this.at(i, from); return; }
      const a = this.m.audio;
      // 부분 구간은 다음 구간 앞부분(part_over)까지 들어 있다. 영상은 다음 구간을 붙일 때 그것으로 바뀌지만, 소리는 바꾸지 않고 그 끝에서 이어 붙인다 —
      // 재생 중에 겹친 소리를 다음 구간 것으로 바꾸면 크롬이 소리를 3.5~11ms 밀어 냈다(녹음해 확인, D-131)
      const t0 = this.t0(i), b = sb.buffered;
      let start = this.at(i, from);
      if (!from) for (let n = 0; n < b.length; n++) if (b.start(n) < t0 - 0.05 && b.end(n) > t0 && b.end(n) < this.at(i, (this.m.part_over || 0) + 3)) start = b.end(n);
      sb.appendWindowStart = start;
      sb.appendWindowEnd = i + 1 < this.m.segs ? this.at(i + 1, from ? this.m.part_over || 0 : 0) : this.m.duration + 1;
      sb.timestampOffset = Math.max(this.at(i, from) - a.margin, a.first) - a.delay;
    }
    // 흘려받는 구간 붙이기: 앞부분 → 조각마다. 중간에 끊기면 붙인 것을 지우고 다 만든 파일을 한 번에 받아 붙인다
    // 결과 = 끝까지 붙였으면 시작 프레임, 화면이 떠나 끊었으면 null(붙인 만큼은 버퍼에 남고, 다시 보면 새로 받는다)
    async appendStream(sb, op) {
      const { st } = op;
      try {
        // 버퍼가 차면(옮겨 담은 원본, D-137) 재생 위치에서 먼 부분을 버리고 그 조각을 다시 붙인다
        const put = async (buf) => {
          try { await this.append(sb, buf); } catch (e) {
            if (e.name !== 'QuotaExceededError') throw e;
            await this.evict(op.kind, true);
            await this.append(sb, buf);
          }
        };
        if (st.head.length) await put(st.head);
        for (let done = st.done; !done && !this.dead && !st.cancelled;) {
          const x = await st.reader.read();
          done = x.done;
          if (x.value?.length && !st.cancelled) await put(x.value);
        }
        if (!st.cancelled) return st.from;
      } catch (e) {
        if (!st.cancelled) {
          if (this.dead || e.name === 'QuotaExceededError') throw e;
          st.cancel();
          try { sb.abort(); } catch {}
          await this.remove(sb, this.t0(op.i), op.i + 1 < this.m.segs ? this.t0(op.i + 1) : this.m.duration + 1);
          this.part[op.kind].delete(op.i);
          this.place(sb, op.kind, op.i, 0);
          await this.append(sb, await this.get(op.kind, op.i));
          return 0;
        }
      }
      try { sb.abort(); } catch {} // 조각 중간에서 끊겼을 수 있다 — 다음 붙이기가 새 조각부터 읽게
      return null;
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
          this.place(sb, op.kind, op.i, op.st?.from || 0);
          this.touched[op.kind].add(op.i);
          let from = 0;
          if (op.st) {
            try { from = await this.appendStream(sb, op); } finally { if (this.streams.get(`${op.kind}${op.i}`) === op.st) this.streams.delete(`${op.kind}${op.i}`); }
            if (from == null) { this.part[kind].delete(op.i); continue; } // 끊음(덮어쓰다 만 자리에 틈이 생겼을 수 있어 part도 버림) — queued는 끊을 때 지웠다(그새 새 요청이 다시 넣었을 수 있다)
          } else {
            try {
              await this.append(sb, op.buf);
            } catch (e) {
              if (e.name !== 'QuotaExceededError') throw e;
              await this.evict(kind, true);
              await this.append(sb, op.buf);
            }
          }
          if (from) this.part[op.kind].set(op.i, Math.min(from, this.part[op.kind].get(op.i) ?? from));
          else { this.have[op.kind].add(op.i); this.part[op.kind].delete(op.i); }
          this.cover[op.kind].set(op.i, this.covered(op.kind, op.i));
          this.queued.delete(`${op.kind}${op.i}`);
          await this.evict(kind, false);
          this.maybeEnd();
          if (this.video.seeking) this.tick(); // 이 구간만으로 화면이 나오지 않으면(구간 끝) 바로 뒤 구간을
        }
      } catch (e) { this.fail(e); }
      this.busy[kind] = false;
    }
    fix() {
      const t = this.snapped;
      if (t == null || this.dead || !this.buffered('v', t)) return;
      this.snapped = null;
      if (this.video.paused && this.video.currentTime === t) this.video.currentTime = t;
    }
    append(sb, buf) {
      return new Promise((resolve, reject) => {
        const done = () => { sb.removeEventListener('updateend', done); sb.removeEventListener('error', bad); this.fix(); resolve(); };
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
      const span = this.touched[kind].size * this.segSec;
      if (!force && span <= this.maxSpan) return;
      const ct = this.video.currentTime;
      const lo = this.segAt(Math.max(0, ct - (force ? Math.min(10, this.keepBehind) : this.keepBehind))), hi = this.segAt(ct + (force ? Math.min(30, this.keepAhead) : this.keepAhead));
      const sb = kind === 'v' ? this.sbv : this.sba;
      if (!sb) return;
      for (const i of [...this.touched[kind]]) {
        if (i >= lo && i <= hi) continue;
        await this.remove(sb, this.t0(i), i + 1 < this.m.segs ? this.t0(i + 1) : this.m.duration + 1);
        this.have[kind].delete(i);
        this.part[kind].delete(i);
        this.cover[kind].delete(i);
        this.touched[kind].delete(i);
      }
    }
    holds(kind, i) { return this.have[kind].has(i) || this.part[kind].has(i); }
    maybeEnd() {
      const last = this.m.segs - 1;
      if (this.ms.readyState !== 'open' || !this.holds('v', last) || (this.m.audio && !this.holds('a', last)) || this.ops.length) return;
      if (this.sbv.updating || this.sba?.updating) return;
      try { this.ms.endOfStream(); } catch {}
    }
    tick() {
      if (this.dead || !this.sbv) return;
      this.checkLost();
      const v = this.video, i = (this.focus = this.segAt(v.currentTime)), need = this.need(i, v.currentTime);
      if (v.seeking) {
        this.dropStale(i, need);
        // 크롬이 범위의 첫 프레임으로 대신 보인 자리 — 그 프레임이 오면 다시 찾는다(fix)
        const b = this.sbv.buffered, t = v.currentTime;
        this.snapped = null;
        for (let n = 0; n < b.length; n++) if (t < b.start(n) && b.start(n) - t < SNAP) this.snapped = t;
      }
      this.want(i, need);
      // 구간 끝 가까이 또는 재생 중이면 다음 구간들. 재생 중 남은 것이 NEXT_SEC가 안 되면 바로 뒤 구간은 지금 구간과 함께 만든다
      const left = this.left(i);
      // 지금 위치가 이미 보이면 뒤 구간도 만드는 중에 흘려받는다(미리 받던 것은 다 될 때까지 붙일 수 없다)
      if (left < TAIL && this.have.v.has(i)) this.want(i + 1, 0);
      else if (!v.paused && left < NEXT_SEC && this.buffered('v', v.currentTime) && (!this.m.audio || this.buffered('a', v.currentTime))) this.want(i + 1, 0);
      if (!v.paused || left < 1.5) for (let n = 1; n <= AHEAD; n++) this.want(i + n, null, n); // 남은 것이 NEXT_SEC가 안 되면 위에서 흘려받는다. 지금 위치가 아직 보이지 않으면 뒤 구간은 서버에서 기다린다(함께 만들면 첫 화면이 2배 늦다, D-132)
    }
    fail(e) {
      if (this.dead) return;
      // 그새 다른 플레이어가 이 영상을 가져갔다(같은 영상에 붙이기가 겹침) — 형식 문제가 아니다. 예전에는 이것을 '못 연다'로 보고
      // 그 주소를 계속 다시 압축한 구간으로 보내거나(D-137) 클립 전체를 다시 압축하는 주소로 바꿨다(D-138에서 찾음)
      if (players.get(this.video) !== this || this.video.src !== this.objUrl) { this.destroy(); return; }
      const t = this.video.currentTime;
      if (this.m.direct) {
        // 옮겨 담은 원본을 이 브라우저가 열지 못함(D-137) — 같은 주소를 다시 압축한 구간으로
        console.warn('옮겨 담은 원본을 열지 못해 다시 압축한 구간으로 바꿈', e);
        noDirect.add(this.orig);
        const { video, orig } = this;
        this.destroy();
        delete video.dataset.proxyUrl;
        window.attachProxyVideo(video, orig, { at: t });
        return;
      }
      console.warn('구간 재생 실패 — 전체 프록시로 바꿈', e);
      this.destroy();
      this.video.src = this.url;
      if (t > 0) this.video.addEventListener('loadedmetadata', () => { this.video.currentTime = t; }, { once: true });
    }
    destroy() {
      this.dead = true;
      for (const st of [...this.streams.values()]) st.cancel();
      for (const ac of this.aborts.values()) ac.abort();
      for (const e of ['seeking', 'timeupdate', 'waiting', 'play']) this.video.removeEventListener(e, this.onEv);
      this.video.removeEventListener('error', this.onErr);
      URL.revokeObjectURL(this.objUrl);
      if (players.get(this.video) === this) players.delete(this.video);
      this.readyResolve?.();
    }
  }

  // video에 프록시 주소를 붙인다. at = 처음 보일 시각(초, 그 구간부터 받음). 같은 주소면 아무것도 하지 않는다
  window.attachProxyVideo = async (video, url, { at = 0 } = {}) => {
    const cur = players.get(video);
    if (video.dataset.proxyUrl === url && (cur || video.getAttribute('src') === url || attaching.get(video)?.url === url)) return; // 같은 주소를 붙이는 중이면 그것을 기다린다
    cur?.destroy();
    video.dataset.proxyUrl = url;
    const job = { url };
    attaching.set(video, job);
    try { await attachRun(video, url, at, job); } finally { if (attaching.get(video) === job) attaching.delete(video); }
  };
  // 같은 영상에 붙이기가 겹치면(안내를 기다리는 동안 같은 주소로 또 부름) 예전에는 플레이어가 둘 생겨 서로의 MediaSource를 닫았다(D-138)
  const attaching = new WeakMap();
  async function attachRun(video, url, at, job) {
    let m = null;
    const eff = noDirect.has(url) ? `${url}${sep(url)}nodirect=1` : url; // 이 브라우저가 옮겨 담은 원본을 열지 못한 주소(D-137)
    // 안내 요청이 한 번 실패했다고 바로 이 주소를 통째로 열지 않는다(D-138): 서버가 클립 전체를 다시 압축하기 시작한다 — 세 번까지
    for (let k = 0; ok && !m && k < 3; k++) {
      if (k) await new Promise((r) => setTimeout(r, 400 * k));
      if (attaching.get(video) !== job) return;
      try { const r = await fetch(`${eff}${sep(eff)}seg=info`); if (r.ok) m = await r.json(); else if (r.status < 500) break; } catch {}
    }
    if (attaching.get(video) !== job || video.dataset.proxyUrl !== url) return; // 기다리는 동안 다른 주소(또는 다시 붙이기)로 바뀜
    players.get(video)?.destroy();
    if (m?.mode !== 'seg') { window.fieldView?.(video, null); video.src = url; return; }
    const p = new SegPlayer(video, eff, m, url);
    p.startAt = at;
    players.set(video, p);
    window.fieldView?.(video, m.fields || null); // 옮겨 담은 인터레이스 원본은 첫 필드로(D-138, field_view.js)
  }
  window.detachProxyVideo = (video) => {
    attaching.delete(video);
    players.get(video)?.destroy();
    window.fieldView?.(video, null);
    delete video.dataset.proxyUrl;
    video.removeAttribute('src');
    video.load();
  };
  // 재생 중 화면이 소리보다 뒤처졌을 때: 소리 위치 t가 아직 오지 않았고 곧 이어 올 자리면 true — 옮기지 말고 이어 재생해야 한다(D-133).
  // 옮기면 만들던 것을 버리고 그 자리부터 다시 만들어 화면이 몇 초 멈췄다
  window.segComing = (video, t) => {
    const p = players.get(video);
    if (!p || video.paused || !p.sbv) return false;
    const d = t - video.currentTime;
    return d > 0 && d < 4 && !p.buffered('v', t);
  };
  window.segPlayerState = (video) => { const p = players.get(video); return p && { segs: p.m.segs, v: [...p.have.v].sort((a, b) => a - b), a: [...p.have.a].sort((a, b) => a - b), part: { v: [...p.part.v], a: [...p.part.a] }, pending: p.ops.length, inflight: [...p.inflight.keys()], lost: p.lost }; };
})();
