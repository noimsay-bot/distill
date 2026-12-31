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
    get(k, d) { if (window.nrsWork?.has(k)) return window.nrsWork.get(k, d); try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { if (window.nrsWork?.has(k)) return window.nrsWork.touch(k, v); try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }, // nrsWork = 서버 파일에도 저장(D-165)
  };
  const FPS = 30000 / 1001;
  const tc = (frames) => {
    const f = Math.max(0, Math.round(frames)), fps = 30;
    const s = Math.floor(f / FPS), ff = Math.floor(f - s * FPS + 1e-6);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${p2(Math.floor(s / 3600))}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}:${p2(Math.min(fps - 1, ff))}`;
  };
  const shotOf = (name) => window.binShots?.().find((s) => s.name === name);
  // 클립의 원본 샷(D-163): 등록한 뒤의 클립은 key(카드·파일까지 정해진 이름표)로 찾는다 — 이름만 같은 다른 카드의 클립을 대신 보이지 않는다
  let shotList = null, shotByKey = new Map();
  const shotFor = (c) => {
    const list = window.binShots?.() || [];
    if (list !== shotList) { shotList = list; shotByKey = new Map(list.map((s) => [s.key, s])); }
    if (c.key) {
      const s = shotByKey.get(c.key);
      return s && (!c.identity || c.identity === s.identity) ? s : null;
    }
    const s = shotOf(c.name);
    return s && (c.frames == null || c.frames === s.frames) ? s : null;
  };
  // 클립이 재생할 미디어: 복구 결과가 연결되면 그 파일의 프록시(음성만 복구한 결과는 샷 영상 + 복구 음성), 아니면 샷 프록시
  // monQ(D-137) = 모니터 화질: 'proxy'(카메라 프록시) | 'orig'(P2 원본을 옮겨 담아 그대로 — 서버가 프록시 없는 클립은 언제나 원본)
  let monQ = store.get('nrs.monq', 'proxy');
  // 채널을 옮긴 클립(D-179): 보통 프록시에는 CH1·CH2만 있으므로, CH3부터를 A1·A2로 옮겼거나 영상까지 복구한 파일이면 그 채널을 골라 담은 것을 받는다
  const pickOf = (c) => { const p = window.SeqOps.monitorPair(c); return p && (c.restored?.has_video || (p.some((x) => x > 1) && shotFor(c)?.chPick !== false)) ? p : null; };
  const media = (c) => {
    const k = c.restored?.sha256.slice(0, 16), p = pickOf(c);
    if (p) {
      const m = mediaOf(c, k), of = c.restored?.has_video ? `&of=${encodeURIComponent(c.name)}` : '';
      return { key: `${m.key}#${p.join('-')}`, url: `${m.url}${m.url.includes('?') ? '&' : '?'}ch=${p.join('-')}${of}` };
    }
    return mediaOf(c, k);
  };
  const mediaOf = (c, k) => {
    if (!k) return monQ === 'orig' ? { key: `${c.name}@orig`, url: `/api/proxy/${c.name}?src=orig` } : { key: c.name, url: `/api/proxy/${c.name}` };
    return c.restored.has_video ? { key: 'r' + k, url: `/api/restored-proxy/${k}` } : { key: `r${k}_${c.name}`, url: `/api/restored-proxy/${k}?shot=${encodeURIComponent(c.name)}${c.restored.audio_delay_samples ? `&delay=${c.restored.audio_delay_samples}` : ''}` };
  };

  // ---------------------------------------------------------------- 시퀀스 상태 + 되돌리기
  // tIn/tOut = 타임라인 I/O(끝 포함, D-136), markers = 시퀀스 마커(타임라인 프레임), board = 복사한 클립, ovr = 덮어쓰기 모드,
  // rate = 앞으로 재생 배속(L), rev = 거꾸로 재생(J), range = 구간 재생 { a, b, loop }, prevView = 바로 전 시간 축(Ctrl+U)
  let graphReady = false; // 모니터 소리 연결(ensureGraph)이 끝났는가
  const IO0 = store.get('nrs.seqio', {});
  const Q = { clips: store.get('nrs.seq', []), sel: null, t: 0, undo: [], redo: [], zoom: 1, scroll: 0, maxZoom: 20000, src: null, srcIn: null, srcOut: null, mon: 'tl', playing: false,
    tIn: IO0.in ?? null, tOut: IO0.out ?? null, markers: store.get('nrs.seqmarks', []), board: null, ovr: false, rate: 1, rev: null, range: null, prevView: null };
  // 여러 개 고르기(D-143): pick = 통째로 고른 클립 id(끌어서·Ctrl+클릭), pickCh = 채널만 고른 것 'id:채널'(Ctrl+클릭·음성 줄 끌기).
  // Q.sel(속성 패널·복구 열기·단축키가 쓰는 클립 하나)을 다른 코드가 바꾸면 여러 개 고른 것은 풀린다 — keepPick 동안만 그대로
  Q.pick = new Set(); Q.pickCh = new Set();
  let selId = null, keepPick = false;
  Object.defineProperty(Q, 'sel', { get: () => selId, set: (v) => { selId = v; if (!keepPick) { Q.pick.clear(); Q.pickCh.clear(); } }, enumerable: true });
  const withPick = (fn) => { keepPick = true; try { fn(); } finally { keepPick = false; } };
  const picked = (id) => (Q.pick.size || Q.pickCh.size ? Q.pick.has(id) : id === Q.sel); // 통째로 고른 클립인가
  let editRevision = 0;
  const saveIO = () => { editRevision++; store.set('nrs.seqio', { in: Q.tIn, out: Q.tOut }); };
  const saveMarks = () => store.set('nrs.seqmarks', Q.markers);
  // 종료할 때 재생 위치도 적어 두었다가 다음에 그 자리에서 시작한다(D-165)
  window.seqKeepPos = () => store.set('nrs.seqpos', Q.t);
  Q.t = Math.max(0, Number(store.get('nrs.seqpos', 0)) || 0);
  let nextId = Math.max(0, ...Q.clips.map((c) => c.id || 0)) + 1;
  const newId = () => nextId++;
  const O = window.SeqOps;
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
  // off = 트랙 삭제(✕) 상태: 채널 옮기기가 그 줄의 삭제를 풀었을 때만 함께 적는다(D-179) — 다른 되돌리기는 M·✕를 바꾸지 않는다
  const historyState = (off) => JSON.stringify({ ...(off && { off: T.off }), clips: Q.clips, tIn: Q.tIn, tOut: Q.tOut, sel: Q.sel, pick: [...Q.pick], pickCh: [...Q.pickCh] });
  function commit(label, before = historyState()) {
    Q.undo.push(before);
    if (Q.undo.length > 200) Q.undo.shift();
    Q.redo = [];
    void label;
  }
  function changed() {
    editRevision++;
    relink();
    store.set('nrs.seq', Q.clips);
    Q.t = Math.min(Q.t, total()); // 끝(마지막 프레임 다음)까지 — 거기서 E·붙여 넣기는 뒤에 잇는다(D-136)
    $('seqInfo').textContent = `${Q.clips.length}개 · ${tc(total())}`;
    window.xqRefresh?.(); // 내보내기 창이 열려 있으면 지금 구간·단추를 다시 그린다
    window.binOnTimeline?.();
    if (SK.results) renderShake();
    draw();
    if (Q.mon === 'tl' && !Q.playing) showTimelineFrame();
  }
  function restoreEdit(from, to) {
    if (!from.length) return;
    const prior = JSON.parse(from.pop());
    to.push(historyState(!!prior.off));
    if (prior.off) { T.off = prior.off; saveTracks(); }
    Q.clips = prior.clips;
    Q.tIn = prior.tIn; Q.tOut = prior.tOut; Q.sel = prior.sel;
    Q.pick = new Set(prior.pick); Q.pickCh = new Set(prior.pickCh);
    saveIO();
    changed();
  }
  function undo() { restoreEdit(Q.undo, Q.redo); }
  function redo() { restoreEdit(Q.redo, Q.undo); }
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
  // Delete(D-143): 통째로 고른 클립은 지우고 뒤를 당긴다, 채널만 고른 것은 그 클립에서 그 채널만 뺀다(clip.chOff). 되돌리기 한 번
  function deleteSel() {
    const ids = new Set(Q.pick.size ? Q.pick : Q.sel != null && !Q.pickCh.size ? [Q.sel] : []);
    const chans = {};
    for (const k of Q.pickCh) { const [id, ch] = k.split(':').map(Number); if (!ids.has(id)) (chans[id] ||= []).push(ch); }
    const first = Q.clips.findIndex((c) => ids.has(c.id) || chans[c.id]);
    const r = O.deleteSelection(Q.clips, ids, chans);
    if (!r) return;
    commit('delete');
    Q.clips = r;
    const nc = Object.values(chans).reduce((s, a) => s + a.length, 0);
    Q.sel = ids.size ? Q.clips[Math.min(first, Q.clips.length - 1)]?.id ?? null : Q.sel; // 고른 것을 모두 푼다
    changed();
    msg([ids.size && `클립 ${ids.size}개를 지웠습니다(뒤를 당김)`, nc && `채널 ${nc}개를 뺐습니다(원본은 그대로)`].filter(Boolean).join(' · ') + '. Ctrl+Z로 되돌립니다.');
  }
  // 음성 채널 옮기기(D-179): 음성 줄의 막대를 위아래로 끌어 다른 줄에 놓는다. 되돌리기 한 번
  const liveCh = (cl, ch) => ch < chOf(cl) && !T.off[ch] && !cl.chOff?.includes(ch);
  function moveCh(from, to) {
    const r = O.moveChannel(Q.clips, from, to, chOf);
    if (!r) return msg(`CH${to + 1} 자리로 옮길 수 없습니다 — 그 클립에 없는 채널입니다.`);
    const moved = r.filter((c, i) => from[c.id] !== undefined && JSON.stringify(c) !== JSON.stringify(Q.clips[i])), wasOff = !!T.off[to];
    const src = [...new Set(moved.map((c) => `CH${from[c.id] + 1}`))].join('·');
    commit('move-channel', historyState(wasOff));
    // 줄 전체를 삭제(✕)해 둔 자리면 삭제를 풀되, 옮기지 않은 클립은 그 채널을 뺀 그대로 둔다
    if (wasOff) {
      for (const c of r) if (!moved.includes(c) && to < chOf(c) && !c.chOff?.includes(to)) c.chOff = [...(c.chOff || []), to].sort((a, b) => a - b);
      T.off[to] = false;
      saveTracks();
    }
    Q.clips = r;
    withPick(() => { Q.pick.clear(); Q.pickCh = new Set(moved.map((c) => `${c.id}:${to}`)); });
    changed();
    const deaf = to < 2 && moved.some((c) => O.srcOf(c, to) > 1 && !pickOf(c));
    msg(`${src} 소리를 CH${to + 1} 자리로 옮겼습니다(클립 ${moved.length}개). ${src} 자리는 비었습니다. Ctrl+Z로 되돌립니다.${deaf ? ' 이 클립은 편집 모니터에서 이 소리를 들을 수 없습니다(출력에는 들어갑니다).' : ''}`, 7000);
  }
  window.seqSelectedShot = () => Q.clips.find((c) => c.id === Q.sel)?.name || null;
  const cutOfClip = (c) => (c ? { in: c.in, out: c.out + 1 } : undefined);
  window.seqSelectedRange = () => cutOfClip(Q.clips.find((c) => c.id === Q.sel));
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
  const forServer = (clips) => clips.map((c) => ({ name: c.name, ...(c.key && { key: c.key, identity: c.identity }), kind: c.kind, in: c.in, out: c.out, restored: c.restored, ...(c.chOff?.length && { chOff: c.chOff }), ...(c.chMap && { chMap: c.chMap }) }));
  window.seqBuild = () => api('/api/sequence/build', { clips: forServer(Q.clips), tracks: T });
  // 구간 내보내기(D-154, export_queue.js): 지금 In~Out(없으면 전체)의 위치, 그 구간의 클립·트랙 상태 사본
  window.seqRange = () => { const r = O.ioSpan(Q.clips, Q.tIn, Q.tOut); return { total: total(), hasIO: Q.tIn != null || Q.tOut != null, both: Q.tIn != null && Q.tOut != null, in: r?.[0] ?? null, out: r?.[1] ?? null }; };
  window.seqSnapshot = (a, b) => ({ range: { in: a, out: b }, clips: forServer(O.sliceRange(Q.clips, a, b)), tracks: JSON.parse(JSON.stringify(T)) });
  window.seqTc = tc;
  window.seqMsg = (text, ms) => msg(text, ms);
  window.seqStop = () => stopPlay();
  // 목록의 구간을 타임라인 In~Out으로 다시 잡고 그 처음으로
  window.seqShowRange = (a, b) => { Q.tIn = a; Q.tOut = b; saveIO(); goTl(a); };
  // 복구 결과 정제본 출력(D-148): 그 샷 하나(복구한 구간 전체)로 된 출력용 MLT. 채널 배치는 편집 타임라인과 같게 —
  // 렌더를 시작할 때의 선택과 트랙을 보관한다. 렌더 중 다른 클립을 선택해도 출력 배치는 바뀌지 않는다.
  window.seqRestoreSnapshot = (name) => {
    const shot = shotOf(name);
    if (!shot) throw new Error(`빈에 샷 ${name}이 없습니다.`);
    const clips = Q.clips.filter((c) => shotFor(c) === shot).map((c) => ({ id: c.id, in: c.in, out: c.out, chOff: c.chOff?.slice(), ...(c.chMap && { chMap: { ...c.chMap } }) }));
    return { key: shot.key, identity: shot.identity, frames: shot.frames, sel: Q.sel, clips, tracks: JSON.parse(JSON.stringify(T)) };
  };
  window.seqBuildRestored = (name, link, snapshot = window.seqRestoreSnapshot(name), requestId) => {
    const { key, frames, sel, clips, tracks } = snapshot;
    const shot = shotOf(name);
    if (!shot || shot.key !== key || shot.identity !== snapshot.identity || shot.frames !== frames) throw new Error('렌더 중 원본 샷이 바뀌었습니다. 파일 서랍을 확인하세요.');
    const a = link.range ? link.range.in : 0, b = (link.range ? link.range.out : frames) - 1;
    const covering = clips.filter((c) => c.in <= a && b <= c.out);
    const exact = covering.filter((c) => c.in === a && c.out === b);
    // 선택한 클립 → 구간이 일치하는 하나 → 전체 구간을 포함하는 하나. 모호하면 트랙만 따른다.
    const clip = covering.find((c) => sel != null && c.id === sel) || (exact.length === 1 ? exact[0] : covering.length === 1 ? covering[0] : null);
    const chOff = clip?.chOff, chMap = clip?.chMap;
    return api('/api/sequence/build', { restoreExport: true, requestId, clips: [{ name, key, identity: snapshot.identity, kind: 'sync', in: a, out: b, restored: link, ...(chOff?.length && { chOff }), ...(chMap && { chMap }) }], tracks });
  };
  // 빈이 바뀌면 클립을 원본 샷에 다시 맞추고, 끊긴 클립을 알린다(지우지 않음)
  window.seqOnCard = () => {
    if (relink()) store.set('nrs.seq', Q.clips);
    noteMissing();
    draw();
  };
  const noteMissing = () => {
    // 내보내기 창의 지금 구간 아래에 알린다(D-169)
    const n = Q.clips.filter(linkBad).length;
    $('exqMissing').textContent = n ? `타임라인의 클립 ${n}개가 연결되어 있지 않습니다(붉은색). 카드나 드라이브를 다시 꽂으면 저절로 이어집니다.` : '';
  };

  // ---------------------------------------------------------------- 클립 연결 상태(D-163)
  // 초록 = 원본(과 복구 결과 파일)이 지금 있음, 빨강 = 끊김. 2초마다 서버에 물어본다. 서버는 다시 꽂은 카드·드라이브를 찾으면 빈에 저절로 넣는다
  const LK = { shot: new Map(), rest: new Map(), busy: false, ready: false }; // 샷 key → 있음, 복구 파일 → 있음
  const linkOk = (c) => { const s = shotFor(c); return !!s && LK.shot.get(s.key) !== false && !(c.restored && LK.rest.get(c.restored.file) === false); };
  const linkBad = (c) => LK.ready && !linkOk(c); // 프로그램을 막 켜서 아직 확인하지 않았으면 끊김으로 보이지 않는다
  const linkWhy = (c) => (linkOk(c) ? '연결됨' : c.restored && shotFor(c) && LK.shot.get(shotFor(c).key) !== false ? `끊김 — 복구 결과 파일이 없습니다: ${c.restored.file}` : '끊김 — 카드나 드라이브를 다시 꽂으면 이어집니다');
  // 클립에 원본의 이름표(key)와 자리(dir)·촬영 시각을 적어 두고, 빈에서 이름이 바뀌었으면 따라간다. 반환: 바뀐 것이 있는가
  function relink() {
    let n = 0;
    for (const c of Q.clips) {
      const s = shotFor(c);
      // 같은 이름의 다른 원본이 빈에 들어왔다 — 그쪽을 가리키지 않게 이름을 비켜 둔다(다시 이어지면 제 이름으로)
      if (!s) { if (c.key && shotOf(c.name)) { c.name = `~${c.name}`; n++; } continue; }
      if (c.key === s.key && c.identity === s.identity && c.name === s.name && c.dir === s.dir && c.start === s.shootStart) continue;
      Object.assign(c, { key: s.key, identity: s.identity, name: s.name, dir: s.dir, start: s.shootStart });
      n++;
    }
    return n > 0;
  }
  async function checkLinks() {
    if (LK.busy || document.hidden || !Q.clips.length) return;
    LK.busy = true;
    try {
      const refs = new Map(Q.clips.filter((c) => c.key).map((c) => [c.key, { key: c.key, identity: c.identity, dir: c.dir, frames: c.frames, start: c.start }]));
      // 옛 버전이 저장한 클립에는 이름표가 없다 — 이름과 길이로 카드에서 찾게 한다(찾으면 relink가 이름표를 적는다, D-165)
      const bare = new Map(Q.clips.filter((c) => !c.key && c.frames && !shotFor(c)).map((c) => [`${c.name}|${c.frames}`, { name: c.name, frames: c.frames }]));
      const r = await api('/api/sequence/links', { shots: [...refs.values()], bare: [...bare.values()], restored: [...new Set(Q.clips.filter((c) => c.restored).map((c) => c.restored.file))] });
      const was = new Map(Q.clips.map((c) => [c.id, linkOk(c)]));
      for (const [key, v] of Object.entries(r.shots)) LK.shot.set(v.key || key, v.ok);
      for (const [f, ok] of Object.entries(r.restored)) LK.rest.set(f, ok);
      let n = 0;
      for (const c of Q.clips) { const v = r.shots[c.key]; if (v?.key && v.key !== c.key) { c.key = v.key; n++; } }
      if (r.card) window.binShowCard?.(r.card); // 다시 이은 샷이 빈에 들어왔거나 드라이브 글자가 바뀌었다
      if (relink() || n) store.set('nrs.seq', Q.clips);
      const back = Q.clips.filter((c) => linkOk(c) && was.get(c.id) === false), lost = Q.clips.filter((c) => !linkOk(c) && was.get(c.id));
      const first = !LK.ready, gone = first ? Q.clips.filter((c) => !linkOk(c)) : lost;
      LK.ready = true;
      if (back.length) reconnect(back);
      if (back.length || gone.length || first) {
        noteMissing();
        const text = [gone.length && `클립 ${gone.length}개의 연결이 끊어졌습니다(붉은색). 카드나 드라이브를 확인하세요.`, !first && back.length && `클립 ${back.length}개가 다시 연결되었습니다.`].filter(Boolean).join(' ');
        if (text) msg(text, 8000);
        const h = !Q.playing && (at(Q.t) || at(Q.t - 1));
        if (h) monTitle(h);
        draw();
      }
    } catch { /* 서버가 잠깐 바쁘면 다음 확인에서 */ } finally { LK.busy = false; }
  }
  // 끊긴 동안 받지 못한 그림·영상·측정을 다시 받는다
  function reconnect(clips) {
    const keys = new Set();
    for (const c of clips) { icons.delete(c.name); keys.add(media(c).key); keys.add(c.name); keys.add(`${c.name}@orig`); }
    for (const [k, v] of chSound) if (v == null) chSound.delete(k);
    for (const [k, w] of waves) if (w.err) waves.delete(k);
    const reset = [...vids, srcVid].filter((v) => keys.has(v.dataset.name));
    if (Q.playing && !reset.includes(Q.mon === 'src' ? srcVid : video)) return;
    if (reset.length) stopPlay();
    for (const v of reset) { window.detachProxyVideo(v); delete v.dataset.name; }
    if (reset.includes(srcVid) && Q.src) seekSource(Q.srcPos || 0);
    if (Q.mon === 'tl') showTimelineFrame();
  }
  setInterval(checkLinks, 2000);
  document.addEventListener('visibilitychange', checkLinks);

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
  // 편집 모니터 더블클릭 = 전체 화면(D-163). 다시 더블클릭하거나 Esc로 돌아온다. 전체 화면에서도 재생·이동 단축키는 그대로
  for (const id of ['srcViewer', 'monViewer']) {
    $(id).title = '더블클릭: 전체 화면(Esc로 돌아가기)';
    $(id).addEventListener('dblclick', () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (id === 'srcViewer' ? Q.src : Q.clips.length) $(id).requestFullscreen({ navigationUI: 'hide' }).catch((e) => msg(`전체 화면으로 바꾸지 못했습니다: ${e.message}`));
    });
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.fullscreenElement) { e.preventDefault(); document.exitFullscreen().catch(() => {}); } }, true);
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
  const monTitle = (h) => { $('monName').textContent = h ? `${h.i + 1}. ${h.clip.label} · ${tc(h.clip.in + h.local)}${linkBad(h.clip) ? ' · 연결 끊김' : ''}` : ''; };
  async function showTimelineFrame() {
    const h = at(Q.t) || at(Q.t - 1); // 끝 자리면 마지막 프레임을 보인다
    $('monEmpty').style.display = h ? 'none' : '';
    $('monTc').textContent = tc(Q.t);
    monTitle(h);
    draw(); // 재생 헤드·시간코드는 바로(영상 찾기를 기다리지 않음 — A·S·화살표를 연달아 눌러도 따라온다)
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
    if (window.getMode?.() === 'restore') window.setMode('edit'); // 불러오기는 편집으로(D-135)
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
    $('srcScrub').style.background = s ? `linear-gradient(90deg, transparent ${a}%, var(--io-band) ${a}%, var(--io-band) ${b}%, transparent ${b}%)` : '';
  }
  $('srcAdd').onclick = () => { if (Q.src) { addClip(Q.src, Q.srcIn, Q.srcOut); setMon('tl'); } };
  $('srcScrub').addEventListener('input', () => { if (Q.mon !== 'src') setMon('src', { show: false }); stopPlay(); seekSource(Number($('srcScrub').value)); });
  $('monScrub').addEventListener('input', () => { if (Q.mon !== 'tl') setMon('tl', { show: false }); stopPlay(); Q.t = Math.max(0, Math.min(total() - 1, Number($('monScrub').value))); showTimelineFrame(); });

  // 재생: 타임라인은 클립 경계에서 다음 클립으로 넘어간다.
  // 같은 샷의 이어지는 구간(자르기만 한 컷)은 그대로 재생을 잇고, 그 밖에는 숨은 영상에 미리 불러 찾아 둔 다음 클립으로 바꾼다
  let raf = 0, playGen = 0, prep = null; // prep = { clip, v, ready, done, pre }
  const joins = (a, b) => media(a).key === media(b).key && b.in === a.out + 1;
  function prepare(clip) {
    if (prep?.clip === clip) return prep;
    const v = other();
    const p = { clip, v, done: false, pre: 0 };
    p.ready = loadName(media(clip), v, clip.in - off(clip)).then(() => seekTo(v, clip.in - off(clip))).then(() => { p.done = true; });
    prep = p;
    return prep;
  }
  // 클립 경계(D-137): 멈춰 있던 영상은 play() 뒤 첫 프레임이 나오기까지 약 0.1초 걸린다(크롬, 소리를 끈 재생에서 경계마다 3~4프레임 멈춤).
  // 숨은 다음 클립을 그만큼 먼저(소리는 끄고) 재생해 두고 경계에서 바꿔 보인다. playLag = 실제로 잰 그 시간(경계마다 고침)
  let playLag = 120;
  function preStart(p, delay, gen) {
    setTimeout(() => {
      if (gen !== playGen || prep !== p || !p.done || p.pre || !Q.playing) return;
      p.pre = performance.now();
      // 소리는 음량 0으로 막는다 — muted를 재생 중에 풀면 크롬이 소리 출력을 다시 열며 화면이 0.1~0.2초 멈췄다
      p.v.dataset.premute = String(p.v.volume);
      p.v.volume = 0;
      p.v.play().catch(() => {});
      if ('requestVideoFrameCallback' in p.v) p.v.requestVideoFrameCallback((now) => { playLag = Math.max(0, Math.min(300, playLag * 0.6 + (now - p.pre) * 0.4)); });
    }, Math.max(0, delay));
  }
  const unmute = (v) => { if (v.dataset.premute) { v.volume = Number(v.dataset.premute) || 1; delete v.dataset.premute; } };
  function prepareAfter(h) {
    const n = Q.clips[h.i + 1];
    if (n && !joins(h.clip, n)) prepare(n);
  }
  const applyRate = () => { for (const v of [...vids, srcVid]) v.playbackRate = Q.rate; };
  // 구간 재생(/, Ctrl+/, Ctrl+Space)이 끝 프레임에 닿으면: 반복이면 처음부터 다시, 아니면 멈춘다
  function rangeEnd(f) {
    const r = Q.range;
    if (!r || f < r.b) return false;
    stopPlay();
    if (r.loop) playRange(r.a, r.b, true);
    else if (Q.mon === 'tl') { Q.t = r.b; showTimelineFrame(); }
    return true;
  }
  async function startPlay() {
    applyRate();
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
        if (rangeEnd(Q.srcPos)) return;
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
      let lastMt = null, pre = false;
      const cb = (now, md) => {
        if (!Q.playing || gen !== playGen || h !== mine || v !== video) return;
        const end = (mine.clip.out + 1 - off(mine.clip)) / FPS, dur = lastMt != null && md.mediaTime > lastMt ? md.mediaTime - lastMt : 1 / FPS;
        lastMt = md.mediaTime;
        // 경계까지 남은 시간이 다음 클립의 시작 지연(playLag)만큼이 되면 숨은 다음 클립을 먼저 재생(D-137)
        const msLeft = (end - md.mediaTime) * 1000 + (md.expectedDisplayTime - performance.now());
        const next = Q.clips[mine.i + 1];
        if (!pre && next && !joins(mine.clip, next) && msLeft <= playLag + 2000 / FPS) { pre = true; preStart(prepare(next), msLeft - playLag, gen); }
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
        if (!next) { switching = false; if (Q.range?.loop) { rangeEnd(Infinity); return; } Q.t = total(); stopPlay(); showTimelineFrame(); return; }
        h = { i: h.i + 1, clip: next, local: 0, start: startOf(h.i + 1) };
        if (!joins(cur, next) || video.ended) {
          const p = prepare(next);
          prep = null;
          await p.ready; // 보통은 이미 끝나 있다
          if (gen !== playGen) { switching = false; return; }
          showVid(p.v); // 찾아 둔 첫 프레임(in)을 바로 보이고 재생(먼저 재생해 두었으면 이미 움직이는 중 — 소리만 켠다)
          unmute(p.v);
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
        if (rangeEnd(Q.t)) return;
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
    cancelAnimationFrame(revRaf);
    Q.rev = null;
    Q.range = null;
    Q.rate = 1;
    applyRate();
    vids.forEach((v) => { v.pause(); unmute(v); });
    if (!srcVid.paused) Q.srcPos = Math.round(srcVid.currentTime * FPS);
    srcVid.pause();
    $('monPlay').textContent = '▶';
    $('srcPlay').textContent = '▶';
  }
  const togglePlay = (m) => { if (Q.mon !== m) setMon(m, { show: false }); Q.playing ? stopPlay() : startPlay(); };
  $('monPlay').onclick = () => togglePlay('tl');
  $('srcPlay').onclick = () => togglePlay('src');
  const stepTl = (d) => { stopPlay(); Q.t = Math.max(0, Math.min(total(), Q.t + d)); reveal(); showTimelineFrame(); };
  // 구간 [a, b) 재생. 소스는 그 자리로 찾아간 뒤 재생한다
  function playRange(a, b, loop = false) {
    stopPlay();
    if (b <= a) return;
    if (Q.mon === 'tl') { Q.t = a; Q.range = { a, b, loop }; reveal(); startPlay(); }
    else if (Q.src) seekSource(a).then(() => { Q.range = { a, b, loop }; startPlay(); });
  }
  // 거꾸로 재생(J): 다시 누르면 두 배씩(8배까지). 프레임을 차례로 찾아 보인다(브라우저 영상은 거꾸로 재생하지 못함)
  let revRaf = 0;
  function reverse() {
    if (Q.rev) { Q.rev.rate = Math.min(8, Q.rev.rate * 2); return; }
    const m = Q.mon;
    if (m === 'tl' ? !Q.clips.length : !Q.src) return;
    let pos = m === 'tl' ? Q.t : srcFrame();
    stopPlay();
    Q.rev = { rate: 1 };
    const gen = playGen;
    let last = performance.now(), busy = false;
    const tick = (now) => {
      if (!Q.rev || gen !== playGen) return;
      pos = Math.max(0, pos - ((now - last) / 1000) * FPS * Q.rev.rate);
      last = now;
      if (!busy) {
        busy = true;
        const f = Math.round(pos);
        (m === 'tl' ? ((Q.t = f), reveal(), showTimelineFrame()) : seekSource(f)).finally(() => { busy = false; });
      }
      if (pos <= 0) { Q.rev = null; return; }
      revRaf = requestAnimationFrame(tick);
    };
    revRaf = requestAnimationFrame(tick);
  }
  // 앞으로 재생(L): 재생 중에 다시 누르면 두 배씩(8배까지)
  function forward() {
    if (Q.rev) stopPlay();
    if (Q.playing) { Q.rate = Math.min(8, Q.rate * 2); applyRate(); return; }
    startPlay();
  }
  // 커서가 보이는 범위 밖이면 보이게 옮긴다
  function reveal() {
    const span = TimelineView.span(viewTotal(), Q.zoom);
    if (Q.t < Q.scroll || Q.t > Q.scroll + span * 0.98) Q.scroll = Math.max(0, Q.t - span * 0.2);
  }
  const stepSrc = (d) => { stopPlay(); seekSource(srcFrame() + d); };
  const onTl = (fn) => () => { if (Q.mon !== 'tl') setMon('tl', { show: false }); fn(); };
  $('monPrev').onclick = onTl(() => stepTl(-1));
  $('monNext').onclick = onTl(() => stepTl(1));
  $('monHome').onclick = onTl(() => stepTl(-1e9));
  $('monEnd').onclick = onTl(() => stepTl(1e9));
  $('srcPrev').onclick = () => { if (Q.mon !== 'src') setMon('src', { show: false }); stepSrc(-1); };
  $('srcNext').onclick = () => { if (Q.mon !== 'src') setMon('src', { show: false }); stepSrc(1); };

  // ---------------------------------------------------------------- 타임라인 그리기
  const RULER = 22;
  let VH = store.get('nrs.seqvh', 56); // 영상 줄 높이(Ctrl+↑/↓)
  // 음성 줄: CH1~CH4는 늘, CH5부터는 타임라인 클립 중 그 채널에 소리가 있는 것이 있을 때만(D-127 → D-162).
  // 소리가 있는지는 서버가 한 번 재고, 재기 전이거나 재지 못했으면 줄을 숨기지 않는다
  const chSound = new Map(); // 샷 key → 소리가 있는 채널 번호들 | null(재는 중·재지 못함)
  let soundQueue = Promise.resolve();
  function soundOf(cl) {
    const shot = shotFor(cl);
    if (!chSound.has(shot.key)) {
      chSound.set(shot.key, null);
      soundQueue = soundQueue.then(() => api('/api/sequence/channel-sound', { name: shot.name })).then((r) => { chSound.set(shot.key, r.sound); draw(); }).catch(() => {});
    }
    return chSound.get(shot.key);
  }
  const audioRows = () => O.audioRows(Q.clips, (c) => shotFor(c)?.channels?.length || 0, soundOf);
  const chOf = (cl) => shotFor(cl)?.channels?.length ?? 4; // 이 클립이 가진 채널 수
  function layout(H) {
    const rows = [{ k: 'ruler', y: 0, h: RULER }, { k: 'V1', y: RULER, h: VH }];
    const chs = audioRows(), hs = O.rowHeights(chs.map((ch) => !!WV[ch]), H - RULER - VH);
    let y = RULER + VH;
    chs.forEach((ch, i) => { rows.push({ k: `A${ch + 1}`, ch, y, h: hs[i] }); y += hs[i]; });
    return rows;
  }
  // ---------------------------------------------------------------- 채널 파형(D-163): 음성 줄 머리의 파형 단추로 채널마다 켠다
  // 보기만 하는 것이라 음소거·채널 삭제(T)와 따로 저장한다 — 출력·내보내기 목록과는 상관없다
  const WV = store.get('nrs.seqwave', {}); // 채널 번호 → true
  const waves = new Map(); // 'key|채널|복구 결과' → { peaks } | { wait } | { err }
  const WAVE_FLOOR = 90, WAVE_LOW = 60; // 서버 값 0 = −90dBFS, 그림은 −60dBFS부터
  let waveBusy = 0;
  const waveQueue = [];
  function waveOf(cl, ch) {
    const shot = shotFor(cl), k = `${shot.key}|${ch}|${cl.restored?.sha256 || ''}`;
    if (!waves.has(k)) {
      const w = { wait: true };
      waves.set(k, w);
      waveQueue.push(async () => {
        try {
          const r = await api('/api/sequence/waveform', { name: shot.name, ch, ...(cl.restored && { restored: cl.restored }) });
          w.peaks = Uint8Array.from(atob(r.peaks), (x) => x.charCodeAt(0));
        } catch (e) { w.err = e.message; }
        w.wait = false;
        draw();
      });
      pumpWaves();
    }
    return waves.get(k);
  }
  function pumpWaves() {
    while (waveBusy < 2 && waveQueue.length) { waveBusy++; waveQueue.shift()().finally(() => { waveBusy--; pumpWaves(); }); }
  }
  // 클립 하나의 파형을 [x0, x1]에. 보이는 가로 한 칸마다 그 사이 프레임의 가장 큰 값(0dBFS = 줄 가득, −60dBFS 이하 = 가운데 줄만)
  function drawWave(g, cl, ch, x0, x1, top, hh, W) {
    const w = waveOf(cl, O.srcOf(cl, ch)), mid = top + hh / 2, a = Math.max(0, Math.floor(x0 + 1)), b = Math.min(W, Math.ceil(x1 - 1));
    if (b <= a) return;
    g.save(); g.beginPath(); g.rect(a, top, b - a, hh); g.clip();
    g.fillStyle = g.strokeStyle = uiColor('--tl-wave');
    const none = w.peaks && (O.peakIn(w.peaks, cl.in, cl.out + 1, cl.out) / 255) * WAVE_FLOOR <= WAVE_FLOOR - WAVE_LOW;
    const say = !w.peaks ? (w.err ? '파형을 읽지 못함' : '파형 읽는 중…') : none ? '소리 없음' : '';
    let line = a;
    if (say) { // 글은 줄 가운데에 두고 가운데 줄은 글 뒤부터 긋는다 — 낮은 줄(18px)에서도 잘리지 않는다
      const x = Math.max(x0, 0) + 5;
      g.globalAlpha = 0.85; g.font = '11px "Malgun Gothic", sans-serif'; g.textBaseline = 'middle'; g.fillText(say, x, mid + 0.5); line = Math.ceil(x + g.measureText(say).width + 5);
    }
    g.globalAlpha = 0.45; if (b > line) g.fillRect(line, Math.round(mid), b - line, 1); g.globalAlpha = 1;
    if (w.peaks) {
      const per = len(cl) / (x1 - x0), half = hh / 2 - 1;
      g.beginPath();
      for (let x = a; x < b; x++) {
        const v = O.peakIn(w.peaks, cl.in + (x - x0) * per, cl.in + (x + 1 - x0) * per, cl.out), q = (v / 255) * WAVE_FLOOR - (WAVE_FLOOR - WAVE_LOW);
        if (q > 0) { const h = Math.max(1, (q / WAVE_LOW) * half); g.rect(x, mid - h, 1, 2 * h); }
      }
      g.fill();
    }
    g.restore();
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
  let chDrag = null; // 옮기는 중의 채널 { from: { 클립 id: 자리 }, to: 놓을 자리 }(D-179)
  let marquee = null; // 끌어서 고르는 중의 네모 { x0, y0, x1, y1 }(캔버스 좌표, D-143)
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
        <button class="trk wv ${WV[c] ? 'w-on' : ''}" data-wave="${c}" aria-label="CH${c + 1} 파형" title="파형: 이 채널에 소리가 있는지, 어디부터 있는지 봅니다(보기만 — 재생·출력은 그대로)"><svg viewBox="0 0 12 10"><path d="M1 4v2M3.5 2v6M6 .5v9M8.5 3v4M11 4v2"/></svg></button>
        <button class="trk ${off ? 'o-on' : ''}" data-off="${c}" title="삭제: 이 채널을 재생·출력에서 뺍니다(원본 파일은 그대로, 다시 누르면 되살림). 그 자리는 같은 역할의 다른 채널이 대신합니다(예: CH1을 빼면 CH3이 음성). 녹음된 소리가 없는 채널(마이크 없이 쉬익 소리만)은 대신 넣지 않고 비웁니다">✕</button></div>`;
    }).join('');
    if (heads !== headsHtml) $('seqHeads').innerHTML = headsHtml = heads;
    $('seqOrig').disabled = !Q.clips.find((x) => x.id === Q.sel)?.restored;
    $('selRestore').disabled = !Q.sel && !Q.clips.length;
    showProgramPos();
    // 눈금자
    g.fillStyle = uiColor('--tl-ruler'); g.fillRect(0, 0, W, RULER);
    const spanSec = W / ppf(W) / FPS;
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => (s / spanSec) * W >= 80) || 1200;
    g.font = '12px Consolas, monospace'; g.fillStyle = uiColor('--tl-ruler-text'); g.strokeStyle = uiColor('--tl-ruler-tick');
    const t0 = Math.floor(Q.scroll / FPS / step) * step;
    for (let s = t0; s * FPS <= Q.scroll + W / ppf(W); s += step) {
      const x = Math.round(xOf(s * FPS, W)) + 0.5;
      g.beginPath(); g.moveTo(x, RULER - 7); g.lineTo(x, RULER); g.stroke();
      g.fillText(tc(s * FPS), x + 3, 11);
    }
    for (const r of rows.slice(1)) { g.fillStyle = uiColor('--tl-track'); g.fillRect(0, r.y, W, r.h); g.fillStyle = uiColor('--tl-line'); g.fillRect(0, r.y + r.h - 1, W, 1); }
    // 클립
    let s = 0;
    Q.clips.forEach((cl, i) => {
      const x0 = xOf(s, W), x1 = xOf(s + len(cl), W);
      s += len(cl);
      if (x1 < 0 || x0 > W) return;
      const missing = linkBad(cl); // 연결 = 초록 계열, 끊김 = 붉은 계열(D-163)
      const sel = picked(cl.id);
      for (const r of rows.slice(1)) {
        const top = r.y + 2, hh = r.h - 5, w = Math.max(1, x1 - x0 - 1);
        // 음성 줄에는 글자를 쓰지 않는다(D-143 — 채널 상태는 색으로: 음소거 = 누런색, 삭제·뺀 채널 = 빈칸에 점선, 채널 없음 = 빈칸)
        const absent = r.k !== 'V1' && r.ch >= chOf(cl);
        const cut = r.k !== 'V1' && !absent && (cl.chOff?.includes(r.ch) || T.off[r.ch]);
        const chSel = r.k !== 'V1' && Q.pickCh.has(`${cl.id}:${r.ch}`);
        if (r.k === 'V1') g.fillStyle = missing ? uiColor('--tl-missing') : cl.restored ? uiColor('--tl-restored') : cl.kind === 'sync' ? uiColor('--tl-sync') : uiColor('--tl-video');
        else g.fillStyle = absent || cut ? uiColor('--tl-track') : missing ? uiColor('--tl-audio-missing') : chSel ? uiColor('--tl-audio-sel') : T.mute[r.ch] ? uiColor('--tl-audio-mute') : cl.kind === 'sync' ? uiColor('--tl-audio-sync') : uiColor('--tl-audio');
        g.fillRect(x0 + 0.5, top, w, hh);
        if (r.ch != null && WV[r.ch] && !absent && !cut && shotFor(cl)) drawWave(g, cl, r.ch, x0, x1, top, hh, W);
        if (cut) { g.save(); g.setLineDash([3, 3]); g.strokeStyle = uiColor('--tl-cut'); g.lineWidth = 1; g.strokeRect(x0 + 1.5, top + 0.5, Math.max(1, w - 2), hh - 1); g.restore(); }
        if (sel || chSel) { g.strokeStyle = uiColor('--tl-sel'); g.lineWidth = 1.5; g.strokeRect(x0 + 1, top + 0.5, Math.max(1, x1 - x0 - 2), hh - 1); }
        if (r.k === 'V1') {
          g.save(); g.beginPath(); g.rect(x0, top, Math.max(0, x1 - x0 - 2), hh); g.clip();
          g.fillStyle = uiColor('--tl-text'); g.font = '12px "Malgun Gothic", sans-serif';
          const im = icon(cl.name);
          if (im.complete && im.naturalWidth) g.drawImage(im, x0 + 2, top + 14, (im.naturalWidth / im.naturalHeight) * (hh - 16), hh - 16);
          g.fillText(`${i + 1}. ${cl.label}${cl.kind === 'sync' ? ' (싱크)' : ''}${cl.restored ? ' · 복구 결과' : ''}${missing ? ' · 연결 끊김' : ''}`, x0 + 4, top + 10);
          g.restore();
        }
      }
    });
    // 채널 옮기기(D-179): 놓을 자리를 밝게
    if (chDrag) {
      const r = rows.find((q) => q.ch === chDrag.to);
      let t = 0;
      for (const cl of Q.clips) {
        const x0 = xOf(t, W), x1 = xOf(t += len(cl), W);
        if (!r || chDrag.from[cl.id] === undefined || chDrag.from[cl.id] === chDrag.to || r.ch >= chOf(cl)) continue;
        g.globalAlpha = 0.45; g.fillStyle = uiColor('--tl-audio-sel'); g.fillRect(x0 + 0.5, r.y + 2, Math.max(1, x1 - x0 - 1), r.h - 5); g.globalAlpha = 1;
        g.strokeStyle = uiColor('--tl-pick'); g.lineWidth = 2; g.strokeRect(x0 + 1, r.y + 2.5, Math.max(1, x1 - x0 - 2), r.h - 6);
      }
    }
    // 끌어서 고르는 네모(D-143)
    if (marquee) {
      const a = Math.min(marquee.x0, marquee.x1), b = Math.min(marquee.y0, marquee.y1);
      g.fillStyle = uiColor('--io-fill'); g.fillRect(a, b, Math.abs(marquee.x1 - marquee.x0), Math.abs(marquee.y1 - marquee.y0));
      g.strokeStyle = uiColor('--io'); g.lineWidth = 1; g.strokeRect(a + 0.5, b + 0.5, Math.abs(marquee.x1 - marquee.x0), Math.abs(marquee.y1 - marquee.y0));
    }
    if (graphReady) applyMonitorGains(); // 지금 클립에서 뺀 채널(D-143)은 모니터에서도 끈다(소리 연결 뒤에만 — 처음 그리기는 그보다 먼저다)
    drawShake(g, rows, W); // 앞뒤 흔들림 제안(D-142): 잘릴 부분 빗금, 짧아지는 클립 주황
    // 타임라인 I/O(눈금자에 띠, 끝 포함)와 시퀀스 마커(D-136)
    if (Q.tIn != null || Q.tOut != null) {
      const a = xOf(Q.tIn ?? 0, W), b = xOf((Q.tOut ?? total() - 1) + 1, W);
      g.fillStyle = uiColor('--io-band'); g.fillRect(a, RULER - 8, Math.max(1, b - a), 8);
      g.fillStyle = uiColor('--io-fill'); g.fillRect(a, RULER, Math.max(1, b - a), H - RULER);
      g.fillStyle = uiColor('--io');
      if (Q.tIn != null) g.fillRect(Math.round(a), RULER - 10, 2, H - RULER + 10);
      if (Q.tOut != null) g.fillRect(Math.round(b) - 2, RULER - 10, 2, H - RULER + 10);
    }
    g.fillStyle = uiColor('--marker');
    for (const m of Q.markers) {
      const x = Math.round(xOf(m, W)) + 0.5;
      if (x < -6 || x > W + 6) continue;
      g.beginPath(); g.moveTo(x - 5, 0); g.lineTo(x + 5, 0); g.lineTo(x, 8); g.closePath(); g.fill();
    }
    // 삽입 표시
    if (dropAt != null) {
      const x = xOf(startOf(dropAt), W);
      g.fillStyle = uiColor('--tl-pick'); g.fillRect(x - 1, RULER, 3, H - RULER);
    }
    // 재생 헤드
    const px = Math.round(xOf(Q.t, W)) + 0.5;
    g.strokeStyle = uiColor('--playhead'); g.lineWidth = 1;
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
    g.fillStyle = uiColor('--playhead');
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
    const many = Q.pick.size > 1 || Q.pickCh.size ? `<div>고른 것</div><div>클립 ${Q.pick.size}개${Q.pickCh.size ? ` · 채널 ${Q.pickCh.size}개` : ''} — Delete로 지움</div>` : '';
    const html = many + (c ? [['클립', `${i + 1}. ${esc(c.label)} (${esc(c.name)})`], ['분류', c.kind === 'sync' ? '싱크' : '스케치'], ['소스 구간', `${tc(c.in)} ~ ${tc(c.out)}`], ['길이', `${tc(len(c))} (${len(c)}프레임)`], ['타임라인 위치', tc(startOf(i))], ['재생 미디어', c.restored ? '복구 결과(원본은 그대로)' : '원본 프록시'], ['연결', esc(linkWhy(c))]].concat(c.chOff?.length ? [['뺀 채널', c.chOff.map((x) => `CH${x + 1}`).join(', ') + ' (Ctrl+Z로 되돌림)']] : [], c.chMap ? [['옮긴 채널', Object.entries(c.chMap).map(([to, s]) => `CH${Number(to) + 1} 자리에 CH${s + 1} 소리`).join(', ')]] : []).map(([k, v]) => `<div>${k}</div><div>${v}</div>`).join('') : '<div>—</div><div class="faint">타임라인에서 클립을 누르세요.</div>');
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
    const row = layout(r.height).find((q) => e.clientY - r.top >= q.y && e.clientY - r.top < q.y + q.h);
    const audio = row && row.k !== 'V1' && row.k !== 'ruler';
    box.style.cursor = h.zone === 'trimIn' || h.zone === 'trimOut' ? 'ew-resize' : h.zone === 'clip' ? (audio ? (row.ch != null && liveCh(h.clip, row.ch) ? 'ns-resize' : 'cell') : 'grab') : h.zone === 'empty' ? 'crosshair' : 'var(--cur-head)'; // 시간 눈금 = 구리색 화살표(D-164 — 예전 글자 입력 막대는 누르면 옮겨지는 곳으로 보이지 않았다)
  });
  box.addEventListener('pointerdown', (e) => {
    const r = box.getBoundingClientRect(), W = r.width;
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const h = hit(x, y, W);
    stopPlay();
    if (Q.mon !== 'tl') setMon('tl');
    const scrub = (cx) => { Q.t = Math.max(0, Math.min(total() - 1, Math.round(tOf(cx - r.left, W)))); showTimelineFrame(); };
    let mv, up;
    const rows = layout(r.height), row = rows.find((q) => y >= q.y && y < q.y + q.h);
    const onAudio = !!row && row.k !== 'V1' && row.k !== 'ruler';
    // Ctrl+클릭(D-143): 영상 줄 = 클립 통째로 더하기/빼기, 음성 줄 = 그 클립의 그 채널만 더하기/빼기
    if (e.ctrlKey && h.clip && row && row.k !== 'ruler') {
      withPick(() => {
        if (!Q.pick.size && !Q.pickCh.size && Q.sel != null) Q.pick.add(Q.sel); // 그냥 클릭으로 고른 클립은 그대로 두고 더한다
        const id = h.clip.id;
        if (!onAudio) {
          if (Q.pick.has(id)) Q.pick.delete(id); else Q.pick.add(id);
          for (const k of [...Q.pickCh]) if (k.startsWith(`${id}:`)) Q.pickCh.delete(k);
          Q.sel = Q.pick.has(id) ? id : [...Q.pick][0] ?? null;
        } else if (row.ch < chOf(h.clip)) {
          const k = `${id}:${row.ch}`;
          Q.pick.delete(id);
          if (Q.pickCh.has(k)) Q.pickCh.delete(k); else Q.pickCh.add(k);
          Q.sel = id;
        }
      });
      draw();
      return;
    }
    // 빈 곳이나 음성 줄에서 끌면 네모로 고르기(D-143). 영상 줄에서 끌면 예전처럼 클립 옮기기, 가장자리는 트림. 움직이지 않으면 클릭
    if (h.zone === 'empty' || (h.zone === 'clip' && onAudio)) {
      const add = e.ctrlKey;
      // 소리가 있는 채널 막대를 위아래로 끌기 시작하면 채널 옮기기(D-179), 옆으로 끌기 시작하면 예전처럼 네모로 고르기.
      // 미리 고른 채널 막대에서 끌면 방향과 상관없이 옮기기 — 같은 줄에서 고른 것을 모두
      const grab = h.zone === 'clip' && onAudio && liveCh(h.clip, row.ch);
      const picks = grab && Q.pickCh.has(`${h.clip.id}:${row.ch}`) ? Q.clips.filter((c) => Q.pickCh.has(`${c.id}:${row.ch}`) && liveCh(c, row.ch)) : null;
      mv = (ev) => {
        const x1 = ev.clientX - r.left, y1 = ev.clientY - r.top;
        if (grab && !marquee && !chDrag && Math.hypot(x1 - x, y1 - y) >= 5 && (picks || Math.abs(y1 - y) > Math.abs(x1 - x))) chDrag = { from: Object.fromEntries((picks || [h.clip]).map((c) => [c.id, row.ch])), to: row.ch };
        if (chDrag) {
          chDrag.to = rows.find((q) => q.ch != null && y1 >= q.y && y1 < q.y + q.h)?.ch ?? row.ch; // 음성 줄 밖 = 제자리(옮기지 않음)
          return draw();
        }
        if (!marquee && Math.hypot(x1 - x, y1 - y) < 5) return;
        marquee = { x0: x, y0: Math.max(RULER, y), x1, y1: Math.max(RULER, y1) };
        draw();
      };
      up = () => {
        if (chDrag) {
          const d = chDrag;
          chDrag = null;
          if (d.to !== row.ch) moveCh(d.from, d.to);
          return draw();
        }
        if (!marquee) { // 클릭: 빈 곳 = 고른 것 풀기, 음성 줄 = 그 클립 고르기 — 재생 헤드는 그 자리로
          if (h.zone === 'empty') Q.sel = null; else { Q.sel = h.clip.id; warmRestore(h.clip.name); }
          scrub(e.clientX);
          return draw();
        }
        const m = marquee;
        marquee = null;
        const idx = O.clipsInSpan(Q.clips, tOf(Math.min(m.x0, m.x1), W), tOf(Math.max(m.x0, m.x1), W));
        const top = Math.min(m.y0, m.y1), bot = Math.max(m.y0, m.y1);
        const hitRows = rows.filter((q) => q.k !== 'ruler' && q.y < bot && q.y + q.h > top);
        withPick(() => {
          if (!add) { Q.pick.clear(); Q.pickCh.clear(); }
          else if (!Q.pick.size && !Q.pickCh.size && Q.sel != null) Q.pick.add(Q.sel);
          if (hitRows.some((q) => q.k === 'V1')) for (const i of idx) Q.pick.add(Q.clips[i].id); // 영상 줄까지 덮으면 클립 통째로
          else for (const i of idx) for (const q of hitRows) if (q.ch < chOf(Q.clips[i]) && !Q.pick.has(Q.clips[i].id)) Q.pickCh.add(`${Q.clips[i].id}:${q.ch}`);
          Q.sel = idx.length ? Q.clips[idx[0]].id : Q.sel;
        });
        if (idx.length) msg(`클립 ${Q.pick.size}개${Q.pickCh.size ? ` · 채널 ${Q.pickCh.size}개` : ''}를 골랐습니다. Delete로 지웁니다.`);
        draw();
      };
    } else if (h.zone === 'ruler') {
      scrub(e.clientX);
      mv = (ev) => scrub(ev.clientX);
    } else {
      Q.sel = h.clip.id;
      warmRestore(h.clip.name);
      const before = historyState();
      const c0 = { ...h.clip };
      let moved = false;
      if (h.zone === 'trimIn' || h.zone === 'trimOut') {
        mv = (ev) => {
          const df = Math.round((ev.clientX - e.clientX) / ppf(W));
          const cl = Q.clips[h.i];
          // 구간 복구 결과가 연결된 클립은 그 구간 밖으로 늘리지 않는다(D-109)
          const r = cl.restored?.range;
          if (h.zone === 'trimIn') cl.in = Math.max(r ? r.in : 0, Math.min(c0.out, c0.in + df));
          else cl.out = Math.min((r ? r.out : cl.frames || shotFor(cl)?.frames || c0.out + 1) - 1, Math.max(c0.in, c0.out + df));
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
          if (historyState() !== before) commit('drag', before);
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
      Q.zoom = Math.max(1, Math.min(Q.maxZoom, Q.zoom * (e.deltaY < 0 ? 1.25 : 0.8)));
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
    const { mute: m, off: o, wave: w } = e.target.closest('button')?.dataset || {};
    if (w !== undefined) { if (WV[w]) delete WV[w]; else WV[w] = true; store.set('nrs.seqwave', WV); draw(); }
    if (m !== undefined) { T.mute[m] = !T.mute[m]; saveTracks(); }
    if (o !== undefined) { T.off[o] = !T.off[o]; saveTracks(); }
  });
  // 모니터 소리를 채널별로 끈다(Web Audio: 채널 분리 → 채널마다 이득). 프록시에 그 채널이 없으면(스테레오 프록시의 CH3·4) 영향 없음
  let actx = null, chGains = null, split = null;
  function ensureGraph() {
    if (actx) return;
    try {
      actx = new AudioContext();
      split = actx.createChannelSplitter(4);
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
    graphReady = !!chGains;
    applyMonitorGains();
  }
  // 소리 연결은 첫 클릭·키에서 미리(D-137): 예전에는 처음 재생할 때 만들었는데, 재생 중인 영상의 소리를 Web Audio로 돌리면
  // 영상이 0.6~0.9초 멈췄다(소리를 켠 측정에서 첫 재생마다). 멈춰 있는 영상에 연결하면 멈춤이 없다. 브라우저는 사용자 조작 뒤에만 소리를 켠다
  const earlyGraph = () => { ensureGraph(); actx?.resume().catch(() => {}); };
  for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, earlyGraph, { capture: true, once: true });
  const wired = [0, 1]; // A1·A2 이득이 지금 받는 재생 채널
  function applyMonitorGains() {
    if (!chGains) return;
    // 옮긴 채널(D-179): A1·A2에 그 채널을 잇는다. 골라 담은 미디어(pickOf)는 이미 왼쪽 = A1, 오른쪽 = A2
    const now = Q.mon === 'tl' ? at(Math.min(Q.t, Math.max(0, total() - 1)))?.clip : null;
    const pair = (now && !pickOf(now) && O.monitorPair(now)) || [0, 1];
    for (const s of [0, 1]) if (wired[s] !== pair[s]) { split.disconnect(chGains[s]); if (pair[s] < 2) split.connect(chGains[s], pair[s]); wired[s] = pair[s]; } // 이 재생 미디어에 없는 채널이면 소리 없음
    // 편집 타임라인을 볼 때는 지금 클립에서 뺀 채널(D-143)도 끈다. 소스 모니터는 트랙 상태만
    const cut = now?.chOff || [];
    chGains.forEach((g, c) => { const v = T.mute[c] || T.off[c] || cut.includes(c) ? 0 : 1; if (g.gain.value !== v) g.gain.value = v; });
  }
  for (const v of [...vids, srcVid]) v.addEventListener('play', () => { ensureGraph(); actx?.resume(); window.AudioMeter?.start(); });
  $('seqUndo').onclick = undo;
  $('seqRedo').onclick = redo;
  $('seqCut').onclick = cutAtPlayhead;
  $('seqDel').onclick = deleteSel;
  $('seqOrig').onclick = originalSel;
  $('seqRestore').onclick = () => {
    const clip = Q.clips.find((c) => c.id === Q.sel) || at(Q.t)?.clip;
    if (!clip) return msg('복구할 클립을 타임라인에서 고르세요.');
    window.openShotForRestore(clip.name, cutOfClip(clip));
  };

  // ---------------------------------------------------------------- 키보드: EDIUS 기본 단축키(D-136)
  // 근거: Grass Valley EDIUS 매뉴얼 부록 "Default Keyboard Shortcuts"(Edit·Delete·Select·Move·View·Play·Marker·Mode 표).
  // 이 타임라인은 영상 한 줄 + 클립 사이 빈틈 없음(늘 리플)이라, 빈틈을 남기는 동작(Delete, D)도 뒤를 당긴다.
  // 키는 e.code(자판 위치)로 본다 — 한글 입력 상태에서도 A·S·C가 그대로 듣는다.
  let msgTimer = 0;
  const msg = (text, ms = 4000) => { const el = $('seqMsg'); el.textContent = text; clearTimeout(msgTimer); msgTimer = setTimeout(() => (el.textContent = ''), ms); };
  const lim = {
    minIn: (c) => c.restored?.range?.in ?? 0,
    maxOut: (c) => (c.restored?.range ? c.restored.range.out : c.frames || shotFor(c)?.frames || c.out + 1) - 1,
  };
  // 클립 배열을 바꾸는 편집: 되돌리기 한 번. fn이 null을 돌려주면 아무것도 하지 않는다
  function edit(label, fn) {
    const r = fn(Q.clips);
    if (!r) return false;
    commit(label);
    Q.clips = r;
    if (!Q.clips.some((c) => c.id === Q.sel)) Q.sel = null;
    changed();
    return true;
  }
  const clampT = (t) => Math.max(0, Math.min(total(), Math.round(t)));
  function goTl(t) { if (Q.mon !== 'tl') setMon('tl', { show: false }); stopPlay(); Q.t = clampT(t); reveal(); showTimelineFrame(); }
  const goSrc = (f) => { if (!Q.src) return; stopPlay(); seekSource(f); };
  const goCur = (f) => (Q.mon === 'tl' ? goTl(f) : goSrc(f));
  const curPos = () => (Q.mon === 'tl' ? Q.t : srcFrame());
  const selIndex = () => Q.clips.findIndex((c) => c.id === Q.sel);
  const SEC = Math.round(FPS);
  // ---------------------------------------------------------------- 앞뒤 흔들림 자동 컷 제안(D-142)
  // 서버가 샷마다 처음·끝을 재서(측정만) 뺄 프레임 수를 제안한다. 여기서는 그 제안을 지금 클립 in/out에 맞춰 보이고,
  // 사용자가 수락한 것만 in/out을 바꾼다(edit 한 번 = 리플로 뒤를 당기고 Ctrl+Z 한 번에 되돌림). 원본은 바뀌지 않는다.
  // 자르면 짧아지는(minRemainSec 미만) 클립도 제안하고 체크도 해 두되(사용자 결정 — 일괄 수락에 함께), 주황으로 따로 보인다.
  const SK = { results: null, names: [], rejected: new Set(), unchecked: new Set(), job: null, poll: 0, err: '',
    opts: { sensitivity: 3, maxCutSec: 2, minRemainSec: 3, ...store.get('nrs.shkopts', {}) } };
  const KIND = { shake: '흔들림', move: '카메라 움직임' };
  const kindText = (side, x) => `${x.kind === 'move' ? (side === 'head' ? '처음에 카메라 움직임' : '끝에서 카메라 움직임') : KIND[x.kind] || x.kind}${x.longer ? ' · 더 길 수 있음' : ''}`;
  const secText = (f) => `${(f / FPS).toFixed(2)}초`;
  // 지금 타임라인 클립에 맞춘 제안들(거절한 것 빼고). start = 클립의 타임라인 시작
  function shakeProps() {
    if (!SK.results) return [];
    const minRemain = Math.round(SK.opts.minRemainSec * FPS), list = [];
    let s = 0;
    Q.clips.forEach((c, i) => {
      const start = s, r = SK.results[c.name];
      s += len(c);
      if (!r || r.pending || r.error || r.missing || SK.rejected.has(c.id)) return;
      const t = O.edgeTrimFor(c, r, c.frames || shotFor(c)?.frames);
      if (t) list.push({ c, i, start, ...t, short: t.remain < minRemain, head: t.cutIn ? r.head : null, tail: t.cutOut ? r.tail : null });
    });
    return list;
  }
  // 제안하지 않은 알림(가장자리의 긴 부드러운 움직임 = 팬일 수 있음, 클립 전체가 흔들림)과 오류
  function shakeNotes() {
    if (!SK.results) return [];
    const out = [];
    Q.clips.forEach((c, i) => {
      const r = SK.results[c.name], fr = c.frames || shotFor(c)?.frames;
      if (!r) return;
      if (r.error) return out.push({ c, i, text: `분석하지 못함: ${r.error}` });
      const n = r.note || {};
      if (n.all && c.in === 0) out.push({ c, i, text: '클립 전체가 흔들립니다 — 다 자를 수는 없어 제안하지 않았습니다.' });
      if (n.head && c.in === 0 && !r.head) out.push({ c, i, text: `처음 ${secText(n.head.frames)}: 한 방향으로 부드러운 움직임(팬·틸트일 수 있음) — 제안하지 않음` });
      if (n.tail && c.out === fr - 1 && !r.tail) out.push({ c, i, text: `끝 ${secText(n.tail.frames)}: 한 방향으로 부드러운 움직임(팬·틸트일 수 있음) — 제안하지 않음` });
    });
    return out;
  }
  function drawShake(g, rows, W) {
    const props = shakeProps();
    if (!props.length) return;
    const v = rows.find((r) => r.k === 'V1'), last = rows[rows.length - 1];
    const top = v.y + 2, bot = last.y + last.h - 3, hh = bot - top;
    for (const p of props) {
      const col = p.short ? uiColor('--short-rgb') : uiColor('--cut-rgb');
      const seg = (a, b) => {
        const x0 = xOf(a, W), x1 = xOf(b, W);
        if (x1 < 0 || x0 > W) return;
        g.save(); g.beginPath(); g.rect(x0, top, Math.max(1, x1 - x0), hh); g.clip();
        g.fillStyle = `rgba(${col},.25)`; g.fillRect(x0, top, x1 - x0, hh);
        g.strokeStyle = `rgba(${col},.9)`; g.lineWidth = 1; g.beginPath();
        for (let x = x0 - hh; x < x1; x += 7) { g.moveTo(x, bot); g.lineTo(x + hh, top); }
        g.stroke(); g.restore();
        g.fillStyle = `rgb(${col})`; g.fillRect(Math.round(a === p.start ? x1 : x0) - 1, top, 2, hh); // 새 경계
      };
      if (p.cutIn) seg(p.start, p.start + p.cutIn);
      if (p.cutOut) seg(p.start + len(p.c) - p.cutOut, p.start + len(p.c));
      if (p.short) {
        const x0 = xOf(p.start, W), x1 = xOf(p.start + len(p.c), W);
        g.strokeStyle = uiColor('--short'); g.lineWidth = 2; g.strokeRect(x0 + 1, v.y + 1, Math.max(1, x1 - x0 - 2), v.h - 3);
        g.save(); g.beginPath(); g.rect(x0, v.y, Math.max(0, x1 - x0 - 2), v.h); g.clip();
        g.font = 'bold 11px "Malgun Gothic", sans-serif'; g.fillStyle = uiColor('--short');
        g.fillText(`자른 뒤 ${(p.remain / FPS).toFixed(1)}초`, x0 + 4, v.y + v.h - 6); g.restore();
      }
    }
  }
  function renderShake() {
    const props = shakeProps(), notes = shakeNotes();
    const j = SK.job, running = j && !j.finished;
    $('shkFind').textContent = running ? '■ 찾기 멈추기' : SK.results ? '〰 다시 찾기' : '〰 앞뒤 흔들림 찾기';
    const checked = props.filter((p) => !SK.unchecked.has(p.c.id));
    $('shkAcceptAll').disabled = !checked.length;
    $('shkAcceptAll').textContent = `체크한 것 모두 수락 (${checked.length})`;
    $('shkRejectAll').disabled = !props.length;
    const shorts = props.filter((p) => p.short).length;
    $('shkStatus').textContent = SK.err ? SK.err
      : running ? `찾는 중… ${j.done}/${j.total}${j.failed ? ` · 실패 ${j.failed}` : ''}`
      : !SK.results ? '아직 찾지 않았습니다.'
      : !props.length ? `남은 제안이 없습니다.${j?.cancelled ? ' 찾기를 멈췄습니다.' : ''}`
      : `제안 ${props.length}개${shorts ? ` (짧아지는 클립 ${shorts}개 — 주황)` : ''} · 줄어들 길이 ${secText(props.reduce((s, p) => s + p.cutIn + p.cutOut, 0))}${j?.cancelled ? ' · 찾기를 멈췄습니다' : ''}`;
    const esc1 = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    const rows = props.map((p) => {
      const parts = [];
      if (p.cutIn) parts.push(`앞 −${secText(p.cutIn)} (${kindText('head', p.head)})`);
      if (p.cutOut) parts.push(`뒤 −${secText(p.cutOut)} (${kindText('tail', p.tail)})`);
      return `<div class="shk-row${p.short ? ' short' : ''}" data-id="${p.c.id}">
        <div class="t"><input type="checkbox" data-chk title="일괄 수락에 넣기" ${SK.unchecked.has(p.c.id) ? '' : 'checked'}><span>${p.i + 1}. ${esc1(p.c.label)}</span><span class="grow"></span><button data-acc type="button">수락</button><button data-rej type="button">거절</button></div>
        <div class="d">${parts.join(' · ')}</div>
        <div class="d">남는 길이 <span class="rem">${(p.remain / FPS).toFixed(1)}초</span>${p.short ? ' — 짧아집니다. 꼭 확인하세요' : ''}
          ${p.cutIn ? '<button data-ph type="button">앞 보기</button>' : ''}${p.cutOut ? '<button data-pt type="button">뒤 보기</button>' : ''}</div></div>`;
    });
    for (const n of notes) rows.push(`<div class="shk-row note"><div class="t"><span>${n.i + 1}. ${esc1(n.c.label)}</span></div><div class="d">${esc1(n.text)}</div></div>`);
    if (SK.results && !running && !rows.length) rows.push('<div class="hint">자를 흔들림이 없습니다.</div>');
    const html = rows.join('');
    if ($('shkList').dataset.html !== html) { $('shkList').innerHTML = html; $('shkList').dataset.html = html; }
  }
  function acceptShake(ids) {
    const trims = {};
    for (const p of shakeProps()) if (ids.has(p.c.id)) trims[p.c.id] = { in: p.in, out: p.out };
    const n = Object.keys(trims).length;
    if (!n) return 0;
    const before = total();
    if (!edit('shake-trim', (cl) => O.applyEdgeTrims(cl, trims))) return 0;
    if (Q.tIn != null || Q.tOut != null) { Q.tIn = Q.tOut = null; saveIO(); }
    msg(`${n}개 클립의 앞뒤를 잘랐습니다(${secText(before - total())} 줄어듦, 뒤를 당김). Ctrl+Z 한 번에 되돌립니다.`);
    renderShake();
    return n;
  }
  function takeShake(r) {
    SK.job = r.job; SK.err = '';
    SK.results = { ...(SK.results || {}), ...r.results };
    renderShake(); draw();
  }
  function pollShake() {
    clearTimeout(SK.poll);
    SK.poll = setTimeout(async () => {
      try {
        const r = await api('/api/sequence/edge-shake/state', { names: SK.names, options: SK.opts });
        takeShake(r);
        if (r.job && !r.job.finished) pollShake();
      } catch (e) { SK.err = `상태를 읽지 못했습니다: ${e.message}`; renderShake(); }
    }, 700);
  }
  async function findShake() {
    if (SK.job && !SK.job.finished) { await api('/api/sequence/edge-shake/cancel', {}).catch(() => {}); return pollShake(); }
    // 타임라인 In~Out이 있으면 그 안에 걸친 클립만, 없으면 모든 클립
    const pick = Q.clips.filter((c, i) => { if (Q.tIn == null && Q.tOut == null) return true; const [a, b] = O.clipSpan(Q.clips, i); return b >= (Q.tIn ?? 0) && a <= (Q.tOut ?? Infinity); });
    if (!pick.length) { SK.err = '타임라인에 클립이 없습니다.'; return renderShake(); }
    SK.names = [...new Set(pick.map((c) => c.name))];
    SK.results = null; SK.rejected.clear(); SK.unchecked.clear();
    try {
      const r = await api('/api/sequence/edge-shake/start', { names: SK.names, options: SK.opts });
      takeShake(r);
      if (r.job && !r.job.finished) pollShake();
    } catch (e) { SK.err = `찾지 못했습니다: ${e.message}`; renderShake(); }
  }
  // 민감도·최대 길이·짧음 기준: 바꾸면 남은 측정으로 바로 다시 계산(다시 읽지 않음)
  for (const [id, k] of [['shkSens', 'sensitivity'], ['shkMax', 'maxCutSec'], ['shkShort', 'minRemainSec']]) {
    $(id).value = SK.opts[k];
    $(id).onchange = async () => {
      const v = Number($(id).value), el = $(id);
      if (!Number.isFinite(v) || v < Number(el.min) || v > Number(el.max)) { el.value = SK.opts[k]; return msg(`${el.min}~${el.max} 사이 숫자를 넣으세요.`); }
      SK.opts[k] = v; store.set('nrs.shkopts', SK.opts);
      if (SK.results && SK.names.length) takeShake(await api('/api/sequence/edge-shake/state', { names: SK.names, options: SK.opts }).catch((e) => ({ results: {}, job: SK.job, error: e.message })));
      else renderShake();
    };
  }
  function palTab(which) {
    $('palShake').hidden = which !== 'shake'; $('palSel').hidden = which === 'shake';
    $('palTabShake').classList.toggle('on', which === 'shake'); $('palTabSel').classList.toggle('on', which !== 'shake');
  }
  $('palTabSel').onclick = () => palTab('sel');
  $('palTabShake').onclick = () => { palTab('shake'); renderShake(); };
  $('seqShake').onclick = () => { palTab('shake'); if (!(SK.job && !SK.job.finished)) findShake(); };
  $('shkFind').onclick = findShake;
  $('shkAcceptAll').onclick = () => acceptShake(new Set(shakeProps().filter((p) => !SK.unchecked.has(p.c.id)).map((p) => p.c.id)));
  $('shkRejectAll').onclick = () => { for (const p of shakeProps()) SK.rejected.add(p.c.id); renderShake(); draw(); };
  $('shkList').onclick = (e) => {
    const row = e.target.closest('.shk-row[data-id]');
    if (!row) return;
    const id = Number(row.dataset.id), p = shakeProps().find((x) => x.c.id === id);
    if (!p) return;
    if (e.target.matches('[data-chk]')) { if (e.target.checked) SK.unchecked.delete(id); else SK.unchecked.add(id); return renderShake(); }
    if (e.target.matches('[data-acc]')) return acceptShake(new Set([id]));
    if (e.target.matches('[data-rej]')) { SK.rejected.add(id); renderShake(); return draw(); }
    if (e.target.matches('[data-ph]')) return playRange(p.start, Math.min(p.start + len(p.c), p.start + p.cutIn + 2 * SEC));
    if (e.target.matches('[data-pt]')) { const end = p.start + len(p.c); return playRange(Math.max(p.start, end - p.cutOut - 2 * SEC), end); }
    Q.sel = id;
    goTl(p.start + p.cutIn);
    draw();
  };

  // ---------------------------------------------------------------- SYNC/SK 모음(D-157)
  // 서버가 샷마다 싱크/스케치를 판정하고(길이 20초 이상 + CH1 음성 = 싱크), 스케치는 앞·싱크는 뒤로 옮긴다. 하나라도 판정하지 못하면 옮기지 않는다.
  // In이나 Out을 정해 두었으면 그 안에 통째로 들어온 클립끼리만(D-163) — 판정도 그 클립만 한다
  // 반환: 모았거나 옮길 것이 없으면 그 결과(gatherKinds), 판정하지 못해 그쳤으면 null(알림은 여기서 띄움) — 오늘 일정 내보내기(D-171)가 쓴다
  async function gatherClips(onStep, checkEdit = () => {}) {
    const btn = $('seqGather');
    if (btn.disabled) return null;
    if (!Q.clips.length) { msg('타임라인에 클립이 없습니다.'); return null; }
    const label = btn.textContent, kinds = {}, bad = [];
    const rangeNow = () => (Q.tIn == null && Q.tOut == null ? null : O.ioSpan(Q.clips, Q.tIn, Q.tOut) || [0, -1]);
    btn.disabled = true;
    try {
      // 재는 동안 클립을 더 넣었으면 그 클립도 판정한 뒤에 모은다
      for (;;) {
        const w = O.wholeClips(Q.clips, rangeNow());
        if (w.from === w.to) { msg('In~Out 안에 통째로 들어온 클립이 없습니다. 모을 클립을 다 덮게 In·Out을 잡으세요.', 8000); return null; }
        const names = [...new Set(Q.clips.slice(w.from, w.to).map((c) => c.name))].filter((n) => !kinds[n]), n = names.length;
        if (!n) break;
        let done = 0;
        await Promise.all(Array.from({ length: 3 }, async () => {
          while (names.length) {
            const name = names.shift();
            try { kinds[name] = (await api('/api/sequence/clip-kind', { name })).kind; } catch (e) { bad.push(`${Q.clips.find((c) => c.name === name)?.label || name}: ${e.message}`); }
            btn.textContent = `판정 중 ${++done}/${n}`;
            onStep?.(done, n);
          }
        }));
        checkEdit();
        if (bad.length) { msg(`클립 ${bad.length}개를 판정하지 못해 옮기지 않았습니다 — ${bad[0]}`, 12000); return null; }
      }
      const range = rangeNow(), r = O.gatherKinds(Q.clips, kinds, range), ms = r.part ? 10000 : 4000;
      const count = `${range ? 'In~Out 안: ' : ''}스케치 ${r.sketch}개 · 싱크 ${r.sync}개`, rest = r.part ? ` 경계에 걸친 클립 ${r.part}개는 그대로 두었습니다.` : '';
      if (!r.moved && r.clips.every((c, i) => c.kind === Q.clips[i].kind)) { msg(`옮길 것이 없습니다(${count}).${rest}`, ms); return r; }
      stopPlay();
      edit('gather', () => r.clips);
      if (!r.moved) { msg(`순서는 그대로입니다(${count}).${rest}`, ms); return r; }
      // In~Out은 그대로 둔다 — 그 안의 클립끼리만 바꿔 구간이 같다(D-163). 커서는 싱크가 시작하는 곳에(자리가 바뀌었으면 싱크가 있다)
      goTl(r.at);
      msg(`${count} — 모았습니다.${rest} Ctrl+Z 한 번에 되돌립니다.`, 10000);
      return r;
    } finally { btn.disabled = false; btn.textContent = label; }
  }
  $('seqGather').onclick = () => gatherClips();

  // ---------------------------------------------------------------- 오늘 일정 내보내기(D-171)
  // 카드에서 오늘(이 PC 날짜) 찍은 클립만 촬영 순서대로 타임라인에 올리고(있던 클립은 확인 뒤 바꿈) → 앞뒤 흔들림을 찾아 제안을 모두 수락 →
  // SYNC/SK 모음 → In·Out을 타임라인 전체로 잡고 내보내기 창을 띄운다. 내보내기는 창에서 사용자가 누른다.
  // 단계마다 되돌리기 하나(올리기·흔들림 자르기·모음 = Ctrl+Z 세 번). 원본은 읽기만 한다
  const dayText = (d) => { const m = String(d || '').match(/^\d+-(\d+)-(\d+)$/); return m ? `${Number(m[1])}월 ${Number(m[2])}일` : String(d || ''); };
  // 흔들림 찾기를 타임라인 모든 클립에 돌리고 끝날 때까지 기다린다(팔레트에도 진행이 보인다). 반환: 마지막 작업 상태
  async function shakeAllClips(onJob, checkEdit) {
    SK.names = [...new Set(Q.clips.map((c) => c.name))];
    SK.results = null; SK.rejected.clear(); SK.unchecked.clear(); SK.err = '';
    clearTimeout(SK.poll);
    let r = await api('/api/sequence/edge-shake/start', { names: SK.names, options: SK.opts });
    checkEdit();
    takeShake(r);
    while (r.job && !r.job.finished) {
      onJob(r.job);
      await new Promise((ok) => setTimeout(ok, 700));
      checkEdit();
      r = await api('/api/sequence/edge-shake/state', { names: SK.names, options: SK.opts });
      checkEdit();
      takeShake(r);
    }
    return r.job || { finished: true, failed: 0 };
  }
  async function todayExport() {
    const btn = $('seqToday');
    if (btn.disabled) return;
    if (SK.job && !SK.job.finished) return msg('앞뒤 흔들림 찾기가 아직 돌고 있습니다. 끝나거나 멈춘 뒤 다시 누르세요.', 6000);
    const label = btn.textContent;
    btn.disabled = true;
    try {
      btn.textContent = '오늘 클립 찾는 중…';
      let expected = editRevision;
      const checkEdit = () => {
        if (expected !== editRevision) throw new Error('도중에 편집이 바뀌어 자동 처리를 멈췄습니다. 현재 타임라인은 유지합니다.');
      };
      const t = await window.binTodayShots();
      checkEdit();
      if (!t.shots.length) return msg(`오늘(${dayText(t.day)}) 찍은 클립이 카드에 없습니다.${t.latest ? ` 이 카드의 마지막 촬영일은 ${dayText(t.latest)}입니다.` : ''}`, 10000);
      if (Q.clips.length && !confirm(`타임라인의 클립 ${Q.clips.length}개를 오늘(${dayText(t.day)}) 찍은 클립 ${t.shots.length}개로 바꿉니다.\n(Ctrl+Z로 되돌릴 수 있습니다)`)) return;
      if (window.getMode?.() === 'restore') window.setMode('edit');
      stopPlay();
      edit('today', () => t.shots.map((shot) => ({ id: nextId++, name: shot.name, kind: window.binKindOf?.(shot) || 'sketch', in: 0, out: shot.frames - 1, label: shot.label, frames: shot.frames })));
      Q.tIn = Q.tOut = null; saveIO();
      Q.t = 0; draw();
      // 1) 앞뒤 흔들림: 찾은 제안을 모두 수락(짧아지는 클립 포함 — 흔들림 팔레트의 '체크한 것 모두 수락'과 같다)
      palTab('shake');
      expected = editRevision;
      const job = await shakeAllClips((j) => { btn.textContent = `흔들림 찾는 중 ${j.done}/${j.total}`; }, checkEdit).catch((e) => {
        if (SK.job && !SK.job.finished) pollShake();
        throw e;
      });
      checkEdit();
      if (job.cancelled) return msg(`흔들림 찾기를 멈춰 여기서 그쳤습니다. 타임라인에는 오늘 클립 ${t.shots.length}개가 올라가 있습니다.`, 10000);
      const cut = acceptShake(new Set(shakeProps().map((p) => p.c.id)));
      const failed = Object.values(SK.results || {}).filter((x) => x.error).length;
      // 2) SYNC/SK 모음(판정하지 못한 클립이 있으면 알림을 남기고 그친다)
      btn.textContent = '싱크·스케치 판정 중…';
      expected = editRevision;
      const g = await gatherClips((d, n) => { btn.textContent = `싱크·스케치 판정 ${d}/${n}`; }, checkEdit);
      if (!g) return;
      // 3) 타임라인 전체를 In~Out으로 잡고 내보내기 창
      Q.tIn = 0; Q.tOut = total() - 1; saveIO();
      goTl(0);
      draw();
      msg(`오늘(${dayText(t.day)}) 클립 ${t.shots.length}개 · 앞뒤 흔들림 자른 클립 ${cut}개${failed ? ` · 흔들림을 재지 못한 클립 ${failed}개(그대로 둠)` : ''} · 스케치 ${g.sketch}개 → 싱크 ${g.sync}개 · 길이 ${tc(total())}. 단계마다 Ctrl+Z로 되돌립니다.`, 60000);
      window.openExportDialog?.('timeline');
    } catch (e) { msg(`오늘 일정 내보내기를 하지 못했습니다: ${e.message}`, 12000); }
    finally { btn.disabled = false; btn.textContent = label; }
  }
  $('seqToday').onclick = todayExport;

  // 소스 모니터의 I~O를 타임라인에 놓을 클립으로
  function srcItems() {
    const s = Q.src;
    if (!s) { msg('소스 모니터에 클립이 없습니다. 파일 서랍에서 클립을 고르세요.'); return null; }
    return [{ name: s.name, kind: window.binKindOf?.(s) || 'sketch', in: Q.srcIn, out: Q.srcOut, label: s.label, frames: s.frames }];
  }
  // 타임라인 In(있으면) 또는 커서에 끼워 넣기/덮어쓰기 — 놓은 클립을 고르고 커서는 그 끝으로(EDIUS와 같게)
  function place(items, over) {
    if (!items?.length) return;
    const at0 = Math.min(Q.tIn ?? Q.t, total()), L = items.reduce((s, c) => s + O.len(c), 0);
    if (!edit(over ? 'overwrite' : 'insert', (cl) => (over ? O.overwriteAt(cl, at0, items, newId) : O.insertAt(cl, at0, items, newId)))) return;
    Q.sel = O.at(Q.clips, at0)?.clip.id ?? null;
    if (Q.tIn != null) { Q.tIn = Q.tOut = null; saveIO(); }
    goTl(at0 + L);
    msg(`${over ? '덮어썼습니다' : '끼워 넣었습니다'}: ${tc(L)}`);
  }
  function copySel(cut) {
    const i = selIndex();
    if (i < 0) return msg('타임라인에서 클립을 고르세요.');
    Q.board = [{ ...Q.clips[i] }];
    if (cut) deleteSel();
    msg(cut ? '잘라 냈습니다(붙여 넣기: Ctrl+V).' : '복사했습니다(붙여 넣기: Ctrl+V).');
  }
  function setIO(which) {
    if (Q.mon === 'src') return $(which === 'in' ? 'srcIn' : 'srcOut').click();
    const t = Math.min(Q.t, total() - 1);
    if (which === 'in') { Q.tIn = t; if (Q.tOut != null && Q.tOut < t) Q.tOut = null; }
    else { Q.tOut = t; if (Q.tIn != null && Q.tIn > t) Q.tIn = null; }
    saveIO(); draw();
  }
  function clearIO(which) {
    if (Q.mon === 'src') {
      if (!Q.src) return;
      if (which !== 'out') Q.srcIn = 0;
      if (which !== 'in') Q.srcOut = Q.src.frames - 1;
      return showSourceInfo();
    }
    if (which !== 'out') Q.tIn = null;
    if (which !== 'in') Q.tOut = null;
    saveIO(); draw();
  }
  function goIO(which) {
    if (Q.mon === 'src') return goSrc(which === 'in' ? Q.srcIn : Q.srcOut);
    const t = which === 'in' ? Q.tIn : Q.tOut;
    if (t == null) return msg(which === 'in' ? 'In 점이 없습니다(I).' : 'Out 점이 없습니다(O).');
    goTl(t);
  }
  // Z = 고른 클립, Shift+Z = 커서 자리 클립의 처음~끝을 I/O로
  function ioToClip(i) {
    if (Q.mon === 'src') { clearIO('both'); return; }
    if (i < 0 || !Q.clips[i]) return msg('클립이 없습니다.');
    [Q.tIn, Q.tOut] = O.clipSpan(Q.clips, i);
    saveIO(); draw();
  }
  const needIO = () => { if (Q.tIn == null || Q.tOut == null) { msg('타임라인 In(I)과 Out(O)을 먼저 정하세요.'); return false; } return true; };
  function deleteIO() {
    if (!needIO()) return;
    const a = Q.tIn, b = Q.tOut + 1;
    if (edit('delete-io', (cl) => O.removeRange(cl, a, b, newId))) { Q.tIn = Q.tOut = null; saveIO(); goTl(a); msg(`In~Out ${tc(b - a)}을 지웠습니다.`); }
  }
  function cutIO() {
    if (!needIO()) return;
    edit('cut-io', (cl) => O.splitAt(O.splitAt(cl, Q.tIn, newId), Q.tOut + 1, newId));
  }
  function trimTo(side) {
    const r = side === 'in' ? O.trimInTo(Q.clips, Q.t) : O.trimOutTo(Q.clips, Q.t);
    if (!r) return msg('커서가 클립 처음에 있으면 자를 것이 없습니다.');
    edit('trim', () => r.clips);
    goTl(r.t);
  }
  function trimBy(d) {
    if (!O.editPoints(Q.clips).includes(Q.t)) return msg('편집점에 커서를 두세요(A·S로 이동).');
    const r = O.trimEdit(Q.clips, Q.t, d, lim);
    if (!r) return msg('더 늘리거나 줄일 수 없습니다(원본 길이·복구 구간 끝).');
    edit('trim', () => r.clips);
    goTl(r.t);
  }
  function joinCut() {
    const i = selIndex(), alt = i >= 0 ? O.startOf(Q.clips, i) + O.len(Q.clips[i]) : null;
    const r = O.joinAt(Q.clips, Q.t) || (alt != null && O.joinAt(Q.clips, alt));
    if (!r) return msg('없앨 자른 자리가 없습니다(같은 클립이 이어지는 편집점에 커서를 두세요).');
    edit('join', () => r);
    msg('자른 자리를 없앴습니다.');
  }
  function editJump(dir) {
    if (Q.mon !== 'tl') setMon('tl', { show: false });
    const t = dir < 0 ? O.prevEdit(Q.clips, Q.t) : O.nextEdit(Q.clips, Q.t);
    if (t != null) goTl(t);
  }
  function markerJump(dir) {
    const ms = [...Q.markers].sort((a, b) => a - b);
    const t = dir < 0 ? ms.filter((m) => m < Q.t).pop() : ms.find((m) => m > Q.t);
    if (t == null) return msg('그쪽에 마커가 없습니다.');
    goTl(t);
  }
  function toggleMarker() {
    const i = Q.markers.indexOf(Q.t);
    if (i >= 0) Q.markers.splice(i, 1); else Q.markers.push(Q.t);
    saveMarks(); draw();
    msg(i >= 0 ? '마커를 지웠습니다.' : `마커 ${tc(Q.t)}`);
  }
  function selectStep(dir) {
    if (!Q.clips.length) return;
    let i = selIndex();
    if (i < 0) i = O.at(Q.clips, Math.min(Q.t, total() - 1))?.i ?? 0;
    else i = Math.max(0, Math.min(Q.clips.length - 1, i + dir));
    Q.sel = Q.clips[i].id;
    draw();
  }
  // 소스 ↔ 타임라인 같은 프레임 찾기
  async function matchToSource(clip, f) {
    const shot = shotFor(clip);
    if (!shot) return msg('이 클립의 원본이 연결되어 있지 않습니다.');
    stopPlay();
    Q.src = shot; Q.srcIn = clip.in; Q.srcOut = clip.out; Q.srcPos = f;
    setMon('src', { show: false });
    await showSource();
    await seekSource(f);
  }
  function matchFrame() {
    const h = O.at(Q.clips, Math.min(Q.t, total() - 1));
    if (h) matchToSource(h.clip, h.clip.in + h.local);
  }
  function matchToTimeline() {
    if (!Q.src) return;
    const f = srcFrame();
    let s = 0;
    for (const c of Q.clips) {
      if (c.name === Q.src.name && f >= c.in && f <= c.out) return goTl(s + f - c.in);
      s += O.len(c);
    }
    msg('타임라인에 이 프레임이 없습니다.');
  }
  // 시간 축: Ctrl+1~9 = 눈금 한 칸이 1프레임·5프레임·1초·5초·15초·1분·5분·15분·1시간(화면에 약 10칸)
  const SCALES = [1, 5, FPS, 5 * FPS, 15 * FPS, 60 * FPS, 300 * FPS, 900 * FPS, 3600 * FPS];
  const keepView = () => { Q.prevView = { zoom: Q.zoom, scroll: Q.scroll }; };
  function setSpan(span) {
    keepView();
    Q.zoom = Math.max(1, Math.min(Q.maxZoom, viewTotal() / Math.max(1, span)));
    Q.scroll = Math.max(0, Q.t - TimelineView.span(viewTotal(), Q.zoom) / 2);
    draw();
  }
  const cursorFrac = () => Math.max(0, Math.min(1, xOf(Q.t, box.clientWidth) / Math.max(1, box.clientWidth)));
  function zoomBy(f) { keepView(); TimelineView.zoomAt(Q, viewTotal(), Q.zoom * f, cursorFrac()); draw(); }
  function pageScroll(dir) { Q.scroll = Math.max(0, Q.scroll + dir * TimelineView.span(viewTotal(), Q.zoom) * 0.8); draw(); }
  function trackHeight(d) { VH = Math.max(32, Math.min(160, VH + d)); store.set('nrs.seqvh', VH); draw(); }
  const playToggle = () => (Q.playing || Q.rev ? stopPlay() : startPlay());
  const aroundEdit = () => { const e = Q.mon === 'tl' ? O.nearestEdit(Q.clips, Q.t) ?? 0 : srcFrame(); playRange(Math.max(0, e - 2 * SEC), e + 2 * SEC); };
  const aroundCursor = () => { const c = curPos(); playRange(Math.max(0, c - 2 * SEC), c + 2 * SEC); };
  function loopPlay() {
    if (Q.mon === 'src') return Q.src && playRange(Q.srcIn, Q.srcOut + 1, true);
    playRange(Q.tIn ?? 0, Q.tOut != null ? Q.tOut + 1 : total(), true);
  }
  // [키 목록, 설명, 동작] — 단축키 창(⌨)도 이 표로 만든다
  const KEYMAP = [
    ['재생', [
      [['Space', 'Enter', 'Shift+Space', 'Shift+Enter'], '재생 / 정지', playToggle],
      [['KeyL'], '앞으로 재생(누를 때마다 2·4·8배)', forward],
      [['KeyJ'], '거꾸로 재생(누를 때마다 2·4·8배)', reverse],
      [['KeyK', 'Ctrl+KeyK', 'Shift+ArrowDown'], '멈춤', () => stopPlay()],
      [['Ctrl+Space'], '반복 재생(I~O, 없으면 전체)', loopPlay],
      [['Slash'], '편집점 앞뒤 2초 재생', aroundEdit],
      [['Ctrl+Slash'], '커서 앞뒤 2초 재생', aroundCursor],
    ]],
    ['이동', [
      [['ArrowLeft', 'Ctrl+KeyJ'], '1프레임 뒤로', () => goCur(curPos() - 1)],
      [['ArrowRight', 'Ctrl+KeyL'], '1프레임 앞으로', () => goCur(curPos() + 1)],
      [['Shift+ArrowLeft'], '10프레임 뒤로', () => goCur(curPos() - 10)],
      [['Shift+ArrowRight'], '10프레임 앞으로', () => goCur(curPos() + 10)],
      [['KeyA', 'Ctrl+ArrowLeft', 'PageUp'], '이전 편집점(클립 경계)', () => editJump(-1)],
      [['KeyS', 'Ctrl+ArrowRight', 'PageDown'], '다음 편집점(클립 경계)', () => editJump(1)],
      [['Home'], '맨 앞으로', () => goCur(0)],
      [['End'], '끝으로', () => goCur(Q.mon === 'tl' ? total() : (Q.src?.frames || 1) - 1)],
      [['KeyQ', 'Shift+KeyI'], 'In 점으로', () => goIO('in')],
      [['KeyW', 'Shift+KeyO'], 'Out 점으로', () => goIO('out')],
      [['Shift+PageUp'], '이전 마커로', () => markerJump(-1)],
      [['Shift+PageDown'], '다음 마커로', () => markerJump(1)],
    ]],
    ['In / Out · 마커', [
      [['KeyI'], 'In 점 정하기(소스·타임라인 중 고른 모니터)', () => setIO('in')],
      [['KeyO'], 'Out 점 정하기', () => setIO('out')],
      [['Alt+KeyI'], 'In 점 지우기', () => clearIO('in')],
      [['Alt+KeyO'], 'Out 점 지우기', () => clearIO('out')],
      [['KeyX'], 'In·Out 모두 지우기', () => clearIO('both')],
      [['KeyZ'], '고른 클립에 In·Out 맞추기', () => ioToClip(selIndex())],
      [['Shift+KeyZ'], '커서 자리 클립에 In·Out 맞추기', () => ioToClip(O.at(Q.clips, Math.min(Q.t, total() - 1))?.i ?? -1)],
      [['KeyV'], '마커 넣기 / 지우기', toggleMarker],
      [['Shift+Alt+KeyV'], '마커 모두 지우기', () => { Q.markers = []; saveMarks(); draw(); }],
    ]],
    ['편집', [
      [['KeyC', 'Shift+KeyC'], '커서에서 자르기', cutAtPlayhead],
      [['Alt+KeyC', 'Shift+Alt+KeyC'], 'In·Out 자리에서 자르기', cutIO],
      [['Ctrl+Delete'], '자른 자리 없애기(이어지는 같은 클립 합치기)', joinCut],
      [['Delete', 'Alt+Delete'], '고른 클립 지우기(뒤를 당김)', deleteSel],
      [['KeyD', 'Alt+KeyD'], 'In~Out 지우기(뒤를 당김)', deleteIO],
      [['Backspace'], '빈틈 지우기(이 타임라인엔 빈틈이 없음)', () => msg('이 타임라인은 클립 사이에 빈틈이 없습니다(지우면 늘 뒤를 당깁니다).')],
      [['KeyN', 'Alt+KeyN'], '앞을 커서까지 잘라 내기(트림 In)', () => trimTo('in')],
      [['KeyM', 'Alt+KeyM'], '뒤를 커서부터 잘라 내기(트림 Out)', () => trimTo('out')],
      [['Comma'], '편집점 1프레임 왼쪽으로(트림)', () => trimBy(-1)],
      [['Period'], '편집점 1프레임 오른쪽으로(트림)', () => trimBy(1)],
      [['Shift+Comma'], '편집점 10프레임 왼쪽으로', () => trimBy(-10)],
      [['Shift+Period'], '편집점 10프레임 오른쪽으로', () => trimBy(10)],
      [['BracketLeft'], '소스 I~O를 커서에 끼워 넣기', () => place(srcItems(), false)],
      [['BracketRight'], '소스 I~O를 커서에 덮어쓰기', () => place(srcItems(), true)],
      [['KeyE'], '소스 I~O를 타임라인에 넣기(끼워 넣기/덮어쓰기 모드대로)', () => place(srcItems(), Q.ovr)],
      [['Insert'], '끼워 넣기 ↔ 덮어쓰기 모드', () => { Q.ovr = !Q.ovr; showEditMode(); msg(Q.ovr ? '덮어쓰기 모드' : '끼워 넣기 모드'); }],
      [['Ctrl+KeyC', 'Ctrl+Insert'], '고른 클립 복사', () => copySel(false)],
      [['Ctrl+KeyX', 'Shift+Delete', 'Alt+KeyX'], '고른 클립 잘라 내기(뒤를 당김)', () => copySel(true)],
      [['Ctrl+KeyV', 'Shift+Insert'], '커서에 붙여 넣기(모드대로)', () => (Q.board ? place(Q.board, Q.ovr) : msg('복사한 클립이 없습니다.'))],
      [['Shift+BracketLeft'], '복사한 클립을 커서에 끼워 넣기', () => (Q.board ? place(Q.board, false) : msg('복사한 클립이 없습니다.'))],
      [['Shift+BracketRight'], '복사한 클립을 커서에 덮어쓰기', () => (Q.board ? place(Q.board, true) : msg('복사한 클립이 없습니다.'))],
      [['Alt+PageUp'], '앞 클립 고르기', () => selectStep(-1)],
      [['Alt+PageDown'], '뒤 클립 고르기', () => selectStep(1)],
      [['Ctrl+KeyZ'], '되돌리기', undo],
      [['Ctrl+KeyY', 'Ctrl+Shift+KeyZ'], '다시 실행', redo],
    ]],
    ['내보내기', [
      [['F11'], '내보내기 창: In~Out(없으면 전체)을 바로 내보내거나 목록에 추가해 한꺼번에', null], // 키는 export_queue.js가 받는다(다른 화면에서도)
    ]],
    ['화면', [
      [['Tab'], '소스 ↔ 타임라인 모니터', () => setMon(Q.mon === 'tl' ? 'src' : 'tl')],
      [['Ctrl+Alt+KeyP'], '소스 모니터로', () => setMon('src')],
      [['Ctrl+Alt+KeyR'], '타임라인 모니터로', () => setMon('tl')],
      [['KeyF'], '같은 프레임을 소스 모니터에(매치 프레임)', matchFrame],
      [['Ctrl+KeyF'], '소스 프레임을 타임라인에서 찾기', matchToTimeline],
      [['Shift+KeyY'], '고른 클립을 소스 모니터에', () => { const i = selIndex(); if (i >= 0) matchToSource(Q.clips[i], Q.clips[i].in); else msg('타임라인에서 클립을 고르세요.'); }],
      [['KeyB'], '파일 서랍 열기 / 닫기', () => $('drawerBtn').click()],
      [['Ctrl+Digit0'], '시간 축 전체 보기', () => { keepView(); Q.zoom = 1; Q.scroll = 0; draw(); }],
      [['Ctrl+NumpadAdd', 'Ctrl+Equal', 'Ctrl+Shift+Equal'], '시간 축 확대', () => zoomBy(1.5)],
      [['Ctrl+NumpadSubtract', 'Ctrl+Minus'], '시간 축 축소', () => zoomBy(1 / 1.5)],
      [SCALES.map((_, i) => `Ctrl+Digit${i + 1}`), '시간 축 눈금: 1프레임·5프레임·1초·5초·15초·1분·5분·15분·1시간', null],
      [['Ctrl+KeyU'], '시간 축 되돌리기', () => { if (Q.prevView) { const p = Q.prevView; keepView(); Object.assign(Q, p); draw(); } }],
      [['Ctrl+PageUp'], '시간 축 왼쪽으로', () => pageScroll(-1)],
      [['Ctrl+PageDown'], '시간 축 오른쪽으로', () => pageScroll(1)],
      [['Ctrl+ArrowUp'], '영상 줄 높이 크게', () => trackHeight(12)],
      [['Ctrl+ArrowDown'], '영상 줄 높이 작게', () => trackHeight(-12)],
    ]],
  ];
  const ACTIONS = new Map();
  for (const [, rows] of KEYMAP) for (const [keys, , fn] of rows) if (fn) for (const k of keys) ACTIONS.set(k, fn);
  SCALES.forEach((u, i) => ACTIONS.set(`Ctrl+Digit${i + 1}`, () => setSpan(u * 10)));
  const comboOf = (e) => `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.altKey ? 'Alt+' : ''}${e.code}`;
  window.seqKeyCombo = comboOf;
  // 모니터 화질(D-137): 프록시 = 카메라가 만든 저해상도(가벼움) / 원본 = P2 원본 AVC-Intra를 그대로(선명, 모든 프레임 바로)
  function showMonQ() { const b = $('seqMonQ'); b.textContent = monQ === 'orig' ? '화질: 원본' : '화질: 프록시'; b.classList.toggle('on', monQ === 'orig'); }
  showMonQ();
  $('seqMonQ').onclick = () => {
    monQ = monQ === 'orig' ? 'proxy' : 'orig';
    store.set('nrs.monq', monQ);
    stopPlay();
    prep = null;
    showMonQ();
    if (Q.mon === 'tl') showTimelineFrame(); else showSource();
    msg(monQ === 'orig' ? '모니터: 원본 화질(P2 카드 원본을 다시 압축하지 않고 그대로)' : '모니터: 카메라 프록시(가벼움)');
  };
  function showEditMode() { $('seqEditMode').textContent = Q.ovr ? '덮어쓰기' : '끼워 넣기'; $('seqEditMode').classList.toggle('ovr', Q.ovr); }
  showEditMode();
  $('seqEditMode').onclick = () => ACTIONS.get('Insert')();
  // 단축키 창: 표 그대로 보인다
  const KEYNAME = { Space: 'Space', Enter: 'Enter', Comma: ',', Period: '.', Slash: '/', BracketLeft: '[', BracketRight: ']', Equal: '=', Minus: '-', NumpadAdd: 'Num +', NumpadSubtract: 'Num −',
    ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', PageUp: 'Page Up', PageDown: 'Page Down', Delete: 'Delete', Backspace: 'Backspace', Insert: 'Insert', Home: 'Home', End: 'End', Tab: 'Tab' };
  const keyLabel = (k) => k.split('+').map((p) => KEYNAME[p] || p.replace(/^Key|^Digit/, '')).join(' + ');
  $('seqKeysBtn').onclick = () => {
    $('seqKeysBody').innerHTML = KEYMAP.map(([title, rows]) => `<div class="sect">${title}</div><div class="kv keys">${rows.map(([keys, d]) => `<div>${keys.length > 4 ? 'Ctrl + 1 ~ 9' : keys.map((k) => `<kbd>${esc(keyLabel(k))}</kbd>`).join(' ')}</div><div>${esc(d)}</div>`).join('')}</div>`).join('');
    $('seqKeysDlg').showModal();
  };
  // 위치 막대·확대 막대·체크 칸을 마우스로 쓰면 포커스가 거기 남는다 — 글 칸이 아니므로 단축키는 그대로 듣게 한다(D-154: 막대를 끌고 바로 누른 I·O·X·Home이 걸러졌다).
  // 키보드(Tab)로 간 막대는 화살표로 움직일 수 있게 예전처럼 단축키를 쉰다
  let byMouse = null;
  addEventListener('pointerdown', (e) => { byMouse = e.target.matches?.('input[type=range], input[type=checkbox]') ? e.target : null; }, true);
  addEventListener('focusin', (e) => { if (e.target !== byMouse) byMouse = null; });
  document.addEventListener('keydown', (e) => {
    if (window.getMode?.() !== 'edit' || document.querySelector('dialog[open]')) return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName) && document.activeElement !== byMouse) return;
    const fn = ACTIONS.get(comboOf(e));
    if (!fn) return;
    e.preventDefault();
    if (e.repeat && (e.code === 'Space' || e.code === 'Enter')) return;
    // 포커스된 버튼이 Space·Enter에 한 번 더 눌리지 않게
    if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur();
    fn();
  });

  addEventListener('resize', draw);
  addEventListener('themechange', draw);
  window.addEventListener('modechange', (e) => { if (e.detail === 'edit') requestAnimationFrame(draw); else stopPlay(); });
  setMon('tl');
  changed();
  checkLinks();
})();
