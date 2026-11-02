// 한 화면 — 빈(P2 카드·카메라 폴더 샷 목록, 자동 분석, Shotcut 정렬)과 타임라인 MPEG-2 출력.
// 샷 클릭은 모니터 소스 보기, 더블클릭·끌어 놓기는 타임라인에 추가(seq.js). 복구 모드에서는 더블클릭 = 복구로 열기.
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

  const B = { card: null, settings: {}, override: {}, include: {}, selected: null, filter: 'all', polling: false, arranging: false };

  // 빈 탭: 빈 / 프로젝트
  $('binTabs').onclick = (e) => {
    const t = e.target.closest('button')?.dataset.b;
    if (!t) return;
    [...$('binTabs').querySelectorAll('button[data-b]')].forEach((b) => b.classList.toggle('on', b.dataset.b === t));
    $('binTab').style.display = t === 'bin' ? 'flex' : 'none';
    $('projTab').style.display = t === 'proj' ? 'block' : 'none';
    $('filter').style.display = t === 'bin' ? '' : 'none';
  };

  function kindOf(shot) {
    if (B.override[shot.name]) return B.override[shot.name];
    if (shot.analysis?.done) return shot.analysis.isSync ? 'sync' : 'sketch';
    return null;
  }
  function renderRows() {
    if (!B.card) return;
    const rows = [];
    for (const s of B.card.shots) {
      const k = kindOf(s);
      if (B.filter !== 'all' && (k || 'sketch') !== B.filter) continue;
      const a = s.analysis;
      const inc = B.include[s.name] !== false;
      const trim = a?.done && k === 'sketch' && (a.trimHead || a.trimTail) ? `<span class="trim mono">${a.trimHead}/${a.trimTail}f</span>` : '<span class="faint">—</span>';
      const tags = a?.done ? [a.wbNeeded ? '<span class="tag wb">WB</span>' : '', a.exposureNeeded ? '<span class="tag ex">HDR</span>' : '', k === 'sync' ? '<span class="tag nr">VI</span>' : ''].join('') || '<span class="faint">—</span>' : '<span class="faint">—</span>';
      const pill = k ? `<span class="pill ${k}${B.override[s.name] ? ' user' : ''}" data-kind="${s.name}">${k === 'sync' ? '싱크' : '스케치'}</span>` : '<span class="pill none">—</span>';
      rows.push(`<tr data-name="${s.name}" draggable="true" class="${B.selected === s.name ? 'sel' : ''} ${inc ? '' : 'off'}">
        <td><input type="checkbox" data-inc="${s.name}" ${inc ? 'checked' : ''}></td>
        <td><img class="thumb" loading="lazy" src="/api/icon/${s.name}" alt=""></td>
        <td title="${esc(s.device || '')}"><b>${esc(s.label)}</b>${s.parts.length > 1 ? ' <span class="tag">연결</span>' : ''}${s.vfr ? ' <span class="tag">VFR</span>' : ''}${s.vertical ? ' <span class="tag">세로</span>' : ''}${!s.hasAudio ? ' <span class="tag">무음</span>' : ''}</td>
        <td class="mono">${s.startTc}</td><td class="mono">${fmt(s.seconds)}</td>
        <td>${pill}</td><td>${trim}</td><td>${tags}</td></tr>`);
    }
    $('rows').innerHTML = rows.join('') || '<tr><td colspan="8" class="faint" style="padding:16px;text-align:center">해당하는 샷이 없습니다.</td></tr>';
  }
  function shotInfo(s) {
    const a = s.analysis, k = kindOf(s);
    const info = [
      ['클립', `${esc(s.label)} · ${s.startTc}`],
      ['분류', k ? (k === 'sync' ? '싱크' : '스케치') + (B.override[s.name] ? ' (직접 지정)' : '') : '분석 전'],
      ['길이', `${fmt(s.seconds)} (${s.frames}f)${s.parts.length > 1 ? ` · ${s.parts.length}조각 이어붙임` : ''}`],
      ['카메라', `${esc(s.device || '')} · ${esc(s.codec || '')}${s.vfr ? ' · 가변 프레임' : ''}`],
      ['음성 채널', esc(s.channels?.join(' / ') || '없음')],
    ];
    if (a?.done) {
      const vc = a.voiceChannelLabel || '없음';
      info.push(['음성 분석', a.voiceChannels?.length ? `${vc} · ${a.voicedSeconds.toFixed(1)}초 · ${Math.round(a.voicedRatio * 100)}% · ${a.ch1RmsDb.toFixed(1)} dB${a.voiceDuplicate ? ' (같은 마이크 복제)' : ''}` : '음성 없음 (현장음만)']);
      info.push(['흔들림 컷', k === 'sync' ? '싱크는 자르지 않음' : a.trimHead || a.trimTail ? `앞 ${a.trimHead}f · 뒤 ${a.trimTail}f` : '없음']);
      info.push(['화이트밸런스', a.wbNeeded ? `보정 후보 · 중성색 ${a.wbNeutral}` : '보정 불필요']);
      info.push(['역광', a.exposureNeeded && a.hdr ? `얼굴 구역 +${a.hdr.exposureStops.toFixed(1)}스톱 후보` : '해당 없음']);
    }
    $('shotInfo').innerHTML = info.map(([k2, v2]) => `<div>${k2}</div><div>${v2}</div>`).join('');
    $('shotcutBtn').disabled = false;
  }
  function selectShot(name) {
    B.selected = name;
    const s = B.card.shots.find((x) => x.name === name);
    renderRows();
    shotInfo(s);
    window.onBinSelect?.(s);
  }
  $('rows').addEventListener('click', (e) => {
    const inc = e.target.dataset.inc;
    if (inc) { B.include[inc] = e.target.checked; renderRows(); return; }
    const kn = e.target.dataset.kind;
    if (kn) {
      const s = B.card.shots.find((x) => x.name === kn);
      B.override[kn] = kindOf(s) === 'sync' ? 'sketch' : 'sync';
      renderRows();
      if (B.selected === kn) shotInfo(s);
      return;
    }
    const tr = e.target.closest('tr[data-name]');
    if (tr) selectShot(tr.dataset.name);
  });
  $('rows').addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr[data-name]');
    if (tr && !e.target.dataset.kind && !e.target.dataset.inc) window.onBinOpen?.(B.card.shots.find((x) => x.name === tr.dataset.name));
  });
  $('rows').addEventListener('dragstart', (e) => {
    const tr = e.target.closest('tr[data-name]');
    if (!tr) return;
    e.dataTransfer.setData('text/shot', tr.dataset.name);
    e.dataTransfer.effectAllowed = 'copy';
  });
  window.binShots = () => B.card?.shots || [];
  window.binKindOf = (s) => kindOf(s);
  $('shotcutBtn').onclick = () => B.selected && api('/api/preview', { name: B.selected });
  $('allCheck').addEventListener('change', (e) => {
    for (const s of B.card?.shots || []) B.include[s.name] = e.target.checked;
    renderRows();
  });
  $('filter').addEventListener('click', (e) => {
    const f = e.target.dataset.f;
    if (!f) return;
    B.filter = f;
    [...$('filter').children].forEach((b) => b.classList.toggle('on', b.dataset.f === f));
    renderRows();
  });

  function showCard(card) {
    B.card = card;
    const spanned = card.shots.filter((x) => x.parts.length > 1).length;
    const uns = card.unsupported.length ? ` · <span style="color:#f1867b" title="${esc(card.unsupported.slice(0, 20).map((u) => `${u.file.split(/[\\/]/).pop()} — ${u.reason}`).join('\n'))}">편집할 수 없는 파일 ${card.unsupported.length}개</span>` : '';
    $('cardInfo').innerHTML = `샷 <b>${card.shots.length}</b>개 (연결·분할 ${spanned}개 합침) · 총 ${fmt(card.totalSeconds)} · ${card.sources.map((x) => esc(x.label)).join(', ')}${uns}`;
    $('analyzeBtn').disabled = false;
    $('arrangeBtn').disabled = false;
    renderRows();
    window.seqOnCard?.();
    window.binOnTimeline?.(); // 폴더 보기의 '타임라인에 있음' 표시
    const analyzed = card.shots.filter((s) => s.analysis?.done).length;
    if (analyzed) status($('anStatus'), `이전 분석 결과 ${analyzed}개를 불러왔습니다.`);
  }
  async function loadSource(append) {
    try {
      $('loadBtn').disabled = $('addBtn').disabled = true;
      if (!append) { B.override = {}; B.include = {}; }
      showCard(await api('/api/sources', { dir: $('cardDir').value.trim(), append }));
      const todo = B.card.shots.filter((x) => !x.analysis?.done).length;
      if (todo) status($('anStatus'), `분석하지 않은 샷 ${todo}개 · 자동 분석을 누르세요.`);
    } catch (e) { status($('anStatus'), e.message, 'err'); }
    finally { $('loadBtn').disabled = $('addBtn').disabled = false; }
  }
  $('loadBtn').onclick = () => loadSource(false);
  $('addBtn').onclick = () => loadSource(true);

  // ---------------- 빈 '폴더' 보기(EDIUS 소스 브라우저식): 왼쪽 폴더 트리 → 오른쪽 그 폴더의 영상 미리보기
  // 클릭 = 고르고 모니터에서 보기, Shift+Enter·더블클릭·끌어 놓기 = 타임라인에 내리기.
  // 미리보기(/api/browse)는 빈 목록을 바꾸지 않고, 고르거나 내릴 때 그 클립만 빈 목록에 등록한다(/api/sources only) — 모니터·타임라인·출력이 빈 목록의 샷을 쓰기 때문
  const TR = { sel: null, open: new Set(), kids: new Map(), info: new Map(), view: null, picked: new Set(), anchor: null, seq: 0, chain: Promise.resolve() };
  const tagsOf = (n) => `${n.p2 ? '<span class="tag p2">P2</span>' : ''}${n.videos ? `<span class="tag">${n.videos}</span>` : ''}`;
  const keyOf = (p) => p.toLowerCase().replace(/[\\/]+$/, '');
  const remember = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const recall = (k) => { try { return localStorage.getItem(k); } catch { return null; } };

  // [폴더 | 목록] 보기 전환
  function setBinView(v) {
    [...$('binView').children].forEach((b) => b.classList.toggle('on', b.dataset.v === v));
    $('binFolder').style.display = v === 'folder' ? 'flex' : 'none';
    $('binList').style.display = v === 'list' ? 'flex' : 'none';
    $('filter').style.visibility = v === 'list' ? '' : 'hidden';
    remember('nrs.binView', v);
    if (v === 'folder' && !TR.roots) initTree();
  }
  $('binView').onclick = (e) => { const v = e.target.dataset.v; if (v) setBinView(v); };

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
    drawTree();
    await revealPath(recall('nrs.browseDir') || B.settings.contentsDir || '').catch(() => {});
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
      $('clipGrid').innerHTML = `<div class="grp faint">${v.unsupported.length ? v.unsupported.map((u) => `${esc(u.file)} — ${esc(u.reason)}`).join('<br>') : '이 폴더 바로 안에는 영상이 없습니다. 하위 폴더를 고르세요.'}</div>`;
    } else {
      $('clipGrid').innerHTML = v.clips.map((c, i) => {
        const e = endTc(c);
        return `<div class="clip${TR.picked.has(c.key) ? ' sel' : ''}${onTimeline(c.key) ? ' tl' : ''}" data-i="${i}" draggable="true" title="${esc(c.label)}${onTimeline(c.key) ? ' · 타임라인에 있음' : ''}">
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
      el.classList.toggle('tl', tl);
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
        if (!B.card) { B.override = {}; B.include = {}; }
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
  // 고른 클립 보내기: 편집 모드 = 타임라인(끝 또는 index 자리), 복구 모드 = 복구 작업 목록에 넣고 연다
  const restoring = () => window.getMode?.() === 'restore';
  async function deliver(shots, index) {
    if (!shots.length) return;
    if (restoring()) {
      status($('treeStatus'), `복구로 여는 중… (${shots.length}개)`);
      await window.restoreOpenShots(shots.map((s) => s.name));
      status($('treeStatus'), `복구로 열었습니다(${shots.length}개 — 파일 탭의 복구 목록).`, 'ok');
    } else {
      window.seqAddClips?.(shots, index);
      status($('treeStatus'), `타임라인에 ${shots.length}개를 내렸습니다.`, 'ok');
    }
    markClips();
  }
  window.binDeliver = deliver;
  async function sendToTimeline(keys = pickedInOrder(), index) {
    if (!keys.length) return;
    try {
      status($('treeStatus'), restoring() ? '복구 목록에 넣는 중…' : '타임라인에 내리는 중…');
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
    if (!['edit', 'restore'].includes(window.getMode?.()) || $('binFolder').style.display === 'none') return;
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

  $('treeRefresh').onclick = async () => { TR.roots = null; TR.kids.clear(); TR.open.clear(); drawTree(); try { TR.roots = await api('/api/folders/roots'); } catch (e) { status($('treeStatus'), e.message, 'err'); } drawTree(); if (TR.sel) revealPath(TR.sel); };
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
  // 복구 모드: 원본 플레이어·복구 레코더·복구 타임라인에 끌어 놓으면 복구 목록에 넣고 연다
  for (const id of ['pPlayer', 'pRecorder', 'pTimeline']) {
    const el = $(id);
    const ok = (e) => restoring() && (e.dataTransfer.types.includes('text/shotkeys') || e.dataTransfer.types.includes('text/shot'));
    el.addEventListener('dragover', (e) => { if (!ok(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; el.classList.add('drop'); });
    el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('drop'); });
    el.addEventListener('drop', async (e) => {
      if (!ok(e)) return;
      e.preventDefault();
      el.classList.remove('drop');
      const keys = e.dataTransfer.getData('text/shotkeys');
      try {
        if (keys) await sendToTimeline(JSON.parse(keys));
        else { const s = B.card?.shots.find((x) => x.name === e.dataTransfer.getData('text/shot')); if (s) await deliver([s]); }
      } catch (er) { status($('treeStatus'), er.message, 'err'); }
    });
  }
  // 파일…: Windows 파일 선택창에서 영상을 골라(여러 개) 빈에 넣고 타임라인 끝에 고른 순서대로 얹는다
  $('pickFiles').onclick = async () => {
    try {
      status($('treeStatus'), '파일 선택창을 여는 중…');
      const { paths } = await api('/api/file-dialog', { kind: 'media', multiple: true });
      if (!paths?.length) { $('treeStatus').textContent = ''; return; }
      status($('treeStatus'), '빈에 넣는 중…');
      if (!B.card) { B.override = {}; B.include = {}; }
      const v = await api('/api/files', { paths });
      showCard(v);
      await deliver(v.picked.map((n) => B.card.shots.find((s) => s.name === n)).filter(Boolean));
    } catch (e) { status($('treeStatus'), e.message, 'err'); }
  };

  $('analyzeBtn').onclick = async () => {
    try {
      await api('/api/analyze', {});
      B.analyzedCount = -1;
      $('analyzeBtn').disabled = true;
      $('anProgress').style.display = '';
      status($('anStatus'), '분석 중… 프록시와 채널 음성만 읽어 원본보다 훨씬 빠릅니다.');
      poll();
    } catch (e) { status($('anStatus'), e.message, 'err'); }
  };
  async function poll() {
    if (B.polling) return;
    B.polling = true;
    try {
      while (true) {
        const p = await api('/api/progress');
        if (p.job) {
          $('anProgress').firstElementChild.style.width = `${(p.job.done / Math.max(1, p.job.total)) * 100}%`;
          // 새로 끝난 샷이 있을 때만 표를 다시 그린다(0.7초마다 전체 표를 다시 만들면 스크롤·클릭이 끊긴다)
          const doneNow = p.analysis ? Object.keys(p.analysis).length : 0;
          if (p.analysis && B.card && doneNow !== B.analyzedCount) {
            B.analyzedCount = doneNow;
            for (const s of B.card.shots) if (p.analysis[s.name]) s.analysis = p.analysis[s.name];
            renderRows();
          }
        }
        const ex = p.exportJob;
        if (ex) updateExport(ex);
        if (p.voice) updateVoice(p.voice);
        const anBusy = p.job && !p.job.finished;
        const exBusy = ex && !ex.finished;
        const vcBusy = p.voice && (p.voice.running || p.voice.queued);
        if (p.job?.finished && $('analyzeBtn').disabled) await finishAnalysis();
        if (!anBusy && !exBusy && !vcBusy && !B.arranging) break;
        await new Promise((r) => setTimeout(r, 700));
      }
    } finally { B.polling = false; }
  }
  async function finishAnalysis() {
    const st = await api('/api/state');
    showCard(st.card);
    $('analyzeBtn').disabled = false;
    $('anProgress').style.display = 'none';
    const shots = st.card.shots;
    const sync = shots.filter((s) => kindOf(s) === 'sync').length;
    const trimmed = shots.filter((s) => kindOf(s) === 'sketch' && (s.analysis?.trimHead || s.analysis?.trimTail)).length;
    const wb = shots.filter((s) => s.analysis?.wbNeeded).length;
    const ex = shots.filter((s) => s.analysis?.exposureNeeded).length;
    poll();
    status($('anStatus'), `분석 완료 · 싱크 ${sync} · 스케치 ${shots.length - sync} · 흔들림 컷 ${trimmed} · WB ${wb} · 역광 ${ex}. 분류가 틀리면 분류 칸을 클릭하세요.`, 'ok');
    if (B.selected) shotInfo(B.card.shots.find((x) => x.name === B.selected));
  }
  // 자동 정렬: 체크된 클립을 싱크 → 스케치 순서(각각 촬영 순)로 타임라인에 배치. 스케치는 흔들림 컷 적용(옵션)
  $('arrangeBtn').onclick = async () => {
    const shots = B.card.shots;
    if (!shots.some((s) => s.analysis?.done) && !confirm('아직 분석하지 않았습니다. 모두 스케치로 배치할까요?')) return;
    if (window.seqHasClips?.() && !confirm('지금 타임라인을 자동 정렬 결과로 바꿀까요? (되돌리기 Ctrl+Z 가능)')) return;
    const chosen = shots.filter((s) => B.include[s.name] !== false);
    const seqItems = ['sync', 'sketch'].flatMap((k) => chosen.filter((s) => (kindOf(s) || 'sketch') === k).map((s) => {
      const a = s.analysis, trim = $('optShake').checked && k === 'sketch' && a?.done;
      const inF = trim ? a.trimHead || 0 : 0, outF = s.frames - 1 - (trim ? a.trimTail || 0 : 0);
      return { shot: s, kind: k, in: inF, out: Math.max(inF, outF) };
    }));
    if (!seqItems.length) return status($('arStatus'), '배치할 클립이 없습니다(체크 확인).', 'err');
    window.seqAutoArrange?.(seqItems);
    const nSync = seqItems.filter((x) => x.kind === 'sync').length;
    status($('arStatus'), `타임라인에 배치했습니다 · 싱크 ${nSync}개 → 스케치 ${seqItems.length - nSync}개. 컷편집 후 출력하세요.`, 'ok');
    if (!$('optShotcut').checked) return;
    const items = shots.map((s) => ({ name: s.name, kind: kindOf(s) || 'sketch', include: B.include[s.name] !== false }));
    const opts = { shake: $('optShake').checked, wb: $('optWb').checked, exposure: $('optExposure').checked, noise: $('optNoise').checked, hdrStrength: Number($('hdrStrength').value), voiceAmount: Number($('voiceAmount').value) };
    try {
      $('arrangeBtn').disabled = true;
      B.arranging = true;
      status($('arStatus'), '정렬 준비 중…');
      poll();
      const r = await api('/api/arrange', { items, opts });
      status($('arStatus'), `Shotcut에서 타임라인을 엽니다 · V1 싱크 ${r.syncCount}개 → V2 스케치 ${r.sketchCount}개 · 총 ${fmt(r.total / FPS)}. 컷편집 후 Ctrl+S, 출력 팔레트에서 MPEG-2 출력.`, 'ok');
      $('exportBtn').disabled = false;
    } catch (e) { status($('arStatus'), e.message, 'err'); }
    finally { $('arrangeBtn').disabled = false; B.arranging = false; }
  };

  // ---------------- 파일명
  const today = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
  function fileBase() {
    const parts = [];
    if ($('dateOn').checked) parts.push(today());
    if ($('phrase').value.trim()) parts.push($('phrase').value.trim());
    if ($('content').value.trim()) parts.push($('content').value.trim());
    // 내용 뒤에 _취재기자 영상취재 (빈 이름은 빠짐, 둘 다 비면 _도 붙이지 않음)
    const credit = [$('reporter').value.trim(), $('camera').value.trim()].filter(Boolean).join(' ');
    return (parts.join(' ') + (credit ? `_${credit}` : '')).replace(/[\\/:*?"<>|]/g, '').trim() || '출력';
  }
  function renderName() {
    const base = fileBase();
    const d = $('dateOn').checked ? today() : null;
    $('fname').innerHTML = (d && base.startsWith(d) ? `<em>${d}</em>${esc(base.slice(d.length))}` : esc(base)) + '.mxf';
  }
  function renderChips() {
    $('chips').innerHTML = (B.settings.phrases || []).map((p, i) => `<span class="chip ${p === $('phrase').value.trim() ? 'on' : ''}" data-i="${i}">${esc(p)}<span class="x" data-del="${i}">×</span></span>`).join('');
  }
  let saveTimer;
  function persist() {
    clearTimeout(saveTimer);
    // 영상취재 이름은 저장, 취재기자는 저장하지 않는다(매번 새로 입력)
    saveTimer = setTimeout(() => api('/api/settings', { phrase: $('phrase').value, dateOn: $('dateOn').checked, outDir: $('outDir').value, phrases: B.settings.phrases, cameraName: $('camera').value.trim() }), 400);
  }
  for (const id of ['dateOn', 'phrase', 'content', 'outDir', 'reporter', 'camera']) $(id).addEventListener('input', () => { renderName(); renderChips(); persist(); });
  $('savePhrase').onclick = () => {
    const p = $('phrase').value.trim();
    if (!p) return;
    B.settings.phrases = [p, ...(B.settings.phrases || []).filter((x) => x !== p)];
    renderChips(); persist();
  };
  $('chips').addEventListener('click', (e) => {
    if (e.target.dataset.del !== undefined) B.settings.phrases.splice(Number(e.target.dataset.del), 1);
    else if (e.target.closest('.chip')) $('phrase').value = B.settings.phrases[Number(e.target.closest('.chip').dataset.i)];
    renderName(); renderChips(); persist();
  });
  $('revealBtn').onclick = () => api('/api/reveal', { path: $('outDir').value });
  for (const [id, out] of [['hdrStrength', 'hdrOut'], ['voiceAmount', 'voiceOut']]) {
    $(id).addEventListener('input', () => {
      $(out).textContent = $(id).value;
      api('/api/settings', { [id]: Number($(id).value) });
    });
  }

  // ---------------- 출력 프리셋(기본 = EDIUS JTBC 값, 사용자 프리셋은 설정에 저장)
  const P = { list: [], selected: null };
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
  $('xCancelBtn').onclick = () => api('/api/export/cancel', {});
  function updateVoice(v) {
    if (!v.available) { status($('vcStatus'), 'DeepFilterNet이 없어 RNNoise로 대체합니다 (app\\bin\\deep-filter.exe 필요).', 'err'); return; }
    if (!v.total) { $('vcStatus').textContent = ''; return; }
    const busy = v.running || v.queued;
    status($('vcStatus'), busy ? `보이스 아이솔레이션 중 · ${v.done}/${v.total} 채널${v.failed ? ` · 실패 ${v.failed}` : ''}` : `보이스 아이솔레이션 준비 완료 · ${v.done - v.failed}/${v.total} 채널`, busy ? '' : 'ok');
  }
  function updateExport(ex) {
    renderTimelineJob(ex);
    $('exProgress').firstElementChild.style.width = `${ex.percent}%`;
    if (!ex.finished) { status($('exStatus'), ex.phase === 'verify' ? '출력 파일 검증 중(ffprobe)…' : ex.phase === 'finalize' ? '마무리 중(오디오 트랙·타임코드)…' : ex.phase === 'report' ? '보고서·출력 SHA-256…' : `출력 중… ${ex.percent}%`); return; }
    $('exportBtn').disabled = !window.seqHasClips?.();
    $('xCancelBtn').style.display = 'none';
    $('exProgress').style.display = 'none';
    if (ex.ok) {
      // 취재기자는 출력마다 새로 입력
      $('reporter').value = '';
      renderName();
      $('exStatus').className = 'status ok';
      $('exStatus').innerHTML = `완료 (${Math.round(ex.seconds)}초) · <span class="mono">${esc(ex.target)}</span> <a href="#" id="openOut" style="color:var(--hot-text)">폴더 열기</a>`;
      $('openOut').onclick = (e) => { e.preventDefault(); api('/api/reveal', { path: ex.target }); };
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
  for (const id of ['dateOn', 'phrase', 'content', 'outDir', 'reporter', 'camera']) $(id).addEventListener('input', renderExportSummary);
  function renderTimelineJob(ex) {
    const el = $('xJobTimeline');
    if (!ex) { el.innerHTML = '<b>타임라인 출력</b><span class="faint">실행 중 아님</span>'; return; }
    const phase = ex.phase === 'verify' ? '출력 검증(ffprobe, 최종 이름 전)' : ex.phase === 'finalize' ? '마무리(오디오 트랙·타임코드, 영상 다시 인코드 안 함)' : ex.phase === 'report' ? '보고서·SHA-256' : 'MPEG-2 인코드';
    el.innerHTML = `<b>타임라인 출력</b>${!ex.finished ? `${esc(phase)} ${ex.percent ?? 0}%` : ex.ok ? `<span class="badge ok">완료</span> ${Math.round(ex.seconds)}초` : '<span class="badge bad">실패 또는 중지</span>'}`;
  }

  // 출력 검증 결과: 프리셋과 다른 항목은 빨간색, 읽지 못한 항목은 흐리게
  function showVerify(ex) {
    const v = ex.verify;
    if (!v) { $('exVerify').innerHTML = ''; return; }
    if (v.error) { $('exVerify').innerHTML = `<div class="status err">출력 검증을 하지 못했습니다: ${esc(v.error)}</div>`; return; }
    const head = v.ok ? `<div class="status ok">검증 통과 · ${v.checks.length}개 항목이 프리셋(${esc(ex.preset?.name)})과 일치</div>`
      : `<div class="status err">검증 결과 프리셋과 다른 항목 ${v.fails}개${v.unknown ? ` · 확인 못 한 항목 ${v.unknown}개` : ''} — 파일은 남겨 두었습니다. 아래를 확인하세요.</div>`;
    const rows = v.checks.map((c) => `<div class="${c.status}">${c.status === 'ok' ? '✓' : c.status === 'fail' ? '✕' : '?'} ${esc(c.label)}</div><div class="${c.status}">${esc(c.actual ?? '—')}</div><div class="faint">기대 ${esc(c.expected)}</div>`).join('');
    $('exVerify').innerHTML = `${head}<details${v.ok ? '' : ' open'}><summary class="small muted">검증 항목 · 보고서 ${esc(ex.reportPath || '')}</summary><div class="verify">${rows}</div></details>`;
  }

  // ---------------- 시작
  (async () => {
    const st = await api('/api/state');
    B.settings = st.settings;
    if (st.voice) updateVoice(st.voice);
    if (st.voice && (st.voice.running || st.voice.queued)) poll();
    $('engine').innerHTML = `<span class="dot ${st.engine.ok ? '' : 'bad'}"></span>${st.engine.ok ? 'Shotcut 엔진' : 'Shotcut 없음'}`;
    $('engine').title = st.engine.shotcutDir;
    $('cardDir').value = st.settings.contentsDir || 'E:\\CONTENTS';
    setBinView(recall('nrs.binView') || 'folder');
    $('phrase').value = st.settings.phrase || '';
    $('dateOn').checked = st.settings.dateOn !== false;
    $('outDir').value = st.settings.outDir || '';
    $('camera').value = st.settings.cameraName || '';
    $('reporter').value = '';
    for (const [id, out, def] of [['hdrStrength', 'hdrOut', 100], ['voiceAmount', 'voiceOut', 100]]) {
      $(id).value = st.settings[id] ?? def;
      $(out).textContent = $(id).value;
    }
    renderName(); renderChips();
    if (st.card) showCard(st.card);
    if ((st.job && !st.job.finished) || (st.exportJob && !st.exportJob.finished)) poll();
  })();
})();
