// 한 화면 — 복구 모드(왼쪽 원본 | 오른쪽 복구, 복구 팔레트, 클립 타임라인)와 화면 모드 전환. 모든 처리는 서버의 engine/이 한다.
// 편집 모드(모니터·컷편집 타임라인)는 seq.js, 빈·출력은 bin.js.
'use strict';
const $ = (id) => document.getElementById(id);
// 효과·마스크를 바꾼 횟수 — 이전 설정으로 만든 프레임이 늦게 도착해 새 설정 화면을 덮지 않게(loadFrame, D-085)
let fxRev = 0;
const api = async (path, body) => {
  if (body !== undefined && (path === '/api/restore/filter' || path === '/api/restore/mask')) fxRev++;
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) { const e = new Error(j.error || r.statusText); e.code = j.code; throw e; }
  return j;
};
const status = (el, text, cls = '') => { el.textContent = text; el.className = (el.id === 'frStatus' ? 'small ' : 'status ') + cls; };
// 같은 내용이면 DOM을 건드리지 않는다 — apply()가 서버 응답마다(스크럽 중 프레임마다) 불리므로
const setHtml = (el, html) => { if (el._html !== html) { el.innerHTML = html; el._html = html; } };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const saved = store.get('nrs.restore.paths', {});
const remember = () => store.set('nrs.restore.paths', { out: $('outPath').value });
// 불러온 파일 목록(서버의 작업 목록). 효과가 켜진 파일은 표시한다.
const FX_NAMES = { audio_restore: '음성', masked_exposure: '노출', video_denoise: '노이즈', white_balance: 'WB', stabilize: '흔들림' };
function renderOpened() {
  const w = S.workspace || { items: [], active: -1 };
  $('workCount').textContent = w.items.length ? `${w.items.length}개` : '';
  setHtml($('openedList'), w.items.length
    ? w.items.map((it, i) => { const m = it.path.match(/^(.*[\\/])?([^\\/]+)$/); return `<div class="item"><button data-i="${i}" class="${i === w.active ? 'on' : ''}" title="${esc(it.path)}">${esc(m[2])}${it.effects.map((x) => `<span class="fx">${FX_NAMES[x] || x}</span>`).join('')}<span class="dir">${esc(m[1] || '')}</span></button><button class="rm" data-rm="${i}" title="목록에서 빼기(원본·렌더 결과 파일은 지우지 않습니다)">✕</button></div>`; }).join('')
    : '<div class="faint small">"파일 불러오기…"에서 작업할 파일을 고르세요(여러 개 가능). 불러올 때마다 목록에 쌓입니다.</div>');
}

let S = { project: null, file: null, dirty: false, validation: null, preview: null, frame: null, overview: null, job: null };
let frameTimes = null;
const source = () => S.project?.sources[0];
// 원본 구별 이름: 열 때 정한 key(SHA-256 확인을 뒤로 미룬 원본 — D-054), 없으면 SHA-256. 확인이 끝나 해시가 채워져도 같은 값
const keyOf = (src) => src?.key || src?.sha256 || null;
const srcKey = () => keyOf(source());
const fxOf = (id) => S.project?.clips[0].filters.find((f) => f.id === id);
const audioFilter = () => fxOf('audio_restore');
const expoFilter = () => fxOf('masked_exposure');
const maskById = (id) => S.project?.masks.find((m) => m.id === id);
const MASK_LABEL = { face1: '인물 노출', wb1: 'WB 영역 1', wb2: 'WB 영역 2' };
const MASK_COLOR = { face1: '#f0a040', wb1: '#3fc4b0', wb2: '#d466c8', head1: '#e6e04a' };
const hasVideo = () => !!source()?.metadata.has_video && !!S.info?.video?.length;
const totalFrames = () => frameTimes?.length || S.project?.clips[0].out_frame_exclusive || 0;
const duration = () => S.info?.duration || source()?.metadata.duration || 0;

// ---------------------------------------------------------------- 시간 표시 (프레임레이트 기반, 비드롭 표기)
function fpsOf() { const m = source()?.metadata; return m?.fps_num && m?.fps_den ? m.fps_num / m.fps_den : null; }
function frameTime(n) { return frameTimes?.[n] ?? n / (fpsOf() || 30); }
function frameAtTime(t) {
  if (!frameTimes) return Math.floor(t * (fpsOf() || 30) + 1e-6);
  let lo = 0, hi = frameTimes.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (frameTimes[mid] <= t + 1e-9) lo = mid + 1; else hi = mid;
  }
  return Math.max(0, lo - 1);
}
function tcOf(sec) {
  const fps = fpsOf();
  const s = Math.max(0, sec || 0);
  const hh = Math.floor(s / 3600), mm = Math.floor(s / 60) % 60, ss = Math.floor(s) % 60;
  const p2 = (n) => String(n).padStart(2, '0');
  if (!fps || S.info?.video?.[0]?.vfr) return `${p2(hh)}:${p2(mm)}:${p2(ss)}.${String(Math.floor((s % 1) * 1000 + 1e-6)).padStart(3, '0')}`;
  return `${p2(hh)}:${p2(mm)}:${p2(ss)}:${p2(Math.floor((s % 1) * fps + 1e-6))}`;
}

// ---------------------------------------------------------------- 패널 · 팔레트 탭
function focusPanel(id) { document.querySelectorAll('.fc-panel').forEach((p) => p.classList.toggle('focus', p.id === id)); }
document.querySelectorAll('.fc-panel').forEach((p) => p.addEventListener('pointerdown', () => focusPanel(p.id)));
// 탭 두 묶음: 효과 컨트롤(왼쪽 위 — 음성·노출·노이즈·흔들림·WB) / 속성(오른쪽 위 — 속성·스코프·라우드니스)
const FX_TABS = ['audio', 'expo', 'dn', 'stab', 'wb'];
function setTab(t, { persist = true } = {}) {
  const fx = FX_TABS.includes(t), bar = fx ? $('fxTabs') : $('tabs'), panel = fx ? $('pFx') : $('pPalette');
  [...bar.querySelectorAll('button')].forEach((x) => x.classList.toggle('on', x.dataset.t === t));
  panel.querySelectorAll('.vt').forEach((v) => v.classList.toggle('on', v.dataset.tab === t));
  if (persist) window.Layout?.setTab(fx ? 'fx' : 'prop', t);
  if (t === 'loud') requestAnimationFrame(drawLoudCurve);
  if (t === 'scope') drawScopes();
  if (t === 'expo') requestAnimationFrame(drawHisto);
  if (t === 'stab') updateStabPlan();
}
$('tabs').onclick = (e) => { const b = e.target.closest('button'); if (b?.dataset.t) setTab(b.dataset.t); }; // '효과 컨트롤' 묶음 탭(gtab)은 layout.js가
$('fxTabs').onclick = (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.t); };

// 작업 흐름(머리줄): 가져오기(편집 화면 + 빈을 넓게) / 편집(컷편집) / 복구(원본 | 복구 비교) / 내보내기(출력 작업 화면)
// mode = 화면 내용('edit' | 'restore' | 'export' — 가져오기는 편집 내용), workspace = 머리줄에서 고른 것(배치 비율이 따로)
let mode = 'edit', workspace = 'edit', lastContent = 'edit';
const MODE_HINT = {
  import: '가져오기 — 왼쪽 아래 빈에서 폴더·카드를 열고 클립을 골라 소스 모니터에서 확인 · Shift+Enter: 타임라인 끝에 넣기',
  edit: '편집 — 소스에서 I / O로 구간 → 타임라인에 추가 · C 자르기 · Delete 삭제 · Ctrl+Z 되돌리기 · 클립을 고르고 "복구"',
  restore: '복구 — 소스(원본)에서 마스크를 그리고 효과 컨트롤에서 "자동 복구" 뒤 조정 · 프로그램 = 복구 결과(분할·매트·음성 파형) · I / O 작업 구간',
  export: '내보내기 — 왼쪽에서 대상을 고르고 설정을 확인한 뒤 출력 · 원본은 읽기만 하며, 출력 뒤 다시 읽어 검증합니다',
};
window.setMode = (m) => {
  workspace = ['import', 'edit', 'restore', 'export'].includes(m) ? m : 'edit';
  mode = workspace === 'import' ? 'edit' : workspace;
  if (mode !== 'export') lastContent = mode;
  document.body.classList.toggle('mode-edit', mode === 'edit');
  document.body.classList.toggle('mode-restore', mode === 'restore');
  document.body.classList.toggle('mode-export', mode === 'export');
  document.body.classList.toggle('ws-import', workspace === 'import');
  [...$('modeSeg').children].forEach((b) => b.classList.toggle('on', b.dataset.m === workspace));
  $('modeHint').textContent = MODE_HINT[workspace];
  if (mode === 'export') setXTarget(window.Layout?.tab('xtarget') === 'restore' && S.project ? 'restore' : lastContent === 'restore' && S.project ? 'restore' : 'timeline');
  else if (mode === 'restore') setTab(window.Layout?.tab('prop') || 'info');
  else setTab('info', { persist: false }); // 편집 화면의 속성 탭은 하나뿐 — 복구 화면에서 고른 탭은 그대로 기억
  if (mode === 'restore') setTab(window.Layout?.tab('fx') || 'audio');
  if (mode === 'restore') schedulePv(); // 보정 미리보기 영상(D-094)
  if (mode === 'restore' && !S.project) status($('fxStatus'), '복구할 클립을 여세요: 편집 타임라인에서 클립을 고르고 "복구", 또는 빈 → "불러온 파일" → "파일 불러오기…".', 'err');
  window.Layout?.apply();
  window.dispatchEvent(new CustomEvent('modechange', { detail: mode }));
  requestAnimationFrame(() => { specCache = {}; drawAll(); drawTimeline(); showView(); drawHisto(); window.dispatchEvent(new Event('resize')); });
};
window.getMode = () => mode;
window.getWorkspace = () => workspace;
// 작업 흐름 단축키: Alt+1 가져오기 · Alt+2 편집 · Alt+3 복구 · Alt+4 내보내기(머리줄 버튼과 같은 동작)
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || !/^Digit[1-4]$/.test(e.code)) return;
  e.preventDefault();
  $('modeSeg').querySelector(`[data-m="${['import', 'edit', 'restore', 'export'][Number(e.code.slice(5)) - 1]}"]`)?.click();
});
$('modeSeg').onclick = (e) => {
  const m = e.target.dataset.m;
  if (!m) return;
  if (m === 'restore' && !S.project && window.seqSelectedShot?.()) return window.openShotForRestore(window.seqSelectedShot());
  window.setMode(m);
  if (m === 'import') { document.querySelector('#binTabs [data-b="bin"]')?.click(); $('browseDir')?.focus(); }
};

// ---------------------------------------------------------------- 내보내기 작업 화면: 대상 고르기 · 복구 렌더 요약
function setXTarget(x) {
  if (x === 'restore' && !S.project) x = 'timeline';
  [...$('xTargets').querySelectorAll('button')].forEach((b) => b.classList.toggle('on', b.dataset.x === x));
  document.querySelectorAll('#wsExport .xsec').forEach((s) => s.classList.toggle('on', s.dataset.x === x));
  window.Layout?.setTab('xtarget', x);
  if (x === 'restore') renderXRestore(); else window.binRenderExportSummary?.();
}
$('xTargets').onclick = (e) => { const b = e.target.closest('button[data-x]'); if (b) setXTarget(b.dataset.x); };
window.xTarget = () => document.querySelector('#xTargets button.on')?.dataset.x || 'timeline';
// 출력 경로 상태(있는지·쓸 수 있는 공간·같은 드라이브인지)는 서버가 확인한다
const pathStatus = { key: null, v: null, timer: null };
function checkPath(p, done) {
  if (pathStatus.key === p) return done(pathStatus.v);
  clearTimeout(pathStatus.timer);
  pathStatus.timer = setTimeout(() => api('/api/path-status', { path: p, file: true }).then((v) => { pathStatus.key = p; pathStatus.v = v; done(v); }).catch(() => done(null)), 250);
}
window.pathStatusText = (v, creates = false) => !v ? '확인 중' : v.error ? `<span class="warn">${esc(v.error)}</span>` : `${v.dir_exists ? '폴더 있음' : creates ? '폴더 없음 — 출력할 때 만듦' : '<span class="warn">폴더 없음 — 먼저 만드세요</span>'}${v.free_bytes != null ? ` · 남은 공간 ${(v.free_bytes / 1e9).toFixed(1)} GB` : ''}${v.exists ? ' · <span class="warn">같은 이름 파일 있음(덮어쓰기 필요)</span>' : ''}`;
function renderXRestore() {
  const src = source();
  $('xRestoreName').textContent = src ? src.path.split(/[\\/]/).pop() : '열린 복구 작업 없음';
  if (window.xTarget() !== 'restore') return;
  const img = $('xPrevImg');
  if (S.frame) { img.src = `/api/restore/image/processed?t=${S.frame.made_at}`; img.style.display = ''; $('xPrevEmpty').style.display = 'none'; }
  else { img.removeAttribute('src'); img.style.display = 'none'; $('xPrevEmpty').style.display = ''; $('xPrevEmpty').textContent = src ? '복구 모드에서 프레임을 보면 마지막 처리 화면이 여기 보입니다.' : '복구 작업을 먼저 여세요.'; }
  if (!src || !S.info) { setHtml($('xSumRestore'), '<div>—</div><div class="faint">복구 작업이 없습니다.</div>'); return; }
  const v = S.info.video?.[0], a = S.info.audio?.[0], out = $('outPath').value.trim(), ext = (out.match(/\.([^.\\/]+)$/)?.[1] || '').toLowerCase();
  const fx = S.project.clips[0].filters.filter((f) => f.enabled);
  const vfx = fx.filter((f) => f.id !== 'audio_restore');
  const color = v ? [v.color_space, v.color_primaries, v.color_transfer, v.color_range].map((x) => x || '미기재').join(' / ') : null;
  const field = v ? (S.frame ? (S.frame.interlaced ? `인터레이스(${esc(v.field_order || '필드 순서 미기재')})` : '프로그레시브') : esc(v.field_order || '미기재')) : null;
  const val = S.validation;
  const rows = [
    ['원본', `<span class="mono">${esc(src.path)}</span>`],
    ['원본 확인', val?.ok ? '<span class="badge ok">SHA-256 확인됨</span>' : val?.pending ? '<span class="badge off">확인 중 — 렌더는 끝난 뒤 시작</span>' : '<span class="badge bad">불일치 — 렌더 거부</span>'],
    v && ['영상', `${v.width}×${v.height} · ${v.fps_num}/${v.fps_den} (${v.fps}) ${v.vfr ? 'VFR' : 'CFR'} · ${esc(v.pix_fmt)} ${v.bit_depth}bit`],
    v && ['필드', field],
    v && ['색 정보', `${esc(color)}${/미기재/.test(color) ? ' <span class="warn">(자동으로 BT.709로 가정하지 않음)</span>' : ''}`],
    a && ['음성', `${a.channels}ch · ${a.sample_rate} Hz · ${esc(a.codec)}`],
    ['켠 효과', fx.length ? fx.map((f) => FX_NAMES[f.id] || f.id).join(' · ') : '없음(원본과 같은 신호)'],
    ['출력', out ? `<span class="mono">${esc(out)}</span>` : '<span class="warn">출력 경로를 입력하세요</span>'],
    ['형식', vfx.length ? (ext === 'mkv' ? '영상 FFV1 무손실 · MKV' : `<span class="warn">영상 효과가 있으면 .mkv(FFV1)만 — 지금 .${esc(ext || '?')}</span>`) : v ? `영상 스트림 복사 · .${esc(ext || '?')}` : `음성 WAV`],
    ['경로 상태', '<span id="xPathR">확인 중</span>'],
  ].filter(Boolean);
  setHtml($('xSumRestore'), rows.map(([k, x]) => `<div>${k}</div><div>${x}</div>`).join(''));
  if (out) checkPath(out, (st) => { const el = $('xPathR'); if (el) el.innerHTML = window.pathStatusText(st); });
}
$('outPath').addEventListener('input', () => { pathStatus.key = null; renderXRestore(); });
function setPlayerMode() {}
// bin.js가 부른다: 샷으로 복구 작업 열기(P2는 작업용 묶음 파일을 스트림 복사로 만든다)
// 원본·복구 화면 칸의 비율(화면 칸 크기 계산의 --ar도 같이 — index.html .viewer)
function setViewerAr(ar) {
  const [w, h] = String(ar).split('/').map(Number);
  for (const id of ['viewer', 'pviewer']) { $(id).style.aspectRatio = ar; $(id).style.setProperty('--ar', w > 0 && h > 0 ? String(w / h) : ''); }
}
// 여는 동안 원본 화면 가운데에 진행 상황(큰 P2 클립은 카드에서 묶고 확인하는 데 수십 초 — 예전엔 빈 아래 작은 글씨뿐이라 안 되는 것처럼 보였다)
function showOpening(text) {
  $('viewerEmpty').style.display = '';
  $('viewerEmpty').textContent = text;
  status($('anStatus'), text);
}
window.openShotForRestore = (name) => guarded($('anStatus'), async () => {
  const label = window.binShots?.().find((s) => s.name === name)?.label || name;
  // 누르는 즉시 복구 화면으로: 이전 파일 재생을 멈추고 화면을 비운 뒤 진행 상황을 보인다
  stopVideoOnly();
  stop();
  clearPreview();
  window.detachProxyVideo(srcVideo); srcVideo.dataset.src = '';
  setViewerAr('');
  $('srcImg').removeAttribute('src');
  window.setMode('restore');
  showOpening(`복구 준비 중 · ${label}`);
  let polling = true;
  (async () => {
    while (polling) {
      await new Promise((r) => setTimeout(r, 400));
      const s = await api('/api/restore/state?light=1').catch(() => null);
      if (polling && s?.opening) showOpening(`복구 준비 중 · ${s.opening.name} · ${s.opening.phase} ${Math.round(s.opening.progress * 100)}%`);
    }
  })();
  let v;
  try { v = await api('/api/restore/new-shot', { name }); }
  catch (e) { $('viewerEmpty').textContent = `열지 못했습니다: ${e.message}`; apply(await api('/api/restore/state').catch(() => ({}))); throw e; }
  finally { polling = false; }
  $('viewerEmpty').textContent = '복구할 클립을 여세요.';
  apply({ ...v, file: null });
  if (!v.reopened) $('outPath').value = `${$('outDir')?.value || ''}\\${v.project.project_name.replace(/\.[^.\\]+$/, '')}_restored${v.project.sources[0].metadata.has_video ? '.mov' : '.wav'}`.replace(/^\\/, '');
  status($('anStatus'), `${v.reopened ? '복구 목록에 있던 작업을 열었습니다' : '복구 작업으로 열었습니다'}: ${v.project.project_name}${v.working_copy ? ' · ' + v.working_copy.note : ''}`, 'ok');
  window.setMode('restore');
  await afterOpen();
});
// 빈에서 여러 개를 복구로 보낼 때(복구 모드의 Shift+Enter·끌어 놓기·파일…): 차례로 복구 목록에 넣고, 마지막에 첫 번째 것을 연다
window.restoreOpenShots = async (names) => {
  for (const n of names) await window.openShotForRestore(n);
  if (names.length > 1) await window.openShotForRestore(names[0]);
};

// ---------------------------------------------------------------- 미디어 정보
function metaHtml(info, src) {
  const rows = [];
  const add = (k, v) => v != null && v !== '' && rows.push(`<div>${k}</div><div>${v}</div>`);
  add('파일', `<span class="mono">${esc(info.path)}</span>`);
  add('컨테이너', esc(info.container));
  add('길이', info.duration != null ? `${info.duration.toFixed(3)} 초` : null);
  add('타임코드', esc(info.timecode));
  if (src) add('SHA-256', src.sha256 ? `<span class="mono">${src.sha256}</span>` : '<span class="badge off">확인 중</span> 뒤에서 읽는 중(진행률은 위 배지) — 렌더·저장은 끝난 뒤에 합니다');
  info.video?.forEach((v, i) => {
    rows.push(`<div class="sect" style="grid-column:1/-1">영상 ${i + 1}</div>`);
    add('코덱', esc(`${v.codec}${v.profile ? ' / ' + v.profile : ''}`));
    add('해상도', `${v.width}×${v.height}${v.sample_aspect_ratio && v.sample_aspect_ratio !== '1:1' ? ` (SAR ${v.sample_aspect_ratio})` : ''}`);
    add('프레임레이트', `${v.fps_num}/${v.fps_den} (${v.fps}) ${v.vfr ? '<span class="badge bad">VFR</span>' : 'CFR'}`);
    add('필드 순서', esc(v.field_order));
    add('픽셀 형식', esc(`${v.pix_fmt} · ${v.bit_depth}bit`));
    add('색공간', esc([v.color_space, v.color_primaries, v.color_transfer, v.color_range].map((x) => x || '미기재').join(' / ')));
  });
  info.audio?.forEach((a, i) => {
    rows.push(`<div class="sect" style="grid-column:1/-1">음성 ${i + 1}</div>`);
    add('코덱', esc(`${a.codec} · ${a.sample_fmt || ''}${a.bit_depth ? ' · ' + a.bit_depth + 'bit' : ''}`));
    add('샘플레이트', `${a.sample_rate} Hz`);
    add('채널', esc(`${a.channels}${a.channel_layout ? ' (' + a.channel_layout + ')' : ''}`));
  });
  const warns = (info.warnings || []).map((w) => `<div>${esc(w.message)}</div>`).join('');
  return `<div class="kv">${rows.join('')}</div>${warns ? `<div class="warnlist" style="margin-top:6px">${warns}</div>` : ''}`;
}

// ---------------------------------------------------------------- 상태 반영
function apply(v, { meta = true } = {}) {
  if (v.project && (keyOf(v.project.sources[0]) !== srcKey() || v.project.sources[0]?.path !== source()?.path)) frameTimes = null;
  if ('project' in v && !('hashing' in v)) v = { ...v, hashing: null };
  S = { ...S, ...v };
  watchHashing();
  const has = !!S.project;
  $('previewBtn').disabled = !has || !source()?.metadata.has_audio;
  $('playBtn').disabled = !has;
  $('renderBtn').disabled = !has || (S.job && !S.job.finished);
  $('projName').textContent = has ? S.project.project_name : '';
  setHtml($('dirty'), S.workspace?.items.length ? (S.workspace.dirty ? '<span class="badge off">작업 저장 안 됨</span>' : '<span class="badge ok">작업 저장됨</span>') : '');
  renderOpened();
  const val = S.validation;
  setHtml($('integrity'), !has ? '' : val?.ok ? '<span class="badge ok">원본 확인됨</span>' : val?.pending ? `<span class="badge off" title="원본 SHA-256을 뒤에서 읽는 중입니다. 렌더·저장은 끝난 뒤에 합니다.">원본 확인 중 ${Math.round((S.hashing?.progress || 0) * 100)}%</span>` : '<span class="badge bad">원본 불일치</span>');
  if (has && meta) setHtml($('meta'), (S.info ? metaHtml(S.info, source()) : '<div class="warnlist"><div>원본 미디어를 읽을 수 없습니다.</div></div>') + (val && !val.ok ? `<div class="warnlist">${val.issues.map((i) => `<div>${esc(i.message)}</div>`).join('')}</div>` : ''));
  $('tlName').textContent = has ? `타임라인: ${S.project.project_name}` : '타임라인';
  renderAudioPanel();
  renderExpoPanel();
  renderJob();
  renderLoudness();
  drawTimeline();
  renderXRestore();
  syncPvSource();
  schedulePv();
}
// 렌더 단계 이름(서버 job.stage)
const STAGE_LABEL = { reuse_check: '같은 설정의 기존 결과 확인', reused: '기존 결과 재사용', inspect: '원본 검사', audio: '음성 디코드·처리', encode: '영상 처리·인코드', verify: '출력 검증(프레임·PTS·음성)', wait_source_hash: '원본 SHA-256 확인 대기', finalize: '최종 경로로 이동', hash_after: '원본·출력 사후 해시' };

// 원본 확인(SHA-256)이 뒤에서 도는 동안 진행률·결과를 받아 온다(D-054)
let hashWatch = null;
function watchHashing() {
  if (hashWatch || !S.hashing || S.hashing.done) return;
  hashWatch = (async () => {
    try {
      while (S.hashing && !S.hashing.done) {
        await new Promise((r) => setTimeout(r, 700));
        const v = await api('/api/restore/state?light=1').catch(() => null);
        if (!v) continue;
        const finished = !v.hashing || v.hashing.done;
        hashWatch = finished ? null : hashWatch;
        apply(v, { meta: finished });
        if (finished) return;
      }
    } finally { hashWatch = null; }
  })();
}

// ---------------------------------------------------------------- 프로젝트
async function guarded(el, fn) {
  try { await fn(); } catch (e) { status(el, `${e.message}${e.code ? ` [${e.code}]` : ''}`, 'err'); }
}
async function afterOpen() {
  await loadFrameTimes();
  T.t = 0;
  T.zoom = 1; T.scroll = 0;
  T.in = 0;
  T.out = Math.min(duration(), 10);
  updateWork();
  if (hasVideo()) loadFrame(0);
  const sha = srcKey();
  // 재생을 누르기 전에 미리듣기를 준비해 둔다. 서버의 음성 처리가 영상 첫 화면 전송을 늦추지 않게 첫 화면이 뜬 뒤에 시작
  const overview = () => { if (srcKey() !== sha) return; api('/api/restore/overview', {}).then((v) => { if (srcKey() === sha) { apply(v, { meta: false }); loadThumbs(); } }).catch((e) => status($('projStatus'), `타임라인 개요를 만들지 못했습니다: ${e.message}`, 'err')); };
  let kicked = false;
  const pre = () => { if (kicked) return; kicked = true; (srcKey() === sha ? ensurePreview().catch(() => {}) : Promise.resolve()).finally(overview); };
  if (hasVideo() && srcVideo.readyState < 2) { srcVideo.addEventListener('loadeddata', pre, { once: true }); setTimeout(pre, 1500); } else pre();
}
async function loadFrameTimes() {
  frameTimes = null;
  if (!hasVideo() || !S.info.video[0].vfr) return;
  const { source_sha256, source_key, frame_times } = await api('/api/restore/timestamps', {});
  if ((source_key || source_sha256) === srcKey()) frameTimes = frame_times;
}
// 파일 불러오기: 여러 개를 한 번에 골라 작업 목록에 더한다(누적). 처음 더한 파일을 연다.
$('newBtn').onclick = () => guarded($('projStatus'), async () => {
  const { paths } = await api('/api/file-dialog', { kind: 'media', multiple: true });
  if (!paths?.length) return;
  status($('projStatus'), `${paths.length}개 불러오는 중… (원본마다 SHA-256 기록)`);
  const v = await api('/api/restore/add', { paths });
  await opened(v);
  const fails = v.failed.map((x) => `${x.path.split('\\').pop()}: ${x.message}`).join(' · ');
  status($('projStatus'), fails ? `일부를 불러오지 못했습니다 — ${fails}` : '불러왔습니다. 원본은 읽기만 하며 수정하지 않습니다.', fails ? 'err' : 'ok');
});
// 목록에서 고르면 그 파일로 전환(설정은 파일마다 따로 유지)
$('openedList').onclick = (e) => {
  const rm = e.target.closest('[data-rm]');
  if (rm) return removeItem(Number(rm.dataset.rm));
  const i = Number(e.target.closest('button')?.dataset.i);
  if (!Number.isInteger(i) || i === S.workspace?.active) return;
  guarded($('projStatus'), async () => {
    status($('projStatus'), '여는 중…');
    await opened(await api('/api/restore/select', { index: i }));
    status($('projStatus'), '');
  });
};
// 목록에서 빼기: 복구 설정(켜진 효과)이 있으면 한 번 묻는다. 원본·렌더 결과 파일은 지우지 않는다
function removeItem(i) {
  const it = S.workspace?.items[i];
  if (!it) return;
  if (it.effects.length && !confirm(`'${it.path.split(/[\\/]/).pop()}'에 복구 설정이 있습니다. 목록에서 뺄까요?\n(원본과 렌더 결과 파일은 지우지 않습니다. 이 파일의 복구 설정은 사라집니다.)`)) return;
  guarded($('projStatus'), async () => {
    const wasActive = i === S.workspace.active;
    const v = await api('/api/restore/remove', { index: i });
    if (wasActive) await opened(v); else apply(v);
    if (!v.workspace.items.length) window.setMode('restore');
    status($('projStatus'), '목록에서 뺐습니다. 원본과 렌더 결과 파일은 그대로입니다.', 'ok');
  });
}
async function opened(v) {
  T.sel = false; // 새로 연 클립은 고르지 않은 상태로
  stopVideoOnly();
  stop();
  clearPreview();
  window.detachProxyVideo(srcVideo); srcVideo.dataset.src = '';
  setViewerAr('');
  apply(v);
  const src = v.project?.sources[0];
  if (src) $('outPath').value = src.path.replace(/\.[^.\\]+$/, '') + '_restored' + (src.metadata.has_video ? '.mov' : '.wav');
  window.setMode('restore');
  if (v.info) await afterOpen();
}

// ---------------------------------------------------------------- 슬라이더 + 숫자 입력 (효과 컨트롤 한 줄)
function buildParams(box, prefix, defs, onChange) {
  box.innerHTML = defs.map((d) => `<div class="param"><label for="${prefix}r_${d.k}"><span>${d.name}</span><span class="hint">${d.hint || ''}</span></label>${d.desc ? `<div class="pdesc">${d.desc}</div>` : ''}
    <input type="range" id="${prefix}r_${d.k}" min="${d.min}" max="${d.max}" step="${d.step}"><input type="number" id="${prefix}n_${d.k}" min="${d.min}" max="${d.max}" step="${d.step}"></div>`).join('');
  for (const d of defs) {
    const r = $(prefix + 'r_' + d.k), n = $(prefix + 'n_' + d.k);
    r.oninput = () => { n.value = r.value; onChange(d.k, Number(r.value)); };
    n.onchange = () => { const v = Math.min(d.max, Math.max(d.min, Number(n.value) || 0)); n.value = r.value = v; onChange(d.k, v); };
  }
}
function fillParams(prefix, defs, p) {
  for (const d of defs) {
    const v = p?.[d.k] ?? d.def ?? 0;
    if (document.activeElement !== $(prefix + 'n_' + d.k)) $(prefix + 'n_' + d.k).value = v;
    if (document.activeElement !== $(prefix + 'r_' + d.k)) $(prefix + 'r_' + d.k).value = v;
  }
}

// ---------------------------------------------------------------- 음성
const PARAMS = [
  { k: 'strength', name: '잡음 감쇠 강도', min: 0, max: 100, step: 1, hint: '최대 감쇠 = 0.3 × 값 dB', desc: '배경 잡음(에어컨·차량·웅웅거림)을 얼마나 줄일지. 높을수록 조용해지지만 너무 높으면 말소리 끝이 뭉개지거나 물속 같은 소리가 납니다.' },
  { k: 'wet', name: '원음 혼합 (wet %)', min: 0, max: 100, step: 1, hint: '0 = 원음 그대로', desc: '처리한 소리와 원래 소리를 섞는 비율. 100은 처리한 소리만, 낮출수록 원음이 섞여 자연스러워집니다.' },
  { k: 'highpass_hz', name: '하이패스 (Hz)', min: 0, max: 400, step: 5, hint: '0 = 끔', desc: '이 주파수보다 낮은 소리를 잘라 냅니다. 바람·차량 진동·핸들링 잡음 같은 저음 잡음에 효과적입니다. 목소리는 보통 80Hz 위입니다.' },
  { k: 'dereverb', name: '울림 줄이기 (%)', min: 0, max: 100, step: 5, def: 0, desc: '카메라 마이크로 멀리서 받아 방 안에서 울리는 소리(말 끝에 남는 꼬리)를 줄입니다. 녹음에서 잰 울림 길이(RT60)로 지금 들리는 울림을 예측해 그만큼만 낮춥니다. 100이면 최대 15dB. 높이면 목소리가 건조해집니다.' },
  { k: 'thump', name: '마이크 쿵 소리 줄이기 (%)', min: 0, max: 100, step: 5, def: 0, desc: '핀(무선) 마이크를 손으로 치거나 옷·몸에 부딪힐 때 나는 낮고 큰 \'쿵\'을 줄입니다. 250Hz 아래만, 갑자기 솟아 0.2초 안에 끝나는 소리만 낮춥니다. 높은 \'탁\'은 튀는 소리 낮추기가, 말 사이 옷 스침은 말 사이 게이트가 맡습니다.' },
  { k: 'declick', name: '튀는 소리 낮추기 (%)', min: 0, max: 100, step: 5, def: 0, desc: '6ms보다 짧게 \'탁\'·\'틱\' 튀는 소리를 주변 높이 쪽으로 낮춥니다(메우지 않음). 1.5kHz 위만 다루고 더 긴 자음은 건드리지 않습니다. 높을수록 작은 튐까지 잡습니다.' },
  { k: 'gate', name: '말 사이 게이트 (%)', min: 0, max: 100, step: 5, def: 0, desc: '말이 없는 틈에 들리는 짧은 소리(부딪힘·발소리·문소리)를 줄입니다. 목소리의 주기성으로 말 구간을 찾고 앞뒤 여유를 두어 자음·끝소리는 지킵니다. 100이면 틈을 25dB 줄입니다. 말하는 도중의 소리는 남습니다.' },
  { k: 'tonal_suppress', name: '톤성 잡음 억제 (%)', min: 0, max: 100, step: 5, def: 0, desc: '잡음 샘플에서 찾은 일정한 높은 소리(장비·조명·에어컨의 \'삐–\', \'웅–\')만 그 주파수에서 더 깎습니다. 주변 잡음 높이까지만 내리며 소리를 더하지 않습니다. 잡음 샘플이 있어야 동작합니다.' },
  { k: 'speech_protect', name: '음성 대역 보호 (%)', min: 0, max: 100, step: 5, def: 50, desc: '말소리가 있는 순간에는 잡음 감쇠를 덜 하게 해서 목소리 손상을 막습니다. 높을수록 목소리는 안전하지만 말하는 중 잡음은 더 남습니다.' },
  { k: 'attack_ms', name: 'Attack (ms)', min: 1, max: 500, step: 1, desc: '잡음 감쇠가 풀리는(소리가 돌아오는) 빠르기. 짧으면 말 첫소리가 덜 눌리지만, 너무 짧으면 잡음이 순간순간 새어 나올 수 있습니다.' },
  { k: 'release_ms', name: 'Release (ms)', min: 1, max: 2000, step: 10, desc: '잡음 감쇠가 걸리는 빠르기. 길면 부드럽게 이어지지만 말이 끝난 뒤 잡음이 잠깐 남고, 짧으면 말 끝이 툭 끊겨 들릴 수 있습니다.' },
];
// 학습형 분리(D-073): separation = { engine, strength, mode } — 채널별 값
const SEP_PARAMS = [{ k: 'strength', name: '분리 강도', min: 0, max: 100, step: 1, def: 0, hint: '감쇠 한계 = 0.5 × 값 dB (100 → 50dB)', desc: '엔진이 잡음이라고 본 성분을 얼마나 줄일지. 0이면 처리하지 않습니다. 낮추면 엔진 결과와 원음이 섞여 자연스러워지고 작은 말·자음 손상이 줄어듭니다.' }];
// 음량 단계(D-073)
const DYN_PARAMS = [
  { k: 'level', name: '말소리 레벨링 (%)', min: 0, max: 100, step: 5, def: 0, hint: '목표와의 차이 × 값, ±12dB 안', desc: '말소리 크기를 목표 레벨 쪽으로 천천히(0.4초) 맞춥니다. 말이 없는 곳은 앞 말소리 이득을 그대로 둬 쉼의 잡음을 따로 키우지 않습니다. 작은 목소리를 키우면 남은 잡음도 함께 커집니다.' },
  { k: 'level_target_db', name: '레벨링 목표 (dBFS)', min: -40, max: -10, step: 1, def: -26, desc: '말하는 동안의 평균 크기(RMS) 목표.' },
  { k: 'compress', name: '완만한 압축 (%)', min: 0, max: 100, step: 5, def: 0, hint: '최대 3:1', desc: '말소리 중앙 레벨 + 6dB를 넘는 큰 소리만 부드럽게 줄여 크기 차이를 좁힙니다. 줄이기만 합니다.' },
];
const sepOf = (p) => ({ engine: 'none', strength: 0, mode: 'mask', ...(p.separation || {}) });
let audioBuilt = false;
function renderAudioPanel() {
  const f = audioFilter();
  for (const id of ['aEnabled', 'aAlgo', 'setNp', 'addBp', 'addEq', 'resetAudio', 'addSk', 'clearSk', 'sepEngine', 'sepMode', 'limitOn', 'limitDb', 'ambKeep', 'voicePreset']) $(id).disabled = !f;
  if (!f) { for (const id of ['npBox', 'bpBox', 'eqBox', 'skBox', 'matchBox']) setHtml($(id), '<div class="hint">—</div>'); $('setMatch').disabled = $('clearMatch').disabled = true; return; }
  const p = effP();
  $('aEnabled').checked = f.enabled;
  $('aAlgo').value = p.algorithm || 'nrs-spectral-attenuation-1'; // 값이 없으면 예전 프로젝트(v1)
  if (!audioBuilt) {
    audioBuilt = true;
    buildParams($('aParams'), 'a', PARAMS, (k, v) => queueParams({ [k]: v }));
    $('aParams').insertAdjacentHTML('beforeend', `<div class="param"><label for="notch"><span>험 노치</span><span class="hint">고조파는 남성 목소리와 겹칠 수 있음</span></label><div class="pdesc">전기 장치에서 나는 "웅—" 소리(60Hz 또는 50Hz)만 좁게 잘라 냅니다. 고조파는 그 배수(120·180Hz…)까지 자릅니다.</div>
      <div class="row"><select id="notch"><option value="0">끔</option><option value="60">60 Hz</option><option value="50">50 Hz</option></select>
      고조파 <input type="number" id="notchH" min="0" max="8" step="1" style="width:50px"></div></div>`);
    $('notch').onchange = () => queueParams({ notch_hz: Number($('notch').value) });
    $('notchH').onchange = () => queueParams({ notch_harmonics: Math.min(8, Math.max(0, Math.round(Number($('notchH').value) || 0))) });
    buildParams($('sepParams'), 's', SEP_PARAMS, (k, v) => queueParams({ separation: { ...sepOf(effP()), engine: $('sepEngine').value, [k]: v } }));
    buildParams($('dynParams'), 'd', DYN_PARAMS, (k, v) => queueParams({ [k]: v }));
  }
  fillParams('a', PARAMS, p);
  const sp = sepOf(p);
  $('sepEngine').value = sp.engine;
  $('sepMode').value = sp.mode;
  fillParams('s', SEP_PARAMS, sp);
  for (const id of ['sepMode', 'sr_strength', 'sn_strength']) $(id).disabled = sp.engine === 'none';
  // 주변 소리 남김(원음 혼합의 dB 보기, 2026-11-13): 빼낸 성분을 (1 − wet) 배로 다시 섞는다 → 20·log10(1 − wet)
  const wet = p.wet ?? 100, amb = $('ambKeep');
  amb.value = [...amb.options].some((o) => o.value === String(wet)) ? String(wet) : 'custom';
  $('ambHint').textContent = wet >= 100 ? '다 뺌' : wet <= 0 ? '원음 그대로' : `빼낸 소리 ${(20 * Math.log10(1 - wet / 100)).toFixed(1)} dB (원음 혼합 ${wet}%)`;
  $('voicePreset').disabled = !(S.capabilities?.separation?.available);
  const cap = S.capabilities?.separation;
  setHtml($('sepStatus'), cap ? (cap.available ? `<span class="faint">엔진: ${esc(cap.message)}</span>` : `<span style="color:#f1867b">${esc(cap.message)}</span>`) : '');
  fillParams('d', DYN_PARAMS, p);
  $('limitOn').checked = p.limit_db != null;
  $('limitDb').value = p.limit_db ?? -1;
  $('limitDb').disabled = p.limit_db == null;
  renderChannels();
  const n = nChannels(), on = selectedChannels().includes(waveCh), own = !!f.params.channel_params?.[waveCh];
  $('aEditCh').innerHTML = n > 1 ? `<b>CH${waveCh + 1} 설정</b> · ${on ? '복구 켜짐' : '<span style="color:#f1867b">이 채널은 복구 꺼짐(원본 그대로)</span>'} · ${own ? '이 채널만의 값' : '공통 값 사용 중(고치면 이 채널만 바뀜)'} — 위 CH 탭으로 채널을 바꿉니다.` : '';
  $('notch').value = String(p.notch_hz || 0);
  $('notchH').value = p.notch_harmonics || 0;
  renderMatch(p);
  const np = p.noise_profile;
  setHtml($('npBox'), np ? `<div><span class="mono">${tcOf(np.start_sec)} ~ ${tcOf(np.end_sec)}</span> (${(np.end_sec - np.start_sec).toFixed(2)}초)<button class="x" data-np>✕</button></div>` : `<div class="hint">없음 → 자동 추정(${p.algorithm === 'nrs-spectral-attenuation-2' ? 'MCRA: 1.5초 창 최소값으로 말소리 판단, 쉼에서 잡음 갱신' : '1.5초 창 최소값 추적'})</div>`);
  const bp = p.bypass_ranges || [];
  setHtml($('bpBox'), bp.length ? bp.map((r, i) => `<div><span class="mono">${tcOf(r.start_sec)} ~ ${tcOf(r.end_sec)}</span><button class="x" data-bp="${i}">✕</button></div>`).join('') : '<div class="hint">없음</div>');
  // 구간별 강도: 키프레임이 있으면 강도 슬라이더 값은 쓰지 않는다(엔진 규칙)
  const sk = sortedSk(p);
  setHtml($('skBox'), sk.length ? sk.map((k) => `<div><span class="mono">${tcOf(k.time_sec)}</span> 강도 <input type="number" data-sk="${k.time_sec}" value="${k.strength}" min="0" max="100" step="1" style="width:54px"><button class="x" data-skx="${k.time_sec}">✕</button></div>`).join('') : '<div class="hint">없음 → 위 강도 슬라이더 값 하나를 클립 전체에</div>');
  $('clearSk').disabled = !sk.length;
  for (const id of ['ar_strength', 'an_strength']) { $(id).disabled = sk.length > 0; $(id).title = sk.length ? '구간별 강도 키프레임이 있어 이 값은 쓰지 않습니다.' : ''; }
  const eq = p.eq || [];
  setHtml($('eqBox'), eq.length ? eq.map((b, i) => `<div>
    <input type="number" data-eq="${i}" data-f="freq_hz" value="${b.freq_hz}" min="20" max="20000" step="10" title="주파수 Hz">Hz
    <input type="number" data-eq="${i}" data-f="gain_db" value="${b.gain_db}" min="-24" max="12" step="0.5" style="width:54px" title="이득 dB">dB
    Q<input type="number" data-eq="${i}" data-f="q" value="${b.q}" min="0.1" max="20" step="0.1" style="width:50px">
    <button class="x" data-eqx="${i}">✕</button></div>`).join('') : '<div class="hint">없음</div>');
  drawOverlays();
}
$('npBox').onclick = (e) => { if (e.target.dataset.np !== undefined) setParams({ noise_profile: null }); };
$('bpBox').onclick = (e) => { const i = e.target.dataset.bp; if (i !== undefined) setParams({ bypass_ranges: effP().bypass_ranges.filter((_, j) => j !== Number(i)) }); };
$('eqBox').onclick = (e) => { const i = e.target.dataset.eqx; if (i !== undefined) setParams({ eq: effP().eq.filter((_, j) => j !== Number(i)) }); };
$('eqBox').onchange = (e) => {
  const i = e.target.dataset.eq;
  if (i === undefined) return;
  const eq = structuredClone(effP().eq);
  eq[Number(i)][e.target.dataset.f] = Number(e.target.value);
  setParams({ eq });
};
// ---- 구간별 강도 키프레임 (strength_keyframes, 원본 시각 초)
const sortedSk = (p) => [...(p?.strength_keyframes || [])].sort((a, b) => a.time_sec - b.time_sec);
// 그 시각의 강도(엔진 strengthCurve와 같은 규칙: 직선 보간, 처음 앞·마지막 뒤는 그 값). 키프레임이 없으면 강도 슬라이더 값
function strengthAtSec(p, t) {
  const ks = sortedSk(p);
  if (!ks.length) return p?.strength || 0;
  if (t <= ks[0].time_sec) return ks[0].strength;
  if (t >= ks.at(-1).time_sec) return ks.at(-1).strength;
  const j = ks.findIndex((k, i) => ks[i + 1].time_sec >= t);
  const a = ks[j], b = ks[j + 1];
  return a.strength + ((b.strength - a.strength) * (t - a.time_sec)) / (b.time_sec - a.time_sec);
}
const playSec = () => (S.preview ? S.preview.start + (buffers ? position() : 0) : null);
$('addSk').onclick = () => {
  const t = playSec();
  if (t == null) return status($('fxStatus'), '레코더에서 미리듣기를 만든 뒤, 키프레임을 둘 위치로 재생 헤드를 옮기세요.', 'err');
  const p = effP(), at = round3(t);
  const ks = sortedSk(p).filter((k) => k.time_sec !== at);
  setParams({ strength_keyframes: [...ks, { time_sec: at, strength: Math.round(strengthAtSec(p, at)) }] });
  status($('fxStatus'), `${tcOf(at)}에 강도 키프레임을 두었습니다. 목록에서 값을 바꾸세요.`, 'ok');
};
$('clearSk').onclick = () => setParams({ strength_keyframes: [] });
$('skBox').onclick = (e) => { const t = e.target.dataset.skx; if (t !== undefined) setParams({ strength_keyframes: sortedSk(effP()).filter((k) => k.time_sec !== Number(t)) }); };
$('skBox').onchange = (e) => {
  const t = e.target.dataset.sk;
  if (t === undefined) return;
  const v = Math.min(100, Math.max(0, Math.round(Number(e.target.value) || 0)));
  setParams({ strength_keyframes: sortedSk(effP()).map((k) => (k.time_sec === Number(t) ? { ...k, strength: v } : k)) });
};
// 톤 맞추기(D-068): 기준 파일·채널·구간·강도·음량 맞춤
$('setMatch').onclick = () => guarded($('fxStatus'), async () => {
  const { paths } = await api('/api/file-dialog', { kind: 'media', multiple: false });
  if (!paths?.length) return;
  const cur = effP().match || {};
  setParams({ match: { ref_path: paths[0], ref_channel: cur.ref_channel ?? 0, amount: cur.amount ?? 100, level: cur.level ?? true } });
});
$('clearMatch').onclick = () => setParams({ match: null });
$('matchBox').onchange = (e) => {
  const m = { ...(effP().match || {}) }, k = e.target.dataset.m;
  if (!k) return;
  if (k === 'level') m.level = e.target.checked;
  else if (k === 'ref_channel') m.ref_channel = Math.max(0, (Number(e.target.value) || 1) - 1);
  else if (k === 'amount') m.amount = Math.min(100, Math.max(0, Number(e.target.value) || 0));
  else { const v = e.target.value.trim(); if (v === '') delete m[k]; else m[k] = Math.max(0, Number(v) || 0); }
  setParams({ match: m });
};
function renderMatch(p) {
  const m = p.match;
  $('setMatch').disabled = $('clearMatch').disabled = !audioFilter();
  setHtml($('matchBox'), !m ? '<div class="hint">없음 — 기준이 될 음성 파일(예: 리포트 본 녹음)을 고르세요.</div>'
    : `<div class="hint mono" title="${esc(m.ref_path)}">${esc(m.ref_path.split(/[\\/]/).pop())}</div>
       <div class="row">기준 CH <input type="number" min="1" max="64" style="width:46px" data-m="ref_channel" value="${(m.ref_channel ?? 0) + 1}">
       구간 <input type="number" min="0" step="0.1" style="width:56px" data-m="ref_start_sec" value="${m.ref_start_sec ?? ''}" placeholder="처음">~<input type="number" min="0" step="0.1" style="width:56px" data-m="ref_end_sec" value="${m.ref_end_sec ?? ''}" placeholder="끝">초</div>
       <div class="row">강도 <input type="number" min="0" max="100" style="width:52px" data-m="amount" value="${m.amount ?? 100}">% <label><input type="checkbox" data-m="level" ${m.level !== false ? 'checked' : ''}> 음량도 맞춤</label></div>`);
}
$('addEq').onclick = () => setParams({ eq: [...(effP().eq || []), { freq_hz: 3000, gain_db: 0, q: 1 }] });
$('resetAudio').onclick = () => setParams({ algorithm: 'nrs-spectral-attenuation-2', strength: 0, strength_keyframes: [], wet: 100, highpass_hz: 0, notch_hz: 0, notch_harmonics: 0, eq: [], noise_profile: null, bypass_ranges: [], attack_ms: 50, release_ms: 300, speech_protect: 50, tonal_suppress: 0, gate: 0, declick: 0, dereverb: 0, thump: 0, match: null, separation: null, level: 0, level_target_db: -26, compress: 0, limit_db: null });
$('sepEngine').onchange = () => setParams({ separation: $('sepEngine').value === 'none' ? null : { ...sepOf(effP()), engine: $('sepEngine').value } });
$('sepMode').onchange = () => setParams({ separation: { ...sepOf(effP()), mode: $('sepMode').value } });
$('ambKeep').onchange = () => { if ($('ambKeep').value !== 'custom') setParams({ wet: Number($('ambKeep').value) }); };
// 음성만 강조(2026-11-13 사용자 청취): 분리 80(마스크) + 겹친 억제 끔 + 주변 소리 −18dB. 다른 값(하이패스·톤 억제·톤 맞추기…)은 그대로
$('voicePreset').onclick = () => setParams({ separation: { ...sepOf(effP()), engine: 'dfn3', strength: 80, mode: 'mask' }, strength: 0, strength_keyframes: [], gate: 0, wet: 87 });
$('limitOn').onchange = () => setParams({ limit_db: $('limitOn').checked ? Math.min(0, Math.max(-20, Number($('limitDb').value) || -1)) : null });
$('limitDb').onchange = () => { if ($('limitOn').checked) setParams({ limit_db: Math.min(0, Math.max(-20, Number($('limitDb').value) || -1)) }); };
$('aEnabled').onchange = () => sendFilter({ enabled: $('aEnabled').checked });
$('aAlgo').onchange = () => setParams({ algorithm: $('aAlgo').value });
$('setNp').onclick = () => {
  if (!sel || sel.b - sel.a < 0.25) return status($('fxStatus'), '오디오 비교 파형에서 0.25초 이상 잡음만 있는 구간을 드래그해 선택하세요.', 'err');
  setParams({ noise_profile: { start_sec: round3(sel.a), end_sec: round3(sel.b) } });
};
$('addBp').onclick = () => {
  if (!sel || sel.b - sel.a < 0.02) return status($('fxStatus'), '오디오 비교 파형에서 원음 그대로 둘 구간을 드래그해 선택하세요.', 'err');
  setParams({ bypass_ranges: [...(effP().bypass_ranges || []), { start_sec: round3(sel.a), end_sec: round3(sel.b) }] });
};
const round3 = (x) => Math.round(x * 1000) / 1000;
let pending = {}, timer = null;
function queueParams(p) { Object.assign(pending, p); clearTimeout(timer); timer = setTimeout(flushParams, 250); }
function flushParams() { clearTimeout(timer); const p = pending; pending = {}; return Object.keys(p).length ? sendFilter({ params: routeParams(p) }) : Promise.resolve(); }
function setParams(p) { sendFilter({ params: routeParams(p) }); }
// 음성 채널별 설정: 채널이 둘 이상이면 강도·잡음 샘플 등은 지금 고른 채널(waveCh)에만 쓴다(channel_params[채널]).
// 알고리즘·처리할 채널은 공통. 채널마다 다른 목소리가 들어 있는 P2 4채널을 채널별로 복구하기 위해(사용자 요청)
const CH_KEYS = ['strength', 'strength_keyframes', 'wet', 'highpass_hz', 'notch_hz', 'notch_harmonics', 'eq', 'noise_profile', 'bypass_ranges', 'attack_ms', 'release_ms', 'speech_protect', 'tonal_suppress', 'gate', 'declick', 'dereverb', 'thump', 'match', 'separation', 'level', 'level_target_db', 'compress', 'limit_db'];
const chParams = (ch) => { const b = audioFilter()?.params || {}; return { ...b, ...(b.channel_params?.[ch] || {}) }; };
const effP = () => (nChannels() > 1 ? chParams(waveCh) : audioFilter()?.params || {});
function routeParams(p) {
  if (nChannels() <= 1) return p;
  const out = {}, mine = {};
  for (const [k, v] of Object.entries(p)) (CH_KEYS.includes(k) ? mine : out)[k] = v;
  if (Object.keys(mine).length) {
    const cps = [...(audioFilter().params.channel_params || [])];
    while (cps.length < nChannels()) cps.push(null);
    cps[waveCh] = { ...(cps[waveCh] || {}), ...mine };
    out.channel_params = cps;
  }
  return out;
}
async function sendFilter(body) {
  try {
    const v = await api('/api/restore/filter', { id: 'audio_restore', ...body });
    apply(v, { meta: false });
    status($('fxStatus'), audioFilter().enabled ? '설정을 바꿨습니다(저장 전).' : '음성 복구 꺼짐 — 결과 = 원음');
    if (S.preview) schedulePreview();
  } catch (e) {
    status($('fxStatus'), e.message, 'err');
    apply(await api('/api/restore/state?light=1'), { meta: false });
  }
}

// ---------------------------------------------------------------- 오디오 비교 · A/B (Web Audio로 3개를 동시에 재생, 이득만 전환)
const KINDS = ['orig', 'processed', 'removed'];
let ctx = null, buffers = null, nodes = null, playing = false, startedAt = 0, offset = 0, abKind = 'processed', sel = null, raf = 0, specCache = {};
let pvTimer = null;
function schedulePreview() { clearTimeout(pvTimer); pvTimer = setTimeout(() => makePreview(true), 500); }
function clearPreview() { stop(); buffers = null; S.preview = null; specCache = {}; offset = 0; sel = null; drawAll(); $('playBtn').disabled = !S.project; $('pvWarn').innerHTML = ''; status($('pvStatus'), ''); renderLoudness(); }
async function makePreview(keepPos = false) {
  const wasPlaying = playing, pos = position();
  // 이어 듣기 위치는 화면 시각으로 기억한다 — 새 미리듣기의 시작(음성이 있는 첫 시각)이 예전과 다를 수 있다(D-081)
  const posT = S.preview ? S.preview.start + pos : null;
  stop();
  status($('pvStatus'), '미리듣기 처리 중…');
  $('previewBtn').disabled = true;
  try {
    const v = await api('/api/restore/preview', { start: T.in, duration: Math.max(0.5, T.out - T.in) });
    S.preview = v.preview;
    const pv = v.preview;
    if (!ctx || ctx.sampleRate !== pv.sample_rate) { ctx?.close(); ctx = new AudioContext({ sampleRate: pv.sample_rate }); }
    // 받는 양을 줄인다: 원음·복구음만(효과가 꺼져 있으면 복구음 = 원음이라 원음만). 제거 성분 = 원음 − 복구음(서버와 같은 계산)
    const get = async (k) => ctx.decodeAudioData(await (await fetch(`/api/restore/audio/${k}?t=${pv.made_at}`)).arrayBuffer());
    const [orig, processed] = await Promise.all([get('orig'), pv.active ? get('processed') : null]);
    const proc = processed || orig;
    const removed = ctx.createBuffer(orig.numberOfChannels, orig.length, orig.sampleRate);
    if (processed) for (let c = 0; c < orig.numberOfChannels; c++) { const a = orig.getChannelData(c), b = proc.getChannelData(c), r = removed.getChannelData(c); for (let i = 0; i < r.length; i++) r[i] = a[i] - b[i]; }
    buffers = { orig, processed: proc, removed };
    specCache = {};
    if (!keepPos) { offset = Math.max(0, Math.min(T.t - pv.start, pv.end - pv.start)); sel = null; } else offset = Math.max(0, Math.min((posT ?? pv.start) - pv.start, pv.end - pv.start));
    $('playBtn').disabled = false;
    $('pvWarn').innerHTML = pv.warnings.map((w) => `<div>${esc(w.message)}</div>`).join('');
    const st = pv.stats;
    status($('pvStatus'), `${tcOf(pv.start)} ~ ${tcOf(pv.end)} · ${pv.channels}ch ${pv.sample_rate}Hz · ${pv.samples.toLocaleString()} 샘플 · ${pv.pipeline.join(' → ')}${st?.max_gain != null ? ` · 최대 이득 ${st.max_gain.toFixed(3)} (≤1)` : ''}${pv.context?.full_clip ? ' · 클립 전체 문맥으로 처리(렌더와 같음)' : ''}`, 'ok');
    drawAll();
    renderLoudness();
    renderListenMatch();
    drawTimeline();
    if (wasPlaying) play();
  } catch (e) {
    if (!['SUPERSEDED', 'CANCELLED', 'STALE'].includes(e.code)) status($('pvStatus'), e.message, 'err'); // 더 새 요청에 밀렸거나 파일이 바뀌어 취소된 것은 오류가 아님
  } finally {
    $('previewBtn').disabled = !S.project;
  }
}
$('previewBtn').onclick = () => makePreview(false);
// 반복 재생(기본 켬): 작업 구간 끝에서 멈추지 않고 처음으로 이어진다. 영상은 syncVideo가 구간 처음으로 되감는다
let loopOn = (() => { try { return localStorage.getItem('nrs.loop') !== '0'; } catch { return true; } })();
function position() {
  if (!playing) return offset;
  const t = ctx.currentTime - startedAt, d = buffers.orig.duration;
  return loopOn ? ((t % d) + d) % d : Math.min(t, d);
}
function setLoop(on) {
  const pos = position();
  loopOn = on;
  try { localStorage.setItem('nrs.loop', on ? '1' : '0'); } catch {}
  $('loopBtn').classList.toggle('on', on);
  if (nodes) { for (const n of nodes) n.s.loop = on; startedAt = ctx.currentTime - pos; } // 지금 위치를 기준으로 다시 잡는다
}
// 오디오 장치(AudioContext)가 깨어나기 전에는 시계(currentTime)가 멈춰 있다. 그 상태로 시작 시각을 잡으면
// 영상이 앞서 나가 맞춤 로직이 영상을 되감는다(멈췄다 뒤로 튀는 현상) — 완전히 깨어난 뒤에 시작한다.
let playGen = 0;
// 미터 입력: 지금 듣는 A/B 이득 뒤 신호를 모은다(스피커로 나가는 것과 같은 값). AudioContext마다 하나
const meterBus = () => (ctx._meterBus ??= ctx.createGain());
async function play() {
  if (!buffers || playing) return;
  if (ctx.state !== 'running') {
    const gen = playGen;
    await ctx.resume();
    if (gen !== playGen || playing || !buffers) return; // 기다리는 동안 정지·전환됨
  }
  if (offset >= buffers.orig.duration - 0.01) offset = 0;
  const t0 = ctx.currentTime + 0.03;
  nodes = KINDS.map((k) => {
    // 고른 채널 하나만 양쪽 스피커로(여러 채널이 섞여 들리지 않게)
    const s = ctx.createBufferSource(), g = ctx.createGain(), split = ctx.createChannelSplitter(buffers[k].numberOfChannels), mono = ctx.createGain();
    s.buffer = buffers[k];
    s.loop = loopOn;
    g.gain.value = k === abKind ? abGain(k) : 0;
    s.connect(split);
    split.connect(mono, Math.min(waveCh, buffers[k].numberOfChannels - 1));
    mono.connect(g).connect(ctx.destination);
    g.connect(meterBus());
    s.start(t0, offset);
    return { k, s, g };
  });
  window.AudioMeter?.attach('restore', ctx, [meterBus()], [`CH${waveCh + 1}`], () => playing);
  nodes[0].s.onended = () => { if (playing && !loopOn && position() >= buffers.orig.duration - 0.02) { stop(); offset = 0; drawHead(); } };
  startedAt = t0 - offset;
  playing = true;
  $('playBtn').textContent = '❚❚ 정지';
  tick();
  startVideo();
}
function stop() {
  playGen++;
  const was = playing;
  if (playing) { offset = position(); nodes.forEach((n) => { try { n.s.stop(); } catch {} }); }
  playing = false; nodes = null;
  cancelAnimationFrame(raf);
  $('playBtn').textContent = '▶ 재생';
  if (was) stopVideo();
}
function seek(rel) { const was = playing; stop(); offset = Math.max(0, Math.min(rel, buffers?.orig.duration || 0)); drawHead(); if (was) play(); }
function setAb(k) {
  abKind = k;
  [...$('ab').children].forEach((b) => b.classList.toggle('on', b.dataset.k === k));
  $('pPlayer').classList.toggle('listening', k === 'orig');
  $('pRecorder').classList.toggle('listening', k !== 'orig');
  if (nodes) for (const n of nodes) n.g.gain.setValueAtTime(n.k === k ? abGain(n.k) : 0, ctx.currentTime);
  document.querySelectorAll('.wave[data-k]').forEach((w) => w.classList.toggle('dimmed', KINDS.includes(w.dataset.k) && w.dataset.k !== k));
  drawSpec();
}
$('ab').onclick = (e) => { const k = e.target.dataset.k; if (k) setAb(k); };
// 비교 청취용 음량 맞춤(D-073): 복구음을 원본과 같은 라우드니스로 — 재생 이득만, 렌더·프로젝트 설정 아님(명세 §4 같은 레벨 비교)
function abGain(k) {
  const d = S.preview?.listen_match_db;
  return k === 'processed' && $('listenMatch').checked && Number.isFinite(d) ? 10 ** (Math.max(-30, Math.min(30, d)) / 20) : 1;
}
function renderListenMatch() { const d = S.preview?.listen_match_db; $('listenMatchDb').textContent = Number.isFinite(d) && $('listenMatch').checked ? ` (복구음 ${d >= 0 ? '+' : ''}${d}dB)` : ''; }
$('listenMatch').onchange = () => { renderListenMatch(); if (nodes) for (const n of nodes) n.g.gain.setValueAtTime(n.k === abKind ? abGain(n.k) : 0, ctx.currentTime); };
renderOpened();
// 모니터를 누르면 그쪽 소리로 전환: 원본 플레이어 = A 원본, 복구 레코더 = B 복구(재생 중이면 같은 위치에서 바로 바뀜)
$('pPlayer').addEventListener('pointerdown', () => setAb('orig'));
$('pRecorder').addEventListener('pointerdown', (e) => { if (!e.target.closest('#ab') && abKind === 'orig') setAb('processed'); });
// 미리듣기가 아직 없으면 지금 작업 구간으로 만든 뒤 바로 재생한다(만드는 동안 다시 눌러도 한 번만).
// 재생은 누르는 즉시 시작한다.
// - 미리듣기(원본/복구/제거 성분)가 준비돼 있으면 그 오디오가 시계, 원본 영상이 따라간다(A/B 전환 가능).
// - 아직이면 원본 영상을 원래 소리로 바로 틀고, 미리듣기가 준비되는 순간 같은 위치에서 A/B 오디오로 넘긴다.
let pvBuilding = null, vplay = false;
const inPreview = (t) => S.preview && buffers && t >= S.preview.start && t < S.preview.end - 0.05;
// 재생 위치 t가 지금 미리듣기 밖이면 다시 만든다 — 예전엔 처음 만든 구간(기본 0~10초)만 있어서, 다른 위치에서 재생하면
// 계속 원본 영상 소리만 나와 원본/복구를 눌러도 같게 들렸다. t가 작업 구간 밖이면 작업 구간을 t부터 10초로 옮긴다(타임라인에 보임)
function ensurePreview(t = T.t) {
  if (inPreview(t) || !S.project || !source()?.metadata.has_audio) return Promise.resolve();
  if (pvBuilding) return pvBuilding;
  if (!(t >= T.in && t < T.out)) { T.in = t; T.out = Math.min(duration(), t + 10); updateWork(); }
  return (pvBuilding = makePreview(!buffers).finally(() => { pvBuilding = null; }));
}
async function togglePlay() {
  if (playing || vplay) { stopVideoOnly(); return stop(); }
  if (!S.project) return;
  ctx?.resume(); // 누른 순간(사용자 조작) 깨워 둔다 — 미리듣기를 백그라운드에서 만들면 장치가 잠든 채로 생긴다
  if (inPreview(T.t)) { offset = T.t - S.preview.start; return play(); }
  if (!hasVideo()) { await ensurePreview(T.t); if (buffers) { offset = inPreview(T.t) ? T.t - S.preview.start : 0; play(); } return; }
  // 원본 영상 + 원래 소리로 바로 재생
  vplay = true;
  liveVideo(true);
  srcVideo.muted = false;
  if (Math.abs(srcVideo.currentTime - T.t) > 0.05) srcVideo.currentTime = T.t;
  srcVideo.play().catch(() => {});
  $('playBtn').textContent = '❚❚ 정지';
  vtick();
  await ensurePreview(T.t);
  // 미리듣기 준비됨 → 지금 위치가 그 구간 안이면 A/B 오디오로 이어 받는다
  if (vplay && ctx.state !== 'running') await ctx.resume(); // 넘기기 전에 오디오 장치를 깨워 둔다(위치는 깨어난 뒤에 잡는다)
  // 만드는 동안 영상이 구간 끝을 지났으면 구간 처음으로 돌아가 A/B로 듣는다(그대로 두면 끝까지 원본 소리만 나온다)
  if (vplay && buffers && S.preview && srcVideo.currentTime >= S.preview.end - 0.05 && S.preview.start >= T.in - 0.05) {
    vplay = false;
    offset = 0;
    srcVideo.muted = true;
    play();
  } else if (vplay && inPreview(srcVideo.currentTime)) {
    vplay = false;
    offset = srcVideo.currentTime - S.preview.start;
    srcVideo.muted = true;
    play();
  }
}
function vtick() {
  if (!vplay) return;
  T.t = srcVideo.currentTime;
  $('ftc').textContent = $('ptc').textContent = tcOf(T.t);
  drawRec();
  drawTimelineHead();
  if (srcVideo.ended || T.t >= duration() - 0.02) { stopVideoOnly(); return; }
  // 미리듣기 구간(음성이 있는 시각)에 들어서면 A/B 오디오로 넘긴다 — 음성이 늦게 시작하는 원본은 그 앞을 원본 영상으로 재생(D-081)
  if (buffers && ctx?.state === 'running' && inPreview(T.t)) { vplay = false; offset = T.t - S.preview.start; srcVideo.muted = true; play(); return; }
  raf = requestAnimationFrame(vtick);
}
function stopVideoOnly() {
  if (!vplay) return;
  vplay = false;
  cancelAnimationFrame(raf);
  srcVideo.pause();
  pvVideo.pause();
  srcVideo.muted = true;
  $('playBtn').textContent = '▶ 재생';
  T.t = srcVideo.currentTime;
  loadFrame(frameAtTime(T.t), { seekAudio: false });
}
$('playBtn').onclick = togglePlay;
$('loopBtn').onclick = () => setLoop(!loopOn);
$('loopBtn').classList.toggle('on', loopOn);

// 원본 영상과 미리 처리한 보정 영상을 함께 재생한다. 정지하면 같은 위치의 정지 미리보기로 바꾼다.
const srcVideo = $('srcVideo');
function prepareVideo() {
  if (!hasVideo()) return;
  const want = `/api/restore/video?sha=${srcKey()}`;
  // 구간 재생(D-106): 지금 위치의 구간부터 받는다. 서버가 구간을 쓰지 않으면 예전처럼 주소 그대로
  if (srcVideo.dataset.src !== want) { srcVideo.dataset.src = want; window.attachProxyVideo(srcVideo, want, { at: T.t || 0 }); }
}
function liveVideo(on) {
  $('viewer').classList.toggle('playing', on);
  $('pviewer').classList.toggle('playing', on);
  if (!on) { setRecLive(''); pvVideo.pause(); }
  if (on) { $('viewerEmpty').style.display = 'none'; $('pviewerEmpty').style.display = 'none'; }
}
const effectsOn = () => S.project?.clips[0].filters.some((f) => f.enabled && f.id !== 'audio_restore');
function drawRec() {
  const c = $('recVideo');
  if (srcVideo.readyState < 2) return;
  const usePv = effectsOn();
  // 보정 영상을 저해상도 카메라 프록시(예: 640×360)에 다시 줄이지 않는다.
  // 서버가 이미 표시 크기로 만든 영상을 그 크기 그대로 받고, 화면 맞춤은 CSS에서 한 번만 한다.
  const image = usePv && pvVideo.readyState >= 2 ? pvVideo : srcVideo;
  const box = $('pviewer'), dpr = devicePixelRatio || 1;
  const k = image === pvVideo ? 1 : Math.min(1, (box.clientWidth * dpr) / image.videoWidth, (box.clientHeight * dpr) / image.videoHeight) || 1;
  const w = Math.max(2, Math.round(image.videoWidth * k)), h = Math.max(2, Math.round(image.videoHeight * k));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext('2d');
  if (!usePv) { setRecLive(''); g.drawImage(srcVideo, 0, 0, c.width, c.height); }
  else {
    // 원본을 보정본처럼 보이지 않는다: 보정 미리보기 영상이 그 시각을 덮을 때만 그 영상, 아니면 검은 화면 + 이유
    const msg = pvFollow(srcVideo.currentTime);
    setRecLive(msg);
    if (!msg && pvVideo.readyState >= 2) g.drawImage(pvVideo, 0, 0, c.width, c.height);
    else if (msg) { g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height); }
  }
  if (!$('viewer').style.aspectRatio) setViewerAr(`${srcVideo.videoWidth} / ${srcVideo.videoHeight}`);
}
// ---------------------------------------------------------------- 재생용 보정 미리보기 영상(D-094)
// 영상 효과는 프레임마다 계산이 무거워(4K 1~2초/장) 재생하면서 만들 수 없다. 작업 구간(I~O)을 렌더와 같은 효과 체인으로
// 미리 처리한 표시용 영상(서버 /api/restore/pv-build)을 원본과 같은 시각으로 함께 재생한다. 정지하면 예전처럼 그 프레임을 원래 크기로 계산해 보인다.
// 길이 제한 없음(D-112): 서버가 약 5초 조각으로 재생 위치부터 만들고, 여기서는 조각을 MediaSource로 이어 붙인다(seg_player.js — 위치를 옮기면 그 조각부터)
// 효과·마스크·작업 구간이 바뀌면 다시 만든다(만드는 동안은 진행률만 — 원본을 대신 보이지 않는다)
const pvVideo = $('pvVideo');
let pvSig = null, pvVidTimer = null, pvWatch = null;
function setRecLive(text) {
  const b = $('recLive');
  if (b.textContent !== text) b.textContent = text;
  b.style.display = text ? '' : 'none';
}
const pvReady = () => !!S.pv?.key && pvVideo.dataset.k === S.pv.key;
// 보정 영상이 그 시각(작업 구간 기준 초)을 받아 두었는지
const pvHas = (rel) => { const b = pvVideo.buffered; for (let i = 0; i < b.length; i++) if (rel >= b.start(i) - 0.001 && rel < b.end(i) - 0.001) return true; return false; };
// 원본 시각 t에 맞춰 보정 영상을 따라가게 하고, 보일 수 없으면 그 이유(문구)를 돌려준다
function pvFollow(t) {
  const pv = S.pv;
  if (!pv) return '보정 영상 준비 중 — 효과를 바꾸면 작업 구간(I~O)을 보정한 영상을 만듭니다';
  if (pv.status === 'failed') return `보정 영상을 만들지 못했습니다: ${pv.error?.message || ''}`;
  if (!pv.key) return '보정 영상 준비 중…';
  if (!pvReady()) return '보정 영상 불러오는 중…';
  const t0 = frameTime(pv.start_frame), dur = (pv.count * pv.fps_den) / pv.fps_num, rel = t - t0;
  if (rel < -0.001 || rel >= dur) { if (!pvVideo.paused) pvVideo.pause(); return '작업 구간(I~O) 밖 — 보정 영상은 작업 구간만 만듭니다. I / O로 구간을 옮기세요'; }
  if (!pvHas(rel)) {
    // 아직 없는 조각: 그 시각으로 옮겨 두면 재생기가 그 조각을 달라고 하고, 서버는 거기서부터 만든다
    if (!pvVideo.seeking && Math.abs(pvVideo.currentTime - rel) > 0.3) pvVideo.currentTime = Math.max(0, rel + 0.001);
    const i = Math.min(pv.segs - 1, Math.floor((rel * pv.fps_num) / pv.fps_den / pv.seg_frames));
    return `보정 영상 만드는 중 — 조각 ${i + 1}/${pv.segs}${i === pv.making ? ` ${Math.round((pv.seg_progress || 0) * 100)}%` : ''} (끝나면 재생 중에도 복구 결과가 보입니다)`;
  }
  // 원본 재생 위치를 따라간다: 멈춰 있거나 크게 어긋나면 그 시각으로, 조금 어긋나면 재생 속도(±10%)로 서서히(위치를 자주 옮기면 끊긴다)
  const drift = pvVideo.currentTime - rel;
  if (!pvVideo.seeking && (srcVideo.paused ? Math.abs(drift) > 0.5 / (pv.fps_num / pv.fps_den) : Math.abs(drift) > 0.3)) { pvVideo.currentTime = Math.max(0, rel + 0.001); pvVideo.playbackRate = srcVideo.playbackRate; }
  else pvVideo.playbackRate = srcVideo.playbackRate * (Math.abs(drift) < 0.03 ? 1 : Math.min(1.1, Math.max(0.9, 1 - drift * 2)));
  if (!srcVideo.paused && pvVideo.paused) pvVideo.play().catch(() => {});
  if (srcVideo.paused && !pvVideo.paused) pvVideo.pause();
  return '';
}
pvVideo.addEventListener('seeked', drawRec);
pvVideo.addEventListener('loadeddata', drawRec);
function syncPvSource() {
  if (S.pv?.key && S.pv.status !== 'failed' && pvVideo.dataset.k !== S.pv.key) {
    pvVideo.dataset.k = S.pv.key;
    window.attachProxyVideo(pvVideo, `/api/restore/pv-video?k=${S.pv.key}`, { at: Math.max(0, srcVideo.currentTime - frameTime(S.pv.start_frame)) });
  }
  if ((!S.pv?.key || S.pv.status === 'failed') && pvVideo.dataset.k) { window.detachProxyVideo(pvVideo); pvVideo.dataset.k = ''; }
}
function schedulePv() {
  if (mode !== 'restore' || !S.project || !hasVideo() || !effectsOn()) { pvSig = null; clearTimeout(pvVidTimer); return; }
  const total = S.project.clips[0].out_frame_exclusive || totalFrames();
  const a = Math.min(Math.max(0, frameAtTime(T.in)), Math.max(0, total - 1));
  const b = Math.min(total, frameAtTime(T.out) + 1);
  // 표시 폭: 화면 칸(기기 픽셀)을 320 단위로 올림 — 창을 조금 바꿀 때마다 다시 만들지 않게
  const width = Math.ceil((($('pviewer').clientWidth || 960) * (devicePixelRatio || 1)) / 320) * 320;
  const clip = S.project.clips[0];
  const sig = JSON.stringify([srcKey(), source()?.sha256, clip.filters.filter((f) => f.id !== 'audio_restore'), S.project.masks, a, b, width]);
  if (sig === pvSig) return;
  pvSig = sig;
  clearTimeout(pvVidTimer);
  // 값을 끌며 바꾸는 동안 매번 만들지 않게 잠깐 기다렸다가
  pvVidTimer = setTimeout(async () => {
    try { S.pv = (await api('/api/restore/pv-build', { start_frame: a, end_frame: b, max_width: width, at_frame: frameAtTime(srcVideo.currentTime || T.t) })).pv; syncPvSource(); }
    catch (e) { S.pv = { status: 'failed', error: { message: e.message } }; pvSig = null; }
    watchPv();
    drawRec();
  }, 700);
}
function watchPv() {
  if (pvWatch || S.pv?.status !== 'building') return;
  pvWatch = (async () => {
    try {
      while (S.pv?.status === 'building') {
        await new Promise((r) => setTimeout(r, 500));
        const v = await api('/api/restore/state?light=1').catch(() => null);
        if (!v) continue;
        S.pv = v.pv;
        syncPvSource();
        if ($('pviewer').classList.contains('playing')) drawRec(); // 재생·프레임 이동 화면이면 진행률·완성 영상을 바로 반영
      }
    } finally { pvWatch = null; }
  })();
}
srcVideo.addEventListener('seeked', drawRec);
srcVideo.addEventListener('loadeddata', drawRec);
// 프레임 이동·파일 전환: 영상으로 먼저 보여 주고 처리 프레임은 뒤따른다
function showLiveAt(t) {
  if (!hasVideo()) return;
  prepareVideo();
  liveVideo(true);
  if (Math.abs(srcVideo.currentTime - t) > 0.001) srcVideo.currentTime = t;
}
function startVideo() {
  if (!hasVideo() || !S.preview) return;
  prepareVideo();
  const t = S.preview.start + position();
  if (Math.abs(srcVideo.currentTime - t) > 0.05) srcVideo.currentTime = t;
  srcVideo.muted = true;
  liveVideo(true);
  srcVideo.play().catch(() => {});
}
function syncVideo() {
  if (!playing || !hasVideo()) return;
  const target = S.preview.start + position();
  $('ftc').textContent = $('ptc').textContent = tcOf(target);
  // 작은 어긋남은 되감지 않고 재생 속도(±10%)로 서서히 맞춘다. 4K 영상은 위치를 옮기면 키프레임부터 다시 풀어 잠깐 멈추기 때문.
  const drift = srcVideo.currentTime - target;
  if (srcVideo.readyState >= 2 && !srcVideo.seeking) {
    if (Math.abs(drift) > 0.5) { srcVideo.currentTime = target; srcVideo.playbackRate = 1; }
    else srcVideo.playbackRate = Math.abs(drift) < 0.03 ? 1 : Math.min(1.1, Math.max(0.9, 1 - drift * 2));
  }
  drawRec();
}
function stopVideo() {
  srcVideo.pause();
  pvVideo.pause();
  srcVideo.playbackRate = 1;
  if (!hasVideo() || !S.preview) return;
  T.t = S.preview.start + offset;
  loadFrame(frameAtTime(T.t), { seekAudio: false });
}
function tick() {
  drawHead();
  if (S.preview) { T.t = S.preview.start + position(); drawTimelineHead(); }
  syncVideo();
  if (playing) raf = requestAnimationFrame(tick);
}

const COLORS = { orig: '#b0b0b0', processed: '#5895ec', removed: '#e3a948' };
function fitCanvas(c) {
  const r = c.getBoundingClientRect(), d = devicePixelRatio || 1;
  if (c.width !== Math.round(r.width * d) || c.height !== Math.round(r.height * d)) { c.width = Math.max(1, Math.round(r.width * d)); c.height = Math.max(1, Math.round(r.height * d)); }
  return c.getContext('2d');
}
function drawWave(k) {
  const w = document.querySelector(`.wave[data-k=${k}]`), c = w.querySelector('canvas'), g = fitCanvas(c);
  g.clearRect(0, 0, c.width, c.height);
  const peaks = S.preview?.channel_peaks?.[waveCh]?.[k] || S.preview?.peaks?.[k];
  const mid = c.height / 2;
  g.fillStyle = '#262626'; g.fillRect(0, mid, c.width, 1);
  if (!peaks) return;
  g.fillStyle = COLORS[k];
  // 세 파형 모두 같은 세로 배율(±1.0 = 높이 전체) — 레벨을 과장하지 않는다
  for (let x = 0; x < c.width; x++) {
    const p = peaks[Math.floor((x / c.width) * peaks.length)];
    if (!p) continue;
    const y1 = mid - p[1] * mid, y2 = mid - p[0] * mid;
    g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
  }
}
// 스펙트로그램: 현재 A/B로 듣는 신호 채널 1, FFT 1024, 0~8kHz, dB 고정 범위(−100~−20dBFS)
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j], ui = im[i + j], vr = re[i + j + len / 2] * cr - im[i + j + len / 2] * ci, vi = re[i + j + len / 2] * ci + im[i + j + len / 2] * cr;
        re[i + j] = ur + vr; im[i + j] = ui + vi; re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}
function specImage(k, W, H) {
  const key = `${k}|${W}|${H}|${waveCh}`;
  if (specCache[key]) return specCache[key];
  const x = buffers[k].getChannelData(Math.min(waveCh, buffers[k].numberOfChannels - 1)), sr = buffers[k].sampleRate, N = 1024;
  const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const img = new ImageData(W, H), re = new Float32Array(N), im = new Float32Array(N);
  const maxBin = Math.min(N / 2, Math.round((8000 / sr) * N));
  for (let col = 0; col < W; col++) {
    const s0 = Math.floor((col / W) * Math.max(0, x.length - N));
    for (let i = 0; i < N; i++) { re[i] = (x[s0 + i] || 0) * win[i]; im[i] = 0; }
    fft(re, im);
    for (let row = 0; row < H; row++) {
      const bin = Math.max(1, Math.round(((H - 1 - row) / H) * maxBin));
      const mag = Math.hypot(re[bin], im[bin]) / (N / 4);
      const t = Math.min(1, Math.max(0, (20 * Math.log10(mag + 1e-12) + 100) / 80));
      const o = (row * W + col) * 4;
      img.data[o] = 255 * Math.max(0, t * 1.5 - 0.5); img.data[o + 1] = 255 * Math.min(1, t * 1.1); img.data[o + 2] = 255 * Math.min(1, 0.25 + t); img.data[o + 3] = 255;
    }
  }
  return (specCache[key] = img);
}
function drawSpec() {
  const c = document.querySelector('.wave[data-k=spec] canvas'), g = fitCanvas(c);
  g.clearRect(0, 0, c.width, c.height);
  $('specLbl').textContent = `스펙트로그램 CH${waveCh + 1} — ${{ orig: '원본', processed: '복구 결과', removed: '제거된 성분' }[abKind]} (0~8kHz, −100~−20dBFS 고정)`;
  if (!buffers || c.width < 4) return;
  const W = Math.min(900, c.width), H = Math.min(200, c.height);
  const tmp = new OffscreenCanvas(W, H);
  tmp.getContext('2d').putImageData(specImage(abKind, W, H), 0, 0);
  g.imageSmoothingEnabled = false;
  g.drawImage(tmp, 0, 0, c.width, c.height);
}
function drawOverlays() {
  const pv = S.preview, p = effP();
  document.querySelectorAll('.wave').forEach((w) => {
    w.querySelectorAll('.np,.bp,.kf').forEach((e) => e.remove());
    const s = w.querySelector('.sel');
    if (!pv) { s.style.display = 'none'; return; }
    const span = pv.end - pv.start;
    const place = (cls, a, b) => {
      const l = Math.max(0, (a - pv.start) / span), r = Math.min(1, (b - pv.start) / span);
      if (r <= l) return;
      const d = document.createElement('div'); d.className = cls; d.style.left = l * 100 + '%'; d.style.width = (r - l) * 100 + '%'; w.appendChild(d);
    };
    if (p?.noise_profile) place('np', p.noise_profile.start_sec, p.noise_profile.end_sec);
    for (const r of p?.bypass_ranges || []) place('bp', r.start_sec, r.end_sec);
    for (const k of p?.strength_keyframes || []) {
      const l = (k.time_sec - pv.start) / span;
      if (l < 0 || l > 1) continue;
      const d = document.createElement('div'); d.className = 'kf'; d.style.left = l * 100 + '%'; d.innerHTML = `<span>${k.strength}</span>`; w.appendChild(d);
    }
    if (sel) { s.style.display = 'block'; s.style.left = ((sel.a - pv.start) / span) * 100 + '%'; s.style.width = ((sel.b - sel.a) / span) * 100 + '%'; } else s.style.display = 'none';
  });
  $('selInfo').textContent = sel ? `선택 ${tcOf(sel.a)} ~ ${tcOf(sel.b)} (${(sel.b - sel.a).toFixed(2)}초)` : '';
}
function drawHead() {
  const pv = S.preview;
  const pos = buffers ? position() : 0;
  $('tc').textContent = pv ? tcOf(pv.start + pos) : '--:--:--:--';
  document.querySelectorAll('.wave').forEach((w) => {
    let h = w.querySelector('.head-line');
    if (!h) { h = document.createElement('div'); h.className = 'head-line'; w.appendChild(h); }
    h.style.display = pv ? 'block' : 'none';
    if (pv) h.style.left = (pos / (pv.end - pv.start)) * 100 + '%';
  });
}
function drawAll() { KINDS.forEach(drawWave); drawSpec(); drawOverlays(); drawHead(); setAb(abKind); }
$('waves').addEventListener('pointerdown', (e) => {
  const w = e.target.closest('.wave');
  if (!w || !S.preview) return;
  const pv = S.preview, r = w.getBoundingClientRect();
  const at = (cx) => pv.start + Math.min(1, Math.max(0, (cx - r.left) / r.width)) * (pv.end - pv.start);
  const a0 = at(e.clientX);
  let moved = false;
  const mv = (ev) => {
    const b = at(ev.clientX);
    if (Math.abs(ev.clientX - e.clientX) > 3) moved = true;
    if (moved) { sel = { a: Math.min(a0, b), b: Math.max(a0, b) }; drawOverlays(); }
  };
  const up = () => {
    removeEventListener('pointermove', mv); removeEventListener('pointerup', up);
    if (!moved) { sel = null; drawOverlays(); seek(a0 - pv.start); T.t = a0; drawTimeline(); }
  };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
});

// ---------------------------------------------------------------- 라우드니스 (BS.1770-4, 측정만)
function renderLoudness() {
  const L = S.preview?.loudness;
  if (!L) {
    setHtml($('loudRows'), '<tr><td colspan="3" class="faint" style="text-align:center;padding:14px">미리듣기를 만들면 BS.1770-4로 측정합니다.</td></tr>');
    drawLoudCurve();
    return;
  }
  const f = (v, u) => (v == null ? '−∞' : `${v.toFixed(1)}`) + ` <span class="faint">${u}</span>`;
  const rows = [['통합', 'integrated_lufs', 'LUFS'], ['순간 최대', 'momentary_max_lufs', 'LUFS'], ['단기 최대', 'short_term_max_lufs', 'LUFS'], ['LRA', 'lra_lu', 'LU'], ['트루 피크', 'true_peak_dbtp', 'dBTP'], ['샘플 피크', 'sample_peak_dbfs', 'dBFS']];
  setHtml($('loudRows'), rows.map(([n, k, u]) => `<tr><td>${n}</td><td class="v">${f(L.orig[k], u)}</td><td class="v">${f(L.processed[k], u)}</td></tr>`).join(''));
  drawLoudCurve();
}
function drawLoudCurve() {
  const c = $('loudCurve'), g = fitCanvas(c);
  g.clearRect(0, 0, c.width, c.height);
  const lo = -60, hi = 0, y = (v) => c.height - ((v - lo) / (hi - lo)) * c.height;
  g.setLineDash([4, 4]); g.strokeStyle = '#555'; g.lineWidth = 1;
  for (const ref of [-23, -24]) { g.beginPath(); g.moveTo(0, y(ref)); g.lineTo(c.width, y(ref)); g.stroke(); }
  g.setLineDash([]);
  const L = S.preview?.loudness;
  if (!L) return;
  for (const [k, col] of [['orig', '#b0b0b0'], ['processed', '#5895ec']]) {
    const v = L[k].short_term_curve;
    if (!v.length) continue;
    g.beginPath(); g.strokeStyle = col; g.lineWidth = 1.5 * (devicePixelRatio || 1);
    v.forEach((q, i) => { const x = (i / Math.max(1, v.length - 1)) * c.width, yy = y(Math.max(lo, q ?? lo)); i ? g.lineTo(x, yy) : g.moveTo(x, yy); });
    g.stroke();
  }
}

// ---------------------------------------------------------------- 영상: 효과 파라미터
let F = { frame: 0, view: 'processed', drag: null, building: null, mtype: 'ellipse', target: 'face1', pick: null, inflight: false, want: null, wandTol: 30 };
// 도구 → 저장되는 마스크 종류(마법봉 결과는 다각형)
const maskFamily = (t) => (t === 'wand' ? 'polygon' : t);
const maskObj = () => maskById(F.target);
function shapeAt(mask, n) {
  if (mask.id === 'face1' && expoFilter()?.params.region_mode === 'fixed') n = expoFilter().params.region_frame ?? expoFilter().params.reference_frame ?? 0;
  const ks = [...mask.keyframes].sort((a, b) => a.frame - b.frame);
  if (n <= ks[0].frame) return ks[0];
  if (n >= ks.at(-1).frame) return ks.at(-1);
  let i = 0;
  while (ks[i + 1].frame < n) i++;
  const a = ks[i], b = ks[i + 1], t = (n - a.frame) / (b.frame - a.frame), l = (x, y) => x + (y - x) * t;
  if (mask.type === 'ellipse') return { cx: l(a.cx, b.cx), cy: l(a.cy, b.cy), rx: l(a.rx, b.rx), ry: l(a.ry, b.ry), angle: l(a.angle || 0, b.angle || 0) };
  return { points: a.points.map((p, j) => [l(p[0], b.points[j][0]), l(p[1], b.points[j][1])]) };
}
const EPARAMS = [
  { k: 'ev', name: '얼굴 밝기 (EV, 스톱)', min: -3, max: 3, step: 0.05, hint: '선형광 기준 ×2^EV', desc: '마스크 안을 얼마나 밝게(+) 또는 어둡게(−) 할지. +1이면 빛의 양이 두 배인 것처럼 밝아집니다. 역광 얼굴은 보통 +0.5~+1.5.' },
  { k: 'relight', name: '그늘 보정 — 채움광 (%)', min: 0, max: 100, step: 5, def: 0, desc: '얼굴 전체를 똑같이 밝히지 않고, 그늘진 곳은 더 · 이미 밝은 곳은 덜 올립니다(반사판으로 빛을 채우듯). 피부 결과 입체감이 남아 자연스럽습니다. 0이면 예전처럼 똑같이 밝힙니다.' },
  { k: 'skin_mask', name: '인물 모양 마스크 (%)', min: 0, max: 100, step: 5, def: 0, desc: '그린 영역 안에서 얼굴 가운데의 실제 피부색과 닮은 곳(얼굴·목·귀)만 밝히고, 원본 윤곽을 따라 경계를 다듬습니다. 동그랗게 밝아지는 대신 얼굴 모양대로 밝아집니다. 영역을 넉넉히 넓혀 두세요. v3는 얼굴 안쪽(눈·입·수염·그늘)을 색과 관계없이 함께 밝혀 얼룩지지 않게 합니다.' },
  { k: 'shading', name: '명암 보존 (%)', min: 0, max: 100, step: 5, def: 0, hint: 'v3', desc: '그늘 보정이 얼마나 큰 그늘만 채울지. 높을수록 코·볼·턱의 작은 그늘(입체감)은 그대로 두고 얼굴 반쪽 같은 큰 그늘만 밝힙니다. 낮추면 얼굴이 평평해질 수 있습니다.' },
  { k: 'highlight', name: '하이라이트 보호 (%)', min: 0, max: 100, step: 5, def: 0, hint: 'v3', desc: '이마·코·안경 반사처럼 이미 밝은 곳이 하얗게 잘리지 않도록 위쪽을 부드럽게 누릅니다(원본보다 어둡게는 하지 않음).' },
  { k: 'shadows', name: '그림자', min: -100, max: 100, step: 1, desc: '어두운 부분만 들어 올리거나 눌러 줍니다. 밝은 곳은 거의 그대로라 얼굴 그늘을 펴는 데 좋습니다.' },
  { k: 'midtones', name: '중간톤', min: -100, max: 100, step: 1, desc: '중간 밝기(피부톤 대부분)를 밝게(+) 또는 어둡게(−). 검정과 흰색은 그대로 둡니다.' },
  { k: 'contrast', name: '대비', min: -50, max: 100, step: 1, desc: '밝은 곳과 어두운 곳의 차이. 높이면 또렷해지고, 낮추면 부드럽고 평평해집니다.' },
  { k: 'saturation', name: '채도', min: -100, max: 100, step: 1, desc: '색의 진하기. 밝게 만든 얼굴이 창백해 보이면 조금 올리세요.' },
  { k: 'feather', name: 'Feather (px)', min: 0, max: 500, step: 1, hint: '경계 부드럽게', desc: '마스크 가장자리를 몇 픽셀에 걸쳐 부드럽게 섞을지. 0이면 경계가 칼로 자른 듯 보입니다. 플레이어의 가는 점선 두 개가 섞이기 시작하는 곳과 끝나는 곳입니다. 얼굴 자동 마스크는 얼굴 폭의 50%로 시작합니다.' },
  { k: 'expand', name: '마스크 확대/축소 (px)', min: -200, max: 200, step: 1, desc: '그린 마스크를 바깥(+)으로 넓히거나 안쪽(−)으로 줄입니다.' },
  { k: 'mix', name: '효과 강도 (%)', min: 0, max: 100, step: 1, def: 100, desc: '보정 결과와 원본을 섞는 비율. 낮추면 보정이 약해집니다.' },
  { k: 'target_pct', name: '자동 제안 목표 밝기 (%)', min: 10, max: 80, step: 1, def: 42, hint: '자동 복구에만', desc: '자동 복구(인물 노출)가 피부 밝은 면을 이 밝기(Y′)까지 올리도록 제안합니다. 렌더에 직접 쓰이지 않습니다.' },
  { k: 'max_ev', name: '자동 제안 최대 보정 (스톱)', min: 0, max: 3, step: 0.1, def: 1.5, hint: '자동 복구에만', desc: '자동 복구가 제안하는 얼굴 밝기의 상한.' },
];
const DPARAMS = [
  { k: 'strength', name: '휘도 노이즈 감소', min: 0, max: 100, step: 1, hint: '잡음 범위 σ = 값 × 6%', desc: '어두운 곳에서 생기는 자글자글한 밝기 잡음을 얼마나 줄일지. 높을수록 매끈하지만 너무 높으면 피부·옷 질감이 뭉개집니다.' },
  { k: 'chroma', name: '색 노이즈 감소', min: 0, max: 100, step: 1, desc: '빨강·초록 점처럼 보이는 색 얼룩 잡음을 줄입니다. 색 잡음은 꽤 높여도 디테일 손상이 적습니다.' },
  { k: 'spatial', name: '공간 필터', min: 0, max: 100, step: 1, hint: '0 = 시간축만', desc: '한 프레임 안에서 이웃 픽셀끼리도 섞을지. 높일수록 잡음은 줄지만 화면이 조금 부드러워집니다.' },
  { k: 'mix', name: '효과 혼합 (%)', min: 0, max: 100, step: 1, def: 100, desc: '노이즈 감소 결과와 원본을 섞는 비율. 너무 매끈하면 낮추세요.' },
];
const SPARAMS = [
  { k: 'smoothing', name: '평활 시간 (초)', min: 0.1, max: 10, step: 0.1, def: 1.5, desc: '길수록 흔들림을 더 천천히 따라갑니다. 패닝이 둔해지면 줄이세요.' },
  { k: 'max_crop', name: '최대 크롭 (%)', min: 0, max: 25, step: 0.1, def: 8, desc: '비는 테두리를 자르기 위해 허용할 화면 확대 한도입니다. 값이 작으면 보정량도 제한됩니다.' },
  { k: 'vertical', name: '세로 보정 강화', min: 0, max: 100, step: 5, def: 0, desc: '카메라를 어깨에 메고 걸을 때 생기는 위아래 출렁임을 더 세게 잡습니다. 세로만 더 길게 평활하고, 크롭 여백이 모자라면 가로 보정을 먼저 줄이고 세로 보정은 남깁니다.' },
];
const WPARAMS = [
  { k: 'temperature', name: '색온도 (상대값)', min: -100, max: 100, step: 1, hint: '− 차갑게 / + 따뜻하게 · 켈빈 아님', desc: '화면 색을 파랑(−) 또는 주황(+) 쪽으로 옮깁니다. 실제 조명 온도(K)가 아니라 보정량입니다. 전구 조명으로 누렇게 나왔으면 − 쪽으로.' },
  { k: 'tint', name: '틴트', min: -100, max: 100, step: 1, hint: '− 녹색 / + 마젠타', desc: '초록(−)과 분홍(+) 사이를 맞춥니다. 형광등·LED로 초록빛이 돌면 + 쪽으로.' },
];
// 화이트밸런스 v3(D-078): 블록 = 전역 · WB 영역 1·2 · 인물 우선. 기준 측정이 있으면 '현장 색감'과 '보정 강도'로, 없으면 색온도·틴트를 직접
const WB_BLOCKS = ['global', 'wb1', 'wb2', 'person'];
const WB_TITLE = { global: '기본 보정 (화면 전체)', wb1: 'WB 영역 1', wb2: 'WB 영역 2', person: '인물 우선 (선택)' };
const LPARAMS = [
  { k: 'look_temperature', name: '현장 색감 — 따뜻함/차가움', min: -60, max: 60, step: 1, hint: '+ 따뜻하게 남김', desc: '보정 뒤 기준 물체에 남길 색 기운입니다. 0이면 기준 물체를 회색으로 맞춥니다. 기본값은 원래 색 기운의 30%를 남깁니다(노란 조명 분위기를 다 지우지 않게).' },
  { k: 'look_tint', name: '현장 색감 — 틴트', min: -60, max: 60, step: 1, desc: '보정 뒤 남길 초록(−)·분홍(+) 기운.' },
  { k: 'strength', name: '보정 강도 (%)', min: 0, max: 100, step: 1, def: 100, desc: '원본에서 위 목표 색감까지 얼마나 옮길지. 낮추면 카메라의 잘못된 색 편차도 그만큼 남습니다 — 분위기를 남기려면 강도보다 현장 색감을 쓰세요.' },
];
const XPARAMS = [
  { k: 'feather', name: 'Feather (px)', min: 0, max: 500, step: 1, desc: '영역 가장자리를 부드럽게 섞는 폭(픽셀).' },
  { k: 'expand', name: '확대/축소 (px)', min: -200, max: 200, step: 1, desc: '영역을 바깥(+)으로 넓히거나 안쪽(−)으로 줄입니다.' },
  { k: 'mix', name: '효과 강도 (%)', min: 0, max: 100, step: 1, def: 100, desc: '이 영역 보정을 얼마나 적용할지(겹친 영역은 더해지지 않고 섞입니다).' },
];
const isStabOn = () => !!fxOf('stabilize')?.enabled;
function wbBlock(b) { const p = fxOf('white_balance')?.params || {}; return b === 'global' ? p : b === 'person' ? p.person || {} : (p.regions || []).find((r) => r.mask_id === b) || null; }
function setWbBlock(b, patch) {
  if (b === 'global') queueFx('white_balance', patch);
  else if (b === 'person') queueFx('white_balance', { person: { feather: 30, expand: 20, mix: 100, ...(fxOf('white_balance')?.params.person ? {} : { tracking: 'shared' }), ...(fxOf('white_balance')?.params.person || {}), ...(fxPending.white_balance?.person || {}), ...patch } }); // tracking 'shared'(D-079): 처음 켜는 인물 우선만 인물 노출과 같은 인물 기준(예전 설정은 그대로 재현)
  else setRegion(b, patch);
}
function lookPatch(blk, k, v) {
  if (k === 'strength') return { strength: v };
  const look = { temperature: 0, tint: 0, ...(blk?.look || {}) };
  look[k === 'look_temperature' ? 'temperature' : 'tint'] = v;
  return { look };
}
// 엔진(whitebalance_v3.mjs blockTotal)과 같은 식: 강도 × (중립에 필요 + 현장 색감)
function wbTotal(blk) {
  if (!blk?.reference?.needed) return { temperature: blk?.temperature || 0, tint: blk?.tint || 0 };
  const s = (blk.strength ?? 100) / 100, L = blk.look || {}, c = (v) => Math.max(-100, Math.min(100, v));
  return { temperature: c(s * (blk.reference.needed.temperature + (L.temperature || 0))), tint: c(s * (blk.reference.needed.tint + (L.tint || 0))) };
}
// 색상 범위 키 (HSL 세컨더리) — 마스크 안에서 고른 색만
const KPARAMS = [
  { k: 'hue', name: '색상 (°)', min: 0, max: 360, step: 1, desc: '고를 색의 종류(색상환 각도). "색 고르기"로 화면을 클릭하면 자동으로 채워집니다.' },
  { k: 'hue_range', name: '색상 범위 (°)', min: 1, max: 360, step: 1, desc: '고른 색과 얼마나 비슷한 색까지 포함할지. 넓히면 더 많은 색이 선택됩니다.' },
  { k: 'sat_min', name: '최소 채도 (%)', min: 0, max: 100, step: 1, desc: '이보다 색이 옅은(회색에 가까운) 픽셀은 빼고 고릅니다.' },
  { k: 'luma_min', name: '최소 밝기 (%)', min: 0, max: 100, step: 1, desc: '이보다 어두운 픽셀은 빼고 고릅니다.' },
  { k: 'luma_max', name: '최대 밝기 (%)', min: 0, max: 100, step: 1, def: 95, desc: '이보다 밝은 픽셀은 빼고 고릅니다.' },
  { k: 'soft', name: '부드러움', min: 0, max: 100, step: 1, def: 30, desc: '선택 경계를 얼마나 부드럽게 할지. 낮으면 선택이 딱딱 끊깁니다. "매트 보기"로 확인하세요.' },
];
const KEY_DEFAULT = { enabled: false, hue: 30, hue_range: 40, sat_min: 10, luma_min: 5, luma_max: 95, soft: 30, invert: false };
function getKey(owner) {
  if (owner === 'face1') return expoFilter()?.params.key || null;
  return (fxOf('white_balance')?.params.regions || []).find((r) => r.mask_id === owner)?.key || null;
}
function setKey(owner, patch) {
  const key = { ...KEY_DEFAULT, ...(getKey(owner) || {}), ...patch };
  if (owner === 'face1') queueFx('masked_exposure', { key });
  else setRegion(owner, { key });
}
function buildKeyBox(owner) {
  const box = $('key_' + owner);
  if (!box || box.childElementCount) return;
  box.innerHTML = `<div class="row"><label class="row" style="gap:6px;cursor:pointer"><input type="checkbox" id="ken_${owner}"><b>색상 범위 키 (HSL 세컨더리)</b></label></div>
    <div class="row" style="margin-top:6px"><button class="btn small" data-kpick="${owner}">색 고르기</button><button class="btn small" data-kmatte="${owner}">매트 보기</button>
    <label class="row small" style="gap:4px;margin-left:auto;cursor:pointer"><input type="checkbox" id="kinv_${owner}">반전</label></div>
    <div id="kp_${owner}"></div>`;
  buildParams($('kp_' + owner), 'k' + owner, KPARAMS, (k, v) => setKey(owner, { [k]: v }));
  $('ken_' + owner).onchange = () => setKey(owner, { enabled: $('ken_' + owner).checked });
  $('kinv_' + owner).onchange = () => setKey(owner, { invert: $('kinv_' + owner).checked });
  box.onclick = (e) => {
    if (e.target.dataset.kpick) { F.pick = { type: 'key', owner }; setTarget(owner); }
    if (e.target.dataset.kmatte) { setTarget(owner); F.view = F.view === 'matte' ? 'processed' : 'matte'; loadFrame(F.frame); }
  };
}
function fillKeyBox(owner) {
  if (!$('key_' + owner)) return;
  const k = { ...KEY_DEFAULT, ...(getKey(owner) || {}) };
  $('ken_' + owner).checked = !!k.enabled;
  $('kinv_' + owner).checked = !!k.invert;
  fillParams('k' + owner, KPARAMS, k);
  $('kp_' + owner).style.opacity = k.enabled ? 1 : 0.5;
}

let built = false;
function buildVideoPanels() {
  if (built) return;
  built = true;
  buildParams($('eParams'), 'e', EPARAMS, (k, v) => queueFx('masked_exposure', { [k]: v }));
  buildParams($('dParams'), 'd', DPARAMS, (k, v) => queueFx('video_denoise', { [k]: v }));
  buildParams($('sParams'), 's', SPARAMS, (k, v) => queueFx('stabilize', { [k]: v }));
  $('wbBlocks').innerHTML = WB_BLOCKS.map((b) => `<div class="wbb" id="wbb_${b}">
    <div class="sect">${WB_TITLE[b]}</div>
    ${b === 'person' ? '<label class="enable"><input type="checkbox" id="wPerson"><span>인물 우선 켜기 <span class="hint">— 지정한 한 사람(얼굴 마스크)에만 추가 보정. 얼굴이 검출돼도 자동으로 켜지지 않습니다. 배경은 위 기본 보정 그대로.</span></span></label><div class="hint" id="wPersonMsg"></div>' : ''}
    <div class="row"><button class="btn small v3only" data-card="${b}" title="플레이어 위에 상자를 놓고 그 아래 원본 픽셀을 잽니다">기준 카드</button><button class="btn small v2only" data-pick="${b}">회색 지점</button>${b.startsWith('wb') ? `<button class="btn small" data-edit="${b}">마스크 편집</button>` : ''}${b === 'person' ? '<button class="btn small" data-edit="face1">얼굴 마스크 보기</button>' : ''}</div>
    <div id="wbref_${b}" class="v3only"><div class="small" id="wbri_${b}"></div><div id="wbl_${b}"></div><div class="row"><button class="btn small" data-unref="${b}">기준 해제(직접 조정)</button></div></div>
    <div id="wbp_${b}"></div><div id="wbx_${b}"></div><div class="hint" id="wbh_${b}"></div>${b.startsWith('wb') ? `<div class="keybox" id="key_${b}"></div>` : ''}</div>`).join('');
  for (const b of WB_BLOCKS) {
    buildParams($('wbp_' + b), 'w' + b, WPARAMS, (k, v) => setWbBlock(b, { [k]: v }));
    buildParams($('wbl_' + b), 'l' + b, LPARAMS, (k, v) => setWbBlock(b, lookPatch(wbBlock(b), k, v)));
    if (b !== 'global') buildParams($('wbx_' + b), 'x' + b, XPARAMS, (k, v) => setWbBlock(b, { [k]: v }));
  }
  $('wPerson').onchange = () => setWbBlock('person', { enabled: $('wPerson').checked });
  for (const o of ['face1', 'wb1', 'wb2']) buildKeyBox(o);
}
function setRegion(id, patch) {
  const regions = structuredClone(fxOf('white_balance').params.regions || []);
  const r = regions.find((x) => x.mask_id === id);
  if (!r) return;
  Object.assign(r, patch);
  queueFx('white_balance', { regions });
}
function renderExpoPanel() {
  const vid = hasVideo();
  document.querySelectorAll('.vt .novideo').forEach((e) => (e.style.display = vid ? 'none' : ''));
  document.querySelectorAll('.vt .vbody').forEach((e) => (e.style.display = vid ? '' : 'none'));
  $('viewerEmpty').style.display = vid && S.frame ? 'none' : '';
  if (!vid) return;
  buildVideoPanels();
  const v0 = S.info.video[0];
  const ex = expoFilter(), dn = fxOf('video_denoise'), wb = fxOf('white_balance'), stab = fxOf('stabilize');
  $('eEnabled').checked = ex.enabled;
  $('eAlgo').value = ex.params.algorithm || 'nrs-masked-exposure-2'; // 값이 없으면 예전 프로젝트(v2)
  $('eFixed').checked = ex.params.region_mode === 'fixed';
  $('eAdaptation').value = ex.params.adaptation_sec ?? 1.5;
  $('eAdaptation').disabled = !$('eFixed').checked;
  $('eSetReference').disabled = !$('eFixed').checked;
  $('eReference').textContent = $('eFixed').checked ? `기준 ${ex.params.reference_frame || 0}프레임` : '기존 방식';
  $('assumeBox').style.display = !v0.color_transfer || v0.color_transfer === 'unknown' ? '' : 'none';
  $('eAssume').checked = ex.params.assume_transfer === 'bt709';
  fillParams('e', EPARAMS, ex.params);
  $('dEnabled').checked = dn.enabled;
  $('dAlgo').value = dn.params.algorithm || 'nrs-temporal-spatial-1'; // 값이 없으면 예전 프로젝트(v1)
  fillParams('d', DPARAMS, dn.params);
  $('dRadius').value = String(dn.params.temporal_radius || 0);
  $('sEnabled').checked = !!stab?.enabled;
  // 흔들림 v2(D-077)
  const sp = stab?.params || {}, v2 = ['nrs-stabilize-2', 'nrs-stabilize-3', 'nrs-stabilize-4'].includes(sp.algorithm);
  $('sAlgo').value = sp.algorithm || 'nrs-stabilize-1';
  document.querySelectorAll('.v2only').forEach((e) => (e.style.display = v2 ? '' : 'none'));
  $('sHeadroom').checked = sp.headroom_protect !== false;
  $('sAbsent').checked = !!sp.heads_absent;
  $('sAutoIntent').checked = sp.auto_intent !== false;
  const fpsS = S.info?.video[0] ? S.info.video[0].fps_num / S.info.video[0].fps_den : 30;
  setHtml($('sExBox'), (sp.exclude_ranges || []).length ? sp.exclude_ranges.map(([a, b], i) => `<div><span class="mono">${tcOf(a / fpsS)} ~ ${tcOf((b + 1) / fpsS)}</span> (프레임 ${a}~${b})<button class="x" data-sx="${i}">✕</button></div>`).join('') : '<div class="hint">없음 — 자동 판정만</div>');
  $('sMode').value = stab?.params.mode || 'smooth';
  fillParams('s', SPARAMS, stab?.params || {});
  if (S.stabJob && !S.stabJob.finished) {
    $('autoNote_stab').textContent = `분석 중… ${(S.stabJob.progress * 100).toFixed(0)}%`;
    $('stabCancel').style.display = '';
  } else $('stabCancel').style.display = 'none';
  $('wEnabled').checked = wb.enabled;
  const needAssume = !v0.color_transfer || v0.color_transfer === 'unknown' || !v0.color_space || v0.color_space === 'unknown';
  $('wAssumeBox').style.display = needAssume ? '' : 'none';
  $('wAssume').checked = wb.params.assume_color === 'bt709';
  $('wAlgo').value = wb.params.algorithm || 'nrs-white-balance-1'; // 값이 없으면 예전 프로젝트(v1)
  renderWbBlocks(wb);
  for (const o of ['face1', 'wb1', 'wb2']) fillKeyBox(o);
  const m = maskObj();
  if (m && maskFamily(F.mtype) !== m.type) F.mtype = m.type;
  [...$('mTarget').children].forEach((b) => b.classList.toggle('on', b.dataset.id === F.target));
  [...$('mType').children].forEach((b) => b.classList.toggle('on', b.dataset.m === F.mtype));
  $('wandBox').style.display = F.mtype === 'wand' ? '' : 'none';
  $('angBox').style.display = F.mtype === 'ellipse' && m?.type === 'ellipse' ? '' : 'none';
  if (m?.type === 'ellipse' && document.activeElement !== $('mAngle')) $('mAngle').value = MaskGeom.normalize(Math.round((shapeAt(m, F.frame).angle || 0) * 10) / 10);
  $('kfDel').disabled = !m || !m.keyframes.some((k) => k.frame === F.frame);
  // 같은 얼굴 마스크(face1)를 두 효과가 함께 쓰면 알린다(D-079) — 다시 고르거나 고치면 둘 다 바뀐다
  const users = F.target === 'face1' ? [expoFilter()?.enabled && expoFilter()?.params && expoFilter().mask_id === 'face1' && '인물 노출', wb.enabled && wb.params.person?.enabled && 'WB 인물 우선'].filter(Boolean) : [];
  $('maskShare').textContent = users.length > 1 ? ` · 이 인물 마스크는 ${users.join('·')}이 함께 씁니다(고치면 둘 다 바뀜)` : '';
  $('srcBadge').style.display = S.frame && (W3.card || F.pick || F.building || isStabOn()) ? '' : 'none';
  $('pickInfo').textContent = F.pick ? `${F.pick.type === 'key' ? '색 고르기' : F.pick.type === 'face' ? '따라갈 얼굴' : '회색 지점'}: ${F.pick.owner === 'global' ? '전역' : MASK_LABEL[F.pick.owner]} — 소스 모니터를 클릭 (Esc 취소)` : '';
  $('fNum').max = Math.max(0, totalFrames() - 1);
  $('vWarn').innerHTML = (S.frame?.warnings || []).map((w) => `<div>${esc(w.message)}</div>`).join('');
  drawHisto();
  drawMask();
  drawScopes();
}

// ---------------------------------------------------------------- 자동 복구 (도구마다 먼저 누르는 버튼 → 값 제안을 적용 → 세세하게 조정)
async function runAuto(tool) {
  const btn = document.querySelector(`[data-auto="${tool}"]`), note = $('autoNote_' + tool);
  if (!S.project) return status($('fxStatus'), '먼저 복구할 클립을 여세요.', 'err');
  btn.disabled = true;
  note.className = 'autonote on';
  note.textContent = '측정 중…';
  try {
    if (tool === 'audio' && nChannels() > 1) {
      // 채널마다 다른 목소리·잡음 → 채널마다 자기 잡음 샘플·강도
      const cps = [...(audioFilter().params.channel_params || [])];
      while (cps.length < nChannels()) cps.push(null);
      const lines = [], warns = [], keep = [];
      for (const ch of selectedChannels()) {
        note.textContent = `측정 중… CH${ch + 1}`;
        try {
          const { suggestion: s } = await api('/api/restore/auto', { tool, frame: F.frame, channels: [ch] });
          cps[ch] = Object.fromEntries(Object.entries(s.params).filter(([k]) => CH_KEYS.includes(k)));
          keep.push(ch);
          lines.push(`<b>CH${ch + 1}</b> 강도 ${s.params.strength} · 잡음 샘플 ${s.params.noise_profile.start_sec}~${s.params.noise_profile.end_sec}초 · 신호 대 잡음 ${s.measured.snr_db}dB`);
          warns.push(...s.warnings.map((w) => `CH${ch + 1}: ${w.message}`));
        } catch (e) {
          // 무음·거의 무음 채널(D-072)은 처리할 채널에서 빼 원본 그대로 둔다. 다른 오류는 그 채널 설정을 건드리지 않고 그대로 둔다
          if (['ALL_SILENT', 'NEAR_SILENT'].includes(e.code)) lines.push(`<b>CH${ch + 1}</b> 원본 그대로 — ${esc(e.message)}`);
          else { keep.push(ch); lines.push(`<b>CH${ch + 1}</b> <span style="color:#f1867b">${esc(e.message)}</span>`); }
        }
      }
      await sendFilter({ enabled: true, params: { algorithm: 'nrs-spectral-attenuation-2', channel_params: cps, channels: keep } });
      note.innerHTML = `<b>채널별 자동 값 적용</b> — 켠 채널마다 따로 쟀습니다(채널을 끄려면 '처리할 채널'에서 체크를 푸세요).<br>${lines.join('<br>')}${warns.length ? '<br>' + warns.map((w) => '⚠ ' + esc(w)).join('<br>') : ''}`;
      if (S.preview) schedulePreview();
      return;
    }
    const chans = tool === 'audio' ? selectedChannels() : undefined;
    let answer = await api('/api/restore/auto', { tool, frame: F.frame, channels: chans });
    if (tool === 'stab' && answer.analysis_started) {
      while (true) {
        await new Promise((r) => setTimeout(r, 500));
        const state = await api('/api/restore/state?light=1');
        apply(state, { meta: false });
        if (!state.stabJob) throw new Error('다른 클립을 열어 분석이 중단됐습니다.');
        if (state.stabJob?.finished) {
          if (!state.stabJob.ok) throw new Error(state.stabJob.error.message);
          break;
        }
      }
      answer = await api('/api/restore/auto', { tool, frame: F.frame });
    }
    const { suggestion: s } = answer;
    if (tool === 'audio') {
      await sendFilter({ enabled: true, params: { ...s.params, strength_keyframes: [] } }); // 자동 값은 강도 하나 — 구간별 강도는 지운다
    } else {
      const id = { expo: 'masked_exposure', dn: 'video_denoise', wb: 'white_balance', stab: 'stabilize' }[tool];
      if (tool === 'expo' && s.proposed_mask) {
        F.target = 'face1';
        await api('/api/restore/mask', { id: 'face1', ...s.proposed_mask }).then((v) => apply(v, { meta: false }));
      }
      if (tool === 'wb' && fxOf('white_balance').params.algorithm === 'nrs-white-balance-3') {
        // v3(D-078): 자동 추정은 제안만 — 미리보기로 보고 사용자가 적용(저장 값·활성 상태는 그대로)
        W3.prop = { owner: 'global', kind: 'auto', m: { warnings: s.warnings }, patch: s.params ? structuredClone(s.params) : null, explain: s.explain };
        renderWbProp();
        note.innerHTML = `<b>제안만 했습니다(적용 안 함)</b> — ${esc(s.explain)}`;
        return;
      }
      // 노이즈 v2 자동(D-080): 잡음이 거의 없거나 근거가 부족하면 값을 바꾸지 않고 설명만
      if (tool === 'dn' && !s.params) { note.innerHTML = `<b>제안 없음(설정 그대로)</b> — ${esc(s.explain)}`; return; }
      await sendFx(id, { enabled: true, params: s.params });
    }
    note.innerHTML = `<b>자동 값 적용</b> — ${esc(s.explain)}${s.warnings.length ? '<br>' + s.warnings.map((w) => '⚠ ' + esc(w.message)).join('<br>') : ''}`;
    if (tool === 'stab') updateStabPlan();
    if (tool === 'audio' && S.preview) schedulePreview();
  } catch (e) {
    note.innerHTML = `<span style="color:#f1867b">${esc(e.message)}</span>`;
  } finally {
    btn.disabled = false;
  }
}
document.querySelectorAll('[data-auto]').forEach((b) => (b.onclick = () => runAuto(b.dataset.auto)));

// ---------------------------------------------------------------- 얼굴 자동 마스크 (클립 전체 추적 → 타원 키프레임 제안을 인물 마스크로)
async function runFace(point) {
  const note = $('faceNote');
  if (!S.project) return status($('fxStatus'), '먼저 복구할 클립을 여세요.', 'err');
  note.className = 'autonote on';
  note.textContent = '얼굴 찾는 중…';
  $('faceAuto').disabled = $('facePick').disabled = true;
  $('faceCancel').style.display = '';
  try {
    await api('/api/restore/face/start', { frame: F.frame, ...(point ? { x: point[0], y: point[1] } : {}) });
    let job;
    while (true) {
      await new Promise((r) => setTimeout(r, 500));
      const state = await api('/api/restore/state?light=1');
      apply(state, { meta: false });
      job = state.faceJob;
      if (!job) throw new Error('다른 클립을 열어 얼굴 찾기가 중단됐습니다.');
      if (job.finished) break;
      note.textContent = `얼굴 찾는 중… ${(job.progress * 100).toFixed(0)}%`;
    }
    if (!job.ok) throw new Error(job.error.message);
    const r = job.result;
    F.target = 'face1';
    F.mtype = 'ellipse';
    apply(await api('/api/restore/mask', { id: 'face1', type: 'ellipse', keyframes: r.keyframes, lost_ranges: r.lost_ranges }), { meta: false });
    await sendFx('masked_exposure', { params: { feather: r.feather_px, expand: r.expand_px } });
    note.innerHTML = `<b>얼굴 마스크 적용</b> — 키프레임 ${r.keyframes.length}개, 검출 성공률 ${r.confidence}%, Feather ${r.feather_px}px·확대 ${r.expand_px}px(얼굴 폭의 50%·40%). 플레이어에서 마스크가 얼굴을 따라가는지 확인하세요.${r.lost_ranges?.length ? ` 얼굴을 놓친 ${r.lost_ranges.length}구간은 노출 v3에서 보정을 끕니다(잘못된 자리를 밝히지 않게).` : ''}${r.warnings.length ? '<br>' + r.warnings.map((w) => '⚠ ' + esc(w.message)).join('<br>') : ''}`;
  } catch (e) {
    note.innerHTML = `<span style="color:#f1867b">${esc(e.message)}</span>`;
  } finally {
    $('faceAuto').disabled = $('facePick').disabled = false;
    $('faceCancel').style.display = 'none';
  }
}
$('faceAuto').onclick = () => runFace(null);
$('facePick').onclick = () => { F.pick = { type: 'face', owner: 'face1' }; setTarget('face1'); status($('frStatus'), '따라갈 얼굴을 소스 모니터(원본)에서 클릭하세요 (Esc 취소).'); };
$('faceCancel').onclick = () => api('/api/restore/face/cancel', {}).then((v) => apply(v, { meta: false }));

// ---------------------------------------------------------------- 마법봉: 클릭 지점과 비슷한 색의 이어진 영역 → 다각형 키프레임
async function wandAt(p0) {
  const m = maskObj();
  const n = m?.type === 'polygon' ? m.keyframes[0].points.length : 48;
  // 손으로 그린 점 8개 미만 다각형은 마법봉 모양(8점 이상)과 키프레임 보간을 할 수 없다
  if (m?.type === 'polygon' && n < 8 && !confirm('지금 다각형은 점이 8개보다 적어 마법봉 모양과 이어 붙일 수 없습니다. 기존 키프레임을 지우고 바꿀까요?')) return;
  status($('frStatus'), '마법봉: 영역 찾는 중…');
  try {
    const { suggestion: s } = await api('/api/restore/wand', { frame: F.frame, x: p0[0], y: p0[1], tolerance: F.wandTol, points: Math.max(8, n) });
    if (m?.type === 'polygon' && n < 8) sendMask({ type: 'polygon', keyframes: [{ points: s.points, frame: F.frame }] });
    else commitShape('polygon', { points: s.points });
    status($('frStatus'), `마법봉: 화면의 ${s.area_pct}% 선택(허용 ${F.wandTol}). 넓으면 허용을 낮추고, 좁으면 높여 다시 클릭하세요.${s.warnings.length ? ' ⚠ ' + s.warnings.map((w) => w.message).join(' ') : ''}`, s.warnings.length ? 'err' : 'ok');
  } catch (e) {
    status($('frStatus'), e.message, 'err');
  }
}
$('wandTol').oninput = () => { F.wandTol = Number($('wandTol').value); $('wandTolV').textContent = F.wandTol; };

// ---------------------------------------------------------------- 음성 채널 (P2 4채널 등): 처리할 채널 · 파형/재생 채널
const nChannels = () => S.info?.audio?.[0]?.channels || source()?.metadata.audio_channels?.[0] || 0;
let waveCh = 0;
function selectedChannels() {
  const p = audioFilter()?.params;
  return Array.isArray(p?.channels) ? p.channels : Array.from({ length: nChannels() }, (_, i) => i);
}
function renderChannels() {
  const n = nChannels();
  const sel = new Set(selectedChannels());
  $('aChans').innerHTML = n ? Array.from({ length: n }, (_, i) => `<label><input type="checkbox" data-ch="${i}" ${sel.has(i) ? 'checked' : ''}>CH${i + 1}</label>`).join('') : '<span class="hint">—</span>';
  if (waveCh >= n) waveCh = 0;
  $('waveCh').innerHTML = Array.from({ length: n }, (_, i) => `<button data-c="${i}" class="${i === waveCh ? 'on' : ''}">CH${i + 1}</button>`).join('');
}
$('aChans').onchange = (e) => {
  const boxes = [...$('aChans').querySelectorAll('input[data-ch]')];
  const chosen = boxes.filter((b) => b.checked).map((b) => Number(b.dataset.ch));
  if (!chosen.length) { e.target.checked = true; return status($('fxStatus'), '채널을 하나 이상 고르세요.', 'err'); }
  setParams({ channels: chosen.length === boxes.length ? null : chosen });
};
$('waveCh').onclick = (e) => {
  const c = e.target.dataset.c;
  if (c === undefined) return;
  flushParams();
  waveCh = Number(c);
  renderAudioPanel();
  specCache = {};
  const was = playing; stop(); drawAll(); if (was) play();
};

// ---------------------------------------------------------------- 영상: 프레임 미리보기 (소스 = 원본, 프로그램 = 처리)
async function loadFrame(n, { seekAudio = true } = {}) {
  if (!hasVideo()) return;
  const total = totalFrames();
  F.frame = Math.max(0, Math.min(total - 1, Math.round(n) || 0));
  T.t = frameTime(F.frame);
  if (seekAudio && S.preview && buffers && T.t >= S.preview.start && T.t <= S.preview.end) seek(T.t - S.preview.start);
  $('fNum').value = F.frame;
  $('fScrub').max = Math.max(0, total - 1);
  if (!$('fScrub').dataset.drag) $('fScrub').value = F.frame;
  $('ftc').textContent = $('ptc').textContent = tcOf(T.t);
  if (vplay) srcVideo.currentTime = T.t;
  else if (!playing) showLiveAt(T.t);
  drawMask();
  drawTimelineHead();
  if (F.inflight) { F.want = F.frame; return; }
  F.inflight = true;
  const sig = () => `${fxRev}|${JSON.stringify(F.wbTry || null)}|${F.view === 'matte' ? F.target : ''}`, sent = sig(), t0 = performance.now();
  let stale = false;
  try {
    // 그림은 화면 칸 크기(기기 픽셀)로 받는다 — 처리·스코프는 서버에서 원본 해상도 그대로(D-056). 4K 원본 PNG 2장 약 10MB → 약 2MB
    const maxWidth = Math.ceil(Math.max($('viewer').clientWidth, $('pviewer').clientWidth) * (window.devicePixelRatio || 1) / 64) * 64 || undefined;
    const v = await api('/api/restore/frame', { frame: F.frame, matte: F.view === 'matte' ? F.target : undefined, max_width: maxWidth, ...(F.wbTry && { wb_try: F.wbTry }) });
    // 보내는 사이에 효과·마스크가 바뀌었으면 이 그림은 보이지 않고 새로 요청한다(이전 설정 결과가 최신 화면을 덮지 않게)
    if (sig() !== sent) { stale = true; return; }
    apply(v, { meta: false });
    const fr = v.frame, t = fr.made_at;
    const c = fr.cache;
    $('perfHint').textContent = `보정 프레임 ${Math.round(performance.now() - t0)}ms${c ? ` · ${c.result_hit ? '결과 재사용' : `디코드 ${c.frames_decoded}장(새 ffmpeg ${c.decode_spawns})·PNG ${c.png_encodes ?? c.png_spawns}`} · 캐시 ${c.cache_mb}MB` : ''}`;
    const sar = (fr.sample_aspect_ratio || '1:1').split(':').map(Number);
    const ar = `${fr.width * (sar[0] / sar[1] || 1)} / ${fr.height}`;
    setViewerAr(ar);
    $('viewerEmpty').style.display = 'none';
    $('pviewerEmpty').style.display = 'none';
    $('srcImg').src = `/api/restore/image/orig?t=${t}`;
    if (!playing && !vplay && fr.frame === F.frame) $('srcImg').decode().catch(() => {}).then(() => { if (!playing && !vplay && S.frame?.frame === F.frame) liveVideo(false); });
    $('frameImg').dataset.orig = `/api/restore/image/orig?t=${t}`;
    $('frameImg').dataset.processed = `/api/restore/image/processed?t=${t}`;
    $('frameImg').dataset.matte = fr.matte ? `/api/restore/image/matte?t=${t}` : '';
    $('frameImg').dataset.origGeom = fr.geometry === 'stabilized' ? `/api/restore/image/orig_geom?t=${t}` : '';
    showView();
    // 미리보기에서 빠진 효과(D-079): 엄격한 렌더는 실패하는 설정 — 일부가 빠진 화면을 전체 적용 결과로 보이지 않게
    const skipped = (fr.skipped || []).map((x) => `${FX_LABEL[x.effect] || x.effect}(${x.code})`);
    status($('frStatus'), (fr.wb_try ? '화이트밸런스 제안 미리보기(저장 안 됨) · ' : '') + (fr.applied ? `처리: ${fr.steps.map((s) => s.split(' ')[0].replace('nrs-', '')).join(' → ')}${fr.interlaced ? ' · 인터레이스' : ''}` : '영상 효과 꺼짐 — 처리 = 원본') + (skipped.length ? ` · ⚠ 빠진 효과: ${skipped.join(', ')} — 이 화면은 전체 적용 결과가 아니며 렌더는 실패합니다` : ''), skipped.length ? 'err' : fr.applied ? 'ok' : '');
    renderRecBadge();
  } catch (e) {
    // 더 새 요청에 밀렸거나(SUPERSEDED) 파일이 바뀌어 취소된 요청은 오류가 아니다
    if (!['SUPERSEDED', 'CANCELLED', 'STALE'].includes(e.code)) status($('frStatus'), e.message, 'err');
  } finally {
    F.inflight = false;
    if (F.want != null && (F.want !== S.frame?.frame || stale)) { const w = F.want; F.want = null; loadFrame(w); } else if (stale) loadFrame(F.frame); else F.want = null;
  }
}
// 레코더 표시(D-079): 흔들림 보정 화면은 원본과 좌표가 다르다 — 마스크·카드는 소스 모니터(원본)에서 편집, 분할 비교는 같은 기하 변환을 한 원본과
const FX_LABEL = { white_balance: '화이트밸런스', 'white_balance.person': '화이트밸런스 인물 우선', masked_exposure: '인물 노출', stabilize: '흔들림', video_denoise: '노이즈' };
function renderRecBadge() {
  const fr = S.frame, b = $('recBadge');
  const skipped = (fr?.skipped || []).length;
  const txt = !fr ? '' : skipped ? '⚠ 일부 효과 빠짐 — 전체 적용 결과 아님' : F.view === 'matte' ? '매트: 원본 좌표' : F.view === 'split' && fr.geometry === 'stabilized' ? '분할: 왼쪽 = 원본에 같은 흔들림 변환만' : fr.geometry === 'stabilized' ? '흔들림 보정 화면 · 편집은 소스 모니터(원본)에서' : '';
  b.textContent = txt;
  b.style.display = txt ? '' : 'none';
  b.style.top = 'auto'; b.style.bottom = '8px';
}
function showView() {
  const img = $('frameImg');
  if (!img.dataset.orig) return;
  const matte = F.view === 'matte' && img.dataset.matte;
  img.src = matte ? img.dataset.matte : F.view === 'orig' ? img.dataset.orig : img.dataset.processed;
  $('wipe').style.display = F.view === 'split' ? 'block' : 'none';
  $('wipePos').style.display = F.view === 'split' ? '' : 'none';
  renderRecBadge();
  if (F.view === 'split') {
    $('wipeImg').src = img.dataset.origGeom || img.dataset.orig;
    $('wipeImg').style.width = $('pviewer').clientWidth + 'px';
    $('wipe').style.width = $('wipePos').value + '%';
  }
  if (!$('pRecorder').classList.contains('wavemode')) [...$('vab').children].forEach((b) => b.classList.toggle('on', b.dataset.k === F.view));
}
$('vab').onclick = (e) => {
  const k = e.target.dataset.k;
  if (!k) return;
  if (k === 'wave') {
    $('pRecorder').classList.add('wavemode');
    [...$('vab').children].forEach((b) => b.classList.toggle('on', b.dataset.k === 'wave'));
    requestAnimationFrame(() => { specCache = {}; drawAll(); });
    return;
  }
  $('pRecorder').classList.remove('wavemode');
  const needReload = (k === 'matte') !== (F.view === 'matte');
  F.view = k;
  if (needReload) loadFrame(F.frame); else showView();
};
$('wipePos').oninput = showView;
$('fNum').onchange = () => loadFrame(Number($('fNum').value));
$('fPrev').onclick = () => loadFrame(F.frame - 1);
$('fNext').onclick = () => loadFrame(F.frame + 1);
// 소스 모니터 스크럽: 끄는 동안은 영상(프록시)으로 바로 보이고 처리 프레임은 뒤따른다(요청 1개 + 마지막 위치 병합 — loadFrame)
$('fScrub').addEventListener('input', () => { if (playing || vplay) { stopVideoOnly(); stop(); } loadFrame(Number($('fScrub').value)); });
// 세로 도구(복구): 키보드 I / O / ← / → / Space와 같은 동작
function setWorkIn() { if (!S.project) return; T.in = T.t; if (T.out <= T.in || T.out - T.in > 60) T.out = Math.min(duration(), T.in + 10); updateWork(); }
function setWorkOut() { if (!S.project) return; T.out = T.t; if (T.out <= T.in) T.in = Math.max(0, T.out - 10); if (T.out - T.in > 60) T.in = T.out - 60; updateWork(); }
$('rtIn').onclick = setWorkIn;
$('rtOut').onclick = setWorkOut;
$('rtPrev').onclick = () => { if (hasVideo()) loadFrame(F.frame - 1); };
$('rtNext').onclick = () => { if (hasVideo()) loadFrame(F.frame + 1); };
$('rtPlay').onclick = () => togglePlay();

// 효과 값 전송(효과별로 모아서 0.3초 뒤)
const fxPending = {};
let fxTimer = null;
function queueFx(id, p) { fxPending[id] = { ...fxPending[id], ...p }; clearTimeout(fxTimer); fxTimer = setTimeout(flushExpo, 300); }
async function flushExpo() {
  clearTimeout(fxTimer);
  let sent = false;
  for (const id of Object.keys(fxPending)) {
    const p = fxPending[id];
    delete fxPending[id];
    await sendFx(id, { params: p }, false);
    sent = true;
  }
  if (sent) loadFrame(F.frame);
}
async function sendFx(id, body, reload = true) {
  try {
    const v = await api('/api/restore/filter', { id, ...body });
    apply(v, { meta: false });
    status($('fxStatus'), '영상 효과 설정을 바꿨습니다(저장 전).');
    if (body.enabled && /\.(mov|mxf|wav)$/i.test($('outPath').value)) $('outPath').value = $('outPath').value.replace(/\.[^.\\]+$/, '.mkv');
    if (reload) loadFrame(F.frame);
    if (id === 'stabilize') updateStabPlan();
  } catch (e) {
    status($('fxStatus'), e.message, 'err');
    apply(await api('/api/restore/state?light=1'), { meta: false });
  }
}
let stabPlanSeq = 0;
async function updateStabPlan() {
  const seq = ++stabPlanSeq, canvas = $('stabGraph'), ctx = canvas.getContext('2d');
  if (!fxOf('stabilize')?.params.analysis) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    $('stabSummary').textContent = '분석 전';
    return;
  }
  try {
    const plan = await api('/api/restore/stab/plan', {});
    if (seq !== stabPlanSeq) return;
    const w = Math.max(100, Math.round(canvas.clientWidth * devicePixelRatio)), h = Math.round(130 * devicePixelRatio);
    canvas.width = w; canvas.height = h;
    ctx.fillStyle = '#171b22'; ctx.fillRect(0, 0, w, h);
    const pts = plan.points, end = pts.at(-1)?.[0] || 1;
    for (const [axis, cols] of [[0, [1, 3]], [1, [2, 4]]]) {
      const vals = pts.flatMap((p) => cols.map((c) => p[c]));
      const lo = Math.min(...vals), hi = Math.max(...vals), span = Math.max(1, hi - lo);
      const top = (axis * 65 + 8) * devicePixelRatio, height = 49 * devicePixelRatio;
      ctx.strokeStyle = '#3b4350'; ctx.beginPath(); ctx.moveTo(0, top + height); ctx.lineTo(w, top + height); ctx.stroke();
      cols.forEach((col, j) => {
        ctx.strokeStyle = j ? '#3fc4b0' : '#f0a040'; ctx.lineWidth = devicePixelRatio;
        ctx.beginPath();
        pts.forEach((p, i) => { const x = (p[0] / end) * (w - 1), y = top + (1 - (p[col] - lo) / span) * height;
          if (i === 0 || p[5]) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
        ctx.stroke();
      });
    }
    $('stabSummary').textContent = `필요 크롭 ${plan.crop_pct}%(확대 ×${(plan.zoom || 1).toFixed(3)}) · ${plan.units === 'field' ? '필드별' : '프레임별'} 분석 · 장면 구간 ${plan.segments}개`;
    const x = plan.excluded, hr = plan.headroom, fr = (rs) => rs.map(([a, b]) => `${a}~${b}`).join(', ');
    setHtml($('sPlanInfo'), !['nrs-stabilize-2', 'nrs-stabilize-3', 'nrs-stabilize-4'].includes(plan.algorithm) ? '' : [
      x && `보정 제외 — 자동(의도한 동작): ${x.auto.length ? fr(x.auto) : '없음'} · 수동: ${x.manual.length ? fr(x.manual) : '없음'}${x.long_fail.length ? ` · 분석 실패(보정 해제): ${fr(x.long_fail)}` : ''}${x.bridged_fail.length ? ` · 짧은 분석 실패 이어 붙임: ${fr(x.bridged_fail)}` : ''}`,
      hr && (hr.protect ? `헤드룸 보호: 검출 ${hr.auto} · 직접 지정 ${hr.manual} · 확인 불가 ${hr.unknown}${hr.absent ? ` · 사람 없음 확인 ${hr.absent}` : ''}${plan.units === 'field' ? '(필드)' : '(프레임)'}${hr.original_cut ? ` · <b>원본부터 머리가 잘린 곳 ${hr.original_cut}</b>(더 자르지 않음)` : ''} · <b>헤드룸 때문에 보정을 줄인 곳 ${hr.limited}</b>${hr.violations ? ` · <span style="color:#f1867b">지킬 수 없는 곳 ${hr.violations} — 최대 크롭을 낮추세요</span>` : ''}${hr.worst_margin_px != null ? ` · 머리 위 여유(원본 대비 최악) ${hr.worst_margin_px >= -1e-6 ? '줄지 않음' : `<span style="color:#f1867b">${hr.worst_margin_px}px</span>${plan.algorithm === 'nrs-stabilize-2' ? ' — v2는 높이 0.2%까지 허용, v3로 바꾸면 자르지 않음' : ''}`}` : ''}${hr.unknown ? ' · 확인 불가 구간은 위 가장자리를 자르지 않아 세로 보정이 거의 없습니다' : ''}${plan.heads_error ? ` · 얼굴 검출 실패: ${esc(plan.heads_error)}` : ''}` : '<span style="color:#f1867b">헤드룸 보호 꺼짐</span>'),
    ].filter(Boolean).map((t) => `<div>${t}</div>`).join(''));
  } catch (e) { if (seq === stabPlanSeq) $('stabSummary').textContent = e.message; }
}
$('eEnabled').onchange = () => sendFx('masked_exposure', { enabled: $('eEnabled').checked, ...($('eEnabled').checked && expoFilter().params.region_mode == null && { params: { region_mode: 'fixed', region_frame: F.frame, reference_frame: F.frame, adaptation_sec: 1.5 } }) });
$('eFixed').onchange = () => sendFx('masked_exposure', { params: { region_mode: $('eFixed').checked ? 'fixed' : 'dynamic', region_frame: F.frame, reference_frame: F.frame, adaptation_sec: Number($('eAdaptation').value) || 1.5 } });
$('eSetReference').onclick = () => sendFx('masked_exposure', { params: { region_frame: expoFilter().params.region_frame ?? expoFilter().params.reference_frame ?? F.frame, reference_frame: F.frame } });
$('eAdaptation').onchange = () => sendFx('masked_exposure', { params: { adaptation_sec: Number($('eAdaptation').value) } });
$('eAlgo').onchange = () => sendFx('masked_exposure', { params: { algorithm: $('eAlgo').value } });
$('eAssume').onchange = () => sendFx('masked_exposure', { params: { assume_transfer: $('eAssume').checked ? 'bt709' : null } });
$('dEnabled').onchange = () => sendFx('video_denoise', { enabled: $('dEnabled').checked });
$('dAlgo').onchange = () => sendFx('video_denoise', { params: { algorithm: $('dAlgo').value } });
$('dRadius').onchange = () => sendFx('video_denoise', { params: { temporal_radius: Number($('dRadius').value) } });
$('sEnabled').onchange = () => sendFx('stabilize', { enabled: $('sEnabled').checked });
$('sAlgo').onchange = () => sendFx('stabilize', { params: { algorithm: $('sAlgo').value } });
$('sHeadroom').onchange = () => { sendFx('stabilize', { params: { headroom_protect: $('sHeadroom').checked } }); };
$('sAbsent').onchange = () => sendFx('stabilize', { params: { heads_absent: $('sAbsent').checked } });
$('sAutoIntent').onchange = () => sendFx('stabilize', { params: { auto_intent: $('sAutoIntent').checked } });
$('sExAdd').onclick = () => {
  const v0 = S.info?.video[0]; if (!v0) return;
  const fps = v0.fps_num / v0.fps_den, a = Math.max(0, Math.round(T.in * fps)), b = Math.max(a, Math.round(T.out * fps) - 1);
  const cur = fxOf('stabilize')?.params.exclude_ranges || [];
  sendFx('stabilize', { params: { exclude_ranges: [...cur, [a, b]].sort((p, q) => p[0] - q[0]) } });
};
$('sExBox').onclick = (e) => { const i = e.target.dataset.sx; if (i === undefined) return; const cur = fxOf('stabilize')?.params.exclude_ranges || []; sendFx('stabilize', { params: { exclude_ranges: cur.filter((_, j) => j !== Number(i)) } }); };
// 프리셋(D-070): 어깨에 메고 걷기 — 평활 3초, 세로 보정 강화 100, 최대 크롭 12%. 분석이 있으면 바로 켠다
$('stabPresetSmooth').onclick = async () => {
  const stab = S.project?.clips[0].filters.find((x) => x.id === 'stabilize');
  const ready = !!stab?.params.analysis;
  await sendFx('stabilize', { params: { algorithm: 'nrs-stabilize-4', mode: 'smooth', smoothing: 3, vertical: 100, max_crop: 12 }, ...(ready ? { enabled: true } : {}) });
  if (!ready) status($('fxStatus'), '프리셋 값을 넣었습니다. 흔들림 분석을 먼저 실행한 뒤 "흔들림 보정 사용"을 켜세요.');
};
$('sMode').onchange = () => sendFx('stabilize', { params: { mode: $('sMode').value } });
$('stabCancel').onclick = () => api('/api/restore/stab/cancel', {}).then((v) => apply(v, { meta: false }));
$('wEnabled').onchange = () => sendFx('white_balance', { enabled: $('wEnabled').checked });
$('wAssume').onchange = () => sendFx('white_balance', { params: { assume_color: $('wAssume').checked ? 'bt709' : null } });
$('wAlgo').onchange = () => sendFx('white_balance', { params: { algorithm: $('wAlgo').value } });
$('wbBlocks').onclick = (e) => {
  const pick = e.target.dataset.pick, edit = e.target.dataset.edit;
  if (pick) { F.pick = F.pick?.owner === pick && F.pick.type === 'neutral' ? null : { type: 'neutral', owner: pick }; renderExpoPanel(); if (F.pick) window.Layout?.reveal('src', 'src'); }
  if (edit) setTarget(edit);
};

// ---------------------------------------------------------------- 화이트밸런스 v3(D-078): 블록 표시 · 기준 카드 · 제안
const W3 = { card: null, prop: null }; // card: { owner, box }, prop: { owner, kind: 'card'|'auto', m(측정), patch: { reference, look, strength } }
const r1w = (v) => Math.round(v * 10) / 10;
function renderWbBlocks(wb) {
  const v3 = wb.params.algorithm === 'nrs-white-balance-3';
  document.querySelectorAll('#wbBlocks .v3only').forEach((e) => (e.style.display = v3 ? '' : 'none'));
  document.querySelectorAll('#wbBlocks .v2only').forEach((e) => (e.style.display = v3 ? 'none' : ''));
  $('wbb_person').style.display = v3 ? '' : 'none';
  for (const b of WB_BLOCKS) {
    const blk = wbBlock(b), hasRef = v3 && !!blk?.reference?.needed;
    const exists = b === 'global' || b === 'person' || !!blk;
    $('wbp_' + b).style.display = exists && !hasRef ? '' : 'none';
    $('wbref_' + b).style.display = hasRef ? '' : 'none';
    if ($('wbx_' + b)) $('wbx_' + b).style.display = exists && b !== 'global' ? '' : 'none';
    if ($('key_' + b)) $('key_' + b).style.display = blk ? '' : 'none';
    const card = document.querySelector(`[data-card="${b}"]`), pick = document.querySelector(`[data-pick="${b}"]`);
    if (card) card.disabled = !exists;
    if (pick) pick.disabled = !exists;
    if (b.startsWith('wb')) $('wbh_' + b).textContent = blk ? '' : '마스크가 없습니다. "마스크 편집"을 누르고 소스 모니터에 영역을 그리세요.';
    if (!exists) continue;
    fillParams('w' + b, WPARAMS, blk);
    if (b !== 'global') fillParams('x' + b, XPARAMS, { feather: 30, expand: 20, mix: 100, ...blk });
    if (hasRef) {
      const r = blk.reference, t = wbTotal(blk);
      setHtml($('wbri_' + b), `기준: ${r.box ? `기준 카드(프레임 ${r.frame})` : `자동 추정(프레임 ${r.frame})`} · 측정 신뢰도 ${({ high: '높음', medium: '보통', low: '낮음', auto: '자동 — 낮게 봄' })[r.confidence] || r.confidence}${r.n_valid ? ` · 유효 ${r.n_valid}픽셀` : ''}<br>중립까지 필요: 색온도 ${r.needed.temperature} · 틴트 ${r.needed.tint} → <b>적용 보정 색온도 ${r1w(t.temperature)} · 틴트 ${r1w(t.tint)}</b> <span class="hint">(상대값, 켈빈 아님${b !== 'global' ? ' · 원본 대비 이 영역 전체 — 기본 보정과 중복되지 않게 차이만 더함' : ''})</span>`);
      fillParams('l' + b, LPARAMS, { look_temperature: blk.look?.temperature || 0, look_tint: blk.look?.tint || 0, strength: blk.strength ?? 100 });
    }
  }
  if (v3) {
    const pb = wbBlock('person'), face = S.project?.masks.find((m) => m.id === 'face1');
    $('wPerson').checked = !!pb.enabled;
    $('wPersonMsg').innerHTML = !face ? '<span style="color:#f1867b">얼굴 마스크가 없습니다 — 인물 노출 탭의 "얼굴 찾기"나 플레이어의 "인물" 마스크로 대상 인물 한 명을 지정하세요. 그 전에는 기본 보정만 씁니다.</span>'
      : `대상: 얼굴 마스크(face1${face.lost_ranges?.length ? ` · 추적 유실 ${face.lost_ranges.length}구간은 보정을 줄여 끔` : ''}). 얼굴은 흰색 기준이 아닙니다 — 기준 카드는 그 사람과 같은 빛을 받는 흰 셔츠·종이 등에 놓거나, 직접 미세 조정하세요.`;
  }
  renderWbProp();
}
function renderWbProp() {
  const box = $('wbProp'), cardBox = $('wbCard');
  if (!box) return;
  if (W3.card) {
    cardBox.style.display = '';
    const [W, H] = frameSize(), px = CardGeom.pixels(W3.card.box, W, H);
    setHtml($('wbCardInfo'), `<b>${WB_TITLE[W3.card.owner]}</b> 기준 카드 · 프레임 ${F.frame} · 상자 ${px.x1 - px.x0}×${px.y1 - px.y0}px (${px.x0},${px.y0})`);
  } else cardBox.style.display = 'none';
  const P = W3.prop;
  if (!P) { box.style.display = 'none'; return; }
  box.style.display = '';
  const m = P.m, sw = (c) => (c ? `<span class="swatch" style="background:rgb(${c.map((v) => Math.round(v * 255)).join(',')})"></span>` : '');
  let html = `<div class="sect">제안 — ${WB_TITLE[P.owner]} <span class="hint">(아직 저장 안 됨)</span></div>`;
  if (P.kind === 'card' && !m.ok) {
    html += `<div style="color:#f1867b">${esc(m.reason || m.warnings?.[0]?.message || '측정할 수 없습니다.')}</div><div class="hint">이전 설정을 그대로 둡니다. 다른 기준 영역을 지정하세요.</div>`;
  } else if (!P.patch) {
    html += `<div>${esc(P.explain || '')}</div>`;
  } else {
    const t = wbTotal(P.patch);
    if (m?.swatch) html += `<div class="row" style="gap:10px;margin:4px 0">${sw(m.swatch.measured)} 측정색 ${sw(m.swatch.proposed)} 보정 후 예상 ${sw(m.swatch.neutral)} 완전 중립 <span class="hint">(화면 견본 — 출력에 들어가지 않음, 색은 참고)</span></div>`;
    html += `<div class="small">${P.kind === 'card' ? `측정 신뢰도 <b>${({ high: '높음', medium: '보통' })[m.confidence] || m.confidence}</b> — 유효 ${m.n_valid}/${m.n_total}픽셀, 흩어짐 ${m.spread}, 프레임 ${m.frames_used}장. 통계가 좋다는 뜻일 뿐 그 물체가 실제 흰색·회색이라는 증명은 아닙니다.` : esc(P.explain || '')}</div>`;
    html += `<div class="small">중립까지 필요: 색온도 ${P.patch.reference.needed.temperature} · 틴트 ${P.patch.reference.needed.tint} → 적용 보정 <b>색온도 ${r1w(t.temperature)} · 틴트 ${r1w(t.tint)}</b> <span class="hint">(상대값, 켈빈 아님)</span>${m?.predicted_clip_pct != null ? ` · 이 프레임 새 잘림 ${m.predicted_clip_pct}%` : ''}</div>`;
    html += `<div id="wbPropL"></div><div class="row" style="margin-top:6px"><button class="btn small" id="wbTry">미리보기</button><button class="btn small primary" id="wbApply">적용</button><button class="btn small" id="wbPropClose">닫기</button></div>`;
  }
  if (m?.warnings?.length || P.warnings?.length) html += `<div class="warnlist">${[...(m?.warnings || []), ...(P.warnings || [])].map((w) => `<div>${esc(w.message)}</div>`).join('')}</div>`;
  if (!P.patch) html += `<div class="row"><button class="btn small" id="wbPropClose">닫기</button></div>`;
  setHtml(box, html);
  if (P.patch) {
    buildParams($('wbPropL'), 'p', LPARAMS, (k, v) => { Object.assign(P.patch, lookPatch(P.patch, k, v)); renderWbProp(); if (F.wbTry) tryWb(); });
    fillParams('p', LPARAMS, { look_temperature: P.patch.look.temperature, look_tint: P.patch.look.tint, strength: P.patch.strength });
    $('wbTry').onclick = tryWb;
    $('wbApply').onclick = applyWbProp;
  }
  $('wbPropClose').onclick = closeWbProp;
}
// 제안을 해당 블록 값으로 바꾼 WB 변경분(저장 안 한 미리보기·적용 공용)
function wbPatchFor(owner, patch) {
  const p = fxOf('white_balance').params;
  if (owner === 'global') return { ...patch };
  if (owner === 'person') return { person: { feather: 30, expand: 20, mix: 100, ...(p.person || {}), enabled: true, ...patch } };
  return { regions: (p.regions || []).map((r) => (r.mask_id === owner ? { ...r, ...patch } : r)) };
}
function tryWb() { if (!W3.prop?.patch) return; F.wbTry = wbPatchFor(W3.prop.owner, W3.prop.patch); loadFrame(F.frame); }
async function applyWbProp() {
  const P = W3.prop;
  if (!P?.patch) return;
  F.wbTry = null;
  await sendFx('white_balance', { enabled: true, params: wbPatchFor(P.owner, P.patch) });
  W3.prop = null; W3.card = null;
  drawMask();
  renderWbProp();
  renderExpoPanel();
  status($('fxStatus'), `${WB_TITLE[P.owner]}에 적용했습니다(저장 전). 같은 기준을 다시 재도 값이 쌓이지 않습니다.`, 'ok');
}
function closeWbProp() { W3.prop = null; W3.card = null; if (F.wbTry) { F.wbTry = null; loadFrame(F.frame); } drawMask(); renderWbProp(); }
function startCard(owner) {
  if (!S.frame) return status($('fxStatus'), '먼저 플레이어에 프레임을 띄우세요.', 'err');
  const [W, H] = frameSize();
  W3.card = { owner, box: W3.card?.box || CardGeom.initial([0.5, 0.5], W, H) };
  W3.prop = null;
  setTarget(F.target); // 플레이어로
  drawMask();
  renderWbProp();
}
async function measureCard() {
  if (!W3.card) return;
  try {
    status($('fxStatus'), '기준 측정 중…');
    const { measurement: m } = await api('/api/restore/wb/measure', { frame: F.frame, box: W3.card.box, target: W3.card.owner });
    W3.prop = { owner: W3.card.owner, kind: 'card', m, patch: m.ok ? structuredClone(m.proposal) : null };
    status($('fxStatus'), m.ok ? '측정했습니다. 현장 색감·강도를 맞추고 미리보기로 확인한 뒤 적용하세요.' : '측정 근거가 부족합니다 — 이전 설정은 그대로입니다.', m.ok ? 'ok' : 'err');
  } catch (e) { status($('fxStatus'), e.message, 'err'); }
  renderWbProp();
}
$('wbBlocks').addEventListener('click', (e) => {
  const c = e.target.dataset.card, u = e.target.dataset.unref;
  if (c) startCard(c);
  if (u) { const blk = wbBlock(u), t = wbTotal(blk); setWbBlock(u, { reference: null, look: null, strength: null, temperature: r1w(t.temperature), tint: r1w(t.tint) }); }
});
// 카드 그리기·끌기(측정용 오버레이 — 프레임 그림·출력에 들어가지 않음)
function drawCard(add) {
  if (!W3.card) return;
  const b = W3.card.box;
  add('rect', { x: b[0], y: b[1], width: b[2], height: b[3], fill: 'none', stroke: '#ffffff', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' });
  add('rect', { x: b[0], y: b[1], width: b[2], height: b[3], fill: 'none', stroke: '#000000', 'stroke-width': 1, 'stroke-dasharray': '4 4', 'vector-effect': 'non-scaling-stroke' });
  const r = $('maskSvg').getBoundingClientRect(), hw = r.width ? 6 / r.width : 0.006, hh = r.height ? 6 / r.height : 0.01;
  for (const [x, y] of CardGeom.corners(b)) add('rect', { x: x - hw, y: y - hh, width: 2 * hw, height: 2 * hh, fill: '#ffffff', stroke: '#000', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' });
}
function cardPointer(e, p0) {
  const b0 = W3.card.box, r = $('maskSvg').getBoundingClientRect();
  const corner = CardGeom.corners(b0).findIndex(([x, y]) => Math.abs((x - p0[0]) * r.width) <= 9 && Math.abs((y - p0[1]) * r.height) <= 9);
  let onMove;
  if (corner >= 0) onMove = (p) => { W3.card.box = CardGeom.resize(b0, corner, p); };
  else if (CardGeom.inside(b0, p0)) onMove = (p) => { W3.card.box = CardGeom.move(b0, p[0] - p0[0], p[1] - p0[1]); };
  else { const [W, H] = frameSize(); W3.card.box = CardGeom.initial(p0, W, H); drawMask(); renderWbProp(); return; }
  const mv = (ev) => { onMove(svgPoint(ev)); drawMask(); renderWbProp(); };
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
}
$('wbMeasure').onclick = measureCard;
$('wbCardClose').onclick = closeWbProp;

// ---------------------------------------------------------------- 마스크 (소스 모니터에서 그린다)
function setTarget(id) {
  F.target = id;
  F.building = null;
  const m = maskObj();
  if (m && maskFamily(F.mtype) !== m.type) F.mtype = m.type;
  if (F.view === 'matte') loadFrame(F.frame);
  renderExpoPanel();
  window.Layout?.reveal('src', 'src'); // 마스크·카드·클릭 지점은 소스(원본) 모니터에서 — 효과 컨트롤 탭이 앞에 있으면 바꾼다
  focusPanel('pPlayer');
}
$('mTarget').onclick = (e) => { const id = e.target.dataset.id; if (id) setTarget(id); };
async function sendMask(body) {
  try {
    apply(await api('/api/restore/mask', { id: F.target, ...body, reference_frame: F.frame }), { meta: false });
    loadFrame(F.frame);
  } catch (e) {
    status($('frStatus'), e.message, 'err');
  }
}
// 현재 프레임에 키프레임 저장(같은 프레임이면 교체)
function commitShape(type, shape) {
  const m = maskObj();
  const keep = m && m.type === type ? m.keyframes.filter((k) => k.frame !== F.frame) : [];
  sendMask({ type, keyframes: [...keep, { ...shape, frame: F.frame }] });
}
$('mType').onclick = (e) => {
  const t = e.target.closest('button')?.dataset.m;
  if (!t || t === F.mtype) return;
  const change = maskObj() && maskFamily(t) !== maskObj().type;
  if (change && !confirm('마스크 종류를 바꾸면 지금 키프레임이 모두 지워집니다. 계속할까요?')) return;
  F.mtype = t; F.building = null;
  if (change) sendMask({ remove: true }); else renderExpoPanel();
};
$('mClear').onclick = () => { if (maskObj() && confirm(`${MASK_LABEL[F.target]} 마스크와 키프레임을 모두 지울까요?${F.target !== 'face1' ? ' (이 영역의 화이트밸런스 값도 지워집니다)' : ''}`)) sendMask({ remove: true }); F.building = null; drawMask(); };
$('kfDel').onclick = () => delKeyframe(F.frame);
function delKeyframe(fr) {
  const m = maskObj();
  if (!m) return;
  const ks = m.keyframes.filter((k) => k.frame !== fr);
  sendMask(ks.length ? { type: m.type, keyframes: ks } : { remove: true });
}
const svgNS = 'http://www.w3.org/2000/svg';
function drawMask() {
  const svg = $('maskSvg');
  svg.setAttribute('viewBox', '0 0 1 1');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.innerHTML = '';
  svg.style.cursor = F.pick ? 'copy' : 'crosshair';
  const add = (tag, attrs) => { const el = document.createElementNS(svgNS, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); svg.appendChild(el); return el; };
  const style = (id, active, dashed) => ({ fill: active ? 'rgba(88,149,236,0.08)' : 'none', stroke: active ? MASK_COLOR[id] : 'rgba(200,200,200,0.5)', 'stroke-width': active ? 1.5 : 1, 'vector-effect': 'non-scaling-stroke', ...(dashed ? { 'stroke-dasharray': '5 4' } : {}) });
  const handle = (x, y) => add('rect', { x: x - 0.006, y: y - 0.01, width: 0.012, height: 0.02, fill: MASK_COLOR[F.target] });
  const shapeEl = (type, shape, st) => (type === 'ellipse' ? ellipseEl(add, shape, st) : add('polygon', { ...st, points: shape.points.map((p) => p.join(',')).join(' ') }));
  for (const m of S.project?.masks || []) if (m.id !== F.target) shapeEl(m.type, shapeAt(m, F.frame), style(m.id, false, false));
  drawCard(add);
  if (F.building) {
    add('polyline', { ...style(F.target, true, true), fill: 'none', points: F.building.map((p) => p.join(',')).join(' ') });
    F.building.forEach((p) => handle(...p));
    return;
  }
  const m = maskObj();
  const shape = F.drag?.shape || (m && shapeAt(m, F.frame));
  if (!shape) return;
  const type = F.drag?.type || m.type;
  featherBand(type, shape, add);
  shapeEl(type, shape, style(F.target, true, !m?.keyframes.some((k) => k.frame === F.frame))); // 보간된 모양은 점선
  if (type === 'polygon') shape.points.forEach((p) => handle(...p));
  const box = svg.getBoundingClientRect();
  if (type === 'ellipse' && box.width > 0 && box.height > 0) { // 회전 손잡이: 위쪽 축 끝에서 바깥으로(화면이 아직 배치되지 않았으면 건너뜀)
    const [W, H] = frameSize(), [hx, hy] = MaskGeom.handle(shape, W, H, ROT_GAP * W / box.width);
    const [tx, ty] = MaskGeom.handle(shape, W, H, 0);
    add('line', { x1: tx, y1: ty, x2: hx, y2: hy, stroke: MASK_COLOR[F.target], 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' });
    add('ellipse', { cx: hx, cy: hy, rx: 5 / box.width, ry: 5 / box.height, fill: MASK_COLOR[F.target], stroke: '#000', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke', class: 'rot' });
  }
}
// 회전한 타원: 픽셀 단위로 그리고 transform으로 회전·정규화(엔진과 같은 픽셀 공간 회전)
const ROT_GAP = 22; // 회전 손잡이까지 화면 픽셀
const frameSize = () => { const v = S.info?.video?.[0]; return [v?.width || 1920, v?.height || 1080]; };
function ellipseEl(add, s, st) {
  const [W, H] = frameSize();
  return add('ellipse', { ...st, cx: 0, cy: 0, rx: s.rx * W, ry: s.ry * H, transform: MaskGeom.transform(s, W, H) });
}
// Feather 범위 표시: 경계가 섞이기 시작하는 안쪽 선과 끝나는 바깥 선(확대/축소 포함). 다각형은 중심 기준 근사
function featherBand(type, shape, add) {
  const p = F.target === 'face1' ? expoFilter()?.params : (fxOf('white_balance')?.params.regions || []).find((r) => r.mask_id === F.target);
  const v = S.info?.video?.[0];
  if (!p || !v || !(p.feather > 0 || p.expand)) return;
  const st = { fill: 'none', stroke: MASK_COLOR[F.target], 'stroke-width': 1, 'stroke-opacity': 0.55, 'stroke-dasharray': '2 3', 'vector-effect': 'non-scaling-stroke' };
  for (const d of [(p.expand || 0) - (p.feather || 0) / 2, (p.expand || 0) + (p.feather || 0) / 2]) {
    const dx = d / v.width, dy = d / v.height;
    if (type === 'ellipse') {
      if (shape.rx + dx > 0 && shape.ry + dy > 0) ellipseEl(add, { ...shape, rx: shape.rx + dx, ry: shape.ry + dy }, st);
    } else {
      const xs = shape.points.map((q) => q[0]), ys = shape.points.map((q) => q[1]);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      const hw = (Math.max(...xs) - Math.min(...xs)) / 2 || 1e-6, hh = (Math.max(...ys) - Math.min(...ys)) / 2 || 1e-6;
      const sx = (hw + dx) / hw, sy = (hh + dy) / hh;
      if (sx > 0 && sy > 0) add('polygon', { ...st, points: shape.points.map(([x, y]) => `${cx + (x - cx) * sx},${cy + (y - cy) * sy}`).join(' ') });
    }
  }
}
function svgPoint(e) {
  const r = $('maskSvg').getBoundingClientRect();
  return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
}
function insideEllipse(s, p) { const [W, H] = frameSize(); return MaskGeom.inside(s, p, W, H); }
// 회전 손잡이 근처(화면 9픽셀 이내)인지
function onRotHandle(s, [x, y]) {
  const r = $('maskSvg').getBoundingClientRect(), [W, H] = frameSize();
  if (!(r.width > 0)) return false;
  const [hx, hy] = MaskGeom.handle(s, W, H, ROT_GAP * W / r.width);
  return Math.hypot((x - hx) * r.width, (y - hy) * r.height) <= 9;
}
// 회전 각도 정하기: 지금 프레임의 모양(보간된 모양이면 그 모양)에 키프레임으로 저장. 보간이 먼 쪽으로 돌지 않게 지금 각도에 이어지는 값으로
function setAngle(deg) {
  const m = maskObj();
  if (!m || m.type !== 'ellipse' || !Number.isFinite(deg)) return;
  const cur = shapeAt(m, F.frame);
  commitShape('ellipse', { cx: cur.cx, cy: cur.cy, rx: cur.rx, ry: cur.ry, angle: Math.round(MaskGeom.unwrap(cur.angle || 0, deg) * 10) / 10 });
}
$('mAngle').onchange = () => setAngle(Number($('mAngle').value));
$('mAngle0').onclick = () => setAngle(0);
function insidePoly(pts, [x, y]) {
  let ins = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) if (pts[i][1] > y !== pts[j][1] > y && x < ((pts[j][0] - pts[i][0]) * (y - pts[i][1])) / (pts[j][1] - pts[i][1]) + pts[i][0]) ins = !ins;
  return ins;
}
// 지점 고르기: 회색 지점(화이트밸런스) 또는 색 고르기(색상 범위 키). 엔진이 원본 프레임에서 값을 계산하고, 적용은 여기서 한다
async function pickPoint(p0) {
  const pick = F.pick;
  F.pick = null;
  if (pick.type === 'face') return runFace(p0);
  try {
    if (pick.type === 'neutral') {
      const { suggestion: s } = await api('/api/restore/neutral', { frame: F.frame, x: p0[0], y: p0[1] });
      if (pick.owner === 'global') queueFx('white_balance', { temperature: s.temperature, tint: s.tint });
      else setRegion(pick.owner, { temperature: s.temperature, tint: s.tint });
      status($('fxStatus'), `회색 지점(${s.x}, ${s.y}) → 색온도 ${s.temperature}, 틴트 ${s.tint}${s.warnings.length ? ' · ' + s.warnings.map((w) => w.message).join(' ') : ''}`, s.warnings.length ? 'err' : 'ok');
    } else {
      const { suggestion: s } = await api('/api/restore/colorkey', { frame: F.frame, x: p0[0], y: p0[1] });
      setKey(pick.owner, { enabled: true, hue: s.hue, hue_range: s.hue_range, sat_min: s.sat_min, luma_min: s.luma_min, luma_max: s.luma_max });
      status($('fxStatus'), `색 고르기(${s.x}, ${s.y}) → 색상 ${s.hue}°, 밝기 ${s.luma_min}~${s.luma_max}% — "매트 보기"로 선택 영역을 확인하세요.`, 'ok');
    }
  } catch (e) {
    status($('fxStatus'), e.message, 'err');
  }
  renderExpoPanel();
}
$('maskSvg').addEventListener('pointerdown', (e) => {
  if (!S.frame) return;
  e.preventDefault();
  const p0 = svgPoint(e);
  if (W3.card) return cardPointer(e, p0);
  if (F.pick) return pickPoint(p0);
  if (F.mtype === 'wand') return wandAt(p0);
  const m = maskObj();
  const cur = m && shapeAt(m, F.frame);
  let onMove, onUp;
  if (F.mtype === 'ellipse') {
    if (cur && m.type === 'ellipse' && onRotHandle(cur, p0)) {
      const [W, H] = frameSize(), a0 = MaskGeom.angleTo(cur, p0, W, H), base = cur.angle || 0;
      let prev = base; // 한 바퀴 넘게 돌려도 이어지게(±180에서 튀지 않게)
      onMove = (p, ev) => {
        prev = MaskGeom.unwrap(prev, base + MaskGeom.angleTo(cur, p, W, H) - a0); // 끈 만큼(손잡이 위치 기준)
        let a = prev;
        a = ev?.shiftKey ? Math.round(a / 15) * 15 : Math.round(a * 10) / 10;
        F.drag = { type: 'ellipse', shape: { ...cur, angle: a } };
        status($('frStatus'), `회전 ${MaskGeom.normalize(a)}°${ev?.shiftKey ? ' (15° 단위)' : ' · Shift: 15° 단위'}`);
      };
    } else if (cur && m.type === 'ellipse' && insideEllipse(cur, p0)) onMove = (p) => (F.drag = { type: 'ellipse', shape: { ...cur, cx: cur.cx + p[0] - p0[0], cy: cur.cy + p[1] - p0[1] } });
    else onMove = (p) => (F.drag = { type: 'ellipse', shape: { cx: (p0[0] + p[0]) / 2, cy: (p0[1] + p[1]) / 2, rx: Math.abs(p[0] - p0[0]) / 2, ry: Math.abs(p[1] - p0[1]) / 2, angle: 0 } });
    onUp = () => { const s = F.drag?.shape; F.drag = null; if (s && s.rx > 0.004 && s.ry > 0.004) commitShape('ellipse', s); else drawMask(); };
  } else {
    if (F.building) {
      const first = F.building[0];
      if (F.building.length >= 3 && Math.hypot(p0[0] - first[0], p0[1] - first[1]) < 0.02) { const pts = F.building; F.building = null; commitShape('polygon', { points: pts }); }
      else { F.building.push(p0); drawMask(); }
      return;
    }
    if (cur && m.type === 'polygon') {
      const vi = cur.points.findIndex((q) => Math.hypot(q[0] - p0[0], q[1] - p0[1]) < 0.02);
      if (vi >= 0) onMove = (p) => (F.drag = { type: 'polygon', shape: { points: cur.points.map((q, i) => (i === vi ? p : q)) } });
      else if (insidePoly(cur.points, p0)) onMove = (p) => (F.drag = { type: 'polygon', shape: { points: cur.points.map((q) => [q[0] + p[0] - p0[0], q[1] + p[1] - p0[1]]) } });
      else return;
      onUp = () => { const s = F.drag?.shape; F.drag = null; if (s) commitShape('polygon', s); else drawMask(); };
    } else {
      F.building = [p0];
      drawMask();
      status($('frStatus'), '다각형: 점을 클릭해 추가하고, 첫 점을 다시 클릭하면 닫힙니다 (Esc 취소).');
      return;
    }
  }
  const mv = (ev) => { onMove(svgPoint(ev), ev); drawMask(); };
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); onUp(); };
  addEventListener('pointermove', mv);
  addEventListener('pointerup', up);
});
function drawHisto() {
  const c = $('histo'), g = fitCanvas(c), h = S.frame?.histogram;
  g.clearRect(0, 0, c.width, c.height);
  if (!h) return;
  const max = Math.max(1, ...h.orig, ...h.processed);
  for (const [k, col] of [['orig', '#b0b0b0'], ['processed', '#5895ec']]) {
    g.beginPath();
    h[k].forEach((v, i) => { const x = (i / (h[k].length - 1)) * c.width, y = c.height - (v / max) * (c.height - 4); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.strokeStyle = col; g.lineWidth = 1.5 * (devicePixelRatio || 1); g.stroke();
  }
}

// ---------------------------------------------------------------- Lumetri 스코프
let scopeKind = 'waveform', scopeSrc = 'processed';
function setScopeKind(k) { scopeKind = k; drawScopes(); }
$('scopeKind').onclick = (e) => { const k = e.target.dataset.k; if (k) setScopeKind(k); };
$('scopeSrc').onclick = (e) => { const v = e.target.dataset.v; if (v) { scopeSrc = v; drawScopes(); } };
// 스코프는 스코프 탭이 보일 때만 서버에 요청한다(D-085) — 프레임마다 4종 × 원본/처리를 만들지 않는다. 같은 프레임·같은 종류면 다시 요청하지 않음
let scopeReq = 0, scopeKey = null;
function drawScopes() {
  if (mode !== 'restore' || !$('pPalette').querySelector('.vt[data-tab="scope"]').classList.contains('on')) return;
  [...$('scopeKind').children].forEach((b) => b.classList.toggle('on', b.dataset.k === scopeKind));
  [...$('scopeSrc').children].forEach((b) => b.classList.toggle('on', b.dataset.v === scopeSrc));
  const view = $('scopeView');
  view.className = 'scope ' + { waveform: 'wf', parade: 'par', vectorscope: 'vec', histogram: 'hist' }[scopeKind];
  view.querySelectorAll('.scale').forEach((e) => e.remove());
  const fr = S.frame;
  if (!fr) { $('scopeImg').removeAttribute('src'); $('scopeGrat').innerHTML = ''; scopeKey = null; return; }
  const key = `${fr.made_at}|${scopeSrc}|${scopeKind}`;
  if (key !== scopeKey) {
    scopeKey = key;
    const my = ++scopeReq, src = scopeSrc, kind = scopeKind;
    api('/api/restore/scope', { src, kind }).then((r) => {
      if (my !== scopeReq || r.made_at !== S.frame?.made_at) return;
      $('scopeImg').src = `/api/restore/image/${src}_${kind}?t=${r.made_at}`;
      const sm = r.summary;
      $('scopeInfo').textContent = `평균 휘도 ${sm.luma_mean_pct}% · 0% 아래 ${sm.below_black_pct}% · 100% 위 ${sm.above_white_pct}% · 평균 채도 ${sm.chroma_mean}${kind === 'vectorscope' ? ' · 점선 = 피부색 선(123°)' : ''} — 원본 Y'CbCr에서 계산(색 행렬 가정 없음)`;
    }).catch((e) => {
      if (my !== scopeReq) return;
      scopeKey = null;
      // 파일·프레임이 바뀌어 버린 이전 요청은 오류로 보이지 않는다 — 새 프레임이 오면 그 스코프를 다시 요청한다
      if (['STALE', 'CANCELLED', 'SUPERSEDED'].includes(e.code)) return;
      $('scopeInfo').textContent = e.message;
    });
  }
  const g = $('scopeGrat');
  g.innerHTML = '';
  const yOf = (v) => ((1.09 - v) / 1.16) * 100;
  if (scopeKind === 'waveform' || scopeKind === 'parade') {
    for (const [v, lbl] of [[1, '100'], [0.5, '50'], [0, '0']]) {
      const s = document.createElement('span');
      s.className = 'scale'; s.style.top = yOf(v) + '%'; s.textContent = lbl;
      view.appendChild(s);
    }
  } else if (scopeKind === 'vectorscope') {
    const r = (0.5 / 1.2) * 100, a = (123 * Math.PI) / 180;
    g.innerHTML = `<circle cx="50" cy="50" r="${r}" fill="none" stroke="#444" stroke-width="0.6"/><circle cx="50" cy="50" r="${r / 2}" fill="none" stroke="#333" stroke-width="0.5"/>
      <line x1="50" y1="${50 - r - 4}" x2="50" y2="${50 + r + 4}" stroke="#333" stroke-width="0.5"/><line x1="${50 - r - 4}" y1="50" x2="${50 + r + 4}" y2="50" stroke="#333" stroke-width="0.5"/>
      <line x1="50" y1="50" x2="${50 + Math.cos(a) * r * 1.1}" y2="${50 - Math.sin(a) * r * 1.1}" stroke="#d6a36a" stroke-width="0.6" stroke-dasharray="2 1.5"/>`;
  }
}

// ---------------------------------------------------------------- 타임라인 (FilmCraft식: 눈금자 · V1 · A1 · 재생 헤드)
const T = { t: 0, in: 0, out: 10, thumbs: [], sel: false, zoom: 1, scroll: 0 }; // 표시 배율·이동은 원본/작업 구간과 별개
function updateWork() {
  const d = duration();
  T.in = Math.max(0, Math.min(T.in, d));
  T.out = Math.max(T.in + 0.25, Math.min(T.out, d || T.in + 0.25));
  $('workInfo').textContent = S.project ? `${tcOf(T.in)} ~ ${tcOf(T.out)} (${(T.out - T.in).toFixed(1)}초)` : '—';
  drawTimeline();
  schedulePv();
}
function loadThumbs() {
  T.thumbs = (S.overview?.thumbs || []).map((th) => {
    const img = new Image();
    img.onload = drawTimeline;
    img.src = `/api/restore/thumb/${th.index}?t=${Date.now()}`;
    return { ...th, img };
  });
  drawTimeline();
}
function tlLayout(h) {
  const vid = hasVideo(), aud = !!source()?.metadata.has_audio;
  const ruler = 24, rest = h - ruler;
  const rows = [{ k: 'ruler', y: 0, h: ruler }];
  const na = aud ? Math.max(1, nChannels()) : 0;
  const vh = vid ? Math.round(rest * (na ? 0.4 : 1)) : 0;
  if (vid) rows.push({ k: 'V1', y: ruler, h: vh });
  for (let c = 0; c < na; c++) {
    const ah = Math.floor((rest - vh) / na);
    rows.push({ k: `A${c + 1}`, ch: c, y: ruler + vh + c * ah, h: ah });
  }
  return rows;
}
function drawTimeline() {
  const c = $('tlCanvas');
  if (!c) return;
  const g = fitCanvas(c), dpr = devicePixelRatio || 1;
  const W = c.width, H = c.height;
  g.clearRect(0, 0, W, H);
  const rows = tlLayout(H / dpr).map((r) => ({ ...r, y: r.y * dpr, h: r.h * dpr }));
  const heads = rows.map((r) => `<div style="height:${r.h / dpr}px" class="${r.k === 'ruler' ? '' : 'on'}">${r.k === 'ruler' ? '' : r.k}</div>`).join('');
  if (heads !== tlHeadsHtml) $('tlHeads').innerHTML = tlHeadsHtml = heads; // 같으면 DOM을 건드리지 않는다(레이아웃 재계산 방지)
  const d = duration();
  TimelineView.sync('tl', T, d);
  if (!S.project || !d) { g.fillStyle = '#9aa5b3'; g.font = `${13 * dpr}px "Malgun Gothic", sans-serif`; g.fillText('파일을 열면 클립이 표시됩니다.', 12 * dpr, H / 2); return; }
  const span = TimelineView.span(d, T.zoom);
  const x = (t) => TimelineView.toX(t, W, T, d);
  // 눈금자
  const ruler = rows[0];
  g.fillStyle = '#1d1d1d'; g.fillRect(0, 0, W, ruler.h);
  const fps = fpsOf() || 30;
  const steps = [1 / fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
  const step = steps.find((s) => (s / span) * W >= 85 * dpr) || 3600;
  g.strokeStyle = '#9aa5b3'; g.fillStyle = '#bdc5d0'; g.font = `${12 * dpr}px Consolas, monospace`; g.lineWidth = 1;
  for (let t = Math.floor(T.scroll / step) * step; t <= Math.min(d, T.scroll + span) + 1e-9; t += step) {
    const xx = Math.round(x(t)) + 0.5;
    g.beginPath(); g.moveTo(xx, ruler.h - 8 * dpr); g.lineTo(xx, ruler.h); g.stroke();
    g.fillText(tcOf(t), xx + 3 * dpr, 11 * dpr);
    for (let k = 1; k < 4; k++) { const sx = Math.round(x(t + (k * step) / 4)) + 0.5; if (sx < W) { g.beginPath(); g.moveTo(sx, ruler.h - 4 * dpr); g.lineTo(sx, ruler.h); g.stroke(); } }
  }
  // 작업 구간(I/O) — 미리듣기 범위
  g.fillStyle = '#6e6e6e'; g.fillRect(x(T.in), ruler.h - 5 * dpr, Math.max(2, x(T.out) - x(T.in)), 5 * dpr);
  for (const r of rows.slice(1)) {
    g.fillStyle = '#161616'; g.fillRect(0, r.y, W, r.h);
    g.fillStyle = '#000'; g.fillRect(0, r.y + r.h - 1, W, 1);
    const top = r.y + 3 * dpr, hh = r.h - 7 * dpr;
    if (r.k === 'V1') {
      g.fillStyle = '#4a2fb0'; g.fillRect(0, top, W, hh);
      // 썸네일
      const n = T.thumbs.length;
      if (n) {
        const ih = Math.max(1, hh - 14 * dpr), iw = Math.max(40 * dpr, ih * 16 / 9);
        for (let left = 0; left < W; left += iw) {
          const t = TimelineView.toTime(left + iw / 2, W, T, d);
          const th = T.thumbs.reduce((a, b) => Math.abs((a.time ?? 0) - t) <= Math.abs((b.time ?? 0) - t) ? a : b);
          if (th.img.complete && th.img.naturalWidth) g.drawImage(th.img, left, top + 12 * dpr, iw, ih);
        }
      }
      g.fillStyle = '#e6e6e6'; g.font = `${12 * dpr}px "Malgun Gothic", sans-serif`;
      g.fillText(source().path.split(/[\\/]/).pop(), 4 * dpr, top + 9 * dpr);
      // 마스크 키프레임(◆)
      const masks = S.project.masks || [];
      masks.forEach((m, mi) => {
        const yy = top + hh - 5 * dpr - mi * 9 * dpr;
        g.fillStyle = MASK_COLOR[m.id] || '#ccc';
        for (const k of m.keyframes) {
          const xx = x(frameTime(k.frame));
          g.beginPath(); g.moveTo(xx, yy - 4 * dpr); g.lineTo(xx + 4 * dpr, yy); g.lineTo(xx, yy + 4 * dpr); g.lineTo(xx - 4 * dpr, yy); g.closePath(); g.fill();
        }
      });
    } else if (r.k.startsWith('A')) {
      g.fillStyle = '#2f5a1c'; g.fillRect(0, top, W, hh);
      const pk = S.overview?.channel_peaks?.[r.ch] || (r.ch === 0 ? S.overview?.peaks : null);
      const mid = top + hh / 2;
      if (pk) {
        g.fillStyle = '#a6e08e';
        for (let px = 0; px < W; px++) {
          const p = pk[Math.floor(TimelineView.toTime(px, W, T, d) / d * pk.length)];
          if (!p) continue;
          const y1 = mid - p[1] * (hh / 2), y2 = mid - p[0] * (hh / 2);
          g.fillRect(px, y1, 1, Math.max(1, y2 - y1));
        }
      }
      const ap = chParams(r.ch);
      if (ap?.noise_profile) { g.fillStyle = '#4ea1ff'; g.fillRect(x(ap.noise_profile.start_sec), top, Math.max(2, x(ap.noise_profile.end_sec) - x(ap.noise_profile.start_sec)), 4 * dpr); }
      g.fillStyle = '#e34850';
      for (const b of ap?.bypass_ranges || []) g.fillRect(x(b.start_sec), top + hh - 4 * dpr, Math.max(2, x(b.end_sec) - x(b.start_sec)), 4 * dpr);
      if (S.preview) { g.strokeStyle = '#f0f04f'; g.lineWidth = 1 * dpr; g.strokeRect(x(S.preview.start), top + 1, x(S.preview.end) - x(S.preview.start), hh - 2); }
      g.fillStyle = '#e6e6e6'; g.font = `${12 * dpr}px "Malgun Gothic", sans-serif`;
      const on = audioFilter()?.enabled && selectedChannels().includes(r.ch);
      g.fillText(`CH${r.ch + 1}${on ? ' · 음성 복구 ●' : ''}`, 4 * dpr, top + 10 * dpr);
    }
  }
  // 고른 클립: 클립 줄 전체에 노란 테두리(편집 타임라인과 같은 색)
  if (T.sel && rows.length > 1) {
    const y0 = rows[1].y, y1 = rows[rows.length - 1].y + rows[rows.length - 1].h;
    const lw = 3 * dpr;
    g.strokeStyle = '#f0f04f'; g.lineWidth = lw;
    g.strokeRect(lw / 2, y0 + lw / 2, W - lw, y1 - y0 - lw);
  }
  // 재생 헤드를 빼고 그린 그림을 보관 — 재생 중에는 이것을 복사하고 헤드만 그린다
  tlStatic.width = W; tlStatic.height = H;
  tlStatic.getContext('2d').drawImage(c, 0, 0);
  tlStaticOk = true;
  drawTlHead(g, W, H, dpr);
}
const tlStatic = document.createElement('canvas');
let tlStaticOk = false, tlHeadsHtml = '';
function drawTlHead(g, W, H, dpr) {
  const d = duration();
  const px = Math.round(TimelineView.toX(T.t, W, T, d)) + 0.5;
  g.strokeStyle = '#5895ec'; g.lineWidth = 1 * dpr;
  g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
  g.fillStyle = '#5895ec';
  g.beginPath(); g.moveTo(px - 6 * dpr, 0); g.lineTo(px + 6 * dpr, 0); g.lineTo(px + 6 * dpr, 8 * dpr); g.lineTo(px, 14 * dpr); g.lineTo(px - 6 * dpr, 8 * dpr); g.closePath(); g.fill();
  const tc = tcOf(T.t);
  if ($('tlTc').textContent !== tc) $('tlTc').textContent = tc;
}
// 재생 중 매 화면: 보관한 타임라인을 복사하고 헤드만 다시 그린다(파형·썸네일·눈금을 매번 그리지 않음)
function drawTimelineHead() {
  const c = $('tlCanvas');
  const span = TimelineView.span(duration(), T.zoom);
  if ((playing || vplay) && (T.t < T.scroll || T.t > T.scroll + span)) { T.scroll = T.t; TimelineView.normalize(T, duration()); return drawTimeline(); }
  if (!tlStaticOk || !S.project || !duration() || c.width !== tlStatic.width || c.height !== tlStatic.height) return drawTimeline();
  const g = c.getContext('2d'), dpr = devicePixelRatio || 1;
  g.clearRect(0, 0, c.width, c.height);
  g.drawImage(tlStatic, 0, 0);
  drawTlHead(g, c.width, c.height, dpr);
}
// 재생 헤드 이동: 영상 프레임 + (미리듣기 범위 안이면) 오디오 위치
function setPlayhead(t) {
  const d = duration();
  T.t = Math.max(0, Math.min(d, t));
  if (hasVideo()) loadFrame(frameAtTime(T.t));
  else if (S.preview && buffers && T.t >= S.preview.start && T.t <= S.preview.end) seek(T.t - S.preview.start);
  drawTimelineHead();
}
$('tlBox').addEventListener('pointerdown', (e) => {
  if (!S.project) return;
  const c = $('tlCanvas'), r = c.getBoundingClientRect();
  const tAt = (cx) => Math.min(duration(), Math.max(0, TimelineView.toTime(cx - r.left, r.width, T, duration())));
  // 마스크 키프레임 클릭 → 그 프레임으로 이동하고 그 마스크를 편집 대상으로
  for (const m of S.project.masks || []) for (const k of m.keyframes) {
    if (Math.abs(TimelineView.toX(frameTime(k.frame), r.width, T, duration()) - (e.clientX - r.left)) < 5 && e.clientY - r.top > 24) { setTarget(m.id); loadFrame(k.frame); return; }
  }
  // 눈금자(시간 표시 줄)·재생 헤드 머리: 그 자리로 이동하고 끌면 따라간다. 클립 줄: 클립을 고르고 그 자리로(편집 타임라인과 같음)
  const onClip = e.clientY - r.top > 24;
  if (onClip && !T.sel) { T.sel = true; drawTimeline(); }
  setPlayhead(tAt(e.clientX));
  const mv = (ev) => setPlayhead(tAt(ev.clientX));
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); };
  addEventListener('pointermove', mv);
  addEventListener('pointerup', up);
});
TimelineView.bind('tl', T, duration, drawTimeline, () => Math.max(0, Math.min(1, (T.t - T.scroll) / (TimelineView.span(duration(), T.zoom) || 1))));
$('tlBox').addEventListener('wheel', (e) => {
  e.preventDefault();
  if (!S.project) return;
  const r = $('tlBox').getBoundingClientRect(), d = duration();
  if (e.shiftKey) { T.scroll += e.deltaY / r.width * TimelineView.span(d, T.zoom); TimelineView.normalize(T, d); }
  else TimelineView.zoomAt(T, d, T.zoom * (e.deltaY < 0 ? 1.25 : 0.8), Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
  drawTimeline();
}, { passive: false });

// ---------------------------------------------------------------- 키보드 (복구 모드)
document.addEventListener('keydown', (e) => {
  if (mode !== 'restore') return;
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
  const k = e.key.toLowerCase();
  // Space 한 키로 재생/정지. 포커스된 버튼이 keyup에서 한 번 더 눌려 토글이 상쇄되지 않게 포커스를 뺀다.
  if (e.code === 'Space' && S.project) { e.preventDefault(); if (e.repeat) return; if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur(); togglePlay(); }
  else if (k === 'a') setAb('orig');
  else if (k === 'b') setAb('processed');
  else if (k === 'i' && S.project) setWorkIn();
  else if (k === 'o' && S.project) setWorkOut();
  else if (e.key === 'ArrowLeft' && hasVideo()) { e.preventDefault(); loadFrame(F.frame - 1); }
  else if (e.key === 'ArrowRight' && hasVideo()) { e.preventDefault(); loadFrame(F.frame + 1); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && T.sel && S.workspace) { e.preventDefault(); T.sel = false; drawTimeline(); removeItem(S.workspace.active); }
  else if (e.key === 'Escape') { F.building = null; F.pick = null; renderExpoPanel(); if (T.sel) { T.sel = false; drawTimeline(); } }
});

// ---------------------------------------------------------------- 렌더
$('renderBtn').onclick = () => guarded($('rStatus'), async () => {
  await flushParams();
  await flushExpo();
  // 작업 구간만(D-107): 미리보기와 같은 프레임 범위 [a, b)
  let range;
  if ($('outRange').checked) {
    const total = S.project.clips[0].out_frame_exclusive || totalFrames();
    const a = Math.min(Math.max(0, frameAtTime(T.in)), Math.max(0, total - 1));
    range = { in: a, out: Math.max(a + 1, Math.min(total, frameAtTime(T.out) + 1)) };
  }
  const v = await api('/api/restore/render', { output: $('outPath').value, removed: $('outRemoved').checked, overwrite: $('outOverwrite').checked, range });
  apply(v, { meta: false });
  remember();
  pollJob();
});
// 복구 결과를 편집 타임라인에 다시 넣기: 렌더가 성공했고, 타임라인에 그 샷 클립이 있을 때.
// 빈의 샷에서 연 작업은 그 샷, '파일 불러오기'로 연 작업은 그 파일 하나로 된 빈 샷(서버가 경로로 찾음)
const fileShots = { path: null, names: [] };
function toSeqTarget() {
  const j = S.job, src = S.project?.sources[0];
  if (!j?.finished || !j.ok || !src || j.report?.sources[0]?.path !== src.path) return null;
  // 구간 렌더 결과(D-109)는 그 구간 안에 다 들어가는 클립에만 넣는다(서버가 29.97·프레임 수를 다시 확인)
  const rf = j.report.range_frames, range = rf && !rf.full ? { in: rf.in, out: rf.out_exclusive } : undefined;
  const names = src.shot ? [src.shot] : fileShots.path === src.path ? fileShots.names : [];
  for (const shot of names) {
    const n = window.seqClipCount?.(shot, range) || 0;
    if (n) return { shot, n, file: j.report.output.path, byFile: !src.shot, range };
  }
  return null;
}
async function findFileShots() {
  const src = S.project?.sources[0];
  if (!src || src.shot || !S.job?.ok || fileShots.path === src.path) return;
  fileShots.path = src.path;
  fileShots.names = [];
  try { fileShots.names = (await api('/api/sequence/shots-for-file', { file: src.path })).names; } catch { return; }
  if (S.project?.sources[0]?.path === src.path) renderToSeq();
}
function renderToSeq() {
  findFileShots();
  const t = toSeqTarget();
  $('toSeqRow').style.display = t ? '' : 'none';
  if (t) $('toSeqBtn').textContent = `편집 타임라인 클립에 넣기 (${t.n}개)`;
  if (t) $('toSeqBtn').title = (t.byFile ? `빈의 샷 ${t.shot}과 같은 원본 파일이라 그 샷의 클립에 넣습니다.` : '') + (t.range ? ` 구간 결과: ${t.range.in}~${t.range.out - 1}프레임 안의 클립만.` : '');
}
$('toSeqBtn').onclick = () => guarded($('toSeqStatus'), async () => {
  const t = toSeqTarget();
  if (!t) return;
  status($('toSeqStatus'), '복구 결과 확인 중…');
  const link = await api('/api/sequence/restored', { name: t.shot, file: t.file });
  const n = window.seqSetRestored(t.shot, link);
  const part = link.range ? ` 복구한 구간(${link.range.in}~${link.range.out - 1}프레임) 안의 클립만 바꿨고, 그 클립은 구간 밖으로 늘릴 수 없습니다.` : '';
  status($('toSeqStatus'), `타임라인 클립 ${n}개가 이제 복구 결과를 씁니다(구간 그대로).${part} 원본은 바뀌지 않았고, 편집 모드의 '원본으로'로 되돌릴 수 있습니다.`, 'ok');
});
$('cancelBtn').onclick = async () => apply(await api('/api/restore/cancel', {}), { meta: false });
async function pollJob() {
  const v = await api('/api/restore/state?light=1');
  apply(v, { meta: false });
  if (v.job && !v.job.finished) setTimeout(pollJob, 400);
}
function renderJob() {
  const j = S.job;
  const running = j && !j.finished;
  // 내보내기 화면의 작업 목록: 서버 작업 상태 그대로(단계·진행률·실패 이유)
  const stage = j?.stage ? ` · ${esc(STAGE_LABEL[j.stage] || j.stage)}` : '';
  setHtml($('xJobRestore'), `<b>복구 렌더</b>${!j ? '<span class="faint">실행 중 아님</span>' : running ? `${j.phase === 'hashing' ? '원본 확인(SHA-256) 기다리는 중' : '렌더 중'} ${(j.progress * 100).toFixed(0)}%${stage}` : j.ok ? `<span class="badge ok">완료</span> <span class="mono small">${esc(j.output.split(/[\\/]/).pop())}</span>` : `<span class="badge bad">실패</span> ${esc(j.error.message)} [${esc(j.error.code)}]`}`);
  renderToSeq();
  $('cancelBtn').style.display = running ? '' : 'none';
  $('rProgress').style.display = running ? '' : 'none';
  if (!j) return;
  $('rProgress').firstElementChild.style.width = (j.progress * 100).toFixed(0) + '%';
  if (running && j.phase === 'hashing') return status($('rStatus'), `원본 확인(SHA-256)이 끝나면 렌더를 시작합니다… ${Math.round((S.hashing?.progress || 0) * 100)}%`);
  if (running) return status($('rStatus'), `렌더 중… ${(j.progress * 100).toFixed(0)}%`);
  if (!j.ok) { setHtml($('report'), ''); return status($('rStatus'), `${j.error.message} [${j.error.code}]`, 'err'); }
  const r = j.report;
  const unchanged = r.sources.every((s) => s.unchanged);
  const L = r.loudness;
  status($('rStatus'), r.reused ? '같은 원본·같은 설정으로 만든 결과가 이미 있어 다시 렌더하지 않았습니다(출력 SHA-256 다시 확인 · 보고서 그대로).' : '렌더 완료', 'ok');
  setHtml($('report'), `<div class="kv" style="margin-top:8px">
    <div>출력</div><div class="mono">${esc(r.output.path)}</div>
    <div>출력 SHA-256</div><div class="mono">${r.output.sha256}</div>
    <div>길이</div><div>${r.output.duration?.toFixed(3)} 초 · ${esc(r.output.container)}</div>
    <div>원본</div><div>${unchanged ? '<span class="badge ok">변경 없음 (SHA-256 동일)</span>' : '<span class="badge bad">변경됨!</span>'}</div>
    ${r.frame_check ? `<div>프레임</div><div>${r.frame_check.output} = ${r.frame_check.decoded} · ${r.frame_check.interlace_output.interlaced ? (r.frame_check.interlace_output.top_field_first ? 'TFF' : 'BFF') : '프로그레시브'}</div>` : ''}
    ${L ? `<div>라우드니스</div><div>${L.source.integrated_lufs ?? '−∞'} → ${L.output.integrated_lufs ?? '−∞'} LUFS · TP ${L.output.true_peak_dbtp ?? '−∞'} dBTP</div>` : ''}
    <div>처리 순서</div><div>${esc(r.pipeline.join(' → '))}</div>
    <div>보고서</div><div class="mono">${esc(j.reportPath)}</div>
    ${j.removedOutput ? `<div>제거된 성분</div><div class="mono">${esc(j.removedOutput)}</div>` : ''}
  </div>${r.warnings.length ? `<div class="warnlist" style="margin-top:6px">${r.warnings.map((w) => `<div>${esc(w.message)}</div>`).join('')}</div>` : ''}`);
}

// ---------------------------------------------------------------- 시작
addEventListener('beforeunload', (e) => { if (S.workspace?.dirty && !exited) { e.preventDefault(); e.returnValue = ''; } });

// 종료: 작업을 저장하면 다음 실행에 이어서, 저장하지 않으면 불러온 파일·설정을 모두 초기화하고 서버를 끈다
let exited = false;
$('exitBtn').onclick = () => {
  const n = S.workspace?.items.length || 0;
  $('exitMsg').textContent = n ? `불러온 파일 ${n}개와 복구 설정을 저장할까요?` : '불러온 파일이 없습니다.';
  $('exitSave').style.display = n ? '' : 'none';
  $('exitDlg').showModal();
};
$('exitCancel').onclick = () => $('exitDlg').close();
const exitApp = (save) => guarded($('exitStatus'), async () => {
  stop();
  await api('/api/restore/exit', { save });
  exited = true;
  $('exitDlg').close();
  document.body.innerHTML = `<div style="display:grid;place-items:center;height:100vh;font-size:15px;text-align:center">${save ? '작업을 저장하고 종료했습니다. 다음에 실행하면 이어서 할 수 있습니다.' : '저장하지 않고 종료했습니다. 다음 실행은 빈 목록으로 시작합니다.'}<br><br>이 창을 닫으세요.</div>`;
  window.close();
});
$('exitSave').onclick = () => exitApp(true);
$('exitDiscard').onclick = () => exitApp(false);
addEventListener('resize', () => { specCache = {}; drawAll(); drawTimeline(); drawHisto(); drawLoudCurve(); showView(); });
// 화면 칸이 커져 받은 그림(화면 크기로 줄인 것, D-056)보다 넓어지면 정지 상태에서 같은 프레임을 다시 받는다
let frameSizeTimer = null;
function refreshFrameSize() {
  clearTimeout(frameSizeTimer);
  frameSizeTimer = setTimeout(() => {
    const d = S.frame?.display;
    if (!d?.scaled || playing || vplay || !hasVideo()) return;
    const need = Math.max($('viewer').clientWidth, $('pviewer').clientWidth) * (window.devicePixelRatio || 1);
    if (need > d.width + 32) loadFrame(F.frame, { seekAudio: false });
  }, 300);
}
// 창 크기뿐 아니라 패널 경계를 끌어 화면 칸만 커져도
if (window.ResizeObserver) { const ro = new ResizeObserver(refreshFrameSize); ro.observe($('viewer')); ro.observe($('pviewer')); }
$('outPath').value = saved.out || '';
window.setMode('edit');
api('/api/restore/state').then(async (v) => {
  apply(v);
  if (v.workspace?.items.length) window.setMode('restore');
  if (v.job && !v.job.finished) pollJob();
  // 새로고침·이어하기도 파일을 연 것과 같게: 첫 화면, 개요(서버에 있으면 바로), 미리듣기 준비
  if (v.project && v.info) await afterOpen();
});
drawAll();
