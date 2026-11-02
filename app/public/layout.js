// 작업공간 배치(FilmCraft식): 위 행(소스 | 프로그램 | 효과 컨트롤·속성)과 아래 행(빈 | 도구 | 타임라인 | 미터)을
// 각각 따로 나누고(두 행의 열 경계가 다르다), 경계를 끌어 크기를 바꾸고, 활성 탭·분할값을 저장·복원한다.
// 저장 형식과 검사는 layout_store.js. 패널 내용·기능은 그대로이고 자리와 크기만 바뀐다.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const LS = window.LayoutStore;
  let L = LS.load(localStorage).layout;
  const save = () => LS.save(localStorage, L);
  // 분할값 묶음: 편집·복구는 같은 골격이라 같은 값을 쓴다(오가도 경계가 그대로). 가져오기·내보내기는 따로
  const workspace = () => { const w = window.getWorkspace?.() || 'edit'; return w === 'restore' ? 'edit' : w; };

  // ---------------------------------------------------------------- 분할
  // 위·아래 행: 비율은 fr로(최소 크기는 minmax), 고정 폭(도구·미터)은 px
  function apply() {
    const w = workspace(), s = L.splits[w] || L.splits.edit;
    if (w === 'export') {
      $('wsExport').style.gridTemplateColumns = `minmax(180px, ${s.l}fr) 4px minmax(320px, ${s.c}fr) 4px minmax(280px, ${(1 - s.l - s.c).toFixed(4)}fr)`;
      return;
    }
    $('ws').style.gridTemplateRows = `minmax(160px, ${s.top}fr) 4px minmax(150px, ${(1 - s.top).toFixed(4)}fr)`;
    $('wsTop').style.gridTemplateColumns = `minmax(220px, ${s.tl}fr) 4px minmax(240px, ${s.tc}fr) 4px minmax(220px, ${(1 - s.tl - s.tc).toFixed(4)}fr)`;
    $('wsBottom').style.gridTemplateColumns = `minmax(200px, ${s.bin}fr) 4px 64px minmax(280px, ${(1 - s.bin).toFixed(4)}fr) 116px`;
  }
  // 경계 끌기: 놓을 때 저장하고 resize를 한 번 알린다(캔버스·파형을 다시 그림 — 끄는 동안 매번 그리면 무겁다)
  const notify = () => requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  function frac(split, e) {
    const w = workspace(), s = L.splits[w];
    const box = (id) => $(id).getBoundingClientRect();
    if (split === 'top') { const r = box('ws'); return ['top', (e.clientY - r.top) / r.height]; }
    if (split === 'tl') { const r = box('wsTop'); return ['tl', (e.clientX - r.left) / r.width]; }
    if (split === 'tc') { const r = box('wsTop'); return ['tc', (e.clientX - r.left) / r.width - s.tl]; }
    if (split === 'bin') { const r = box('wsBottom'); return ['bin', (e.clientX - r.left) / Math.max(1, r.width - 64 - 116 - 4)]; }
    if (split === 'exl') { const r = box('wsExport'); return ['l', (e.clientX - r.left) / r.width]; }
    if (split === 'exc') { const r = box('wsExport'); return ['c', (e.clientX - r.left) / r.width - s.l]; }
    return [null, null];
  }
  function setSplit(k, v) {
    const w = workspace(), s = L.splits[w];
    let x = LS.clampSplit(w, k, v);
    if (x == null) return;
    // 오른쪽 칸 최소 15%
    const pair = { tl: 'tc', tc: 'tl', l: 'c', c: 'l' }[k];
    if (pair) x = Math.min(x, 0.85 - s[pair]);
    s[k] = x;
    apply();
  }
  document.addEventListener('pointerdown', (e) => {
    const sp = e.target.closest('.splitter');
    if (!sp || e.button !== 0) return;
    e.preventDefault();
    sp.setPointerCapture(e.pointerId);
    sp.classList.add('drag');
    const mv = (ev) => { const [k, v] = frac(sp.dataset.split, ev); if (k) setSplit(k, v); };
    const up = () => { sp.classList.remove('drag'); sp.removeEventListener('pointermove', mv); sp.removeEventListener('pointerup', up); save(); notify(); };
    sp.addEventListener('pointermove', mv);
    sp.addEventListener('pointerup', up);
  });
  // 두 번 누르면 그 경계만 기본값
  document.addEventListener('dblclick', (e) => {
    const sp = e.target.closest('.splitter');
    if (!sp) return;
    const w = workspace(), k = { top: 'top', tl: 'tl', tc: 'tc', bin: 'bin', exl: 'l', exc: 'c' }[sp.dataset.split];
    L.splits[w][k] = LS.SPLITS[w][k][2];
    if (k === 'tl' || k === 'tc') { L.splits[w].tl = LS.SPLITS[w].tl[2]; L.splits[w].tc = LS.SPLITS[w].tc[2]; }
    if (k === 'l' || k === 'c') { L.splits[w].l = LS.SPLITS[w].l[2]; L.splits[w].c = LS.SPLITS[w].c[2]; }
    apply(); save(); notify();
  });
  // 키보드로도 경계를 옮긴다(포커스한 경계에서 ←/→ 또는 ↑/↓, 2%씩)
  document.addEventListener('keydown', (e) => {
    const sp = document.activeElement?.closest?.('.splitter');
    if (!sp) return;
    const d = { ArrowLeft: -0.02, ArrowUp: -0.02, ArrowRight: 0.02, ArrowDown: 0.02 }[e.key];
    if (!d) return;
    e.preventDefault();
    const k = { top: 'top', tl: 'tl', tc: 'tc', bin: 'bin', exl: 'l', exc: 'c' }[sp.dataset.split];
    setSplit(k, L.splits[workspace()][k] + d);
    save(); notify();
  });

  // ---------------------------------------------------------------- 패널 묶음 탭(오른쪽 위: 효과 컨트롤 / 속성 — 복구에서 원본·복구 결과를 늘 보면서 조정)
  // 같은 묶음의 패널 중 data-gv가 고른 값인 것만 보인다(편집/복구 모드 숨김은 따로 — only-edit/only-restore)
  function setGroupTab(g, v, { persist = true } = {}) {
    if (!LS.TABS[g]?.includes(v)) return;
    L.tabs[g] = v;
    document.querySelectorAll(`[data-g="${g}"][data-gv]`).forEach((p) => p.classList.toggle('gon', p.dataset.gv === v));
    document.querySelectorAll(`.gtab[data-g="${g}"]`).forEach((b) => { b.classList.toggle('on', b.dataset.v === v); b.setAttribute('aria-selected', b.dataset.v === v ? 'true' : 'false'); });
    if (persist) save();
    notify();
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('.gtab');
    if (b) setGroupTab(b.dataset.g, b.dataset.v);
  });

  // ---------------------------------------------------------------- 효과 컨트롤: 접는 묶음 · 설명 문단
  // 각 효과 탭의 소제목(.sect)을 누르면 다음 소제목까지 접힌다. 접힘 상태는 배치와 함께 저장(효과 값과는 무관)
  function foldKey(sect) { return `${sect.closest('.vt')?.dataset.tab || ''}:${sect.textContent.trim().slice(0, 60)}`; }
  function setFold(sect, closed) {
    sect.classList.toggle('closed', closed);
    sect.setAttribute('aria-expanded', closed ? 'false' : 'true');
    for (let n = sect.nextElementSibling; n && !n.classList.contains('sect'); n = n.nextElementSibling) n.classList.toggle('folded', closed);
  }
  function initFolds() {
    document.querySelectorAll('#pFx .vt .sect').forEach((s) => {
      s.classList.add('fold');
      s.tabIndex = 0;
      s.setAttribute('role', 'button');
      setFold(s, !!L.folds[foldKey(s)]);
    });
  }
  document.addEventListener('click', (e) => {
    const s = e.target.closest('#pFx .vt .sect.fold');
    if (!s || e.target.closest('input,button,select,label')) return;
    const closed = !s.classList.contains('closed');
    setFold(s, closed);
    const k = foldKey(s);
    if (closed) L.folds[k] = true; else delete L.folds[k];
    save();
  });
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && document.activeElement?.matches?.('#pFx .vt .sect.fold')) { e.preventDefault(); document.activeElement.click(); }
  });
  function setFxDesc(on) {
    L.fxDesc = !!on;
    $('pFx').classList.toggle('showdesc', L.fxDesc);
    $('fxDesc').checked = L.fxDesc;
  }
  $('fxDesc').addEventListener('change', () => { setFxDesc($('fxDesc').checked); save(); });

  // ---------------------------------------------------------------- 작업공간 메뉴: 기본 배치로
  const menu = $('wsMenu'), mbtn = $('wsMenuBtn');
  const closeMenu = () => { menu.hidden = true; mbtn.setAttribute('aria-expanded', 'false'); };
  mbtn.addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; mbtn.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true'); if (!menu.hidden) $('wsReset').focus(); });
  document.addEventListener('click', (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { closeMenu(); mbtn.focus(); } });
  function reset() {
    L = LS.defaults();
    save();
    initFolds();
    setFxDesc(L.fxDesc);
    setGroupTab('src', L.tabs.src, { persist: false });
    setGroupTab('side', L.tabs.side, { persist: false });
    window.setMode?.(workspace()); // 효과·속성·출력 대상 탭을 기본값으로 다시 고른다
    apply();
    notify();
  }
  $('wsReset').addEventListener('click', () => { closeMenu(); reset(); });

  // 모니터 스크럽: 끄는 동안(data-drag)에는 재생·프레임 이동이 막대 위치를 덮어쓰지 않는다
  document.addEventListener('pointerdown', (e) => { if (e.target.matches?.('.scrub input')) e.target.dataset.drag = '1'; });
  addEventListener('pointerup', () => document.querySelectorAll('.scrub input[data-drag]').forEach((x) => delete x.dataset.drag));

  // ---------------------------------------------------------------- 활성 패널·키보드 포커스
  // 마우스로 누른 패널과 키보드 포커스가 들어간 패널 모두 파란 테두리(.focus)
  document.addEventListener('focusin', (e) => {
    const p = e.target.closest?.('.fc-panel');
    if (p) document.querySelectorAll('.fc-panel.focus').forEach((x) => x !== p && x.classList.remove('focus')), p.classList.add('focus');
  });

  window.Layout = {
    apply, setGroupTab, reset,
    tab: (g) => L.tabs[g],
    setTab: (g, v) => { if (LS.TABS[g]?.includes(v)) { L.tabs[g] = v; save(); } },
    // 필요한 패널을 앞으로(예: 플레이어에서 클릭해야 하는 작업을 효과 컨트롤에서 시작할 때)
    reveal: (g, v) => { if (L.tabs[g] !== v) setGroupTab(g, v); },
  };
  initFolds();
  setFxDesc(L.fxDesc);
  setGroupTab('src', L.tabs.src, { persist: false });
    setGroupTab('side', L.tabs.side, { persist: false });
  apply();
})();
