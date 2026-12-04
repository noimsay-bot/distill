// 편집 모드 — 모니터 하나(소스 클립 / 타임라인 재생)와 컷편집 타임라인(V1 + 오디오 채널 트랙).
// 클립 = 빈 샷의 구간 { id, name, kind, in, out, restored? } (샷 기준 프레임, out 포함). 타임라인은 빈틈 없이 이어 붙인다(리플).
// restored = 복구 결과 연결(/api/sequence/restored): 그 클립은 원본 대신 복구 렌더 파일을 같은 in/out으로 쓴다(원본은 그대로).
// 재생은 프록시(P2 PROXY·LRV 등)로 하고, 출력(MPEG-2)은 /api/sequence/build가 원본으로 MLT를 만들어 렌더한다.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const api = async (path, body) => {
    const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) { const e = new Error(j.error || r.statusText); Object.assign(e, j); throw e; }
    return j;
  };
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  const FPS = 30000 / 1001;
  const tc = (frames) => {
    const f = Math.max(0, Math.round(frames)), fps = 30;
    const s = Math.floor(f / FPS), ff = Math.floor(f - s * FPS + 1e-6);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${p2(Math.floor(s / 3600))}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}:${p2(Math.min(fps - 1, ff))}`;
  };
  const shotOf = (name) => window.binShots?.().find((s) => s.name === name);
  // 클립이 재생할 미디어: 복구 결과가 연결되면 그 파일의 프록시(음성만 복구한 결과는 샷 영상 + 복구 음성), 아니면 샷 프록시
  const media = (c) => {
    const k = c.restored?.sha256.slice(0, 16);
    if (!k) return { key: c.name, url: `/api/proxy/${c.name}` };
    return c.restored.has_video ? { key: 'r' + k, url: `/api/restored-proxy/${k}` } : { key: `r${k}_${c.name}`, url: `/api/restored-proxy/${k}?shot=${encodeURIComponent(c.name)}${c.restored.audio_delay_samples ? `&delay=${c.restored.audio_delay_samples}` : ''}` };
  };

  // ---------------------------------------------------------------- 시퀀스 상태 + 되돌리기
  const Q = { clips: store.get('nrs.seq', []), sel: null, t: 0, undo: [], redo: [], zoom: 1, scroll: 0, src: null, srcIn: null, srcOut: null, mon: 'tl', playing: false };
  let nextId = Math.max(0, ...Q.clips.map((c) => c.id || 0)) + 1;
  // 오디오 트랙(채널) 상태: mute = 음소거(출력에 무음으로, 재생도 끔), off = 비활성(출력 배치에서 빼고 같은 역할 채널로 대신)
  const T = store.get('nrs.tracks', null) || { mute: [false, false, false, false], off: [false, false, false, false] };
  const saveTracks = () => { store.set('nrs.tracks', T); applyMonitorGains(); draw(); };
  const len = (c) => c.out - c.in + 1;
  // 구간 복구 결과(D-109): 복구 파일 0초 = 샷 프레임 range.in — 재생 미디어 안 위치 = 샷 프레임 − off
  //   음성만 구간 결과(D-119)는 shift 0(영상은 샷 그대로, 음성을 늦춰 샷 길이로)
  const off = (c) => c?.restored?.shift ?? c?.restored?.range?.in ?? 0;
  const inRange = (c, r) => !r || (c.in >= r.in && c.out < r.out);
  const total = () => Q.clips.reduce((s, c) => s + len(c), 0);
  const startOf = (i) => Q.clips.slice(0, i).reduce((s, c) => s + len(c), 0);
  const at = (t) => {
    let s = 0;
    for (let i = 0; i < Q.clips.length; i++) {
      const L = len(Q.clips[i]);
      if (t < s + L) return { i, clip: Q.clips[i], local: t - s, start: s };
      s += L;
    }
    return null;
  };
  function commit(label) {
    Q.undo.push(JSON.stringify(Q.clips));
    if (Q.undo.length > 200) Q.undo.shift();
    Q.redo = [];
    void label;
  }
  function changed() {
    store.set('nrs.seq', Q.clips);
    Q.t = Math.min(Q.t, Math.max(0, total() - 1));
    $('seqInfo').textContent = `${Q.clips.length}개 · ${tc(total())}`;
    $('exportBtn').disabled = !Q.clips.length;
    window.binOnTimeline?.();
    draw();
    if (Q.mon === 'tl' && !Q.playing) showTimelineFrame();
  }
  function undo() { if (!Q.undo.length) return; Q.redo.push(JSON.stringify(Q.clips)); Q.clips = JSON.parse(Q.undo.pop()); Q.sel = null; changed(); }
  function redo() { if (!Q.redo.length) return; Q.undo.push(JSON.stringify(Q.clips)); Q.clips = JSON.parse(Q.redo.pop()); Q.sel = null; changed(); }
  function addClip(shot, a = 0, b = shot.frames - 1, index = Q.clips.length) {
    commit('add');
    const kind = window.binKindOf?.(shot) || 'sketch';
    Q.clips.splice(index, 0, { id: nextId++, name: shot.name, kind, in: a, out: b, label: shot.label, frames: shot.frames });
    Q.sel = Q.clips[index].id;
    changed();
  }
  function cutAtPlayhead() {
    const h = at(Q.t);
    if (!h || h.local === 0) return;
    commit('cut');
    const c = h.clip;
    const b = { ...c, id: nextId++, in: c.in + h.local };
    c.out = c.in + h.local - 1;
    Q.clips.splice(h.i + 1, 0, b);
    Q.sel = b.id;
    changed();
  }
  function deleteSel() {
    const i = Q.clips.findIndex((c) => c.id === Q.sel);
    if (i < 0) return;
    commit('delete');
    Q.clips.splice(i, 1);
    Q.sel = Q.clips[Math.min(i, Q.clips.length - 1)]?.id ?? null;
    changed();
  }
  window.seqSelectedShot = () => Q.clips.find((c) => c.id === Q.sel)?.name || null;
  // range = 구간 복구 결과의 샷 프레임 [in, out) — 그 안에 다 들어가는 클립만 센다
  window.seqClipCount = (name, range) => Q.clips.filter((c) => c.name === name && inRange(c, range)).length;
  // 복구 결과를 그 샷의 클립에 넣는다(in/out 그대로, 되돌리기 가능). 구간 결과는 그 구간 안 클립만. 반환: 바뀐 클립 수
  window.seqSetRestored = (name, link) => {
    const list = Q.clips.filter((c) => c.name === name && inRange(c, link.range));
    if (!list.length) return 0;
    commit('restored');
    for (const c of list) c.restored = link;
    changed();
    return list.length;
  };
  function originalSel() {
    const c = Q.clips.find((x) => x.id === Q.sel);
    if (!c?.restored) return;
    commit('original');
    delete c.restored;
    changed();
  }
  window.seqHasClips = () => Q.clips.length > 0;
  window.seqHasShot = (name) => Q.clips.some((c) => c.name === name);
  // 빈의 "자동 정렬": 싱크 → 스케치 순서, 스케치는 흔들림 컷 적용
  window.seqAutoArrange = (items) => {
    commit('arrange');
    Q.clips = items.map((it) => ({ id: nextId++, name: it.shot.name, kind: it.kind, in: it.in, out: it.out, label: it.shot.label, frames: it.shot.frames }));
    Q.sel = null;
    Q.t = 0;
    changed();
  };
  // 출력 전에 서버에 시퀀스를 넘겨 MLT를 만든다
  window.seqBuild = () => api('/api/sequence/build', { clips: Q.clips.map((c) => ({ name: c.name, kind: c.kind, in: c.in, out: c.out, restored: c.restored })), tracks: T });
  // 빈이 바뀌면 없는 샷의 클립을 알린다(지우지 않음)
  window.seqOnCard = () => {
    const missing = Q.clips.filter((c) => !shotOf(c.name)).length;
    if (missing) $('exStatus').textContent = `타임라인의 클립 ${missing}개가 지금 빈에 없습니다. 같은 카드·폴더를 불러오거나 그 클립을 지우세요.`;
    draw();
  };

  // ---------------------------------------------------------------- 모니터: 소스(왼쪽 위, 빈에서 고른 클립) / 프로그램(가운데 위, 타임라인)
  // 프로그램 영상은 둘이다: 보이는 쪽(video)과 숨은 쪽. 타임라인 재생 중에는 숨은 쪽에 다음 클립을 미리 불러 찾아 두고 경계에서 바꿔 보인다
  // 소스 모니터는 영상 하나(srcVid). Q.mon = 재생·화살표·I/O 키가 향하는 모니터('src' | 'tl') — 그 패널을 누르면 바뀐다
  const vids = [$('monVideo'), $('monVideo2')];
  const srcVid = $('srcMonVideo');
  let video = vids[0];
  const other = () => (video === vids[0] ? vids[1] : vids[0]);
  function showVid(v) {
    if (v === video) return;
    v.style.visibility = '';
    video.style.visibility = 'hidden';
    video.pause();
    video = v;
  }
  function setMon(m, { show = true } = {}) {
    if (Q.mon !== m) stopPlay();
    Q.mon = m;
    document.querySelectorAll('#pSource, #pMonitor').forEach((p) => p.classList.toggle('focus', p.id === (m === 'src' ? 'pSource' : 'pMonitor')));
    document.body.dataset.mon = m;
    document.querySelectorAll('.montabs button').forEach((b) => b.classList.toggle('on', b.dataset.mon === m));
    if (!show) return;
    if (m === 'tl') showTimelineFrame(); else showSource();
  }
  $('pSource').addEventListener('pointerdown', () => { if (Q.mon !== 'src') setMon('src', { show: false }); });
  $('pMonitor').addEventListener('pointerdown', () => { if (Q.mon !== 'tl') setMon('tl', { show: false }); });
  document.querySelectorAll('.montabs button').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); setMon(b.dataset.mon); }));
  window.seqSetMon = setMon;
  // at = 처음 보일 프레임: 구간 재생(seg_player.js, D-106)이면 그 구간부터 받는다
  function loadName(m, v = video, at = 0) {
    return new Promise((resolve) => {
      if (v.dataset.name === m.key && v.readyState >= 1) return resolve();
      v.dataset.name = m.key;
      v.onloadedmetadata = () => resolve();
      v.onerror = () => resolve();
      window.attachProxyVideo(v, m.url, { at: at / FPS });
    });
  }
  // 찾기가 끝나(그 프레임이 준비되어) seeked가 오면 풀린다. 오지 않아도 2초 뒤 풀린다
  function seekTo(v, frame) {
    return new Promise((resolve) => {
      const done = () => { v.removeEventListener('seeked', done); resolve(); };
      v.addEventListener('seeked', done);
      v.currentTime = Math.max(0, frame / FPS + 0.001);
      setTimeout(done, 2000);
    });
  }
  async function seekVideo(m, frame) {
    await loadName(m, video, frame);
    video.currentTime = Math.max(0, frame / FPS + 0.001);
  }
  async function showTimelineFrame() {
    const h = at(Q.t);
    $('monEmpty').style.display = h ? 'none' : '';
    $('monTc').textContent = tc(Q.t);
    $('monName').textContent = h ? `${h.i + 1}. ${h.clip.label} · ${tc(h.clip.in + h.local)}` : '';
    if (h) await seekVideo(media(h.clip), h.clip.in + h.local - off(h.clip));
    draw();
  }
  // 고른 클립에 잠깐 머물면 복구로 열 준비(P2 음성 합치기)를 뒤에서 — 복구를 누를 때 기다림을 줄인다(D-132)
  let warmTimer = 0;
  const warmed = new Set();
  const warmRestore = (name) => {
    clearTimeout(warmTimer);
    if (name && !warmed.has(name)) warmTimer = setTimeout(() => { warmed.add(name); api('/api/restore/warm-shot', { name }).catch(() => warmed.delete(name)); }, 1200);
  };
  window.onBinSelect = (shot) => {
    if (window.getMode?.() === 'restore') return;
    warmRestore(shot.name);
    Q.src = shot;
    Q.srcIn = 0;
    Q.srcOut = shot.frames - 1;
    setMon('src');
  };
  // 소스 모니터 프레임 이동(스크럽·화살표·처음/끝): 클립 범위 안에서
  async function seekSource(frame) {
    const s = Q.src;
    if (!s) return;
    const f = Math.max(0, Math.min(s.frames - 1, Math.round(frame)));
    // 위치는 바로 정한다 — 영상(프록시)을 아직 불러오는 중이어도 I/O·시간코드는 고른 프레임 기준(영상이 준비되면 그 자리로)
    Q.srcPos = f;
    showSourcePos(f);
    await loadName(media(s), srcVid, f);
    if (Q.srcPos === f) srcVid.currentTime = f / FPS + 0.001;
  }
  function showSourcePos(f = srcFrame()) {
    $('srcTc').textContent = tc(f);
    const sc = $('srcScrub');
    if (!sc.dataset.drag) sc.value = f;
  }
  // 빈 폴더 보기의 Shift+Enter: 고른 클립을 타임라인 끝(또는 index)에 순서대로 — 되돌리기 한 번
  window.seqAddClips = (shots, index = Q.clips.length) => {
    if (!shots.length) return;
    commit('add');
    shots.forEach((shot, k) => Q.clips.splice(index + k, 0, { id: nextId++, name: shot.name, kind: window.binKindOf?.(shot) || 'sketch', in: 0, out: shot.frames - 1, label: shot.label, frames: shot.frames }));
    Q.sel = Q.clips[index + shots.length - 1].id;
    Q.t = startOf(index);
    changed();
  };
  window.onBinOpen = (shot) => {
    if (window.getMode?.() === 'restore') return window.openShotForRestore(shot.name);
    addClip(shot);
  };
  async function showSource() {
    const s = Q.src;
    $('srcEmpty').style.display = s ? 'none' : '';
    $('srcName').textContent = s ? s.label : '';
    $('srcScrub').max = s ? s.frames - 1 : 0;
    showSourceInfo();
    if (s) await seekSource(Q.srcIn);
  }
  // 소스 위치: 재생 중이면 영상 시각, 멈춰 있으면 마지막으로 고른 프레임(Q.srcPos)
  const srcFrame = () => (Q.playing && Q.mon === 'src' ? Math.round(srcVid.currentTime * FPS) : Q.srcPos ?? 0);
  $('srcIn').onclick = () => { if (!Q.src) return; Q.srcIn = Math.min(srcFrame(), Q.srcOut); showSourceInfo(); };
  $('srcOut').onclick = () => { if (!Q.src) return; Q.srcOut = Math.max(srcFrame(), Q.srcIn); showSourceInfo(); };
  // 구간 표시: 스크럽 막대 배경에 I~O를 밝게
  function showSourceInfo() {
    const s = Q.src;
    $('srcInOut').textContent = s ? `${tc(Q.srcIn)} ~ ${tc(Q.srcOut)} (${tc(Q.srcOut - Q.srcIn + 1)})` : '—';
    const n = Math.max(1, (s?.frames || 1) - 1), a = (Q.srcIn / n) * 100, b = (Q.srcOut / n) * 100;
    $('srcScrub').style.background = s ? `linear-gradient(90deg, transparent ${a}%, rgba(88,149,236,.35) ${a}%, rgba(88,149,236,.35) ${b}%, transparent ${b}%)` : '';
  }
  $('srcAdd').onclick = () => { if (Q.src) { addClip(Q.src, Q.srcIn, Q.srcOut); setMon('tl'); } };
  $('srcScrub').addEventListener('input', () => { if (Q.mon !== 'src') setMon('src', { show: false }); stopPlay(); seekSource(Number($('srcScrub').value)); });
  $('monScrub').addEventListener('input', () => { if (Q.mon !== 'tl') setMon('tl', { show: false }); stopPlay(); Q.t = Math.max(0, Math.min(total() - 1, Number($('monScrub').value))); showTimelineFrame(); });

  // 재생: 타임라인은 클립 경계에서 다음 클립으로 넘어간다.
  // 같은 샷의 이어지는 구간(자르기만 한 컷)은 그대로 재생을 잇고, 그 밖에는 숨은 영상에 미리 불러 찾아 둔 다음 클립으로 바꾼다
  let raf = 0, playGen = 0, prep = null; // prep = { clip, v, ready }
  const joins = (a, b) => media(a).key === media(b).key && b.in === a.out + 1;
  function prepare(clip) {
    if (prep?.clip === clip) return prep;
    const v = other();
    prep = { clip, v, ready: loadName(media(clip), v, clip.in - off(clip)).then(() => seekTo(v, clip.in - off(clip))) };
    return prep;
  }
  function prepareAfter(h) {
    const n = Q.clips[h.i + 1];
    if (n && !joins(h.clip, n)) prepare(n);
  }
  async function startPlay() {
    if (Q.mon === 'src') {
      if (!Q.src) return;
      Q.playing = true;
      $('srcPlay').textContent = '❚❚';
      await loadName(media(Q.src), srcVid, Q.srcPos || 0);
      await srcVid.play().catch(() => {});
      const loop = () => {
        if (!Q.playing) return;
        Q.srcPos = srcFrame();
        showSourcePos(Q.srcPos);
        raf = requestAnimationFrame(loop);
      };
      loop();
      return;
    }
    if (!Q.clips.length) return;
    if (Q.t >= total() - 1) Q.t = 0;
    Q.playing = true;
    $('monPlay').textContent = '❚❚';
    const gen = ++playGen;
    let h = at(Q.t);
    await seekVideo(media(h.clip), h.clip.in + h.local - off(h.clip));
    if (gen !== playGen) return;
    await video.play().catch(() => {});
    prepareAfter(h);
    // 경계 판정(D-052): requestVideoFrameCallback으로 실제 화면에 나간 프레임의 시각을 보고, 클립 끝 시각((out+1)/FPS)이 되는 순간에
    // 타이머로 바로 넘긴다 — 예전(화면 갱신마다 currentTime)은 out 다음 프레임이 한 장 더 보였다. 소스 fps(25·30 등)와 무관.
    // 이 기능이 없는 브라우저는 예전 판정 그대로
    const rvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
    let due = false, switching = false;
    const watchEnd = () => {
      if (!rvfc) return;
      const v = video, mine = h;
      let lastMt = null;
      const cb = (now, md) => {
        if (!Q.playing || gen !== playGen || h !== mine || v !== video) return;
        const end = (mine.clip.out + 1 - off(mine.clip)) / FPS, dur = lastMt != null && md.mediaTime > lastMt ? md.mediaTime - lastMt : 1 / FPS;
        lastMt = md.mediaTime;
        // 다음 프레임이 클립 끝을 넘으면: 끝 시각(지금 프레임이 화면에 나가는 시각 기준)에 넘긴다
        if (md.mediaTime + dur * 1.5 >= end) {
          const delay = Math.max(0, (end - md.mediaTime) * 1000 + (md.expectedDisplayTime - performance.now()));
          setTimeout(() => { if (gen === playGen && h === mine) { due = true; loop(); } }, delay);
        } else v.requestVideoFrameCallback(cb);
      };
      v.requestVideoFrameCallback(cb);
    };
    watchEnd();
    const loop = async () => {
      if (!Q.playing || gen !== playGen || switching) return;
      const f = video.currentTime * FPS + off(h.clip); // 샷 프레임
      if (due || (!rvfc && f >= h.clip.out + 0.5) || f >= h.clip.out + 1.5 || video.ended) {
        // 마지막 조건(1.5프레임 넘음)은 프레임 콜백이 오지 않을 때(탭이 숨겨짐 등)의 안전장치
        due = false;
        switching = true;
        cancelAnimationFrame(raf);
        const cur = h.clip, next = Q.clips[h.i + 1];
        if (!next) { switching = false; Q.t = total() - 1; stopPlay(); showTimelineFrame(); return; }
        h = { i: h.i + 1, clip: next, local: 0, start: startOf(h.i + 1) };
        if (!joins(cur, next) || video.ended) {
          const p = prepare(next);
          prep = null;
          await p.ready; // 보통은 이미 끝나 있다
          if (gen !== playGen) { switching = false; return; }
          showVid(p.v); // 찾아 둔 첫 프레임(in)을 바로 보이고 재생
          await p.v.play().catch(() => {});
        }
        switching = false;
        if (gen !== playGen) return;
        prepareAfter(h);
        watchEnd();
      } else {
        Q.t = Math.min(total() - 1, h.start + Math.max(0, Math.round(f) - h.clip.in));
        $('monTc').textContent = tc(Q.t);
        $('monName').textContent = `${h.i + 1}. ${h.clip.label} · ${tc(Math.round(f))}`;
        draw();
      }
      raf = requestAnimationFrame(loop);
    };
    loop();
  }
  function stopPlay() {
    Q.playing = false;
    playGen++;
    prep = null;
    cancelAnimationFrame(raf);
    vids.forEach((v) => v.pause());
    if (!srcVid.paused) Q.srcPos = Math.round(srcVid.currentTime * FPS);
    srcVid.pause();
    $('monPlay').textContent = '▶';
    $('srcPlay').textContent = '▶';
  }
  const togglePlay = (m) => { if (Q.mon !== m) setMon(m, { show: false }); Q.playing ? stopPlay() : startPlay(); };
  $('monPlay').onclick = () => togglePlay('tl');
  $('srcPlay').onclick = () => togglePlay('src');
  const stepTl = (d) => { stopPlay(); Q.t = Math.max(0, Math.min(total() - 1, Q.t + d)); showTimelineFrame(); };
  const stepSrc = (d) => { stopPlay(); seekSource(srcFrame() + d); };
  const onTl = (fn) => () => { if (Q.mon !== 'tl') setMon('tl', { show: false }); fn(); };
  $('monPrev').onclick = onTl(() => stepTl(-1));
  $('monNext').onclick = onTl(() => stepTl(1));
  $('monHome').onclick = onTl(() => stepTl(-1e9));
  $('monEnd').onclick = onTl(() => stepTl(1e9));
  $('srcPrev').onclick = () => { if (Q.mon !== 'src') setMon('src', { show: false }); stepSrc(-1); };
  $('srcNext').onclick = () => { if (Q.mon !== 'src') setMon('src', { show: false }); stepSrc(1); };

  // ---------------------------------------------------------------- 타임라인 그리기
  const RULER = 22, VH = 56;
  // 음성 줄: 최소 4개(P2 CH1~CH4), 타임라인 클립 중 채널이 더 많은 파일이 있으면 그만큼(D-127 — 파일의 모든 음성 채널)
  const nAudio = () => Math.max(4, ...Q.clips.map((c) => shotOf(c.name)?.channels?.length || 0));
  const chOf = (cl) => shotOf(cl.name)?.channels?.length ?? 4; // 이 클립이 가진 채널 수
  function layout(H) {
    const rows = [{ k: 'ruler', y: 0, h: RULER }, { k: 'V1', y: RULER, h: VH }];
    const ah = Math.max(18, Math.floor((H - RULER - VH) / nAudio()));
    for (let c = 0; c < nAudio(); c++) rows.push({ k: `A${c + 1}`, ch: c, y: RULER + VH + c * ah, h: ah });
    return rows;
  }
  function fitScale(W) { return W / viewTotal(); }
  const viewTotal = () => Math.max(total() * 1.05, FPS); // 전체 보기 = 실제 클립 길이 + 5% 여유
  const ppf = (W) => fitScale(W) * Q.zoom;
  const xOf = (t, W) => (t - Q.scroll) * ppf(W);
  const tOf = (x, W) => Q.scroll + x / ppf(W);
  const icons = new Map();
  function icon(name) {
    if (!icons.has(name)) {
      const img = new Image();
      img.onload = draw;
      img.src = `/api/icon/${name}`;
      icons.set(name, img);
    }
    return icons.get(name);
  }
  function fit(c) {
    const r = c.getBoundingClientRect(), d = devicePixelRatio || 1;
    if (c.width !== Math.round(r.width * d) || c.height !== Math.round(r.height * d)) { c.width = Math.max(1, Math.round(r.width * d)); c.height = Math.max(1, Math.round(r.height * d)); }
    return c.getContext('2d');
  }
  let dropAt = null; // 끌어 놓기·이동 중 삽입 위치(클립 번호)
  let headsHtml = '';
  function draw() {
    TimelineView.sync('seq', Q, viewTotal());
    const c = $('seqCanvas');
    if (!c || document.body.classList.contains('mode-restore')) return;
    const g = fit(c), d = devicePixelRatio || 1;
    const W = c.width / d, H = c.height / d;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    const rows = layout(H);
    // 재생 중에는 매 화면 불리므로 바뀔 때만 다시 만든다(매번 만들면 레이아웃을 다시 계산하고, 누르는 중인 M·⏻ 버튼이 바뀌어 클릭이 빠진다)
    const heads = rows.map((r) => {
      if (r.k === 'ruler') return `<div style="height:${r.h}px"></div>`;
      if (r.k === 'V1') return `<div style="height:${r.h}px" class="on" title="영상">V1</div>`;
      const c = r.ch, off = T.off[c], mu = T.mute[c];
      return `<div style="height:${r.h}px;gap:3px" class="${off ? '' : 'on'}" title="오디오 CH${c + 1}">${r.k}
        <button class="trk ${mu ? 'm-on' : ''}" data-mute="${c}" title="음소거: 재생에서 끄고, 출력에는 무음으로 넣습니다(자리는 그대로)">M</button>
        <button class="trk ${off ? 'o-on' : ''}" data-off="${c}" title="삭제: 이 채널을 재생·출력에서 뺍니다(원본 파일은 그대로, 다시 누르면 되살림). 그 자리는 같은 역할의 다른 채널이 대신합니다(예: CH1을 빼면 CH3이 음성)">✕</button></div>`;
    }).join('');
    if (heads !== headsHtml) $('seqHeads').innerHTML = headsHtml = heads;
    $('seqOrig').disabled = !Q.clips.find((x) => x.id === Q.sel)?.restored;
    $('selRestore').disabled = !Q.sel && !Q.clips.length;
    showProgramPos();
    // 눈금자
    g.fillStyle = '#0a101a'; g.fillRect(0, 0, W, RULER);
    const spanSec = W / ppf(W) / FPS;
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => (s / spanSec) * W >= 80) || 1200;
    g.font = '12px Consolas, monospace'; g.fillStyle = '#bdc5d0'; g.strokeStyle = '#9aa5b3';
    const t0 = Math.floor(Q.scroll / FPS / step) * step;
    for (let s = t0; s * FPS <= Q.scroll + W / ppf(W); s += step) {
      const x = Math.round(xOf(s * FPS, W)) + 0.5;
      g.beginPath(); g.moveTo(x, RULER - 7); g.lineTo(x, RULER); g.stroke();
      g.fillText(tc(s * FPS), x + 3, 11);
    }
    for (const r of rows.slice(1)) { g.fillStyle = '#0b111b'; g.fillRect(0, r.y, W, r.h); g.fillStyle = '#05080d'; g.fillRect(0, r.y + r.h - 1, W, 1); }
    // 클립
    let s = 0;
    Q.clips.forEach((cl, i) => {
      const x0 = xOf(s, W), x1 = xOf(s + len(cl), W);
      s += len(cl);
      if (x1 < 0 || x0 > W) return;
      const missing = !shotOf(cl.name);
      const sel = cl.id === Q.sel;
      for (const r of rows.slice(1)) {
        const top = r.y + 2, hh = r.h - 5;
        if (r.k === 'V1') g.fillStyle = missing ? '#5a2020' : cl.restored ? '#1f6f62' : cl.kind === 'sync' ? '#1d4f73' : '#17405a';
        else g.fillStyle = missing ? '#4a2020' : r.ch >= chOf(cl) ? '#0b111b' : T.off[r.ch] ? '#1a2230' : T.mute[r.ch] ? '#3a3424' : cl.kind === 'sync' ? '#13403c' : '#10302f';
        g.fillRect(x0 + 0.5, top, Math.max(1, x1 - x0 - 1), hh);
        if (sel) { g.strokeStyle = '#ebebeb'; g.lineWidth = 1.5; g.strokeRect(x0 + 1, top + 0.5, Math.max(1, x1 - x0 - 2), hh - 1); }
        g.save(); g.beginPath(); g.rect(x0, top, Math.max(0, x1 - x0 - 2), hh); g.clip();
        g.fillStyle = '#e6e6e6'; g.font = '12px "Malgun Gothic", sans-serif';
        if (r.k === 'V1') {
          const im = icon(cl.name);
          if (im.complete && im.naturalWidth) g.drawImage(im, x0 + 2, top + 14, (im.naturalWidth / im.naturalHeight) * (hh - 16), hh - 16);
          g.fillText(`${i + 1}. ${cl.label}${cl.kind === 'sync' ? ' (싱크)' : ''}${cl.restored ? ' · 복구 결과' : ''}`, x0 + 4, top + 10);
        } else if (r.ch >= chOf(cl)) { g.fillStyle = '#5d6b7e'; g.fillText(`CH${r.ch + 1} 없음`, x0 + 4, top + Math.min(12, hh - 3)); }
        else g.fillText(`CH${r.ch + 1}${T.off[r.ch] ? ' · 삭제됨' : T.mute[r.ch] ? ' · 음소거' : ''}`, x0 + 4, top + Math.min(12, hh - 3));
        g.restore();
      }
    });
    // 삽입 표시
    if (dropAt != null) {
      const x = xOf(startOf(dropAt), W);
      g.fillStyle = '#f0f04f'; g.fillRect(x - 1, RULER, 3, H - RULER);
    }
    // 재생 헤드
    const px = Math.round(xOf(Q.t, W)) + 0.5;
    g.strokeStyle = '#e5484d'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
    g.fillStyle = '#e5484d';
    g.beginPath(); g.moveTo(px - 6, 0); g.lineTo(px + 6, 0); g.lineTo(px + 6, 7); g.lineTo(px, 13); g.lineTo(px - 6, 7); g.closePath(); g.fill();
  }

  // 프로그램 모니터 시간코드·스크럽, 타임라인 머리 시간코드, 속성 패널의 고른 클립(같은 값이 바뀔 때만 DOM을 건드린다)
  let selHtml = '';
  function showProgramPos() {
    const t = tc(Q.t), n = total();
    if ($('seqTc').textContent !== t) $('seqTc').textContent = t;
    const sc = $('monScrub');
    if (Number(sc.max) !== Math.max(0, n - 1)) sc.max = Math.max(0, n - 1);
    if (!sc.dataset.drag && Number(sc.value) !== Q.t) sc.value = Q.t;
    const d = tc(n);
    if ($('monDur').textContent !== d) $('monDur').textContent = d;
    const i = Q.clips.findIndex((x) => x.id === Q.sel), c = Q.clips[i];
    const html = c ? [['클립', `${i + 1}. ${esc(c.label)} (${esc(c.name)})`], ['분류', c.kind === 'sync' ? '싱크' : '스케치'], ['소스 구간', `${tc(c.in)} ~ ${tc(c.out)}`], ['길이', `${tc(len(c))} (${len(c)}프레임)`], ['타임라인 위치', tc(startOf(i))], ['재생 미디어', c.restored ? '복구 결과(원본은 그대로)' : '원본 프록시']].map(([k, v]) => `<div>${k}</div><div>${v}</div>`).join('') : '<div>—</div><div class="faint">타임라인에서 클립을 누르세요.</div>';
    if (html !== selHtml) $('seqSelInfo').innerHTML = selHtml = html;
  }
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  // 출력 화면의 요약(bin.js)이 읽는다
  window.seqSummary = () => ({ clips: Q.clips.length, frames: total(), tc: tc(total()), first: Q.clips[0]?.name || null, restored: Q.clips.filter((c) => c.restored).length });

  // ---------------------------------------------------------------- 타임라인 조작
  const box = $('seqBox');
  function hit(x, y, W) {
    if (y < RULER) return { zone: 'ruler' };
    let s = 0;
    for (let i = 0; i < Q.clips.length; i++) {
      const cl = Q.clips[i], x0 = xOf(s, W), x1 = xOf(s + len(cl), W);
      if (x >= x0 && x <= x1) return { zone: x - x0 < 6 ? 'trimIn' : x1 - x < 6 ? 'trimOut' : 'clip', i, clip: cl, x0, x1 };
      s += len(cl);
    }
    return { zone: 'empty' };
  }
  const insertIndex = (t) => {
    let s = 0;
    for (let i = 0; i < Q.clips.length; i++) {
      if (t < s + len(Q.clips[i]) / 2) return i;
      s += len(Q.clips[i]);
    }
    return Q.clips.length;
  };
  box.addEventListener('pointermove', (e) => {
    if (e.buttons) return;
    const r = box.getBoundingClientRect();
    const h = hit(e.clientX - r.left, e.clientY - r.top, r.width);
    box.style.cursor = h.zone === 'trimIn' || h.zone === 'trimOut' ? 'ew-resize' : h.zone === 'clip' ? 'grab' : 'text';
  });
  box.addEventListener('pointerdown', (e) => {
    const r = box.getBoundingClientRect(), W = r.width;
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const h = hit(x, y, W);
    stopPlay();
    if (Q.mon !== 'tl') setMon('tl');
    const scrub = (cx) => { Q.t = Math.max(0, Math.min(total() - 1, Math.round(tOf(cx - r.left, W)))); showTimelineFrame(); };
    let mv, up;
    if (h.zone === 'ruler' || h.zone === 'empty') {
      if (h.zone === 'empty') Q.sel = null;
      scrub(e.clientX);
      mv = (ev) => scrub(ev.clientX);
    } else {
      Q.sel = h.clip.id;
      warmRestore(h.clip.name);
      const before = JSON.stringify(Q.clips);
      const c0 = { ...h.clip };
      let moved = false;
      if (h.zone === 'trimIn' || h.zone === 'trimOut') {
        mv = (ev) => {
          const df = Math.round((ev.clientX - e.clientX) / ppf(W));
          const cl = Q.clips[h.i];
          // 구간 복구 결과가 연결된 클립은 그 구간 밖으로 늘리지 않는다(D-109)
          const r = cl.restored?.range;
          if (h.zone === 'trimIn') cl.in = Math.max(r ? r.in : 0, Math.min(c0.out, c0.in + df));
          else cl.out = Math.min((r ? r.out : cl.frames || shotOf(cl.name)?.frames || c0.out + 1) - 1, Math.max(c0.in, c0.out + df));
          moved = true;
          Q.t = startOf(h.i) + (h.zone === 'trimIn' ? 0 : len(cl) - 1);
          showTimelineFrame();
          $('monName').textContent = `${h.i + 1}. ${cl.label} · ${tc(cl.in)} ~ ${tc(cl.out)} (${tc(len(cl))})`;
        };
      } else {
        scrub(e.clientX);
        mv = (ev) => {
          if (Math.abs(ev.clientX - e.clientX) < 5 && !moved) return;
          moved = true;
          dropAt = insertIndex(tOf(ev.clientX - r.left, W));
          draw();
        };
      }
      up = () => {
        if (moved) {
          if (dropAt != null) {
            const i = Q.clips.findIndex((c) => c.id === h.clip.id);
            const [cl] = Q.clips.splice(i, 1);
            Q.clips.splice(dropAt > i ? dropAt - 1 : dropAt, 0, cl);
            dropAt = null;
          }
          if (JSON.stringify(Q.clips) !== before) { Q.undo.push(before); Q.redo = []; }
          changed();
        } else draw();
      };
    }
    const upAll = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', upAll); up?.(); };
    addEventListener('pointermove', mv);
    addEventListener('pointerup', upAll);
    draw();
  });
  // 휠: 확대·축소(재생 헤드 기준), Shift+휠: 좌우 이동
  box.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = box.getBoundingClientRect(), W = r.width;
    if (e.shiftKey) Q.scroll = Math.max(0, Q.scroll + (e.deltaY / ppf(W)) * 0.5);
    else {
      const t = tOf(e.clientX - r.left, W);
      Q.zoom = Math.max(1, Math.min(200, Q.zoom * (e.deltaY < 0 ? 1.25 : 0.8)));
      Q.scroll = Math.max(0, t - (e.clientX - r.left) / ppf(W));
      if (Q.zoom === 1) Q.scroll = 0;
    }
    draw();
  }, { passive: false });
  TimelineView.bind('seq', Q, viewTotal, draw, () => Math.max(0, Math.min(1, xOf(Q.t, box.clientWidth) / Math.max(1, box.clientWidth))));
  // 빈에서 끌어 놓기
  box.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('text/shot') && !e.dataTransfer.types.includes('text/shotkeys')) return;
    e.preventDefault();
    const r = box.getBoundingClientRect();
    dropAt = insertIndex(tOf(e.clientX - r.left, r.width));
    box.classList.add('drop');
    draw();
  });
  box.addEventListener('dragleave', () => { dropAt = null; box.classList.remove('drop'); draw(); });
  box.addEventListener('drop', (e) => {
    e.preventDefault();
    box.classList.remove('drop');
    const i = dropAt ?? Q.clips.length;
    dropAt = null;
    // 빈 폴더 보기에서 끌어 온 클립(아직 빈 목록에 없을 수 있음) → 빈에 등록한 뒤 내린다
    const keys = e.dataTransfer.getData('text/shotkeys');
    if (keys) { window.binEnsure?.(JSON.parse(keys)).then((shots) => window.seqAddClips(shots, i)).catch(() => {}); return; }
    const shot = shotOf(e.dataTransfer.getData('text/shot'));
    if (shot) addClip(shot, 0, shot.frames - 1, i);
  });
  // 모니터(리뷰) 패널에 놓아도 타임라인 끝에 얹는다(편집 모드)
  const mon = $('pMonitor');
  const fromBin = (e) => window.getMode?.() !== 'restore' && (e.dataTransfer.types.includes('text/shot') || e.dataTransfer.types.includes('text/shotkeys'));
  mon.addEventListener('dragover', (e) => { if (!fromBin(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; mon.classList.add('drop'); });
  mon.addEventListener('dragleave', (e) => { if (!mon.contains(e.relatedTarget)) mon.classList.remove('drop'); });
  mon.addEventListener('drop', (e) => {
    if (!fromBin(e)) return;
    e.preventDefault();
    mon.classList.remove('drop');
    const keys = e.dataTransfer.getData('text/shotkeys');
    if (keys) { window.binEnsure?.(JSON.parse(keys)).then((shots) => window.seqAddClips(shots)).catch(() => {}); return; }
    const shot = shotOf(e.dataTransfer.getData('text/shot'));
    if (shot) addClip(shot);
  });
  $('seqHeads').addEventListener('click', (e) => {
    const m = e.target.dataset.mute, o = e.target.dataset.off;
    if (m !== undefined) { T.mute[m] = !T.mute[m]; saveTracks(); }
    if (o !== undefined) { T.off[o] = !T.off[o]; saveTracks(); }
  });
  // 모니터 소리를 채널별로 끈다(Web Audio: 채널 분리 → 채널마다 이득). 프록시에 그 채널이 없으면(스테레오 프록시의 CH3·4) 영향 없음
  let actx = null, chGains = null;
  function ensureGraph() {
    if (actx) return;
    try {
      actx = new AudioContext();
      const split = actx.createChannelSplitter(4);
      for (const v of [...vids, srcVid]) actx.createMediaElementSource(v).connect(split); // 멈춘 쪽은 소리가 없다
      chGains = [0, 1, 2, 3].map((c) => {
        const g = actx.createGain();
        split.connect(g, c);
        g.connect(actx.destination);
        return g;
      });
      // 미터: 음소거·비활성 이득 뒤(스피커로 나가는 그대로)를 채널마다 잰다
      window.AudioMeter?.attach('edit', actx, chGains, ['1', '2', '3', '4'], () => Q.playing);
    } catch { actx = null; }
    applyMonitorGains();
  }
  function applyMonitorGains() {
    if (!chGains) return;
    chGains.forEach((g, c) => (g.gain.value = T.mute[c] || T.off[c] ? 0 : 1));
  }
  for (const v of [...vids, srcVid]) v.addEventListener('play', () => { ensureGraph(); actx?.resume(); window.AudioMeter?.start(); });
  $('seqUndo').onclick = undo;
  $('seqRedo').onclick = redo;
  $('seqCut').onclick = cutAtPlayhead;
  $('seqDel').onclick = deleteSel;
  $('seqOrig').onclick = originalSel;
  $('seqRestore').onclick = () => {
    const name = window.seqSelectedShot() || at(Q.t)?.clip.name;
    if (!name) return ($('exStatus').textContent = '복구할 클립을 타임라인에서 고르세요.');
    window.openShotForRestore(name);
  };

  // ---------------------------------------------------------------- 키보드 (편집 모드, EDIUS식: C 자르기)
  document.addEventListener('keydown', (e) => {
    if (window.getMode?.() !== 'edit') return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === 'z') { e.preventDefault(); undo(); }
    else if (e.ctrlKey && k === 'y') { e.preventDefault(); redo(); }
    else if (e.code === 'Space') { e.preventDefault(); Q.playing ? stopPlay() : startPlay(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); Q.mon === 'tl' ? stepTl(e.shiftKey ? -10 : -1) : stepSrc(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); Q.mon === 'tl' ? stepTl(e.shiftKey ? 10 : 1) : stepSrc(1); }
    else if (e.key === 'Home') Q.mon === 'tl' ? stepTl(-1e9) : stepSrc(-1e9);
    else if (e.key === 'End') Q.mon === 'tl' ? stepTl(1e9) : stepSrc(1e9);
    else if (k === 'c') cutAtPlayhead();
    else if (e.key === 'Delete' || e.key === 'Backspace') deleteSel();
    else if (k === 'i' && Q.mon === 'src') $('srcIn').click();
    else if (k === 'o' && Q.mon === 'src') $('srcOut').click();
    else if (e.key === 'Enter' && !e.shiftKey && Q.mon === 'src') $('srcAdd').click();
  });

  addEventListener('resize', draw);
  window.addEventListener('modechange', (e) => { if (e.detail === 'edit') requestAnimationFrame(draw); else stopPlay(); });
  setMon('tl');
  changed();
})();
