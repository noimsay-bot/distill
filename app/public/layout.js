// 한 화면 배치(2026-12-01 단순화, D-126): 파일 서랍 · 모니터 · 복구 카드 · 타임라인은 고정 자리다(작업공간 메뉴 없음). 크기는 패널 사이 경계를 끌어 바꾼다(D-163).
// 여기서는 화면 전용 상태만 다룬다 — 접힌 설정 묶음, 설명 문단 보이기, 마지막에 고른 복구 카드·출력 대상, 파일 서랍 열림.
// 저장 형식과 검사는 layout_store.js(이 브라우저의 localStorage에만 — 프로젝트·복구 설정과 따로).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const LS = window.LayoutStore;
  const L = LS.load(localStorage).layout;
  const save = () => LS.save(localStorage, L);
  const notify = () => requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));

  // ---------------------------------------------------------------- 복구 카드: 접는 묶음 · 설명 문단
  // 소제목(.sect)을 누르면 다음 소제목까지 접힌다. data-adv(세부 설정) 묶음은 처음에 접혀 있다.
  // 저장값은 기본과 다른 것만: 기본으로 열린 묶음을 접으면 '닫힘'(true), 기본으로 접힌 묶음을 열면 '열림:' 키로 true
  const foldKey = (sect) => `${sect.closest('.vt')?.dataset.tab || 'fx'}:${sect.textContent.trim().slice(0, 60)}`;
  const defClosed = (sect) => sect.hasAttribute('data-adv');
  function isClosed(sect) { const k = foldKey(sect); return defClosed(sect) ? !L.folds['open:' + k] : !!L.folds[k]; }
  function setFold(sect, closed) {
    sect.classList.toggle('closed', closed);
    sect.setAttribute('aria-expanded', closed ? 'false' : 'true');
    for (let n = sect.nextElementSibling; n && !n.classList.contains('sect'); n = n.nextElementSibling) n.classList.toggle('folded', closed);
  }
  function initFolds() {
    document.querySelectorAll('#pFx .sect').forEach((s) => {
      s.classList.add('fold');
      s.tabIndex = 0;
      s.setAttribute('role', 'button');
      setFold(s, isClosed(s));
    });
  }
  document.addEventListener('click', (e) => {
    const s = e.target.closest('#pFx .sect.fold');
    if (!s || e.target.closest('input,button,select,label')) return;
    const closed = !s.classList.contains('closed');
    setFold(s, closed);
    const k = foldKey(s);
    if (defClosed(s)) { if (closed) delete L.folds['open:' + k]; else L.folds['open:' + k] = true; }
    else if (closed) L.folds[k] = true; else delete L.folds[k];
    save();
  });
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && document.activeElement?.matches?.('#pFx .sect.fold')) { e.preventDefault(); document.activeElement.click(); }
  });
  function setFxDesc(on) {
    L.fxDesc = !!on;
    $('pFx').classList.toggle('showdesc', L.fxDesc);
    $('fxDesc').checked = L.fxDesc;
  }
  $('fxDesc').addEventListener('change', () => { setFxDesc($('fxDesc').checked); save(); });

  // ---------------------------------------------------------------- 파일 서랍(왼쪽): 머리줄 '📂 파일'로 열고 닫는다
  const DRAWER_KEY = 'nrs.drawer';
  function setDrawer(open, { persist = true } = {}) {
    document.body.classList.toggle('drawer-open', open);
    $('drawerBtn').classList.toggle('on', open);
    if (persist) try { localStorage.setItem(DRAWER_KEY, open ? '1' : '0'); } catch {}
    notify();
  }
  $('drawerBtn').onclick = () => setDrawer(!document.body.classList.contains('drawer-open'));
  $('drawerClose').onclick = () => setDrawer(false);
  let stored = null;
  try { stored = localStorage.getItem(DRAWER_KEY); } catch {}
  setDrawer(stored == null ? true : stored === '1', { persist: false }); // 처음 실행은 열어 둔다(파일부터 고르게)

  // ---------------------------------------------------------------- 패널 경계 끌기(D-163): 모든 화면의 패널 사이 틈. 더블클릭 = 처음 크기로
  const root = document.documentElement, Z = L.sizes;
  function applySizes() {
    const set = (k, v) => root.style.setProperty(k, v);
    set('--w-drawer', `${Z.drawer}px`); set('--w-side', `${Z.side}px`); set('--w-meter', `${Z.meter}px`);
    set('--h-bot', `${Z.bot}%`); set('--h-tree', `${Z.tree}%`);
    set('--mon-l', `${Z.mon}fr`); set('--mon-r', `${100 - Z.mon}fr`);
    set('--x-l', `${Z.xl}fr`); set('--x-c', `${Z.xc}fr`); set('--x-r', `${100 - Z.xl - Z.xc}fr`);
  }
  applySizes();
  // data-k = 크기 이름, data-dir = 끌 때 커지는 쪽(1 오른쪽·아래, −1 왼쪽·위). 세로 경계(.col)는 좌우로, 가로 경계(.line)는 위아래로
  document.querySelectorAll('.split').forEach((el) => {
    const k = el.dataset.k, dir = Number(el.dataset.dir || 1), col = el.classList.contains('col'), px = ['drawer', 'side', 'meter'].includes(k);
    el.title = `끌어서 크기를 바꿉니다 · 더블클릭: 처음 크기로`;
    el.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.preventDefault(); // 포커스를 옮기지 않는다 — 화살표·스페이스 단축키가 그대로 듣게
      const box = el.parentElement.getBoundingClientRect(), full = col ? box.width : box.height, at0 = col ? e.clientX : e.clientY;
      // 창이 좁아 줄여 보이던 칸은 보이는 크기에서부터 끈다
      const v0 = px ? $({ drawer: 'pBin', side: 'gSide', meter: 'pMeter' }[k]).getBoundingClientRect().width : Z[k];
      let wait = 0;
      const mv = (ev) => {
        const d = ((col ? ev.clientX : ev.clientY) - at0) * dir;
        Z[k] = Math.round(LS.clampSize(k, v0 + (px ? d : (d / full) * 100), Z) * 10) / 10;
        if (!wait) wait = requestAnimationFrame(() => { wait = 0; applySizes(); window.dispatchEvent(new Event('resize')); });
      };
      const up = () => {
        for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) el.removeEventListener(t, up);
        el.removeEventListener('pointermove', mv);
        document.body.classList.remove('sizing', 'sizing-col');
        el.classList.remove('on');
        applySizes(); save(); notify();
      };
      el.setPointerCapture(e.pointerId);
      el.classList.add('on');
      document.body.classList.add('sizing'); document.body.classList.toggle('sizing-col', col);
      el.addEventListener('pointermove', mv);
      for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(t, up);
    });
    el.addEventListener('dblclick', () => { Z[k] = LS.clampSize(k, LS.SIZES[k][2], Z); applySizes(); save(); notify(); });
  });

  // 모니터 스크럽: 끄는 동안(data-drag)에는 재생·프레임 이동이 막대 위치를 덮어쓰지 않는다
  document.addEventListener('pointerdown', (e) => { if (e.target.matches?.('.scrub input')) e.target.dataset.drag = '1'; });
  addEventListener('pointerup', () => document.querySelectorAll('.scrub input[data-drag]').forEach((x) => delete x.dataset.drag));

  // 활성 패널·키보드 포커스
  document.addEventListener('focusin', (e) => {
    const p = e.target.closest?.('.fc-panel');
    if (p) document.querySelectorAll('.fc-panel.focus').forEach((x) => x !== p && x.classList.remove('focus')), p.classList.add('focus');
  });

  window.Layout = {
    apply: notify,
    tab: (g) => L.tabs[g],
    setTab: (g, v) => { if (LS.TABS[g]?.includes(v)) { L.tabs[g] = v; save(); } },
    reveal: () => {},
    drawer: setDrawer,
  };
  initFolds();
  setFxDesc(L.fxDesc);
})();
