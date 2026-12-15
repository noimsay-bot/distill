// 한 화면 — 파일 서랍(폴더 트리 → 그 폴더의 클립, P2 카드는 샷으로 묶음)과 타임라인 MPEG-2 출력.
// 클립 클릭은 소스 모니터 보기, 더블클릭·끌어 놓기는 타임라인에 추가(seq.js). 복구 모드에서는 더블클릭 = 복구로 열기.
// 2026-12-01 단순화(D-126): 목록 보기·자동 분석(싱크/스케치)·자동 정렬·Shotcut으로 열기는 지웠다.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const api = async (path, body) => {
    const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) { const e = new Error(j.error || r.statusText); Object.assign(e, j, { status: r.status }); throw e; }
    return j;
  };
  const FPS = 30000 / 1001;
  const fmt = (s) => { s = Math.round(s); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const status = (el, text, cls = '') => { el.textContent = text; el.className = 'status ' + cls; };
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const B = { card: null, settings: {}, override: {}, selected: null, polling: false };

  // 빈 탭: 빈 / 프로젝트
  $('binTabs').onclick = (e) => {
    const t = e.target.closest('button')?.dataset.b;
    if (!t) return;
    [...$('binTabs').querySelectorAll('button[data-b]')].forEach((b) => b.classList.toggle('on', b.dataset.b === t));
    $('binTab').style.display = t === 'bin' ? 'flex' : 'none';
    $('projTab').style.display = t === 'proj' ? 'block' : 'none';
  };

  const ROLE = { voice: '음성', ambient: '현장음', mixed: '혼합' };
  function kindOf(shot) {
    if (B.override[shot.name]) return B.override[shot.name];
    if (shot.analysis?.done) return shot.analysis.isSync ? 'sync' : 'sketch';
    return null;
  }
  function shotInfo(s) {
    const k = kindOf(s);
    const info = [
      ['클립', `${esc(s.label)} · ${s.startTc}`],
      ['길이', `${fmt(s.seconds)} (${s.frames}f)${s.parts.length > 1 ? ` · ${s.parts.length}조각 이어붙임` : ''}`],
      ['카메라', `${esc(s.device || '')} · ${esc(s.codec || '')}${s.vfr ? ' · 가변 프레임' : ''}`],
      ['음성 채널', s.channels?.length ? s.channels.map((r, i) => `CH${i + 1} ${ROLE[r] || esc(r)}`).join(' · ') : '없음'],
    ];
    $('shotInfo').innerHTML = info.map(([k2, v2]) => `<div>${k2}</div><div>${v2}</div>`).join('');
  }
  function selectShot(name) {
    B.selected = name;
    const s = B.card.shots.find((x) => x.name === name);
    shotInfo(s);
    window.onBinSelect?.(s);
  }
  window.binShots = () => B.card?.shots || [];
  window.binKindOf = (s) => kindOf(s);
  function showCard(card) {
    B.card = card;
    if (card.unsupported?.length) status($('anStatus'), `편집할 수 없는 파일 ${card.unsupported.length}개: ${card.unsupported.slice(0, 5).map((u) => `${u.file.split(/[\\/]/).pop()} — ${u.reason}`).join(' · ')}`, 'err');
    window.seqOnCard?.();
    window.binOnTimeline?.(); // 폴더 보기의 '타임라인에 있음' 표시
  }
  window.binShowCard = showCard; // 타임라인이 끊긴 원본을 다시 이었을 때(D-163, seq.js)
  // ---------------- 빈 '폴더' 보기(EDIUS 소스 브라우저식): 왼쪽 폴더 트리 → 오른쪽 그 폴더의 영상 미리보기
  // 클릭 = 고르고 모니터에서 보기, Shift+Enter·더블클릭·끌어 놓기 = 타임라인에 내리기.
  // 미리보기(/api/browse)는 빈 목록을 바꾸지 않고, 고르거나 내릴 때 그 클립만 빈 목록에 등록한다(/api/sources only) — 모니터·타임라인·출력이 빈 목록의 샷을 쓰기 때문
  const TR = { sel: null, open: new Set(), kids: new Map(), info: new Map(), view: null, picked: new Set(), anchor: null, seq: 0, chain: Promise.resolve() };
  const tagsOf = (n) => `${n.p2 ? '<span class="tag p2">P2</span>' : ''}${n.videos ? `<span class="tag">${n.videos}</span>` : ''}`;
  const keyOf = (p) => p.toLowerCase().replace(/[\\/]+$/, '');
  const remember = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const recall = (k) => { try { return localStorage.getItem(k); } catch { return null; } };

  function nodeHtml(n, depth) {
    TR.info.set(keyOf(n.path), n);
    const open = TR.open.has(keyOf(n.path));
    const tw = n.readable === false ? '' : n.hasChildren ? (open ? '▾' : '▸') : '';
    let h = `<div class="node${TR.sel && keyOf(TR.sel) === keyOf(n.path) ? ' sel' : ''}${n.readable === false ? ' dim' : ''}" data-path="${esc(n.path)}" style="padding-left:${4 + depth * 12}px" title="${esc(n.path)}"><span class="tw">${tw}</span><span>${n.p2 ? '💾' : '📁'}</span><span class="name">${esc(n.name)}</span>${tagsOf(n)}</div>`;
    if (open) {
      const kids = TR.kids.get(keyOf(n.path));
      if (!kids) h += `<div class="grp" style="padding-left:${22 + depth * 12}px">읽는 중…</div>`;
      else if (kids.error) h += `<div class="grp" style="padding-left:${22 + depth * 12}px">${esc(kids.error)}</div>`;
      else for (const k of kids) h += nodeHtml(k, depth + 1);
    }
    return h;
  }
  function drawTree() {
    const r = TR.roots;
    if (!r) { $('tree').innerHTML = '<div class="grp">드라이브를 읽는 중…</div>'; return; }
    const top = $('tree').scrollTop;
    $('tree').innerHTML = `<div class="grp">바로 가기</div>${r.places.map((n) => nodeHtml(n, 0)).join('')}<div class="grp">드라이브</div>${r.drives.map((n) => nodeHtml(n, 0)).join('')}`;
    $('tree').scrollTop = top;
  }
  async function expand(p) {
    const k = keyOf(p);
    TR.open.add(k);
    drawTree();
    if (TR.kids.has(k) && !TR.kids.get(k).error) return;
    try { TR.kids.set(k, (await api(`/api/folders/list?dir=${encodeURIComponent(p)}`)).folders); }
    catch (e) { TR.kids.set(k, { error: e.message }); }
    drawTree();
  }
  // 경로까지 펼쳐서 그 폴더를 연다(있는 데까지)
  async function revealPath(p) {
    if (!p) return;
    const parts = p.replace(/\//g, '\\').split('\\').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length; i++) {
      cur = i === 0 ? parts[0] + '\\' : (cur.endsWith('\\') ? cur : cur + '\\') + parts[i];
      if (i < parts.length - 1) await expand(cur);
    }
    await selectFolder(cur.replace(/\\$/, '') === parts[0] ? parts[0] + '\\' : cur);
    $('tree').querySelector('.node.sel')?.scrollIntoView({ block: 'center' });
  }
  async function initTree() {
    drawTree();
    try { TR.roots = await api('/api/folders/roots'); } catch (e) { status($('treeStatus'), e.message, 'err'); return; }
    TR.drives = TR.roots.drives.map((d) => d.name[0].toUpperCase()).join('');
    drawTree();
    setTimeout(watchDrives, 2000);
    await revealPath(recall('nrs.browseDir') || B.settings.contentsDir || '').catch(() => {});
  }
  // 드라이브 꽂고 빼기(D-149): 2초마다 드라이브 글자만 확인하고, 바뀌면 트리를 다시 읽는다(새로 고침 없이).
  // 새로 꽂은 드라이브가 지난번 보던 폴더(또는 카드 폴더 설정)의 드라이브이고, 지금 보는 폴더가 없거나 빠진 드라이브면 그 폴더를 바로 연다
  const driveOf = (p) => (/^[a-z]:/i.test(p || '') ? p[0].toUpperCase() : null);
  async function watchDrives() {
    try {
      if (document.hidden) return;
      const letters = (await api('/api/folders/drives')).letters.join('');
      const before = TR.drives ?? letters;
      if (letters === before) return;
      TR.drives = letters;
      const added = [...letters].filter((l) => !before.includes(l)), removed = [...before].filter((l) => !letters.includes(l));
      TR.roots = await api('/api/folders/roots');
      for (const k of [...TR.kids.keys()]) if (removed.includes(driveOf(k))) TR.kids.delete(k);
      for (const k of [...TR.open]) if (removed.includes(driveOf(k))) TR.open.delete(k);
      drawTree();
      const msg = [added.length && `${added.map((l) => l + ':').join(', ')} 연결됨`, removed.length && `${removed.map((l) => l + ':').join(', ')} 빠짐`].filter(Boolean).join(' · ');
      const want = recall('nrs.browseDir') || B.settings.contentsDir || '';
      const cur = driveOf(TR.sel);
      if (added.includes(driveOf(want)) && (!cur || !letters.includes(cur) || added.includes(cur))) await revealPath(want).catch(() => {});
      else if (cur && removed.includes(cur)) { TR.view = null; $('clipGrid').innerHTML = `<div class="grp faint">${cur}: 드라이브가 빠졌습니다. 다시 꽂으면 저절로 엽니다.</div>`; $('binCount').textContent = ''; }
      status($('treeStatus'), msg, added.length ? 'ok' : ''); // 폴더를 열면 상태 글이 지워지므로 연 뒤에
    } catch { /* 서버가 잠깐 바쁘면 다음 확인에서 */ }
    finally { setTimeout(watchDrives, 2000); }
  }

  // 타임코드(29.97): 드롭프레임으로 센다 — 파일 TC가 ';'이거나 P2 카드일 때. P2 클립 XML은 ':'로 적지만 카메라는 드롭프레임으로 센다
  // (실제 카드: 앞 클립 시작 + 길이를 드롭프레임으로 센 값 = 다음 클립 시작 TC). 표기 구분자는 원래 TC 그대로 둔다.
  // 끝 TC = 시작 + 길이(마지막 프레임의 다음 — EDIUS 소스 브라우저와 같은 표기)
  const countsDf = (c) => String(c.startTc).includes(';') || c.source === 'p2';
  function tcToFrames(tc, df) {
    const m = String(tc || '').match(/^(\d+):(\d+):(\d+)([:;.])(\d+)$/);
    if (!m) return null;
    const [h, mi, s, f] = [m[1], m[2], m[3], m[5]].map(Number);
    const tm = h * 60 + mi;
    return (tm * 60 + s) * 30 + f - (df ? 2 * (tm - Math.floor(tm / 10)) : 0);
  }
  function framesToTc(n, df, sep = df ? ';' : ':') {
    const p = (x) => String(x).padStart(2, '0');
    if (df) { const d = Math.floor(n / 17982), r = n % 17982; n += 18 * d + (r > 1 ? 2 * Math.floor((r - 2) / 1798) : 0); }
    return `${p(Math.floor(n / 108000) % 24)}:${p(Math.floor(n / 1800) % 60)}:${p(Math.floor(n / 30) % 60)}${sep}${p(n % 30)}`;
  }
  const sepOf = (c) => (String(c.startTc).match(/[:;.](\d+)$/) ? String(c.startTc).slice(-3, -2) : ':');
  const endTc = (c) => { const df = countsDf(c), f = tcToFrames(c.startTc, df); return f == null ? null : framesToTc(f + c.frames, df, sepOf(c)); };
  const dur = (c) => framesToTc(c.frames, countsDf(c), sepOf(c));

  async function selectFolder(p) {
    TR.sel = p;
    TR.picked.clear();
    TR.anchor = null;
    $('treeStatus').textContent = '';
    $('browseDir').value = p;
    remember('nrs.browseDir', p);
    drawTree();
    const seq = ++TR.seq;
    TR.view = null;
    $('clipGrid').innerHTML = '<div class="grp faint">영상을 읽는 중…</div>';
    drawLine();
    try {
      const v = await api('/api/browse', { dir: p });
      if (seq !== TR.seq) return; // 그사이 다른 폴더를 골랐다
      TR.view = v;
      drawClips();
    } catch (e) { if (seq === TR.seq) $('clipGrid').innerHTML = `<div class="grp">${esc(e.message)}</div>`; }
  }
  const binNameOf = (key) => B.card?.shots.find((s) => s.key === key)?.name || null;
  const onTimeline = (key) => { const n = binNameOf(key); return !!n && !!window.seqHasShot?.(n); };
  function drawClips() {
    const v = TR.view;
    if (!v) return;
    if (!v.clips.length) {
      $('clipGrid').innerHTML = `<div class="grp faint">${v.unsupported.length ? v.unsupported.map((u) => `${esc(u.file)} — ${esc(u.reason)}`).join('<br>') : v.missing ? `${esc(v.dir)} 폴더를 찾지 못했습니다. 카드나 드라이브를 꽂으면 저절로 엽니다. 위에서 다른 폴더를 골라도 됩니다.` : '이 폴더 바로 안에는 영상이 없습니다. 하위 폴더를 고르세요.'}</div>`;
    } else {
      $('clipGrid').innerHTML = v.clips.map((c, i) => {
        const e = endTc(c);
        return `<div class="clip${TR.picked.has(c.key) ? ' sel' : ''}${onTimeline(c.key) ? ' ontl' : ''}" data-i="${i}" draggable="true" title="${esc(c.label)}${onTimeline(c.key) ? ' · 타임라인에 있음' : ''}">
          <div class="cthumb"><img src="/api/browse/thumb?dir=${encodeURIComponent(v.dir)}&id=${encodeURIComponent(c.id)}" alt="">
            <div class="badges">${c.parts > 1 ? `<span class="tag">${c.parts}조각</span>` : ''}${c.vfr ? '<span class="tag">VFR</span>' : ''}</div>
            <div class="tc">${esc(c.startTc || '')}<br>${e || dur(c)}</div></div>
          <div class="nm">${esc(c.label)}</div></div>`;
      }).join('');
    }
    drawCount();
  }
  function drawCount() {
    const v = TR.view;
    $('binCount').textContent = `${v.p2 ? 'P2 카드 · ' : ''}${v.clips.length}개${TR.picked.size ? ` · ${TR.picked.size}개 고름` : ''}`;
    drawLine();
  }
  // 고름·타임라인 표시만 바꿀 때는 미리보기 칸을 다시 만들지 않는다(다시 만들면 썸네일을 다시 받으며 목록이 흔들리고 스크롤 위치가 바뀌었다)
  function markClips() {
    const v = TR.view;
    if (!v) return;
    const els = $('clipGrid').querySelectorAll('.clip');
    if (els.length !== v.clips.length) return drawClips();
    els.forEach((el, i) => {
      const c = v.clips[i], tl = onTimeline(c.key);
      el.classList.toggle('sel', TR.picked.has(c.key));
      el.classList.toggle('ontl', tl);
      el.title = `${c.label}${tl ? ' · 타임라인에 있음' : ''}`;
    });
    drawCount();
  }
  function drawLine() {
    const v = TR.view, keys = [...TR.picked];
    const c = v && keys.length === 1 ? v.clips.find((x) => x.key === keys[0]) : null;
    $('clipLine').textContent = c ? `${c.label} · ${c.startTc} ~ ${endTc(c) || ''} · ${dur(c)} · ${c.device || ''} ${c.codec || ''} · ${c.source === 'p2' ? `${c.channels}ch` : c.audioDesc || '무음'}` : keys.length > 1 ? `${keys.length}개 고름 — Shift+Enter로 타임라인에 내리기` : '';
  }
  // 고른 클립(key)을 빈 목록에 등록하고 빈 샷으로 돌려준다(이미 있으면 그대로). 요청은 차례로
  function binEnsure(keys, dir = TR.view?.dir) {
    const run = async () => {
      const missing = keys.filter((k) => !binNameOf(k));
      if (missing.length) {
        if (!B.card) B.override = {};
        // 항상 더하기: 다른 창(같은 서버)이 이미 넣은 클립을 지우지 않는다. 빈 목록이 없으면 서버가 새로 만든다
        showCard(await api('/api/sources', { dir, append: true, only: missing }));
      }
      return keys.map((k) => B.card.shots.find((s) => s.key === k)).filter(Boolean);
    };
    const p = TR.chain.then(run, run);
    TR.chain = p.catch(() => {});
    return p;
  }
  window.binEnsure = (keys) => binEnsure(keys);
  // 화면 순서대로
  const pickedInOrder = () => TR.view ? TR.view.clips.filter((c) => TR.picked.has(c.key)).map((c) => c.key) : [];
  // 고른 클립 보내기: 어느 화면에서든 편집 타임라인(끝 또는 index 자리)으로 — 복구는 타임라인에서 클립을 지정해서만 연다(D-135)
  async function deliver(shots, index) {
    if (!shots.length) return;
    if (window.getMode?.() === 'restore') window.setMode('edit');
    window.seqAddClips?.(shots, index);
    status($('treeStatus'), `타임라인에 ${shots.length}개를 내렸습니다.`, 'ok');
    markClips();
  }
  window.binDeliver = deliver;
  async function sendToTimeline(keys = pickedInOrder(), index) {
    if (!keys.length) return;
    try {
      status($('treeStatus'), '타임라인에 내리는 중…');
      await deliver(await binEnsure(keys), index);
    } catch (e) { status($('treeStatus'), e.message, 'err'); }
  }
  // 클릭 = 고르기(Ctrl 더하기/빼기, Shift 범위). 하나만 고르면 모니터에서 바로 본다
  $('clipGrid').addEventListener('click', async (e) => {
    const el = e.target.closest('.clip');
    if (!el || !TR.view) return;
    const i = Number(el.dataset.i), key = TR.view.clips[i].key;
    if (e.shiftKey && TR.anchor != null) {
      const [a, b] = [Math.min(TR.anchor, i), Math.max(TR.anchor, i)];
      if (!e.ctrlKey) TR.picked.clear();
      for (let k = a; k <= b; k++) TR.picked.add(TR.view.clips[k].key);
    } else if (e.ctrlKey) { TR.picked.has(key) ? TR.picked.delete(key) : TR.picked.add(key); TR.anchor = i; }
    else { TR.picked = new Set([key]); TR.anchor = i; }
    markClips();
    $('clipGrid').focus({ preventScroll: true });
    if (TR.picked.size === 1 && !e.shiftKey && !e.ctrlKey) {
      try { const [s] = await binEnsure([key]); if (s && TR.picked.has(key)) { B.selected = s.name; shotInfo(s); window.onBinSelect?.(s); } }
      catch (er) { status($('treeStatus'), er.message, 'err'); }
    }
  });
  $('clipGrid').addEventListener('dblclick', (e) => {
    const el = e.target.closest('.clip');
    if (!el || !TR.view) return;
    sendToTimeline([TR.view.clips[Number(el.dataset.i)].key]);
  });
  $('clipGrid').addEventListener('dragstart', (e) => {
    const el = e.target.closest('.clip');
    if (!el || !TR.view) return;
    const key = TR.view.clips[Number(el.dataset.i)].key;
    const keys = TR.picked.has(key) ? pickedInOrder() : [key];
    e.dataTransfer.setData('text/shotkeys', JSON.stringify(keys));
    e.dataTransfer.effectAllowed = 'copy';
  });
  // 키보드(폴더 보기): Shift+Enter = 타임라인에 내리기, Ctrl+A = 전부, ←→↑↓ = 고른 클립 이동
  document.addEventListener('keydown', (e) => {
    if (!['edit', 'restore'].includes(window.getMode?.()) || !document.body.classList.contains('drawer-open') || $('binTab').style.display === 'none') return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
    if (e.key === 'Enter' && e.shiftKey && TR.picked.size) { e.preventDefault(); e.stopImmediatePropagation(); sendToTimeline(); }
  }, true);
  $('clipGrid').addEventListener('keydown', (e) => {
    if (!TR.view?.clips.length) return;
    if (e.ctrlKey && e.key.toLowerCase() === 'a') { e.preventDefault(); e.stopPropagation(); TR.picked = new Set(TR.view.clips.map((c) => c.key)); markClips(); return; }
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: Math.max(1, Math.floor($('clipGrid').clientWidth / 110)), ArrowUp: -Math.max(1, Math.floor($('clipGrid').clientWidth / 110)) }[e.key];
    if (step) {
      e.preventDefault(); e.stopPropagation();
      const i = Math.max(0, Math.min(TR.view.clips.length - 1, (TR.anchor ?? -1) + step));
      $('clipGrid').querySelectorAll('.clip')[i]?.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: e.shiftKey }));
      $('clipGrid').querySelectorAll('.clip')[i]?.scrollIntoView({ block: 'nearest' });
    }
  });

  $('treeRefresh').onclick = async () => { TR.roots = null; TR.kids.clear(); TR.open.clear(); drawTree(); try { TR.roots = await api('/api/folders/roots'); TR.drives = TR.roots.drives.map((d) => d.name[0].toUpperCase()).join(''); } catch (e) { status($('treeStatus'), e.message, 'err'); } drawTree(); if (TR.sel) revealPath(TR.sel); };
  $('browseDir').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); revealPath($('browseDir').value.trim()); } });
  $('tree').addEventListener('click', (e) => {
    const n = e.target.closest('.node');
    if (!n) return;
    const p = n.dataset.path;
    if (e.target.classList.contains('tw')) { TR.open.has(keyOf(p)) ? (TR.open.delete(keyOf(p)), drawTree()) : expand(p); return; }
    if (!TR.sel || keyOf(TR.sel) !== keyOf(p)) selectFolder(p);
  });
  // 폴더 더블클릭 = 펼치기/접기(EDIUS와 같게)
  $('tree').addEventListener('dblclick', (e) => { const n = e.target.closest('.node'); if (!n || e.target.classList.contains('tw')) return; const p = n.dataset.path; TR.open.has(keyOf(p)) ? (TR.open.delete(keyOf(p)), drawTree()) : expand(p); });
  $('tree').addEventListener('keydown', (e) => {
    if (!TR.sel) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); expand(TR.sel); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); TR.open.delete(keyOf(TR.sel)); drawTree(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const nodes = [...$('tree').querySelectorAll('.node')], i = nodes.findIndex((x) => keyOf(x.dataset.path) === keyOf(TR.sel));
      const nx = nodes[Math.max(0, Math.min(nodes.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (nx) { selectFolder(nx.dataset.path); $('tree').querySelector('.node.sel')?.scrollIntoView({ block: 'nearest' }); }
    }
  });
  // 타임라인이 바뀌면(내리기·지우기) 미리보기의 '타임라인에 있음' 표시를 다시 그린다
  window.binOnTimeline = () => markClips();
  // 복구 화면에 끌어 놓아 복구로 여는 길은 없앴다(D-135) — 복구는 편집 타임라인의 클립을 지정해서만 연다
  // 파일…: Windows 파일 선택창에서 영상을 골라(여러 개) 빈에 넣고 타임라인 끝에 고른 순서대로 얹는다
  const addFiles = async (paths) => {
    if (!B.card) B.override = {};
    const v = await api('/api/files', { paths });
    showCard(v);
    return v.picked.map((n) => B.card.shots.find((s) => s.name === n)).filter(Boolean);
  };
  window.binAddFiles = addFiles;
  $('pickFiles').onclick = async () => {
    try {
      status($('treeStatus'), '파일 선택창을 여는 중…');
      const paths = await window.nrsPick('media', { multiple: true });
      if (!paths?.length) { $('treeStatus').textContent = ''; return; }
      status($('treeStatus'), '빈에 넣는 중…');
      await deliver(await addFiles(paths));
    } catch (e) { status($('treeStatus'), e.message, 'err'); }
  };

  // 출력 작업 진행을 받아 온다(출력 중일 때만)
  async function poll() {
    if (B.polling) return;
    B.polling = true;
    try {
      while (true) {
        const p = await api('/api/progress');
        const ex = p.exportJob;
        if (ex) updateExport(ex);
        if (!ex || ex.finished) break;
        await new Promise((r) => setTimeout(r, 700));
      }
    } finally { B.polling = false; }
  }

  // ---------------- 파일명
  const today = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
  function fileBase() {
    const v = (id) => $(id).value;
    return exportBaseName({ phrase: v('phrase'), date: $('dateOn').checked ? today() : '', content: v('content'), reporter: v('reporter'), camera: v('camera'), pool: $('pool').checked });
  }
  function renderName() {
    $('reporter').disabled = $('camera').disabled = $('pool').checked;
    const base = fileBase();
    const d = $('dateOn').checked ? today() : null;
    const i = d ? base.indexOf(d) : -1;
    $('fname').innerHTML = (i >= 0 ? `${esc(base.slice(0, i))}<em>${d}</em>${esc(base.slice(i + d.length))}` : esc(base)) + '.mxf';
  }
  // 자주 쓰는 문구(D-149): 누르면 파일 이름에 넣고 빼기. 넣은 문구의 ×는 파일 이름에서만 뺀다(목록에는 남음).
  // 넣지 않은 문구의 ×는 목록에서 지운다(묻고). 출력할 때 쓴 문구는 목록에 저절로 저장된다
  function renderChips() {
    const cur = $('phrase').value.trim();
    $('chips').innerHTML = (B.settings.phrases || []).map((p, i) => {
      const on = p === cur;
      return `<span class="chip ${on ? 'on' : ''}" data-i="${i}" title="${on ? '파일 이름에 들어 있음 — 누르면 뺌' : '누르면 파일 이름에 넣음'}">${esc(p)}<span class="x" data-${on ? 'off' : 'del'}="${i}" title="${on ? '파일 이름에서 빼기(목록에는 남음)' : '자주 쓰는 문구 목록에서 지우기'}">×</span></span>`;
    }).join('');
  }
  // 지금 문구를 목록 맨 앞에 저장(이미 있으면 앞으로)
  function rememberPhrase() {
    const p = $('phrase').value.trim();
    if (!p) return false;
    B.settings.phrases = [p, ...(B.settings.phrases || []).filter((x) => x !== p)].slice(0, 20);
    renderChips(); persist();
    return true;
  }
  window.binRememberPhrase = rememberPhrase;
  let saveTimer;
  function persist() {
    clearTimeout(saveTimer);
    // 영상취재 이름은 저장, 취재기자는 저장하지 않는다(매번 새로 입력)
    saveTimer = setTimeout(() => api('/api/settings', { phrase: $('phrase').value, dateOn: $('dateOn').checked, outDir: $('outDir').value, phrases: B.settings.phrases, cameraName: $('camera').value.trim() }), 400);
  }
  for (const id of ['dateOn', 'phrase', 'content', 'outDir', 'reporter', 'camera', 'pool']) $(id).addEventListener('input', () => { renderName(); renderChips(); persist(); });
  $('savePhrase').onclick = () => rememberPhrase();
  $('chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const p = B.settings.phrases[Number(chip.dataset.i)];
    if (e.target.dataset.del !== undefined) {
      if (!confirm(`자주 쓰는 문구 목록에서 '${p}'을(를) 지울까요?`)) return;
      B.settings.phrases.splice(Number(e.target.dataset.del), 1);
    } else if (e.target.dataset.off !== undefined || $('phrase').value.trim() === p) $('phrase').value = ''; // 파일 이름에서만 뺌
    else $('phrase').value = p;
    $('phrase').dispatchEvent(new Event('input')); // 파일 이름·요약·저장
  });
  $('revealBtn').onclick = () => api('/api/reveal', { path: $('outDir').value });
  // 저장 폴더 고르기(Windows 폴더 선택창). 고른 폴더는 설정(outDir)에 저장 — 바꿀 때까지 타임라인·복구 정제본 출력 모두 여기에
  $('outDirPick').onclick = async () => {
    status($('outDirStatus'), '폴더 선택창을 여는 중…');
    try {
      const [picked] = await window.nrsPick('folder', { start: $('outDir').value });
      if (!picked) { $('outDirStatus').textContent = ''; return; }
      $('outDir').value = picked;
      $('outDir').dispatchEvent(new Event('input'));
      status($('outDirStatus'), '저장 위치를 바꿨습니다. 다시 바꿀 때까지 이 폴더에 저장합니다.', 'ok');
    } catch (e) { status($('outDirStatus'), e.message, 'err'); }
  };
  // 복구 정제본 출력(restore.js)이 쓰는 값: 같은 파일 이름 규칙·저장 위치·프리셋
  window.binExportTarget = () => ({ filename: fileBase(), outDir: $('outDir').value, presetId: P.selected, preset: curPreset() });
  // ---------------- 출력 프리셋(기본 = EDIUS JTBC 값, 사용자 프리셋은 설정에 저장)
  const P = { list: [], selected: null };
  window.binPickOutDir = () => $('outDirPick').onclick();
  const curPreset = () => P.list.find((p) => p.id === P.selected) || P.list[0];
  function showPresets(v) {
    P.list = v.presets;
    P.selected = v.selected;
    $('presetSel').innerHTML = P.list.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    $('presetSel').value = P.selected;
    const p = curPreset();
    $('presetDesc').textContent = p ? p.desc : '';
    fillPresetForm(p);
    renderExportSummary();
  }
  function fillPresetForm(p) {
    if (!p) return;
    $('pfName').value = p.builtin ? `${p.name.replace(/ \(기본\)$/, '')} 사본` : p.name;
    $('pfRate').value = p.video_bitrate_mbps; $('pfGop').value = p.gop; $('pfB').value = p.b_frames;
    $('pfScan').value = p.scan; $('pfPix').value = p.pix_fmt; $('pfAudio').value = p.audio_codec;
    $('pfLayout').value = p.audio_layout || 'stereo'; $('pfTc').value = p.drop_frame ? 'df' : 'ndf';
    $('pfUpdate').disabled = $('pfDelete').disabled = !!p.builtin;
  }
  const formPreset = (id) => ({ id, name: $('pfName').value, video_bitrate_mbps: Number($('pfRate').value), gop: Number($('pfGop').value), b_frames: Number($('pfB').value), scan: $('pfScan').value, pix_fmt: $('pfPix').value, audio_codec: $('pfAudio').value, audio_layout: $('pfLayout').value, drop_frame: $('pfTc').value === 'df', audio_channels: 2, sample_rate: 48000 });
  const presetAction = async (fn, msg) => { try { showPresets(await fn()); status($('pfStatus'), msg, 'ok'); } catch (e) { status($('pfStatus'), e.message, 'err'); } };
  $('presetSel').onchange = () => presetAction(() => api('/api/presets/select', { id: $('presetSel').value }), '');
  $('presetEditBtn').onclick = () => { const o = $('presetForm').style.display === 'none'; $('presetForm').style.display = o ? '' : 'none'; if (o) fillPresetForm(curPreset()); };
  $('pfClose').onclick = () => ($('presetForm').style.display = 'none');
  $('pfSave').onclick = () => presetAction(() => api('/api/presets/save', { preset: formPreset(null) }), '새 프리셋으로 저장하고 골랐습니다.');
  $('pfUpdate').onclick = () => presetAction(() => api('/api/presets/save', { preset: formPreset(curPreset().id) }), '프리셋을 고쳤습니다.');
  $('pfDelete').onclick = () => { const p = curPreset(); if (p && !p.builtin && confirm(`프리셋 '${p.name}'을 지울까요?`)) presetAction(() => api('/api/presets/delete', { id: p.id }), '지웠습니다. 기본 프리셋을 씁니다.'); };
  api('/api/presets').then(showPresets).catch((e) => ($('presetDesc').textContent = e.message));

  // ---------------- 타임라인 MPEG-2 출력 (Shotcut 정렬본)
  async function doExport(overwrite) {
    try {
      // 지금 화면 타임라인으로 MLT를 만든 뒤 출력(원본 해상도·채널 배치는 샷별 규칙)
    if (window.seqHasClips?.()) await window.seqBuild();
    rememberPhrase();
    $('exVerify').innerHTML = '';
    const r = await api('/api/export', { filename: fileBase(), outDir: $('outDir').value, overwrite, presetId: P.selected });
      $('exportBtn').disabled = true;
      $('xCancelBtn').style.display = '';
      $('exProgress').style.display = '';
      status($('exStatus'), r.savedInShotcut ? '출력 중…' : '출력 중… (Shotcut에서 저장하지 않은 자동 정렬 상태 그대로 출력합니다)');
      poll();
    } catch (e) {
      if (e.code === 'EXISTS') { if (confirm(`같은 이름의 파일이 있습니다. 덮어쓸까요?\n${e.target}`)) doExport(true); }
      else status($('exStatus'), e.message, 'err');
    }
  }
  $('exportBtn').onclick = () => doExport(false);
  let lastExport = null;
  window.binExportRunning = () => (!!lastExport && !lastExport.finished) || !!window.xqRunning?.();
  window.binUpdateExport = (ex) => updateExport(ex);
  // 취재기자·풀취재는 출력마다 새로 정한다
  const clearCredit = () => { $('reporter').value = ''; $('pool').checked = false; renderName(); };
  window.binExportDone = () => { clearCredit(); renderExportSummary(); };
  $('xCancelBtn').onclick = () => api('/api/export/cancel', {});
  function updateExport(ex) {
    lastExport = ex;
    renderTimelineJob(ex);
    if (ex.origin !== 'timeline') return; // 복구 결과 정제본 출력은 복구 쪽(restore.js)이, 구간 내보내기는 export_queue.js가 보인다
    $('exProgress').firstElementChild.style.width = `${ex.percent}%`;
    if (!ex.finished) { status($('exStatus'), ex.phase === 'verify' ? '출력 파일 검증 중(ffprobe)…' : ex.phase === 'finalize' ? '마무리 중(오디오 트랙·타임코드)…' : ex.phase === 'report' ? '보고서·출력 SHA-256…' : `출력 중… ${ex.percent}% · ${etaText(ex.remaining_ms)}`); return; }
    $('exportBtn').disabled = !window.seqHasClips?.();
    $('xCancelBtn').style.display = 'none';
    $('exProgress').style.display = 'none';
    if (ex.ok) {
      clearCredit();
      $('exStatus').className = 'status ok';
      $('exStatus').innerHTML = `완료 (${Math.round(ex.seconds)}초${ex.renderer === 'ffmpeg' ? '' : ' · 예전 방식(melt)'}) · <span class="mono">${esc(ex.target)}</span> <a href="#" id="openOut" style="color:var(--hot-text)">폴더 열기</a>`;
      $('openOut').onclick = (e) => { e.preventDefault(); api('/api/reveal', { path: ex.target }); };
      if (ex.sha256 === 'pending') $('exStatus').insertAdjacentHTML('beforeend', ' <span class="faint">· 출력 SHA-256은 뒤에서 계산해 보고서에 적습니다</span>');
      showVerify(ex);
    } else status($('exStatus'), '출력 실패 또는 중지됨. 로그는 서버 창을 확인하세요.', 'err');
  }

  // ---------------- 내보내기 화면: 타임라인 출력 요약(실제 프리셋 값·타임라인·출력 경로 상태) · 작업 상태
  const SCAN = { tff: '인터레이스 TFF(위 필드 먼저)', bff: '인터레이스 BFF(아래 필드 먼저)', progressive: '프로그레시브 — 인터레이스 원본은 melt가 디인터레이스' };
  let xPath = { key: null, v: null };
  function renderExportSummary() {
    if (window.xTarget?.() !== 'timeline') return;
    const p = curPreset(), s = window.seqSummary?.() || { clips: 0 };
    const img = $('xPrevImg');
    if (s.first) { img.src = `/api/icon/${s.first}`; img.style.display = ''; $('xPrevEmpty').style.display = 'none'; }
    else { img.removeAttribute('src'); img.style.display = 'none'; $('xPrevEmpty').style.display = ''; $('xPrevEmpty').textContent = '타임라인에 클립이 없습니다.'; }
    const target = `${$('outDir').value.replace(/[\\/]+$/, '')}\\${fileBase()}.mxf`;
    const rows = [
      ['출력', `<span class="mono">${esc(target)}</span>`],
      ['형식', 'MXF OP1a · MPEG-2 (XDCAM 계열)'],
      p && ['영상', `1920×1080 · 29.97 fps(프로젝트) · ${esc(p.pix_fmt === 'yuv422p' ? '4:2:2' : '4:2:0')} · ${p.video_bitrate_mbps} Mbps CBR · GOP ${p.gop}/B ${p.b_frames}`],
      p && ['필드', esc(SCAN[p.scan] || p.scan)],
      p && ['음성', `${p.audio_codec === 'pcm_s24le' ? 'PCM 24bit' : 'PCM 16bit'} · 48 kHz · ${p.audio_layout === 'mono_tracks' ? '모노 트랙 2개(CH1 · CH2)' : '스테레오 트랙 1개'}`],
      p && ['타임코드', p.drop_frame ? '드롭프레임' : '논드롭'],
      ['타임라인', s.clips ? `클립 ${s.clips}개 · ${s.tc}${s.restored ? ` · 복구 결과 ${s.restored}개 사용` : ''}` : '<span class="warn">클립 없음</span>'],
      ['원본', '읽기만 함 · 출력 뒤 ffprobe로 다시 읽어 프리셋과 대조(.export_report.json)'],
      ['경로 상태', `<span id="xPathT">${window.pathStatusText?.(xPath.key === target ? xPath.v : null, true) || '확인 중'}</span>`],
    ].filter(Boolean);
    $('xSumTimeline').innerHTML = rows.map(([k, v]) => `<div>${k}</div><div>${v}</div>`).join('');
    if (xPath.key !== target) {
      xPath = { key: target, v: null };
      api('/api/path-status', { path: target, file: true }).then((v) => { if (xPath.key === target) { xPath.v = v; const el = $('xPathT'); if (el) el.innerHTML = window.pathStatusText?.(v, true) || ''; } }).catch(() => {});
    }
  }
  window.binRenderExportSummary = renderExportSummary;
  for (const id of ['dateOn', 'phrase', 'content', 'outDir', 'reporter', 'camera', 'pool']) $(id).addEventListener('input', renderExportSummary);
  function renderTimelineJob(ex) {
    const el = $('xJobTimeline');
    if (!ex) { el.innerHTML = '<b>타임라인 출력</b><span class="faint">실행 중 아님</span>'; return; }
    const phase = ex.phase === 'verify' ? '출력 검증(ffprobe, 최종 이름 전)' : ex.phase === 'finalize' ? '마무리(오디오 트랙·타임코드, 영상 다시 인코드 안 함)' : ex.phase === 'report' ? '보고서·SHA-256' : 'MPEG-2 인코드';
    if (ex.origin === 'restore') { el.innerHTML = `<b>타임라인 출력</b><span class="faint">${ex.finished ? '실행 중 아님' : '복구 결과 출력 중 — 끝난 뒤 출력할 수 있습니다'}</span>`; return; }
    if (ex.origin === 'range') { el.innerHTML = `<b>타임라인 출력</b><span class="faint">${window.xqRunning?.() ? '구간 내보내기 중 — 끝난 뒤 출력할 수 있습니다' : '실행 중 아님'}</span>`; return; }
    el.innerHTML = `<b>타임라인 출력</b>${!ex.finished ? `${esc(phase)} ${ex.percent ?? 0}% · ${etaText(ex.remaining_ms)}` : ex.ok ? `<span class="badge ok">완료</span> ${Math.round(ex.seconds)}초` : '<span class="badge bad">실패 또는 중지</span>'}`;
  }

  // 출력 검증 결과: 프리셋과 다른 항목은 빨간색, 읽지 못한 항목은 흐리게
  function showVerify(ex) { $('exVerify').innerHTML = verifyHtml(ex); }
  window.binVerifyHtml = (ex) => verifyHtml(ex);
  function verifyHtml(ex) {
    const v = ex.verify;
    if (!v) return '';
    if (v.error) return `<div class="status err">출력 검증을 하지 못했습니다: ${esc(v.error)}</div>`;
    const head = v.ok ? `<div class="status ok">검증 통과 · ${v.checks.length}개 항목이 프리셋(${esc(ex.preset?.name)})과 일치</div>`
      : `<div class="status err">검증 결과 프리셋과 다른 항목 ${v.fails}개${v.unknown ? ` · 확인 못 한 항목 ${v.unknown}개` : ''} — 파일은 남겨 두었습니다. 아래를 확인하세요.</div>`;
    const rows = v.checks.map((c) => `<div class="${c.status}">${c.status === 'ok' ? '✓' : c.status === 'fail' ? '✕' : '?'} ${esc(c.label)}</div><div class="${c.status}">${esc(c.actual ?? '—')}</div><div class="faint">기대 ${esc(c.expected)}</div>`).join('');
    return `${head}<details${v.ok ? '' : ' open'}><summary class="small muted">검증 항목 · 보고서 ${esc(ex.reportPath || '')}</summary><div class="verify">${rows}</div></details>`;
  }

  // ---------------- 시작
  (async () => {
    const st = await api('/api/state');
    B.settings = st.settings;
    $('engine').innerHTML = `<span class="dot ${st.engine.ok ? '' : 'bad'}"></span>${st.engine.ok ? 'Shotcut 엔진' : 'Shotcut 없음'}`;
    $('engine').title = st.engine.shotcutDir;
    initTree();
    $('phrase').value = st.settings.phrase || '';
    $('dateOn').checked = st.settings.dateOn !== false;
    $('outDir').value = st.settings.outDir || '';
    $('camera').value = st.settings.cameraName || '';
    $('reporter').value = '';
    renderName(); renderChips();
    if (st.card) showCard(st.card);
    if (st.exportJob && !st.exportJob.finished) poll();
  })();
})();
