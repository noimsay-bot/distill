// 한 화면 — 복구 모드(가운데 원본 | 복구 결과, 오른쪽 복구 카드 = 음성 복구 · 흔들림 보정, 아래 클립 타임라인)와 화면 모드 전환. 모든 처리는 서버의 engine/이 한다.
// 편집 모드(모니터·컷편집 타임라인)는 seq.js, 빈·출력은 bin.js.
'use strict';
const $ = (id) => document.getElementById(id);
// 효과·마스크를 바꾼 횟수 — 이전 설정으로 만든 프레임이 늦게 도착해 새 설정 화면을 덮지 않게(loadFrame, D-085)
let fxRev = 0;
const api = async (path, body) => {
  if (body !== undefined && (path === '/api/restore/filter' || path === '/api/restore/mask')) fxRev++;
  const audio = path === '/api/restore/auto' && ['stems', 'audio', 'bursts', 'speakers'].includes(body?.tool);
  const edit = audio && audioEdit;
  if (audio) body = { ...body, clipEpoch: S.clipEpoch, audioRevision: S.audioRevision };
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (audio && (audioEdit !== edit || body.clipEpoch !== S.clipEpoch || body.audioRevision !== S.audioRevision))
    throw Object.assign(new Error('클립, 채널 또는 설정이 바뀌어 분석 결과를 적용하지 않았습니다.'), { code: 'STALE' });
  if (!r.ok) { const e = new Error(j.error || r.statusText); e.code = j.code; throw e; }
  return j;
};
const status = (el, text, cls = '') => { el.textContent = text; el.className = (el.id === 'frStatus' ? 'small ' : 'status ') + cls; };
// 같은 내용이면 DOM을 건드리지 않는다 — apply()가 서버 응답마다(스크럽 중 프레임마다) 불리므로
const setHtml = (el, html) => { if (el && el._html !== html) { el.innerHTML = html; el._html = html; } };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const saved = store.get('nrs.restore.paths', {});
const remember = () => store.set('nrs.restore.paths', { out: $('outPath').value, mode: $('rMode').value });
// 복구 렌더 출력 방식(D-148): 'mxf' = 정제본 MXF(기본 — 타임라인 출력과 같은 이름 규칙·저장 위치·프리셋), 'file' = 복구 결과 파일만(경로 직접)
const rMode = () => ($('rMode').value === 'file' ? 'file' : 'mxf');
// 정제본 출력 진행(want = 시작할 때의 샷·이름·저장 위치·프리셋, phase = render | link | build | export | done | failed)
const M = { want: null, phase: null, error: null, ex: null, jobAt: null };
const mxfRunning = () => !!M.want && !['done', 'failed'].includes(M.phase);
const renderTarget = () => ({ clipEpoch: S.clipEpoch, videoRevision: S.videoRevision, audioRevision: S.audioRevision });
// 이름 짓기: 저장 위치(없으면 원본 폴더) + 원본 이름_restored + 확장자
const defaultOutPath = (name, hasVideo, fallbackDir = '') => `${($('outDir')?.value || fallbackDir).replace(/[\\/]+$/, '')}\\${name.replace(/\.[^.\\]+$/, '')}_restored${hasVideo ? '.mov' : '.wav'}`.replace(/^\\/, '');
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
// 2026-12-01 단순화(D-126): 화면에서 지운 효과. 예전 프로젝트에 켜져 있으면 알리고 끄기만 할 수 있다(legacyFx)
const REMOVED_FX = ['masked_exposure', 'video_denoise', 'white_balance'];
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
// 복구 카드 두 장(음성 복구 · 흔들림 보정) — 오른쪽
const FX_TABS = ['audio', 'stab'];
function setTab(t, { persist = true } = {}) {
  if (!FX_TABS.includes(t)) t = 'audio';
  [...$('fxTabs').querySelectorAll('button')].forEach((x) => x.classList.toggle('on', x.dataset.t === t));
  $('pFx').querySelectorAll('.vt').forEach((v) => v.classList.toggle('on', v.dataset.tab === t));
  if (persist) window.Layout?.setTab('fx', t);
  if (t === 'stab') updateStabPlan();
}
$('fxTabs').onclick = (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.t); };

// 작업(머리줄): 편집(컷편집) / 복구(원본 | 복구 결과, 오른쪽 복구 카드). 내보내기는 따로 된 화면이 아니라 그 위에 뜨는 창(D-169, export_queue.js)
let mode = 'edit';
const MODE_HINT = {
  edit: '편집(EDIUS 단축키) — A / S 편집점 · J K L 재생 · I / O 구간(X 지우기) · F11 내보내기 · E·[ 넣기 · C 자르기 · N / M 트림 · Delete 삭제 · ⌨ 단축키에 전체 목록 · 클립을 고르고 "✦ 복구 열기"',
  restore: '복구 — 오른쪽 카드에서 "자동 복구"나 "흔들림 보정"을 누른 뒤 조정 · 가운데: 원본 | 복구 결과(나눠 보기 · 음성 파형) · I / O 작업 구간 · 끝나면 "렌더하고 타임라인에 넣기"(F11)',
};
window.setMode = (m) => {
  if (m === 'export') return window.openExportDialog?.(); // 예전 '내보내기 화면'으로 가던 길은 이제 내보내기 창
  mode = m === 'restore' ? 'restore' : 'edit';
  document.body.classList.toggle('mode-edit', mode === 'edit');
  document.body.classList.toggle('mode-restore', mode === 'restore');
  [...$('modeSeg').children].forEach((b) => b.classList.toggle('on', b.dataset.m === mode));
  $('modeHint').textContent = MODE_HINT[mode];
  if (mode === 'restore') setTab(window.Layout?.tab('fx') || 'audio');
  if (mode === 'restore') schedulePv(); // 보정 미리보기 영상(D-094)
  if (mode === 'restore' && !S.project) status($('fxStatus'), '복구할 클립을 여세요: 편집 타임라인에서 클립을 고르고 "✦ 복구 열기".', 'err');
  window.Layout?.apply();
  window.dispatchEvent(new CustomEvent('modechange', { detail: mode }));
  requestAnimationFrame(() => { specCache = {}; drawAll(); drawTimeline(); showView(); window.dispatchEvent(new Event('resize')); });
};
window.getMode = () => mode;
window.getWorkspace = () => mode;
// 단축키: Alt+1 편집 · Alt+2 복구 · Alt+3 내보내기 창(F11과 같음)
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || !/^Digit[1-3]$/.test(e.code)) return;
  e.preventDefault();
  if (document.querySelector('dialog[open]')) return;
  const m = ['edit', 'restore', 'export'][Number(e.code.slice(5)) - 1];
  if (m === 'export') window.openExportDialog?.(); else $('modeSeg').querySelector(`[data-m="${m}"]`)?.click();
});
$('modeSeg').onclick = (e) => {
  const m = e.target.closest('button')?.dataset.m;
  if (!m) return;
  if (m === 'restore' && !S.project && window.seqSelectedShot?.()) return window.openShotForRestore(window.seqSelectedShot(), window.seqSelectedRange());
  window.setMode(m);
};
$('exportOpen').onclick = () => window.openExportDialog?.();
$('rtBack').onclick = () => window.setMode('edit');
// 복구 카드 아래 '렌더하고 타임라인에 넣기': 내보내기 창의 복구 클립 쪽으로(렌더 버튼·결과 넣기는 거기서)
$('goRender').onclick = () => window.openExportDialog?.('restore');
$('selRestore').onclick = () => $('seqRestore').click();

// ---------------------------------------------------------------- 내보내기 창: 대상 고르기(편집 타임라인 | 복구 클립) · 복구 렌더 요약
function setXTarget(x) {
  if (x === 'restore' && !S.project) x = 'timeline';
  [...$('xTargets').querySelectorAll('button')].forEach((b) => b.classList.toggle('on', b.dataset.x === x));
  document.querySelectorAll('#exqDlg .xsec').forEach((s) => s.classList.toggle('on', s.dataset.x === x));
  window.Layout?.setTab('xtarget', x);
  if (x === 'restore') renderXRestore(); else window.binRenderExportSummary?.();
}
$('xTargets').onclick = (e) => { const b = e.target.closest('button[data-x]'); if (b) setXTarget(b.dataset.x); };
window.setXTarget = setXTarget;
window.hasRestoreProject = () => !!S.project;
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
  const v = S.info.video?.[0], a = S.info.audio?.[0], out = $('outPath').value.trim(), ext = (out.match(/\.([^.\\/]+)$/)?.[1] || '').toLowerCase(), mxf = rMode() === 'mxf';
  const fx = S.project.clips[0].filters.filter((f) => f.enabled);
  const vfx = fx.filter((f) => f.id !== 'audio_restore');
  const color = v ? [v.color_space, v.color_primaries, v.color_transfer, v.color_range].map((x) => x || '미기재').join(' / ') : null;
  const field = v ? (S.frame ? (S.frame.interlaced ? `인터레이스(${esc(v.field_order || '필드 순서 미기재')})` : '프로그레시브') : esc(v.field_order || '미기재')) : null;
  const val = S.validation;
  const rows = [
    ['원본', `<span class="mono">${esc(src.path)}</span>`],
    ['원본 확인', val?.ok ? (S.project?.sources[0]?.cut ? '<span class="badge ok">구간 파일 SHA-256 확인됨</span> 원본 전체는 크기·수정 시각만 대조' : '<span class="badge ok">SHA-256 확인됨</span>') : val?.pending ? '<span class="badge off">확인 중 — 렌더는 끝난 뒤 시작</span>' : '<span class="badge bad">불일치 — 렌더 거부</span>'],
    v && ['영상', `${v.width}×${v.height} · ${v.fps_num}/${v.fps_den} (${v.fps}) ${v.vfr ? 'VFR' : 'CFR'} · ${esc(v.pix_fmt)} ${v.bit_depth}bit`],
    v && ['필드', field],
    v && ['색 정보', `${esc(color)}${/미기재/.test(color) ? ' <span class="warn">(자동으로 BT.709로 가정하지 않음)</span>' : ''}`],
    a && ['음성', `${a.channels}ch · ${a.sample_rate} Hz · ${esc(a.codec)}`],
    ['켠 효과', fx.length ? fx.map((f) => FX_NAMES[f.id] || f.id).join(' · ') : '없음(원본과 같은 신호)'],
    ...(mxf ? [
      ['출력', mxfTarget() ? `<span class="mono">${esc(mxfTarget())}</span>` : '<span class="warn">저장 위치를 고르세요</span>'],
      ['형식', v ? `MXF 파일 · ${esc(window.binExportTarget?.().preset?.desc || '')}` : '<span class="warn">영상이 없는 원본은 MXF 파일로 만들 수 없습니다 — \'복구 결과 파일만\'을 고르세요</span>'],
      ['복구 결과', `앱 작업 폴더에 먼저 만듭니다(${vfx.length ? '영상 효과가 있어 무손실 FFV1 .mkv' : $('outRange').checked ? '음성만 .wav — 영상은 원본 그대로' : '영상 스트림 복사 .mov'}). 편집 타임라인에 넣을 때도 이 결과를 씁니다.`],
    ] : [
      ['출력', out ? `<span class="mono">${esc(out)}</span>` : '<span class="warn">출력 경로를 입력하세요</span>'],
      ['형식', vfx.length ? (ext === 'mkv' ? '영상 FFV1 무손실 · MKV' : `<span class="warn">영상 효과가 있으면 .mkv(FFV1)만 — 지금 .${esc(ext || '?')}</span>`) : v ? `영상 스트림 복사 · .${esc(ext || '?')}` : `음성 WAV`],
    ]),
    ['경로 상태', '<span id="xPathR">확인 중</span>'],
  ].filter(Boolean);
  setHtml($('xSumRestore'), rows.map(([k, x]) => `<div>${k}</div><div>${x}</div>`).join(''));
  const target = mxf ? mxfTarget() : out;
  if (target) checkPath(target, (st) => { const el = $('xPathR'); if (el) el.innerHTML = window.pathStatusText(st, mxf); });
  $('rModeHint').textContent = mxf
    ? '렌더를 누르면 ① 복구 결과를 앱 작업 폴더에 만들고 ② 타임라인 출력과 같은 방법으로 MXF 파일(XDCAM MPEG-2 · 모노 트랙 2개 · 드롭프레임 타임코드)를 저장 위치에 씁니다. 출력 뒤 ffprobe로 다시 읽어 대조한 보고서(.export_report.json)도 같이 씁니다.'
    : '흔들림 보정 등 영상 효과를 쓰면 무손실 .mkv(FFV1), 음성만이면 영상은 그대로 복사합니다. 보고서(.restoration_report.json)를 함께 씁니다. 이 파일은 방송용 MXF가 아닙니다.';
}
const mxfTarget = () => { const t = window.binExportTarget?.(); return t?.outDir ? `${t.outDir.replace(/[\\/]+$/, '')}\\${t.filename}.mxf` : ''; };
function showRMode() { $('rFileOpts').style.display = rMode() === 'file' ? '' : 'none'; renderXRestore(); }
$('rMode').addEventListener('change', () => { remember(); showRMode(); });
for (const id of ['dateOn', 'phrase', 'content', 'outDir', 'reporter', 'camera', 'outRange']) $(id).addEventListener('input', () => { pathStatus.key = null; renderXRestore(); });
$('presetSel').addEventListener('change', () => setTimeout(renderXRestore, 300));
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
// range = 타임라인에서 자른 샷 프레임 [in, out). 긴 파일은 서버가 그 구간만 읽어 연다(D-178)
window.openShotForRestore = (name, range) => guarded($('anStatus'), async () => {
  if (!await flushParams() || !await flushFx()) return;
  audioEdit++; videoEdit++;
  const label = window.binShots?.().find((s) => s.name === name)?.label || name;
  // 누르는 즉시 복구 화면으로: 이전 파일 재생을 멈추고 화면을 비운 뒤 진행 상황을 보인다
  stopVideoOnly();
  stop();
  clearPreview();
  window.detachProxyVideo(srcVideo); srcVideo.dataset.src = '';
  setViewerAr('');
  $('srcImg').removeAttribute('src');
  // 타임라인도 바로 새 클립으로(D-163): 여는 동안은 이름과 빈에서 쓰는 그 클립의 첫 그림을 보인다 — 예전에는 다 열고 개요를 만들 때까지 앞 클립 그림이 남았다
  const img = new Image();
  img.onload = () => drawTimeline();
  img.src = `/api/icon/${encodeURIComponent(name)}`;
  T.opening = { label, img };
  T.t = T.scroll = 0; T.zoom = 1;
  window.setMode('restore');
  drawTimeline();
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
  try { v = await api('/api/restore/new-shot', { name, range }); }
  catch (e) { T.opening = null; $('viewerEmpty').textContent = `열지 못했습니다: ${e.message}`; apply(await api('/api/restore/state').catch(() => ({}))); throw e; }
  finally { polling = false; }
  $('viewerEmpty').textContent = '복구할 클립을 여세요.';
  T.opening = null;
  T.still = { path: v.project.sources[0].path, img }; // 전체 그림(개요)이 올 때까지 이 그림으로
  apply({ ...v, file: null });
  if (!v.reopened) $('outPath').value = defaultOutPath(v.project.project_name, v.project.sources[0].metadata.has_video);
  status($('anStatus'), `${v.reopened ? '복구 목록에 있던 작업을 열었습니다' : '복구 작업으로 열었습니다'}: ${v.project.project_name}${v.working_copy ? ' · ' + v.working_copy.note : ''}`, 'ok');
  window.setMode('restore');
  await afterOpen();
});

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
  if (v.clipEpoch < S.clipEpoch || (v.clipEpoch === S.clipEpoch && (v.audioRevision < S.audioRevision || v.videoRevision < S.videoRevision))) return;
  if (v.clipEpoch != null && v.clipEpoch !== S.clipEpoch) {
    audioEdit++;
    clearTimeout(timer); pending = {};
    clearTimeout(fxTimer); fxPending = {}; videoEdit++;
    $('autoNote_stab').textContent = '';
    soundInfo = {}; autoNotes = {}; spkSuggest = null;
    showAutoNote();
    for (const id of ['burstInfo', 'duckInfo']) setHtml($(id), '');
  }
  if (v.project && (keyOf(v.project.sources[0]) !== srcKey() || v.project.sources[0]?.path !== source()?.path)) frameTimes = null;
  if ('project' in v && !('hashing' in v)) v = { ...v, hashing: null };
  S = { ...S, ...v };
  watchHashing();
  const has = !!S.project;
  $('previewBtn').disabled = !has || !source()?.metadata.has_audio;
  $('playBtn').disabled = !has;
  $('renderBtn').disabled = !has || mxfRunning() || (S.job && !S.job.finished);
  $('projName').textContent = has ? S.project.project_name : '';
  setHtml($('dirty'), S.workspace?.items.length ? (S.workspace.dirty ? '<span class="badge off">작업 저장 안 됨</span>' : '<span class="badge ok">작업 저장됨</span>') : '');
  renderOpened();
  const val = S.validation;
  setHtml($('integrity'), !has ? '' : val?.ok ? (S.project.sources[0].cut ? '<span class="badge ok" title="자른 구간만 원본에서 그대로 옮긴 파일의 SHA-256을 확인했습니다. 원본 파일 전체의 SHA-256은 계산하지 않고 크기·수정 시각만 대조했습니다.">구간 파일 확인됨</span>' : '<span class="badge ok">원본 확인됨</span>') : val?.pending ? `<span class="badge off" title="원본 SHA-256을 뒤에서 읽는 중입니다. 렌더·저장은 끝난 뒤에 합니다.">원본 확인 중 ${Math.round((S.hashing?.progress || 0) * 100)}%</span>` : '<span class="badge bad">원본 불일치</span>');
  if (has && meta) setHtml($('meta'), (S.info ? metaHtml(S.info, source()) : '<div class="warnlist"><div>원본 미디어를 읽을 수 없습니다.</div></div>') + (val && !val.ok ? `<div class="warnlist">${val.issues.map((i) => `<div>${esc(i.message)}</div>`).join('')}</div>` : ''));
  $('tlName').textContent = has ? `타임라인: ${S.project.project_name}` : '타임라인';
  renderAudioPanel();
  renderVideoPanel();
  renderCardState();
  renderJob();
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
// 파일 불러오기는 언제나 편집 타임라인으로 — 복구는 타임라인에서 클립을 골라 "✦ 복구 열기"로만 연다(D-135)
$('newBtn').onclick = () => guarded($('projStatus'), async () => {
  const picked = await window.nrsPick('media', { multiple: true });
  if (!picked.length) return;
  status($('projStatus'), `${picked.length}개를 타임라인에 내리는 중…`);
  await window.binDeliver(await window.binAddFiles(picked));
  status($('projStatus'), `타임라인에 ${picked.length}개를 내렸습니다. 복구할 클립은 타임라인에서 고르고 "✦ 복구 열기".`, 'ok');
});
// 목록에서 고르면 그 파일로 전환(설정은 파일마다 따로 유지)
$('openedList').onclick = (e) => {
  const rm = e.target.closest('[data-rm]');
  if (rm) return removeItem(Number(rm.dataset.rm));
  const i = Number(e.target.closest('button')?.dataset.i);
  if (!Number.isInteger(i) || i === S.workspace?.active) return;
  guarded($('projStatus'), async () => {
    if (!await flushParams() || !await flushFx()) return;
    audioEdit++; videoEdit++;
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
    if (wasActive) { audioEdit++; videoEdit++; clearTimeout(fxTimer); fxPending = {}; }
    const v = await api('/api/restore/remove', { index: i });
    if (wasActive) await opened(v); else apply(v);
    status($('projStatus'), '목록에서 뺐습니다. 원본과 렌더 결과 파일은 그대로입니다.', 'ok');
  });
}
async function opened(v) {
  T.sel = false; // 새로 연 클립은 고르지 않은 상태로
  autoNotes = {}; showAutoNote();
  stopVideoOnly();
  stop();
  clearPreview();
  window.detachProxyVideo(srcVideo); srcVideo.dataset.src = '';
  setViewerAr('');
  apply(v);
  const src = v.project?.sources[0];
  if (src) $('outPath').value = defaultOutPath(src.path.split(/[\\/]/).pop(), src.metadata.has_video, src.path.replace(/[\\/][^\\/]*$/, ''));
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
const SEP_PARAMS = [{ k: 'strength', name: '분리 강도', min: 0, max: 100, step: 1, def: 0, hint: '감쇠 한계 = 0.5 × 값 dB (100 → 50dB)', desc: '엔진이 잡음이라고 본 성분을 얼마나 줄일지. 0이면 처리하지 않습니다. 낮추면 엔진 결과와 원음이 섞여 자연스러워지고 작은 말·자음 손상이 줄어듭니다.' },
  { k: 'speech_db', name: '말하는 동안 감쇠 한계 (dB)', min: 0, max: 50, step: 1, def: 50, hint: '쉼은 위 한계 그대로 · 50 = 나누지 않음', desc: '말하는 동안, 잡음 바닥보다 뚜렷이 솟은 소리(말소리일 가능성이 큰 곳)는 이 dB까지만 깎습니다. 엔진이 약한 자음(ㅅ·ㅎ)·말끝을 잡음으로 잘못 봐도 이만큼만 줄어 말소리 손상이 적습니다. 잡음 높이의 소리와 말 사이 쉼은 분리 강도의 한계까지 깎습니다. 낮출수록 말소리는 안전하고, 말과 겹친 큰 소음은 조금 더 남습니다.' }];
// 음량 단계(D-073)
const DYN_PARAMS = [
  { k: 'level', name: '말소리 레벨링 (%)', min: 0, max: 100, step: 5, def: 0, hint: '목표와의 차이 × 값, ±12dB 안', desc: '말소리 크기를 목표 레벨 쪽으로 천천히(0.4초) 맞춥니다. 말이 없는 곳은 앞 말소리 이득을 그대로 둬 쉼의 잡음을 따로 키우지 않습니다. 작은 목소리를 키우면 남은 잡음도 함께 커집니다.' },
  { k: 'level_target_db', name: '레벨링 목표 (dBFS)', min: -40, max: -10, step: 1, def: -26, desc: '말하는 동안의 평균 크기(RMS) 목표.' },
  { k: 'compress', name: '완만한 압축 (%)', min: 0, max: 100, step: 5, def: 0, hint: '최대 3:1', desc: '말소리 중앙 레벨 + 6dB를 넘는 큰 소리만 부드럽게 줄여 크기 차이를 좁힙니다. 줄이기만 합니다.' },
  { k: 'out_gain_db', name: '출력 이득 (dB)', min: -24, max: 24, step: 1, def: 0, hint: '맨 끝, 전체에 똑같이', desc: '모든 처리(원음 혼합·톤 맞추기) 뒤에 이 채널 전체를 그대로 키우거나 줄입니다. 아주 작게 녹음돼 레벨링(±12dB)으로 모자랄 때 씁니다. 남은 잡음·주변 소리도 같이 커지며, 봉우리 제한을 켜 두면 이득 뒤에 한 번 더 걸립니다. 톤 맞추기의 "음량도 맞춤"이 켜져 있으면 기준 음성 크기에서 이만큼 달라집니다.' },
];
const sepOf = (p) => ({ engine: 'none', strength: 0, mode: 'mask', ...(p.separation || {}) });
// ---- 위쪽 큰 옵션(D-141): 고른 채널의 복구 켜기 · 잡음 줄이기 강도 · 잡소리 구간 · 주변 소리 남김. 세부 값은 '세부 설정'에서
// 소리 나누기(D-145·D-146): 일곱 소리, 값 −100~+100(0 그대로, −100 지움, +100 두 배). 분석(찾은 소리·제안)은 채널마다 기억해
// 찾은 소리만 보인다(삼성 오디오 지우개처럼) — '모두 보기'로 전부. 분석 전이거나 새로 고친 뒤면 전부 보인다
const SOUNDS = [['voice', '음성'], ['tonal', '웅웅거림(톤)'], ['noise', '지속 잡음'], ['reverb', '울림'], ['low', '저음 잡음(바람·진동)'], ['transient', '튀는 소리'], ['other', '나머지']];
let soundInfo = {};
let soundAll = false;
const sgnTxt = (v) => (v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0');
const sndTxt = (v) => (v === 0 ? '0 · 그대로' : v <= -100 ? '−100 · 지움' : `${v > 0 ? '+' : '−'}${Math.abs(v)} · ${v > 0 ? '+' : ''}${(20 * Math.log10(1 + v / 100)).toFixed(1).replace('-', '−')}dB`);
// 엔진 soundLevels와 같음: 예전 stems(0~100% 크기)는 v = L − 100
function soundLevelsOf(p) {
  if (p?.sounds) return Object.fromEntries(SOUNDS.map(([k]) => [k, p.sounds[k] ?? 0]));
  if (p?.stems) { const v = (k) => (p.stems[k] ?? 100) - 100; return { voice: v('voice'), tonal: v('noise'), noise: v('noise'), reverb: v('reverb'), low: v('other'), transient: v('other'), other: v('other') }; }
  return null;
}
function setSounds(patch, queue = true) {
  const p = effP(), sp = sepOf(p);
  const next = { ...(pending.sounds || soundLevelsOf(p) || Object.fromEntries(SOUNDS.map(([k]) => [k, 0]))), ...patch };
  const off = Object.values(next).every((v) => v === 0);
  // 학습형 분리(세부 설정)와 함께 켤 수 없다 — 나누기를 쓰면 분리는 끈다. 예전 형식 stems는 sounds로 옮긴다
  const ch = { sounds: off ? null : next, stems: null, ...(!off && sp.engine !== 'none' && sp.strength > 0 ? { separation: null } : {}) };
  if (queue) queueParams(ch); else setParams(ch);
  if (!off) ensureOn();
}
async function analyzeSounds(ch) {
  const { suggestion: s } = await api('/api/restore/auto', { tool: 'stems', frame: F.frame, channel: ch });
  soundInfo[ch] = s;
  return s;
}
function buildSoundRows() {
  if ($('sndRows').childElementCount) return;
  $('sndRows').innerHTML = SOUNDS.map(([k, name]) => `<div class="sndrow ${k}" id="sndRow_${k}"><div class="snd-top"><b>${name}</b><span class="si" id="sndI_${k}"></span><button class="snd-sug" id="sndS_${k}" hidden></button></div><div class="snd-ctl"><input type="range" id="snd_${k}" min="-100" max="100" step="1" value="0" disabled title="두 번 누르면 0"><span class="sv" id="sndV_${k}">—</span></div></div>`).join('');
  for (const [k] of SOUNDS) {
    const el = $(`snd_${k}`);
    el.oninput = () => { const v = Number(el.value); $(`sndV_${k}`).textContent = sndTxt(v); setSounds({ [k]: v }); };
    el.ondblclick = () => { el.value = 0; setSounds({ [k]: 0 }, false); };
    $(`sndS_${k}`).onclick = () => { const it = soundInfo[waveCh]?.measured.sounds.find((q) => q.key === k); if (it) setSounds({ [k]: it.value }, false); };
  }
  $('sndReset').onclick = () => setParams({ sounds: null, stems: null });
  $('sndAll').onclick = () => { soundAll = !soundAll; renderAudioPanel(); };
  $('sndApply').onclick = () => { const it = soundInfo[waveCh]; if (it) setSounds(Object.fromEntries(it.measured.sounds.map((q) => [q.key, q.value])), false); };
  $('sndAnalyze').onclick = async () => {
    const ch = waveCh, b = $('sndAnalyze');
    b.disabled = true; b.textContent = '분석 중…';
    try {
      if (!await flushChannel()) return;
      const s = await analyzeSounds(ch);
      const sug = s.measured.sounds.filter((q) => q.suggest);
      autoNotes[ch] = `<b>${nChannels() > 1 ? `CH${ch + 1} ` : ''}소리 분석</b> — 찾은 소리 ${s.measured.sounds.filter((q) => q.found && q.key !== 'voice').length}가지${sug.length ? `, 지우기 제안 ${sug.map((q) => `${q.name} ${sgnTxt(q.value)}`).join(' · ')}` : ', 지울 만한 소리 없음'}. 값은 바꾸지 않았습니다 — 줄마다 '제안'을 누르거나 '제안대로'.${s.warnings.length ? '<br>' + s.warnings.map((w) => '⚠ ' + esc(w.message)).join('<br>') : ''}<details class="small"><summary>잰 내용 자세히</summary>${esc(s.explain)}</details>`;
    } catch (e) {
      if (e.code !== 'STALE') autoNotes[ch] = `<b>소리 분석 실패</b> — ${esc(e.message)}`;
    } finally {
      b.textContent = '소리 분석';
      renderAudioPanel();
      showAutoNote();
    }
  };
}
function renderStems(f, p) {
  buildSoundRows();
  const cap = S.capabilities?.separation, ok = !!f && !!cap?.available;
  const lv = soundLevelsOf(p), info = soundInfo[waveCh];
  const byKey = Object.fromEntries((info?.measured.sounds || []).map((q) => [q.key, q]));
  let hidden = 0;
  for (const [k] of SOUNDS) {
    const el = $(`snd_${k}`), v = lv?.[k] ?? 0, it = byKey[k];
    el.disabled = !ok;
    if (document.activeElement !== el) el.value = v;
    $(`sndV_${k}`).textContent = f ? sndTxt(v) : '—';
    $(`sndV_${k}`).className = 'sv ' + (v < 0 ? 'cut' : v > 0 ? 'up' : 'zero');
    $(`sndI_${k}`).textContent = it ? `몫 ${it.share_pct}%${it.pause_vs_speech_db != null ? ` · 쉼에서 말소리보다 ${-it.pause_vs_speech_db}dB 작음` : ''}` : '';
    $(`sndI_${k}`).title = it?.why || '';
    const sb = $(`sndS_${k}`);
    sb.hidden = !it?.suggest;
    if (it?.suggest) { sb.textContent = v === it.value ? `제안 ${sgnTxt(it.value)} ✓` : `제안 ${sgnTxt(it.value)}`; sb.className = 'snd-sug' + (v === it.value ? ' done' : ''); sb.title = `${it.why} — 누르면 ${sgnTxt(it.value)}`; sb.disabled = !ok; }
    const show = !info || soundAll || it?.found || v !== 0;
    $(`sndRow_${k}`).hidden = !show;
    if (!show) hidden++;
  }
  $('sndAll').hidden = !info;
  $('sndAll').textContent = soundAll ? '찾은 소리만' : `모두 보기${hidden ? `(+${hidden})` : ''}`;
  $('sndAnalyze').disabled = !ok || $('sndAnalyze').textContent !== '소리 분석';
  $('sndApply').disabled = !ok || !info;
  $('sndReset').disabled = !ok || !lv;
  const on = !!lv && Object.values(lv).some((v) => v !== 0);
  $('stemsHint').textContent = !cap ? '' : !cap.available ? (cap.checking ? '엔진 확인 중' : '분리 엔진 사용 불가') : on ? '켜짐' : info ? '분석됨 · 꺼짐' : '꺼짐';
  $('stemsHint').title = cap && !cap.available ? cap.message : '';
}
function renderBig(f) {
  const n = nChannels(), tag = n > 1 ? `CH${waveCh + 1} ` : '';
  renderStems(f, f ? effP() : null);
  $('autoAudioLbl').textContent = `② ${tag}자동 복구`;
  for (const id of ['chOn', 'boStrength', 'boFindBursts', 'boBurstList']) $(id).disabled = !f;
  $('chOnLbl').textContent = `${tag}복구 켜기`;
  if (!f) { $('boStrengthV').textContent = $('boBurstV').textContent = '—'; $('chOnHint').textContent = ''; $('chOn').checked = false; return; }
  const p = effP(), on = f.enabled && selectedChannels().includes(waveCh);
  $('chOn').checked = on;
  $('chOnHint').textContent = on ? '켜짐 — 아래 값으로 잡음을 줄입니다' : '꺼짐 — 이 채널은 원본 그대로';
  const sk = (p.strength_keyframes || []).length, v = p.strength ?? 0;
  if (document.activeElement !== $('boStrength')) $('boStrength').value = v;
  $('boStrength').disabled = sk > 0;
  $('boStrength').title = sk ? '구간별 강도 키프레임이 있어 이 값은 쓰지 않습니다(세부 설정 → 구간별 강도).' : '최대 감쇠 = 0.3 × 값 dB';
  $('boStrengthV').textContent = sk ? '구간별' : String(v);
  const br = p.burst?.ranges || [], q = br.filter((r) => r.quiet).length;
  $('boBurstV').textContent = br.length ? `${br.length}곳${q ? ` · 말 없음 ${q}` : ''}` : '없음';
}
$('boStrength').oninput = () => { $('boStrengthV').textContent = $('boStrength').value; queueParams({ strength: Number($('boStrength').value) }); };
$('chOn').onchange = async () => {
  const want = $('chOn').checked;
  if (!await flushChannel()) return;
  const f = audioFilter();
  if (!f) return;
  if (nChannels() === 1) return sendFilter({ enabled: want, params: { channels: want ? [0] : [] } });
  const chs = selectedChannels().filter((c) => c !== waveCh);
  if (want) chs.push(waveCh);
  await sendFilter({ ...(want && !f.enabled ? { enabled: true } : {}), params: { channels: chs.sort((a, b) => a - b) } });
};
$('boFindBursts').onclick = () => $('findBursts').click();
// 목록 보기: 세부 설정을 펼치고 잡소리 묶음을 열어 그 자리로
$('boBurstList').onclick = () => {
  $('advAudio').open = true;
  const sect = [...document.querySelectorAll('#pFx .sect')].find((x) => x.textContent.startsWith('잡소리 구간 낮추기'));
  if (sect?.classList.contains('closed')) sect.click();
  (sect || $('burstBox')).scrollIntoView({ block: 'start', behavior: 'smooth' });
};
let audioBuilt = false;
function renderAudioPanel() {
  const f = audioFilter();
  renderBig(f);
  for (const id of ['aEnabled', 'aAlgo', 'setNp', 'addBp', 'addEq', 'resetAudio', 'addSk', 'clearSk', 'sepEngine', 'sepMode', 'limitOn', 'limitDb', 'ambKeep', 'voicePreset', 'addDuck', 'clearDuck', 'duckDepth', 'findSpeakers', 'burstDepth', 'burstFrom', 'findBursts', 'burstRise', 'burstMid', 'addBurst', 'clearBurst']) $(id).disabled = !f;
  if (!f) { for (const id of ['npBox', 'bpBox', 'eqBox', 'skBox', 'matchBox', 'duckBox', 'burstBox']) setHtml($(id), '<div class="hint">—</div>'); $('setMatch').disabled = $('clearMatch').disabled = true; return; }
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
  for (const id of ['sr_speech_db', 'sn_speech_db']) $(id).disabled = sp.engine === 'none' || sp.mode !== 'mask'; // 마스크 방식에서만
  // 주변 소리 남김(원음 혼합의 dB 보기, 2026-11-13): 빼낸 성분을 (1 − wet) 배로 다시 섞는다 → 20·log10(1 − wet)
  const wet = p.wet ?? 100, amb = $('ambKeep');
  amb.value = [...amb.options].some((o) => o.value === String(wet)) ? String(wet) : 'custom';
  $('ambHint').textContent = wet >= 100 ? '다 뺌' : wet <= 0 ? '원음 그대로' : `빼낸 소리 ${(20 * Math.log10(1 - wet / 100)).toFixed(1)} dB (원음 혼합 ${wet}%)`;
  $('voicePreset').disabled = !(S.capabilities?.separation?.available);
  const cap = S.capabilities?.separation;
  setHtml($('sepStatus'), cap ? (cap.available ? `<span class="faint">엔진: ${esc(cap.message)}</span>` : `<span style="color:var(--err-text)">${esc(cap.message)}</span>`) : '');
  fillParams('d', DYN_PARAMS, p);
  $('limitOn').checked = p.limit_db != null;
  $('limitDb').value = p.limit_db ?? -1;
  $('limitDb').disabled = p.limit_db == null;
  renderChannels();
  const n = nChannels(), on = selectedChannels().includes(waveCh), own = !!f.params.channel_params?.[waveCh];
  $('aEditCh').innerHTML = n > 1 ? `<b>CH${waveCh + 1} 설정</b> · ${on ? '복구 켜짐' : '<span style="color:var(--err-text)">이 채널은 복구 꺼짐(원본 그대로)</span>'} · ${own ? '이 채널만의 값' : '공통 값 사용 중(고치면 이 채널만 바뀜)'} — 위 CH 탭으로 채널을 바꿉니다.` : '';
  $('notch').value = String(p.notch_hz || 0);
  $('notchH').value = p.notch_harmonics || 0;
  renderMatch(p);
  const np = p.noise_profile;
  setHtml($('npBox'), np ? `<div><span class="mono">${tcOf(np.start_sec)} ~ ${tcOf(np.end_sec)}</span> (${(np.end_sec - np.start_sec).toFixed(2)}초)<button class="x" data-np>✕</button></div>` : `<div class="hint">없음 → 자동 추정(${p.algorithm === 'nrs-spectral-attenuation-2' ? 'MCRA: 1.5초 창 최소값으로 말소리 판단, 쉼에서 잡음 갱신' : '1.5초 창 최소값 추적'})</div>`);
  const bp = p.bypass_ranges || [];
  setHtml($('bpBox'), bp.length ? bp.map((r, i) => `<div><span class="mono">${tcOf(r.start_sec)} ~ ${tcOf(r.end_sec)}</span><button class="x" data-bp="${i}">✕</button></div>`).join('') : '<div class="hint">없음</div>');
  renderSubDuck(p);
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
  const paths = await window.nrsPick('media'); // 예전엔 한 개 고르기 응답({path})을 paths로 읽어 늘 빈 값이었다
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
$('resetAudio').onclick = () => setParams({ algorithm: 'nrs-spectral-attenuation-2', strength: 0, strength_keyframes: [], wet: 100, highpass_hz: 0, notch_hz: 0, notch_harmonics: 0, eq: [], noise_profile: null, bypass_ranges: [], attack_ms: 50, release_ms: 300, speech_protect: 50, tonal_suppress: 0, gate: 0, declick: 0, dereverb: 0, thump: 0, match: null, separation: null, sounds: null, stems: null, level: 0, level_target_db: -26, compress: 0, limit_db: null, out_gain_db: 0, substitute: null, duck: null, burst: null });
$('sepEngine').onchange = () => setParams({ separation: $('sepEngine').value === 'none' ? null : { ...sepOf(effP()), engine: $('sepEngine').value } });
$('sepMode').onchange = () => setParams({ separation: { ...sepOf(effP()), mode: $('sepMode').value } });
$('ambKeep').onchange = () => { if ($('ambKeep').value !== 'custom') setParams({ wet: Number($('ambKeep').value) }); };
// 음성만 강조(2026-11-17 사용자 청취 13번이 낫다, D-122): 분리 80(마스크, 쉼 40dB·말소리 칸 15dB) + 겹친 억제 끔 + 울림 줄이기 60 + 주변 소리 −24dB
// + 말소리 레벨링 100(목표 −26dBFS — 카메라 가까운 기자와 먼 인터뷰이의 크기 차를 줄임) + 봉우리 제한 −2dBTP. 출력 이득은 녹음마다 달라 건드리지 않음.
// 다른 값(하이패스·톤 억제·톤 맞추기…)은 그대로
$('voicePreset').onclick = () => setParams({
  sounds: null, stems: null, separation: { ...sepOf(effP()), engine: 'dfn3', strength: 80, mode: 'mask', speech_db: 15 },
  strength: 0, strength_keyframes: [], gate: 0, dereverb: 60, wet: 94, level: 100, level_target_db: -26, limit_db: -2,
}, { enable: true });
$('limitOn').onchange = () => setParams({ limit_db: $('limitOn').checked ? Math.min(0, Math.max(-20, Number($('limitDb').value) || -1)) : null });
$('limitDb').onchange = () => { if ($('limitOn').checked) setParams({ limit_db: Math.min(0, Math.max(-20, Number($('limitDb').value) || -1)) }); };
$('aEnabled').onchange = () => {
  const enabled = $('aEnabled').checked;
  return sendFilter({ enabled, ...(enabled && nChannels() === 1 && { params: { channels: [0] } }) });
};
$('aAlgo').onchange = () => setParams({ algorithm: $('aAlgo').value });
$('setNp').onclick = () => {
  if (!sel || sel.b - sel.a < 0.25) return status($('fxStatus'), '오디오 비교 파형에서 0.25초 이상 잡음만 있는 구간을 드래그해 선택하세요.', 'err');
  setParams({ noise_profile: { start_sec: round3(sel.a), end_sec: round3(sel.b) } });
};
$('addBp').onclick = () => {
  if (!sel || sel.b - sel.a < 0.02) return status($('fxStatus'), '오디오 비교 파형에서 원음 그대로 둘 구간을 드래그해 선택하세요.', 'err');
  setParams({ bypass_ranges: [...(effP().bypass_ranges || []), { start_sec: round3(sel.a), end_sec: round3(sel.b) }] });
};
// ---- 낮출 구간(D-124): 자동 제안 → 편집자가 시작·끝을 고치고 지우고 더한다(auto 표시는 화면용 — 엔진은 start_sec·end_sec만 쓴다)
// 결함 구간 대체(D-123)는 화면에서 뺐다(D-139): 음성 복구는 다른 채널을 참고할 수 없다 — 예전 프로젝트에 켜져 있으면 renderLegacy가 알린다
const sortR = (rs) => [...rs].sort((a, b) => a.start_sec - b.start_sec);
let spkSuggest = null; // 마지막 '낮출 목소리 찾기' 결과(채널별)
function rangeRows(rs, tag) {
  return rs.map((r, i) => `<div><span class="mono" data-${tag}go="${i}" style="cursor:pointer" title="눌러서 이 구간을 선택(파형)">${tcOf(r.start_sec)}</span>
    <input type="number" data-${tag}="${i}" data-f="start_sec" value="${r.start_sec}" min="0" step="0.01" style="width:70px" title="시작(초)">~<input type="number" data-${tag}="${i}" data-f="end_sec" value="${r.end_sec}" min="0" step="0.01" style="width:70px" title="끝(초)">초
    ${tag === 'bs' ? `<label class="small" title="말이 없는 동안의 쿵·스침이면 켜세요: 목소리가 없는 순간에만 낮은 소리·목소리 대역을 앞뒤 1초의 바닥 소리(방 소리) 크기까지 낮춥니다. 목소리가 있는 순간과 높은 대역(ㅅ·ㅆ)은 보통대로. 목소리가 거의 없는(20% 미만) 제안은 처음부터 켜집니다."><input type="checkbox" data-bsq="${i}"${r.quiet ? ' checked' : ''}>말 없음</label>` : ''}
    ${r.auto ? `<span class="faint">제안${r.rise_db != null ? ` ${BURST_KIND[r.kind] || ''} +${r.rise_db}dB` : ''}${r.voiced != null ? ` · 목소리 ${Math.round(r.voiced * 100)}%` : ''}</span>` : ''}<button class="x" data-${tag}x="${i}">✕</button></div>`).join('');
}
const BURST_KIND = { high: '고역', low: '저역', both: '고역·저역' };
function renderSubDuck(p) {
  const bs = p.burst || null, br = sortR(bs?.ranges || []);
  $('burstDepth').value = bs?.depth_db ?? 40;
  $('burstFrom').value = String(bs?.from_hz ?? 2000);
  $('burstMid').checked = bs?.mid ?? true;
  $('clearBurst').disabled = !br.length;
  setHtml($('burstBox'), br.length ? rangeRows(br, 'bs') : '<div class="hint">없음</div>');
  const d = p.duck || null, dr = sortR(d?.ranges || []);
  $('duckDepth').value = d?.depth_db ?? 20;
  $('clearDuck').disabled = !dr.length;
  setHtml($('duckBox'), dr.length ? rangeRows(dr, 'dk') : '<div class="hint">없음</div>');
  const sg = spkSuggest?.channel === waveCh ? spkSuggest : null;
  if (!sg) setHtml($('duckInfo'), '');
}
const duckSet = (patch) => { const d = effP().duck || { ranges: [], depth_db: 20 }; const nd = { ...d, ...patch }; setParams({ duck: nd.ranges.length ? nd : (patch.ranges ? null : nd) }); };
const editRange = (rs, i, f, v) => {
  const out = sortR(rs).map((r) => ({ ...r }));
  const r = out[i];
  r[f] = round3(Math.max(0, v));
  if (!(r.end_sec > r.start_sec)) return null;
  r.auto = r.auto ? 'edited' : undefined; // 고친 제안은 다음 자동 찾기 때 지우지 않는다
  if (!r.auto) delete r.auto;
  return out;
};
// 제안을 넣었으면 바로 들리게: 음성 복구를 켜고 이 채널을 처리할 채널에 넣는다(다른 값은 그대로 — 기본값이면 낮추기만 걸림)
async function ensureOn() {
  const f = audioFilter(), chs = f.params.channels;
  const patch = {};
  if (!f.enabled) patch.enabled = true;
  if (Array.isArray(chs) && !chs.includes(waveCh)) patch.params = { channels: [...chs, waveCh].sort((a, b) => a - b) };
  if (Object.keys(patch).length) await sendFilter(patch);
}
const goRange = (r) => { sel = { a: r.start_sec, b: r.end_sec }; drawOverlays(); };
// 잡소리 구간 듣기: 지금 미리듣기 창 밖이면 작업 구간을 그 앞뒤 1.5초로 옮겨 다시 만들고 구간을 선택한다(재생은 편집자가)
async function listenRange(r) {
  if (S.preview && r.start_sec >= S.preview.start && r.end_sec <= S.preview.end) return goRange(r);
  roll = false;
  T.in = Math.max(0, r.start_sec - 1.5); T.out = Math.min(duration(), r.end_sec + 1.5); T.t = T.in;
  updateWork();
  await makePreview(false, pvRange(), true);
  goRange(r);
}
// ---- 잡소리 구간 낮추기(D-140): 후보 찾기(제안) → 편집자가 들어 보고 지우고 고치고 더한다(auto·kind·rise_db는 화면용 — 엔진은 start_sec·end_sec만 쓴다)
const burstSet = (patch) => { const b = effP().burst || { ranges: [], depth_db: 40, from_hz: 2000 }; const nb = { ...b, ...patch }; setParams({ burst: nb.ranges.length ? nb : (patch.ranges ? null : nb) }); };
$('burstDepth').onchange = () => burstSet({ depth_db: Math.min(60, Math.max(0, Math.round(Number($('burstDepth').value) || 0))) });
$('burstFrom').onchange = () => burstSet({ from_hz: Number($('burstFrom').value) });
$('burstMid').onchange = () => burstSet({ mid: $('burstMid').checked });
$('addBurst').onclick = () => {
  if (!sel || sel.b - sel.a < 0.02) return status($('fxStatus'), '오디오 비교 파형에서 잡소리 구간을 드래그해 선택하세요.', 'err');
  if (sel.b - sel.a > 10) return status($('fxStatus'), '잡소리 구간은 10초까지입니다. 잡소리 한 덩어리씩 고르세요.', 'err');
  burstSet({ ranges: sortR([...(effP().burst?.ranges || []), { start_sec: round3(sel.a), end_sec: round3(sel.b) }]) });
  ensureOn();
};
$('clearBurst').onclick = () => setParams({ burst: null });
$('burstBox').onclick = (e) => {
  const rs = sortR(effP().burst?.ranges || []);
  if (e.target.dataset.bsx !== undefined) burstSet({ ranges: rs.filter((_, j) => j !== Number(e.target.dataset.bsx)) });
  else if (e.target.dataset.bsgo !== undefined) guarded($('fxStatus'), () => listenRange(rs[Number(e.target.dataset.bsgo)]));
};
$('burstBox').onchange = (e) => {
  if (e.target.dataset.bsq !== undefined) { // 말 없음(D-140 4차): 고친 제안으로 남긴다(다시 찾아도 지우지 않음)
    const out = sortR(effP().burst?.ranges || []).map((r) => ({ ...r })), r = out[Number(e.target.dataset.bsq)];
    if (e.target.checked) r.quiet = true; else delete r.quiet;
    if (r.auto) r.auto = 'edited';
    return burstSet({ ranges: out });
  }
  const i = e.target.dataset.bs;
  if (i === undefined) return;
  const out = editRange(effP().burst?.ranges || [], Number(i), e.target.dataset.f, Number(e.target.value));
  if (!out) { status($('fxStatus'), '끝이 시작보다 뒤여야 합니다.', 'err'); return renderAudioPanel(); }
  burstSet({ ranges: out });
};
$('findBursts').onclick = () => guarded($('fxStatus'), async () => {
  if (!await flushChannel()) return;
  const btn = $('findBursts');
  btn.disabled = true;
  $('burstInfo').textContent = `CH${waveCh + 1}에서 갑자기 솟은 소리를 찾는 중…`;
  try {
    const { suggestion: r } = await api('/api/restore/auto', { tool: 'bursts', channel: waveCh, min_rise_db: Number($('burstRise').value) });
    // 고친 것·직접 넣은 것은 남기고, 예전 제안(고치지 않은 것)만 새 제안으로 바꾼다
    const { mine, add } = burstMerge(effP(), r);
    burstSet({ ranges: sortR([...mine, ...add]) });
    if (add.length) ensureOn();
    setHtml($('burstInfo'), burstMsg(r, add));
  } catch (e) { $('burstInfo').textContent = ''; throw e; } finally { btn.disabled = !audioFilter(); }
});
// 고친 것·직접 넣은 것은 남기고, 예전 제안(고치지 않은 것)만 새 제안으로 바꾼다. 목소리가 거의 없는(20% 미만) 제안은 '말 없음'으로(D-140 5차)
function burstMerge(p, r) {
  const mine = (p.burst?.ranges || []).filter((q) => q.auto !== true);
  const add = r.ranges.filter((q) => !mine.some((m) => q.start_sec < m.end_sec && q.end_sec > m.start_sec)).map((q) => ({ ...q, auto: true, ...(q.voiced != null && q.voiced < 0.2 ? { quiet: true } : {}) }));
  return { mine, add };
}
const burstMsg = (r, add) => (r.ranges.length ? `제안 ${add.length}곳을 넣었습니다(솟은 크기 ${r.min_rise_db}dB 넘는 곳${r.found > r.ranges.length ? `, 큰 순 ${r.ranges.length}곳만 — 모두 ${r.found}곳` : ''}${add.some((q) => q.quiet) ? `, 그중 말 없음 ${add.filter((q) => q.quiet).length}곳` : ''}). <b>시각을 눌러 들어 보고 말소리('ㅅ·ㅆ' 등)면 ✕로 지우세요.</b>` : '갑자기 솟은 곳을 찾지 못했습니다. 들리는 곳이 있으면 파형에서 골라 \'선택 → 잡소리 구간\'.');
$('duckDepth').onchange = () => duckSet({ depth_db: Math.min(60, Math.max(0, Math.round(Number($('duckDepth').value) || 0))) });
$('addDuck').onclick = () => {
  if (!sel || sel.b - sel.a < 0.05) return status($('fxStatus'), '오디오 비교 파형에서 낮출 구간을 드래그해 선택하세요.', 'err');
  duckSet({ ranges: sortR([...(effP().duck?.ranges || []), { start_sec: round3(sel.a), end_sec: round3(sel.b) }]) });
  ensureOn();
};
$('clearDuck').onclick = () => setParams({ duck: null });
$('duckBox').onclick = (e) => {
  const rs = sortR(effP().duck?.ranges || []);
  if (e.target.dataset.dkx !== undefined) duckSet({ ranges: rs.filter((_, j) => j !== Number(e.target.dataset.dkx)) });
  else if (e.target.dataset.dkgo !== undefined) goRange(rs[Number(e.target.dataset.dkgo)]);
};
$('duckBox').onchange = (e) => {
  const i = e.target.dataset.dk;
  if (i === undefined) return;
  const out = editRange(effP().duck?.ranges || [], Number(i), e.target.dataset.f, Number(e.target.value));
  if (!out) { status($('fxStatus'), '끝이 시작보다 뒤여야 합니다.', 'err'); return renderAudioPanel(); }
  duckSet({ ranges: out });
};
const applySpk = () => {
  const sg = spkSuggest;
  if (!sg || sg.channel !== waveCh) return;
  const mine = (effP().duck?.ranges || []).filter((q) => q.auto !== true);
  duckSet({ ranges: sortR([...mine, ...sg.ranges.map((q) => ({ ...q, auto: true }))]) });
  ensureOn();
};
$('duckInfo').onclick = (e) => { if (e.target.dataset.spkapply !== undefined) applySpk(); };
$('findSpeakers').onclick = () => guarded($('fxStatus'), async () => {
  if (!await flushChannel()) return;
  const btn = $('findSpeakers');
  btn.disabled = true;
  $('duckInfo').textContent = `CH${waveCh + 1} 말 덩어리를 나누는 중…`;
  try {
    const { suggestion: r } = await api('/api/restore/auto', { tool: 'speakers', channel: waveCh });
    spkSuggest = r;
    const [nr, fr] = [r.speakers?.find((s) => s.role === 'near'), r.speakers?.find((s) => s.role === 'far')];
    const conf = { high: '높음', medium: '보통', low: '낮음' }[r.confidence];
    const line = nr ? `가까운 목소리(낮출 후보) ${nr.seconds}초 ${nr.segments}덩어리 · ${nr.level_db}dB · ${nr.pitch_hz}Hz / 먼 목소리 ${fr.seconds}초 ${fr.segments}덩어리 · ${fr.level_db}dB · ${fr.pitch_hz}Hz — 크기 차 ${r.level_gap_db}dB, 확신도 <b>${conf}</b>` : '말 덩어리가 너무 적어 나눌 수 없습니다.';
    // 자동으로 적용하지 않는다: 핀 마이크에서는 가까운(큰) 목소리가 인터뷰이라 거꾸로 낮출 수 있고, 실제 녹음에서 두 사람이 섞였다(D-124)
    const low = r.confidence === 'low';
    setHtml($('duckInfo'), line + (!nr ? '' : (low ? `<div style="color:var(--err-text)">두 목소리가 잘 갈리지 않아 이 제안은 믿기 어렵습니다 — 기자 구간을 파형에서 골라 '선택 → 낮추기'로 넣는 것을 권합니다.</div>` : '')
      + `<div class="faint">카메라 마이크 채널에서 쓰세요. 핀 마이크 채널에서는 가까운 목소리가 인터뷰이입니다.</div><button class="btn small" data-spkapply>${low ? '그래도 ' : ''}제안 적용(${r.ranges.length}곳) — 적용 뒤 목록에서 고치세요</button>`));
  } catch (e) { $('duckInfo').textContent = ''; throw e; } finally { btn.disabled = !audioFilter(); }
});
const round3 = (x) => Math.round(x * 1000) / 1000;
let pending = {}, timer = null, audioEdit = 0, audioWrites = Promise.resolve(true);
function queueParams(p) { audioEdit++; Object.assign(pending, p); clearTimeout(timer); timer = setTimeout(flushParams, 250); }
function flushParams() { return Object.keys(pending).length ? setParams({}) : audioWrites; }
async function flushChannel() {
  const epoch = S.clipEpoch, ch = waveCh;
  return await flushParams() && epoch === S.clipEpoch && ch === waveCh;
}
function setParams(p, { enable = false } = {}) {
  clearTimeout(timer);
  const ch = waveCh, patch = { ...pending, ...p };
  pending = {};
  if (patch.separation?.engine === 'dfn3' && patch.separation.strength > 0) {
    patch.sounds = null;
    patch.stems = null;
  }
  return sendFilter(() => {
    const params = routeParams(patch, ch);
    if (!enable) return { params };
    params.channels = channelsWith(ch);
    return { enabled: true, params };
  });
}
const channelsWith = (ch) => [...new Set([...selectedChannels(), ch])].sort((a, b) => a - b);
// 음성 채널별 설정: 채널이 둘 이상이면 강도·잡음 샘플 등은 지금 고른 채널(waveCh)에만 쓴다(channel_params[채널]).
// 알고리즘·처리할 채널은 공통. 채널마다 다른 목소리가 들어 있는 P2 4채널을 채널별로 복구하기 위해(사용자 요청)
const CH_KEYS = ['strength', 'strength_keyframes', 'wet', 'highpass_hz', 'notch_hz', 'notch_harmonics', 'eq', 'noise_profile', 'bypass_ranges', 'attack_ms', 'release_ms', 'speech_protect', 'tonal_suppress', 'gate', 'declick', 'dereverb', 'thump', 'match', 'separation', 'level', 'level_target_db', 'compress', 'limit_db', 'out_gain_db', 'substitute', 'duck', 'burst', 'stems', 'sounds'];
const chParams = (ch) => { const b = audioFilter()?.params || {}; return { ...b, ...(b.channel_params?.[ch] || {}) }; };
const effP = () => (nChannels() > 1 ? chParams(waveCh) : audioFilter()?.params || {});
function routeParams(p, ch = waveCh) {
  if (nChannels() <= 1) return p;
  const out = {}, mine = {};
  for (const [k, v] of Object.entries(p)) (CH_KEYS.includes(k) ? mine : out)[k] = v;
  if (Object.keys(mine).length) {
    const cps = [...(audioFilter().params.channel_params || [])];
    while (cps.length < nChannels()) cps.push(null);
    cps[ch] = { ...(cps[ch] || {}), ...mine };
    out.channel_params = cps;
  }
  return out;
}
// 먼저 보낸 값이 반영된 뒤 채널별 배열을 만든다. 클립을 떠난 뒤에는 그 요청을 보내지 않는다.
function sendFilter(body) {
  audioEdit++;
  const epoch = S.clipEpoch;
  const task = audioWrites.then(() => writeAudio(body, epoch));
  audioWrites = task;
  task.then(() => { if (task === audioWrites) audioWrites = Promise.resolve(true); });
  return task;
}
async function writeAudio(body, epoch) {
  if (epoch !== S.clipEpoch) return false;
  try {
    const v = await api('/api/restore/filter', { id: 'audio_restore', clipEpoch: epoch, ...(typeof body === 'function' ? body() : body) });
    if (epoch !== S.clipEpoch || v.audioRevision < S.audioRevision) return false;
    apply(v, { meta: false });
    status($('fxStatus'), audioFilter().enabled ? '설정을 바꿨습니다(저장 전).' : '음성 복구 꺼짐 — 결과 = 원음');
    if (S.preview) schedulePreview();
    return true;
  } catch (e) {
    if (epoch !== S.clipEpoch) return false;
    status($('fxStatus'), e.message, 'err');
    try { apply(await api('/api/restore/state?light=1'), { meta: false }); } catch { /* 최초 오류를 유지 */ }
    return false;
  }
}

// ---------------------------------------------------------------- 오디오 비교 · A/B (Web Audio로 3개를 동시에 재생, 이득만 전환)
const KINDS = ['orig', 'processed', 'removed'];
let ctx = null, buffers = null, nodes = null, playing = false, startedAt = 0, offset = 0, abKind = 'processed', sel = null, raf = 0, specCache = {};
let pvTimer = null;
// 이어 듣기 창(D-131): 작업 구간(I~O) 밖에서 재생하면 보정음을 재생 위치부터 짧은 창으로 만들고, 창이 끝나기 전에 다음 창을 만들어 이어 붙인다.
// 예전에는 작업 구간 10초에 묶여 재생 중에는 그 밖으로 옮길 수 없었고, 옮기면 작업 구간(I~O)이 함께 바뀌었다
const ROLL_FIRST = 5, ROLL_SEC = 10, ROLL_AHEAD = 6, ROLL_XF = 0.03; // 초: 옮긴 자리의 첫 창 · 이어지는 창 · 남은 시간이 이보다 짧으면 다음 창을 만든다 · 두 창을 겹쳐 넘기는 길이(창마다 따로 처리해 이음새 값이 조금 다르다 — 같은 시각의 같은 소리끼리 교차)
let roll = false, nextWin = null, nextReady = null, nextBusy = false, nextSeq = 0, winSeq = 0, winBusy = false, prepSec = 2; // winBusy: 지금 들을 창을 만드는 중(그동안 다음 창은 부탁하지 않는다), prepSec: 최근 준비에 걸린 시간
const rollFirst = () => Math.max(ROLL_FIRST, Math.min(6, prepSec + 2.5)); // 컴퓨터가 바쁘면 첫 창을 길게 — 첫 창과 바로 뒤 창을 차례로 준비하는 동안 재생이 첫 창을 지나쳐 버리지 않게
const audioOn = () => !!S.project && !!source()?.metadata.has_audio && !!audioFilter()?.enabled && selectedChannels().length > 0;
const pvRange = () => (roll ? { start: T.t, duration: Math.max(0.5, Math.min(rollFirst(), duration() - T.t)) } : { start: T.in, duration: Math.max(0.5, T.out - T.in) });
function dropNext() { nextSeq++; for (const n of nextWin?.nodes || []) { try { n.s.stop(); } catch {} }
  if (nextWin && nodes && ctx) for (const n of nodes) { n.x.gain.cancelScheduledValues(0); n.x.gain.setValueAtTime(1, ctx.currentTime); }
  nextWin = null; nextReady = null; nextBusy = false;
}
// 다음 창을 미리 만들어 둔다(둘째 작업자). 장치 시각에 거는 일은 rollTick이 한다
// after: 지금 만드는 첫 창 바로 뒤에 이어 만든다. 첫 창이 끝나기 전에 되어야 하므로 짧게(그 뒤부터는 긴 창)
function requestNext(from, after = false) {
  if (!(duration() - from > 0.2)) return;
  const my = nextSeq;
  nextBusy = true;
  loadWin({ start: from, duration: Math.min(after ? ROLL_FIRST : ROLL_SEC, duration() - from), ...(after && { after: winSeq }) }, false, true, true).then((w) => { if (my === nextSeq) { nextBusy = false; nextReady = w; } }, () => { if (my === nextSeq) nextBusy = false; });
}
function schedulePreview() { clearTimeout(pvTimer); dropNext(); winBusy = true; pvTimer = setTimeout(() => makePreview(true, pvRange(), true), 500); }
function clearPreview() { clearTimeout(pvTimer); winSeq++; winBusy = false; stop(); roll = false; buffers = null; S.preview = null; renderListenMatch(); specCache = {}; offset = 0; sel = null; drawAll(); $('playBtn').disabled = !S.project; $('pvWarn').innerHTML = ''; status($('pvStatus'), ''); }
// 미리듣기 한 구간을 만들어 받는다. 화면 상태는 바꾸지 않는다(apply·swap은 부른 쪽이)
// quick: 잡음 샘플이 30초보다 멀면 사이를 건너뛰고 그 부분만 붙여 처리한다(준비 시간이 위치와 상관없이 같다). '미리듣기' 버튼은 예전처럼 120초까지 이어서 처리
async function loadWin(range, now = false, quick = true, next = false) {
  // 음량 맞춤 값은 쓸 때만 잰다(다음 창은 첫 창의 값을 그대로 쓴다). 표본은 같은 응답에 온다(D-133, restore_api.mjs sendPcm)
  const body = { ...range, now, quick, next, inline: true, seq: winSeq, measure: !quick || ($('listenMatch').checked && (!next || listenDb() == null) && 'match') };
  const res = await fetch('/api/restore/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) { const j = await res.json(), e = new Error(j.error || res.statusText); e.code = j.code; throw e; }
  const raw = await res.arrayBuffer(), n = new DataView(raw).getUint32(0, true), { preview: pv, planes } = JSON.parse(new TextDecoder().decode(new Uint8Array(raw, 4, n)));
  if (!ctx || ctx.sampleRate !== pv.sample_rate) { ctx?.close(); ctx = new AudioContext({ sampleRate: pv.sample_rate }); }
  // 원음과, 복구음 가운데 원음과 다른 채널만 온다. 제거 성분 = 원음 − 복구음(서버와 같은 계산)
  const at = (i) => new Float32Array(raw, 4 + n + i * pv.samples * 4, pv.samples);
  const make = () => ctx.createBuffer(pv.channels, pv.samples, pv.sample_rate);
  const orig = make(), processed = planes.some((p) => p.kind === 'processed') ? make() : orig, removed = make();
  planes.forEach((p, i) => { if (p.kind === 'orig') { orig.copyToChannel(at(i), p.channel); if (processed !== orig) processed.copyToChannel(at(i), p.channel); } });
  planes.forEach((p, i) => {
    if (p.kind !== 'processed') return;
    const b = at(i), a = orig.getChannelData(p.channel), r = removed.getChannelData(p.channel);
    processed.copyToChannel(b, p.channel);
    for (let k = 0; k < r.length; k++) r[k] = a[k] - b[k];
  });
  return { pv, buffers: { orig, processed, removed } };
}
function showWin({ pv, buffers: b }) {
  S.preview = pv; buffers = b; specCache = {};
  $('pvWarn').innerHTML = pv.warnings.map((w) => `<div>${esc(w.message)}</div>`).join('');
  const st = pv.stats;
  status($('pvStatus'), `${tcOf(pv.start)} ~ ${tcOf(pv.end)} · ${pv.channels}ch ${pv.sample_rate}Hz · ${pv.samples.toLocaleString()} 샘플 · ${pv.pipeline.join(' → ')}${st?.max_gain != null ? ` · 최대 이득 ${st.max_gain.toFixed(3)} (≤1)` : ''}${pv.context?.full_clip ? ' · 클립 전체 문맥으로 처리(렌더와 같음)' : ''}`, 'ok');
}
async function makePreview(keepPos = false, range = pvRange(), now = false, quick = true) {
  dropNext();
  const my = ++winSeq, t0 = performance.now();
  winBusy = true;
  if (roll) requestNext(range.start + range.duration - ROLL_XF, true);
  status($('pvStatus'), '미리듣기 처리 중…');
  $('previewBtn').disabled = true;
  try {
    const w = await loadWin(range, now, quick), pv = w.pv;
    prepSec = (prepSec + (performance.now() - t0) / 1000) / 2;
    if (my !== winSeq) return; // 만드는 동안 다른 곳으로 옮겼거나 설정이 바뀜 — 그쪽이 새로 만든다
    // 만드는 동안에는 예전 소리를 계속 듣고, 다 되면 같은 위치에서 새 소리로 바꾼다(D-131 — 예전에는 값을 바꿀 때마다 재생이 멈췄다).
    // 위치는 화면 시각으로 잇는다 — 새 미리듣기의 시작(음성이 있는 첫 시각)이 예전과 다를 수 있다(D-081)
    const wasPlaying = playing, posT = S.preview ? S.preview.start + position() : null;
    if (wasPlaying) { playing = false; for (const n of nodes || []) { try { n.s.stop(); } catch {} } nodes = null; cancelAnimationFrame(raf); }
    showWin(w);
    if (!keepPos) { offset = Math.max(0, Math.min(T.t - pv.start, pv.end - pv.start)); sel = null; } else offset = Math.max(0, Math.min((posT ?? pv.start) - pv.start, pv.end - pv.start));
    $('playBtn').disabled = false;
    drawAll();
    renderListenMatch();
    drawTimeline();
    // 이어 듣는 중 재생이 새 창을 이미 지나쳤으면 처음으로 되감지 않고 그 자리부터 다시
    if (wasPlaying && roll && posT >= pv.end - 0.05) { winBusy = false; startLive(posT); ensurePreview(posT + 0.5).catch(() => {}); } else if (wasPlaying) play();
  } catch (e) {
    if (my === winSeq && !['SUPERSEDED', 'CANCELLED', 'STALE'].includes(e.code)) status($('pvStatus'), e.message, 'err'); // 더 새 요청에 밀렸거나 파일이 바뀌어 취소된 것은 오류가 아님
  } finally {
    if (my === winSeq) winBusy = false;
    $('previewBtn').disabled = !S.project;
  }
}
$('previewBtn').onclick = () => { roll = false; makePreview(false, pvRange(), true, false); };
// 반복 재생(D-147 기본 끔): 켜면 작업 구간(I~O) 안에서 재생할 때 그 구간을 되풀이한다. 끄면 어디서 재생하든 클립 끝까지 이어서(이어 듣기 창).
// 예전엔 기본 켬이라 작업 구간 안에서 누르면 그 10초만 되풀이됐다 — 사용자: '계속 재생되게'. 저장 키를 바꿔 예전 기본값을 따르지 않는다
let loopOn = (() => { try { return localStorage.getItem('nrs.loop2') === '1'; } catch { return false; } })();
function position() {
  if (!playing) return offset;
  const t = ctx.currentTime - startedAt, d = buffers.orig.duration;
  return loopOn && !roll ? ((t % d) + d) % d : Math.min(Math.max(0, t), d);
}
function setLoop(on) {
  const pos = position();
  loopOn = on;
  try { localStorage.setItem('nrs.loop2', on ? '1' : '0'); } catch {}
  $('loopBtn').classList.toggle('on', on);
  if (nodes && !roll) { for (const n of nodes) n.s.loop = on; startedAt = ctx.currentTime - pos; } // 지금 위치를 기준으로 다시 잡는다
}
// 오디오 장치(AudioContext)가 깨어나기 전에는 시계(currentTime)가 멈춰 있다. 그 상태로 시작 시각을 잡으면
// 영상이 앞서 나가 맞춤 로직이 영상을 되감는다(멈췄다 뒤로 튀는 현상) — 완전히 깨어난 뒤에 시작한다.
let playGen = 0;
// 미터 입력: 지금 듣는 A/B 이득 뒤 신호를 모은다(스피커로 나가는 것과 같은 값). AudioContext마다 하나
const meterBus = () => (ctx._meterBus ??= ctx.createGain());
// 원음·복구음·제거 성분을 같은 시각에 시작한다(이득만 바꿔 A/B). at = 오디오 장치 시각, from = 버퍼 안 위치(초)
// fadeIn: 앞 창과 겹쳐 시작할 때 커지는 시간(초)
function makeNodes(bufs, at, from, fadeIn = 0, pv = S.preview) {
  return KINDS.map((k) => {
    // 고른 채널 하나만 양쪽 스피커로(여러 채널이 섞여 들리지 않게)
    const s = ctx.createBufferSource(), g = ctx.createGain(), x = ctx.createGain(), split = ctx.createChannelSplitter(bufs[k].numberOfChannels), mono = ctx.createGain();
    s.buffer = bufs[k];
    s.loop = loopOn && !roll;
    g.gain.value = k === abKind ? abGain(k, pv) : 0;
    s.connect(split);
    split.connect(mono, Math.min(waveCh, bufs[k].numberOfChannels - 1));
    mono.connect(x).connect(g).connect(ctx.destination);
    if (fadeIn) { x.gain.setValueAtTime(0, at); x.gain.linearRampToValueAtTime(1, at + fadeIn); }
    g.connect(meterBus());
    s.start(at, from);
    return { k, s, g, x, pv };
  });
}
async function play() {
  if (!buffers || playing) return;
  if (ctx.state !== 'running') {
    const gen = playGen;
    await ctx.resume();
    if (gen !== playGen || playing || !buffers) return; // 기다리는 동안 정지·전환됨
  }
  if (offset >= buffers.orig.duration - 0.01 || offset < 0) offset = 0;
  if (!loopOn) roll = true; // 반복을 끄면 지금 창이 작업 구간 창이어도 끝에서 다음 창으로 이어 간다
  const t0 = ctx.currentTime + 0.03;
  nodes = makeNodes(buffers, t0, offset);
  // 미터는 항상 4칸(1~4). 복구 미리듣기는 고른 채널 하나만 들으므로 그 칸에만 값이 있다
  const slots = Array.from({ length: Math.max(4, nChannels()) }, (_, i) => (i === waveCh ? meterBus() : null));
  window.AudioMeter?.attach('restore', ctx, slots, slots.map((_, i) => String(i + 1)), () => playing);
  nodes[0].s.onended = () => { if (playing && !loopOn && !roll && position() >= buffers.orig.duration - 0.02) { stop(); offset = 0; drawHead(); } };
  startedAt = t0 - offset;
  playing = true;
  $('playBtn').textContent = '❚❚ 정지';
  tick();
  startVideo();
}
function stop() {
  playGen++;
  dropNext();
  const was = playing;
  // nodes가 없을 수 있다: 이어 듣기가 클립 끝에 닿으면 rollTick이 노드를 비운 뒤 여기로 온다. 예전에는 여기서 멈춰 playing이 켜진 채 남아
  // 그 뒤로 정지·재생·A/B 전환이 모두 먹지 않았다(D-144)
  if (playing) { offset = position(); for (const n of nodes || []) { try { n.s.stop(); } catch {} } }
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
  updateAbGains();
  document.querySelectorAll('.wave[data-k]').forEach((w) => w.classList.toggle('dimmed', KINDS.includes(w.dataset.k) && w.dataset.k !== k));
  drawSpec();
}
$('ab').onclick = (e) => { const k = e.target.dataset.k; if (k) setAb(k); };
// 비교 청취용 음량 맞춤(D-073): 복구음을 원본과 같은 라우드니스로 — 재생 이득만, 렌더·프로젝트 설정 아님(명세 §4 같은 레벨 비교)
function listenDb(pv = S.preview) {
  return pv?.listen_match_by_channel_db ? pv.listen_match_by_channel_db[waveCh] : pv?.listen_match_db;
}
function abGain(k, pv) {
  const d = listenDb(pv);
  return k === 'processed' && $('listenMatch').checked && Number.isFinite(d) ? 10 ** (Math.max(-30, Math.min(30, d)) / 20) : 1;
}
function updateAbGains() {
  for (const n of [...(nodes || []), ...(nextWin?.nodes || [])]) n.g.gain.setValueAtTime(n.k === abKind ? abGain(n.k, n.pv) : 0, ctx.currentTime);
}
function renderListenMatch() { const d = listenDb(); $('listenMatchDb').textContent = Number.isFinite(d) && $('listenMatch').checked ? ` (복구음 ${d >= 0 ? '+' : ''}${d}dB)` : ''; }
$('listenMatch').onchange = () => { if ($('listenMatch').checked && S.preview && listenDb() == null) schedulePreview(); renderListenMatch(); updateAbGains(); };
renderOpened();
// 모니터를 누르면 그쪽 소리로 전환: 원본 플레이어 = A 원본, 복구 레코더 = B 복구(재생 중이면 같은 위치에서 바로 바뀜)
$('pPlayer').addEventListener('pointerdown', () => setAb('orig'));
$('pRecorder').addEventListener('pointerdown', (e) => { if (!e.target.closest('#ab') && abKind === 'orig') setAb('processed'); });
// 미리듣기가 아직 없으면 지금 작업 구간으로 만든 뒤 바로 재생한다(만드는 동안 다시 눌러도 한 번만).
// 재생은 누르는 즉시 시작한다.
// - 미리듣기(원본/복구/제거 성분)가 준비돼 있으면 그 오디오가 시계, 원본 영상이 따라간다(A/B 전환 가능).
// - 아직이면 원본 영상을 원래 소리로 바로 틀고, 미리듣기가 준비되는 순간 같은 위치에서 A/B 오디오로 넘긴다.
let pvBuilding = null, vplay = false, liveTimer = null; // pvBuilding = { a, b(만드는 구간, 초), p }
const inPreview = (t) => S.preview && buffers && t >= S.preview.start - 0.001 && t < S.preview.end - 0.05;
// 재생 위치 t가 지금 미리듣기 밖이면 다시 만든다 — 예전엔 처음 만든 구간(기본 0~10초)만 있어서, 다른 위치에서 재생하면
// 계속 원본 영상 소리만 나와 원본/복구를 눌러도 같게 들렸다. t가 작업 구간 밖이면 작업 구간을 t부터 10초로 옮긴다(타임라인에 보임)
function ensurePreview(t = T.t) {
  if (inPreview(t) || !S.project || !source()?.metadata.has_audio) return Promise.resolve();
  if (pvBuilding && t >= pvBuilding.a - 0.02 && t < pvBuilding.b - 0.5) return pvBuilding.p;
  // 반복을 켰고 작업 구간 안이면 그 구간을 되풀이해 듣고, 아니면 재생 위치부터 이어 듣는다(작업 구간은 그대로)
  roll = !(loopOn && t >= T.in && t < T.out);
  if (roll && !audioOn()) { buffers = null; S.preview = null; return Promise.resolve(); } // 음성 복구가 꺼져 있으면 원본 영상 소리가 곧 결과
  const range = roll ? { start: t, duration: Math.min(rollFirst(), duration() - t) } : pvRange();
  if (!(range.duration > 0.1)) return Promise.resolve();
  const b = { a: range.start, b: range.start + range.duration };
  b.p = makePreview(false, range, true).finally(() => { if (pvBuilding === b) pvBuilding = null; });
  pvBuilding = b;
  return b.p;
}
// 처음 재생(보정음 준비 전)의 원본 영상 소리도 고른 채널 하나만 들린다(D-141). 복구용 영상 프록시는 채널을 섞지 않고 CH1 → 왼쪽,
// CH2 → 오른쪽으로 둔다. 고른 채널 쪽만 양쪽 스피커로 보내고, CH3 이상은 프록시에 없으므로 보정음이 준비될 때까지 소리를 끈다
let liveAudio = null;
function routeLive() {
  try {
    if (!liveAudio) {
      const c = new AudioContext(), src = c.createMediaElementSource(srcVideo), split = c.createChannelSplitter(2);
      const gL = c.createGain(), gR = c.createGain(), mono = c.createGain();
      src.connect(split); split.connect(gL, 0); split.connect(gR, 1);
      gL.connect(mono); gR.connect(mono); mono.connect(c.destination);
      liveAudio = { c, gL, gR };
    }
    liveAudio.gL.gain.value = waveCh === 0 ? 1 : 0;
    liveAudio.gR.gain.value = waveCh === 1 ? 1 : 0;
    if (liveAudio.c.state !== 'running') liveAudio.c.resume().catch(() => {});
  } catch {}
}
// 원본 영상 + 원래 소리로 t부터 바로 재생하고, 보정음이 준비되면 vtick이 같은 위치에서 A/B로 넘긴다
function startLive(t) {
  vplay = true;
  routeLive();
  liveVideo(true);
  srcVideo.muted = false;
  srcVideo.playbackRate = 1;
  if (Math.abs(srcVideo.currentTime - t) > 0.05) srcVideo.currentTime = t;
  srcVideo.play().catch(() => {});
  $('playBtn').textContent = '❚❚ 정지';
  cancelAnimationFrame(raf);
  vtick();
}
async function togglePlay() {
  if (playing || vplay) { stopVideoOnly(); return stop(); }
  if (!S.project) return;
  ctx?.resume(); // 누른 순간(사용자 조작) 깨워 둔다 — 미리듣기를 백그라운드에서 만들면 장치가 잠든 채로 생긴다
  if (inPreview(T.t)) { offset = T.t - S.preview.start; return play(); }
  if (!hasVideo()) { await ensurePreview(T.t); if (buffers) { offset = inPreview(T.t) ? T.t - S.preview.start : 0; play(); } return; }
  startLive(T.t);
  await ensurePreview(T.t);
  if (vplay && ctx && ctx.state !== 'running') await ctx.resume(); // 넘기기 전에 오디오 장치를 깨워 둔다(위치는 깨어난 뒤에 잡는다)
  // 만드는 동안 영상이 작업 구간 끝을 지났으면 구간 처음으로 돌아가 A/B로 듣는다(그대로 두면 끝까지 원본 소리만 나온다)
  if (vplay && !roll && buffers && S.preview && srcVideo.currentTime >= S.preview.end - 0.05 && S.preview.start >= T.in - 0.05) {
    vplay = false;
    offset = 0;
    srcVideo.muted = true;
    play();
  }
}
function vtick() {
  if (!vplay) return;
  // 옮기는 중에는 영상이 아직 예전 자리다 — 재생 헤드를 되돌리지 않는다
  if (!srcVideo.seeking) {
    T.t = srcVideo.currentTime;
    $('ftc').textContent = $('ptc').textContent = tcOf(T.t);
    drawRec();
    drawTimelineHead();
    if (srcVideo.ended || T.t >= duration() - 0.02) { stopVideoOnly(); return; }
    // 미리듣기 구간(음성이 있는 시각)에 들어서면 A/B 오디오로 넘긴다 — 음성이 늦게 시작하는 원본은 그 앞을 원본 영상으로 재생(D-081)
    if (roll && !inPreview(T.t)) adoptNext(T.t);
    if (buffers && ctx?.state === 'running' && inPreview(T.t)) { vplay = false; offset = T.t - S.preview.start; srcVideo.muted = true; play(); return; }
    // 이어 듣는 중 보정음이 재생을 놓쳤으면 조금 앞에서 다시(만드는 동안에도 재생은 계속된다)
    if (roll && !winBusy && !nextBusy && !nextReady && audioOn() && S.preview && T.t >= S.preview.end - 0.05) ensurePreview(T.t + 0.5).catch(() => {});
  }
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
  T.t = srcVideo.seeking ? T.t : srcVideo.currentTime;
  loadFrame(frameAtTime(T.t), { seekAudio: false });
}
// 재생이 지금 창을 지나쳤는데 다음 창이 준비돼 있으면 그 창으로 바꾼다(원본 소리로 이어 재생하는 중에)
// 이어 듣는 동안 각 채널에서 처음 잰 유효값을 유지한다. 첫 창이 무음이면 다음 창의 측정값을 쓴다.
function carryMatch(cur, next) {
  if (!cur) return;
  next.listen_match_db = cur.listen_match_db ?? next.listen_match_db;
  if (cur.listen_match_by_channel_db) next.listen_match_by_channel_db = cur.listen_match_by_channel_db.map((d, c) => d ?? next.listen_match_by_channel_db?.[c] ?? null);
}
function adoptNext(t) {
  if (!nextReady || winBusy) return;
  if (t >= nextReady.pv.end - 0.05) { nextReady = null; return; }
  if (t < nextReady.pv.start) return;
  const w = nextReady;
  nextReady = null;
  carryMatch(S.preview, w.pv);
  showWin(w);
  drawAll();
  renderListenMatch();
}
// 이어 듣기(roll): 창이 끝나기 전에 다음 창을 만들어 정확히 끝나는 시각에 이어 시작하고, 그 시각이 되면 화면 상태를 바꾼다
function rollTick() {
  const dur = buffers.orig.duration, endAt = startedAt + dur, swapAt = nextWin ? nextWin.at : endAt, atEnd = S.preview.end >= Math.min(duration(), S.preview.audio_span?.end ?? Infinity) - 0.05;
  if (!atEnd && !nextWin && !nextReady && !nextBusy && !winBusy && endAt - ctx.currentTime < ROLL_AHEAD) requestNext(S.preview.end - ROLL_XF);
  if (nextReady && !nextWin && !winBusy) {
    const w = nextReady, cur = S.preview;
    nextReady = null;
    if (w.pv.start > cur.start && w.pv.start <= cur.end) {
      carryMatch(cur, w.pv);
      const at = startedAt + (w.pv.start - cur.start); // 새 창의 첫 표본이 화면 시각과 맞는 장치 시각
      if (ctx.currentTime <= at - 0.02) {
        for (const n of nodes) { n.x.gain.setValueAtTime(1, at); n.x.gain.linearRampToValueAtTime(0, at + ROLL_XF); }
        nextWin = { ...w, at, nodes: makeNodes(w.buffers, at, 0, ROLL_XF, w.pv) };
      } else if (ctx.currentTime >= endAt) nextReady = w; // 이미 끝났다 — 아래에서 원본 소리로 잇고 vtick이 이 창으로 바꾼다
    }
  }
  if (ctx.currentTime < swapAt) return true;
  if (nextWin) {
    const w = nextWin;
    nextWin = null;
    startedAt = w.at;
    nodes = w.nodes;
    showWin(w);
    drawAll();
    renderListenMatch();
    return true;
  }
  // 다음 창이 늦었거나 끝: 끝이면 멈추고, 아니면 원본 소리로 끊지 않고 이어 재생하며 보정음을 다시 잇는다
  const t = S.preview.end;
  playing = false; nodes = null;
  if (atEnd || !hasVideo()) { playing = true; stop(); return false; }
  startLive(t);
  if (!winBusy && !nextBusy && !nextReady) ensurePreview(t + 0.5).catch(() => {});
  return false;
}
// 창이 가려지면 브라우저가 화면 갱신(requestAnimationFrame)을 멈춘다 — 그동안에도 소리는 이어지도록 느린 타이머로 같은 일을 한다
setInterval(() => { if (!document.hidden) return; if (playing && roll) { cancelAnimationFrame(raf); tick(); } else if (vplay) { cancelAnimationFrame(raf); vtick(); } }, 500);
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
// 예전 설정(노이즈·화이트밸런스·인물 노출)이 켜진 프로젝트만 보정 영상을 미리 만든다. 흔들림 보정만이면 아래 stabLive로 바로 그린다(D-131)
const heavyFx = () => S.project?.clips[0].filters.some((f) => f.enabled && f.id !== 'audio_restore' && f.id !== 'stabilize');
// ---------------------------------------------------------------- 흔들림 보정 바로 그리기(D-131)
// 흔들림 보정은 프레임마다 정해진 이동·회전·확대뿐이다. 서버가 렌더와 같은 경로 계획 값(프레임마다 네 개)을 한 번 보내면, 화면은 재생 중인
// 원본 프레임을 그 값으로 바로 옮겨 그린다 — 보정 영상을 미리 만들지 않아 어디로 옮겨도 전후를 바로 비교한다.
// 표시 전용(브라우저 보간). 멈추면 예전처럼 서버가 원본 해상도로 처리한 그 프레임을 보이고, 렌더도 서버 계산 그대로다
let stabLive = null, stabSig = null, shownTime = null;
function syncStab() {
  const f = fxOf('stabilize');
  if (!f?.enabled || heavyFx() || !hasVideo()) { stabLive = null; stabSig = null; return; }
  const { analysis, ...p } = f.params;
  const sig = JSON.stringify([srcKey(), source()?.sha256, p, !!analysis, S.stabJob?.finished && S.stabJob.started_at, S.project.masks.find((m) => m.id === 'head1') || null]);
  if (sig === stabSig) return;
  stabSig = sig;
  stabLive = null;
  fetch('/api/restore/stab-live').then(async (r) => {
    if (!r.ok) throw new Error((await r.json()).error);
    const live = { ...JSON.parse(r.headers.get('X-Stab')), corr: new Float32Array(await r.arrayBuffer()) };
    if (stabSig === sig) { stabLive = live; drawRec(true); }
  }).catch((e) => { if (stabSig === sig) { stabLive = { error: e.message }; drawRec(true); } });
}
// 지금 화면에 나온 원본 프레임(번호 n)에 보정을 적용해 그린다: 출력 q ← 원본 R·s·(q − 중심) + 중심 + 이동, s = e^dl / 확대 (stabilize.mjs warpFrame과 같은 식의 역)
function drawStab(c, g, n) {
  const L = stabLive, o = Math.max(0, Math.min(L.frames - 1, n)) * 4, [dx, dy, dr, dl] = [L.corr[o], L.corr[o + 1], L.corr[o + 2], L.corr[o + 3]];
  const s = Math.exp(dl) / L.zoom, k = 1 / s, co = Math.cos(dr) * k, si = Math.sin(dr) * k, Cx = L.width / 2, Cy = L.height / 2, kx = c.width / L.width, ky = c.height / L.height;
  g.save();
  g.imageSmoothingQuality = 'high';
  g.setTransform(kx, 0, 0, ky, 0, 0);
  g.transform(co, -si, si, co, Cx - co * (Cx + dx) - si * (Cy + dy), Cy + si * (Cx + dx) - co * (Cy + dy));
  g.drawImage(srcVideo, 0, 0, L.width, L.height);
  g.restore();
}
// 보이는 프레임이 바뀔 때마다 그 프레임의 시각으로 그린다(재생 시계로 어림하면 한 프레임 어긋난 값이 들어가 오히려 떨린다)
if (srcVideo.requestVideoFrameCallback) {
  const onFrame = (_, m) => { shownTime = m.mediaTime; if ($('viewer').classList.contains('playing')) drawRec(true); srcVideo.requestVideoFrameCallback(onFrame); };
  srcVideo.requestVideoFrameCallback(onFrame);
}
function drawRec(fresh = false) {
  const c = $('recVideo');
  if (srcVideo.readyState < 2) return;
  const usePv = heavyFx(), stab = !usePv && effectsOn();
  if (!usePv && (!stab || stabLive?.corr) && fresh !== true && !srcVideo.paused && srcVideo.requestVideoFrameCallback) return; // 재생 중에는 새 프레임이 나올 때만(화면 갱신마다 다시 그리지 않는다)
  // 보정 영상을 저해상도 카메라 프록시(예: 640×360)에 다시 줄이지 않는다.
  // 서버가 이미 표시 크기로 만든 영상을 그 크기 그대로 받고, 화면 맞춤은 CSS에서 한 번만 한다.
  const image = usePv && pvVideo.readyState >= 2 ? pvVideo : srcVideo;
  const box = $('pviewer'), dpr = devicePixelRatio || 1;
  const k = image === pvVideo ? 1 : Math.min(1, (box.clientWidth * dpr) / image.videoWidth, (box.clientHeight * dpr) / image.videoHeight) || 1;
  const w = Math.max(2, Math.round(image.videoWidth * k)), h = Math.max(2, Math.round(image.videoHeight * k));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext('2d');
  if (stab) {
    // 원본을 보정본처럼 보이지 않는다: 보정 값이 아직 없으면 검은 화면 + 이유
    const msg = !stabLive ? '흔들림 보정 값 계산 중…' : stabLive.error ? `흔들림 보정을 적용하지 못했습니다: ${stabLive.error}` : '';
    setRecLive(msg);
    g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height);
    if (!msg) { const t = shownTime != null && Math.abs(shownTime - srcVideo.currentTime) < 0.1 ? shownTime : srcVideo.currentTime; drawStab(c, g, frameTimes ? frameAtTime(t + 0.0005) : shownTime === t ? Math.round(t * fpsOf()) : Math.floor(t * fpsOf() + 1e-3)); }
  } else if (!usePv) { setRecLive(''); g.drawImage(srcVideo, 0, 0, c.width, c.height); }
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
  if (mode === 'restore' && S.project) syncStab();
  if (mode !== 'restore' || !S.project || !hasVideo() || !heavyFx()) { pvSig = null; clearTimeout(pvVidTimer); return; }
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
  if (Math.abs(srcVideo.currentTime - t) > 0.05 && !window.segComing?.(srcVideo, t)) srcVideo.currentTime = t;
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
    // 뒤처졌는데 그 자리 영상이 아직 만들어지는 중이면 옮기지 않고 빠르게 이어 재생한다 — 오면 그때 맞춘다(D-133)
    if (Math.abs(drift) > 0.5 && !window.segComing?.(srcVideo, target)) { srcVideo.currentTime = target; srcVideo.playbackRate = 1; }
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
  if (roll && playing && !rollTick()) return;
  drawHead();
  if (S.preview) { T.t = S.preview.start + position(); drawTimelineHead(); }
  syncVideo();
  if (playing) raf = requestAnimationFrame(tick);
}

const COLORS = { orig: '--orig', processed: '--proc', removed: '--rem' };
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
  g.fillStyle = uiColor('--wave-mid'); g.fillRect(0, mid, c.width, 1);
  if (!peaks) return;
  g.fillStyle = uiColor(COLORS[k]);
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
    w.querySelectorAll('.np,.bp,.kf,.sb,.dk,.bs').forEach((e) => e.remove());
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
    for (const r of p?.substitute?.ranges || []) place('sb', r.start_sec, r.end_sec);
    for (const r of p?.duck?.ranges || []) place('dk', r.start_sec, r.end_sec);
    for (const r of p?.burst?.ranges || []) place('bs', r.start_sec, r.end_sec);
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

// ---------------------------------------------------------------- 영상: 흔들림 보정 값 · 카드 상태 · 예전 효과
// 2026-12-01 단순화(D-126): 영상 효과는 흔들림 보정만. 인물 노출·영상 노이즈·화이트밸런스·마스크·스코프는 화면에서 지웠다
let F = { frame: 0, view: 'processed', inflight: false, want: null };
const SPARAMS = [
  { k: 'smoothing', name: '평활 시간 (초)', min: 0.1, max: 10, step: 0.1, def: 1.5, desc: '길수록 흔들림을 더 천천히 따라갑니다. 패닝이 둔해지면 줄이세요.' },
  { k: 'max_crop', name: '가장자리 확대 한도 (%)', min: 0, max: 25, step: 0.1, def: 8, desc: '비는 테두리를 자르기 위해 허용할 화면 확대 한도입니다. 값이 작으면 보정량도 제한됩니다.' },
  { k: 'vertical', name: '세로 보정 강화', min: 0, max: 100, step: 5, def: 0, desc: '카메라를 어깨에 메고 걸을 때 생기는 위아래 출렁임을 더 세게 잡습니다. 세로만 더 길게 평활하고, 크롭 여백이 모자라면 가로 보정을 먼저 줄이고 세로 보정은 남깁니다.' },
];
const isStabOn = () => !!fxOf('stabilize')?.enabled;
let built = false;
function renderVideoPanel() {
  const vid = hasVideo();
  document.querySelectorAll('.vt .novideo').forEach((e) => (e.style.display = vid ? 'none' : ''));
  document.querySelectorAll('.vt .vbody').forEach((e) => (e.style.display = vid ? '' : 'none'));
  $('viewerEmpty').style.display = vid && S.frame ? 'none' : '';
  renderLegacy();
  if (!vid) return;
  if (!built) { built = true; buildParams($('sParams'), 's', SPARAMS, (k, v) => queueFx('stabilize', { [k]: v })); }
  const stab = fxOf('stabilize');
  $('sEnabled').checked = !!stab?.enabled;
  // 흔들림 v2~v4(D-077 · 헤드룸 D-08x)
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
    $('autoNote_stab').className = 'autonote on';
    $('autoNote_stab').textContent = `분석 중… ${(S.stabJob.progress * 100).toFixed(0)}%`;
    $('stabCancel').style.display = '';
  } else $('stabCancel').style.display = 'none';
  $('fNum').max = Math.max(0, totalFrames() - 1);
  $('vWarn').innerHTML = (S.frame?.warnings || []).map((w) => `<div>${esc(w.message)}</div>`).join('');
}
// 카드 탭의 켜짐 표시(음성 복구 · 흔들림 보정)
function renderCardState() {
  for (const [id, f] of [['stAudio', audioFilter()], ['stStab', fxOf('stabilize')]]) {
    const on = !!f?.enabled;
    $(id).textContent = on ? '켜짐' : '꺼짐';
    $(id).classList.toggle('on', on);
  }
}
// 예전 프로젝트에 지운 효과(인물 노출·노이즈·화이트밸런스)가 켜져 있으면 렌더·미리보기에 그대로 들어간다 — 숨기지 않고 알리고 끄게 한다
// 결함 구간 대체(D-123)도 화면에서 뺐다(D-139 — 음성 복구는 다른 채널을 참고할 수 없다). 예전 프로젝트에 구간이 남아 있으면 같은 방식으로 알린다
const legacySub = () => { const a = audioFilter(); if (!a?.enabled) return false; const p = a.params || {}; return [p, ...(p.channel_params || [])].some((c) => c?.substitute?.ranges?.length); };
function renderLegacy() {
  const on = [...REMOVED_FX.filter((id) => fxOf(id)?.enabled).map((id) => FX_NAMES[id] || id), ...(legacySub() ? ['결함 구간 대체(다른 채널 소리로 메우기)'] : [])];
  const box = $('legacyFx');
  box.classList.toggle('on', on.length > 0);
  if (!on.length) { setHtml(box, ''); return; }
  setHtml(box, `<b>예전 설정이 남아 있습니다:</b> ${on.join(' · ')} — 이 기능은 이제 화면에서 조정할 수 없지만 켜져 있어 미리보기·렌더에 들어갑니다.
    <div class="row"><button class="btn small" id="legacyOff">모두 끄기</button><span class="hint">영상 효과는 설정 값을 남기고 '사용'만 끄고, 결함 구간 대체는 구간을 지웁니다(원본은 그대로).</span></div>`);
}
$('legacyFx').addEventListener('click', async (e) => {
  if (e.target.id !== 'legacyOff') return;
  if (!await flushChannel()) return;
  const epoch = S.clipEpoch;
  for (const id of REMOVED_FX) {
    if (epoch !== S.clipEpoch) return;
    if (fxOf(id)?.enabled && !await sendFx(id, { enabled: false }, false)) return;
  }
  if (epoch !== S.clipEpoch) return;
  if (legacySub()) {
    const p = audioFilter().params;
    await sendFilter({ params: { substitute: null, ...(p.channel_params && { channel_params: p.channel_params.map((c) => c && { ...c, substitute: null }) }) } });
  }
  loadFrame(F.frame);
});

// ---------------------------------------------------------------- 자동 복구 (도구마다 먼저 누르는 버튼 → 값 제안을 적용 → 세세하게 조정)
async function runAuto(tool) {
  const btn = document.querySelector(`[data-auto="${tool}"]`), note = $('autoNote_' + tool);
  if (!S.project) return status($('fxStatus'), '먼저 복구할 클립을 여세요.', 'err');
  btn.disabled = true;
  note.className = 'autonote on';
  note.textContent = '측정 중…';
  const epoch = S.clipEpoch;
  try {
    if (tool === 'audio') { await autoChannel(note); return; }
    if (!await flushFx() || S.clipEpoch !== epoch) return;
    const target = { clipEpoch: S.clipEpoch, videoRevision: S.videoRevision };
    const edit = videoEdit, current = () => S.clipEpoch === target.clipEpoch && videoEdit === edit && S.videoRevision === target.videoRevision;
    const analyze = () => api('/api/restore/auto', { tool, frame: F.frame, ...target });
    let answer = await analyze();
    if (tool === 'stab' && answer.analysis_started) {
      while (true) {
        await new Promise((r) => setTimeout(r, 500));
        if (!current()) return;
        const state = await api('/api/restore/state?light=1');
        apply(state, { meta: false });
        if (!current()) return;
        if (!state.stabJob) throw new Error('다른 클립을 열어 분석이 중단됐습니다.');
        if (state.stabJob?.finished) {
          if (!state.stabJob.ok) throw new Error(state.stabJob.error.message);
          break;
        }
      }
      answer = await analyze();
    }
    const { suggestion: s } = answer;
    if (!current() || !await sendFx('stabilize', { enabled: true, params: s.params, ...target })) return;
    note.innerHTML = `<b>자동 값 적용</b> — ${esc(s.explain)}${s.warnings.length ? '<br>' + s.warnings.map((w) => '⚠ ' + esc(w.message)).join('<br>') : ''}`;
    updateStabPlan();
  } catch (e) {
    if (tool === 'audio' && e.code === 'STALE') return showAutoNote();
    note.innerHTML = `<span style="color:var(--err-text)">${esc(e.message)}</span>`;
  } finally {
    if (tool !== 'audio' && note.textContent === '측정 중…')
      note.textContent = epoch !== S.clipEpoch ? '' : '설정이 바뀌어 자동 값을 적용하지 않았습니다.';
    btn.disabled = false;
  }
}
document.querySelectorAll('[data-auto]').forEach((b) => (b.onclick = () => runAuto(b.dataset.auto)));
// 음성 자동 복구(D-141): 고른 채널 하나를 재서 그 채널에 맞춘다. 사용자가 채널을 고르고 누르는 것이 곧 그 채널을 처리하겠다는 선택이다(D-128).
// 1) 잡음 줄이기 값 — 가장 조용한 1초(잡음 바닥)·말소리 크기 → 강도, 톤성 잡음·음색(EQ)·튀는 소리·게이트(autoAudio)
// 2) 잡소리 구간 — 그 채널에서 갑자기 솟은 곳(찾는 기준은 세부 설정 값), 목소리가 거의 없는 곳은 '말 없음'
// 자동으로 정하는 항목만 갱신한다. 출력·원음 유지 구간 등 수동 값과 다른 채널의 값·켜짐은 유지한다.
// 녹음된 소리가 없는 채널이면 처리할 채널에서 빼 원본 그대로 둔다
let autoNotes = {}; // 채널별 마지막 자동 복구 결과(채널을 바꾸면 그 채널 것을 보인다)
const showAutoNote = () => { const h = autoNotes[waveCh]; $('autoNote_audio').className = h ? 'autonote on' : 'autonote'; $('autoNote_audio').innerHTML = h || ''; };
async function autoChannel(note) {
  const n = nChannels(), ch = n > 1 ? waveCh : 0, tag = n > 1 ? `CH${ch + 1} ` : '';
  const epoch = S.clipEpoch;
  if (!await flushChannel()) return showAutoNote();
  delete autoNotes[ch];
  const others = selectedChannels().filter((c) => c !== ch);
  const audioRevision = S.audioRevision;
  const commit = async (patch) => {
    const body = patch ? { enabled: true, params: routeParams({ ...patch, algorithm: 'nrs-spectral-attenuation-2', channels: channelsWith(ch) }, ch) }
      : { params: { channels: others } };
    if (!await sendFilter({ ...body, audioRevision }) || epoch !== S.clipEpoch || ch !== waveCh) {
      showAutoNote();
      return false;
    }
    return true;
  };
  // 소리 나누기(D-145): 엔진이 있으면 이 채널을 나눠 재고 시작 크기를 넣는다. 다른 억제(잡음 감쇠·게이트·튀는 소리·톤 억제·자동 잡소리 구간)는
  // 말소리를 깎을 수 있어 끈다 — 사람이 넣거나 고친 잡소리 구간·낮출 구간은 남긴다. 엔진이 없으면 아래 예전 방식으로
  if (S.capabilities?.separation?.available) {
    note.textContent = `${tag}소리를 나눠 들리는 소리를 찾는 중… (처음 한 번은 클립 길이의 약 ⅓이 걸립니다)`;
    try {
      const s = await analyzeSounds(ch);
      const f = audioFilter(), cur = n > 1 ? chParams(ch) : f.params;
      const keepB = (cur.burst?.ranges || []).filter((q) => q.auto !== true);
      const cp = {
        ...s.params, stems: null, strength: 0, strength_keyframes: [], wet: 100, gate: 0,
        declick: 0, tonal_suppress: 0, dereverb: 0, thump: 0, eq: [], separation: null,
        burst: keepB.length ? { ...cur.burst, ranges: keepB } : null,
      };
      if (!await commit(cp)) return;
      renderAudioPanel();
      const found = s.measured.sounds.filter((q) => q.found && q.key !== 'voice'), sug = found.filter((q) => q.suggest);
      note.innerHTML = autoNotes[ch] = `<b>${tag}소리 나누기 적용</b> — 이 채널만 나눴습니다(다른 채널은 그대로).<br>찾은 소리: ${found.map((q) => `${q.name} <b>${q.share_pct}%</b>`).join(' · ') || '없음'}<br>${sug.length ? `지우기 제안을 넣었습니다: ${sug.map((q) => `${q.name} <b>${sgnTxt(q.value)}</b>`).join(' · ')}. 음성은 0(그대로).` : '지울 만큼 들리는 소리가 없어 모두 0(그대로)입니다.'} <b>위 슬라이더로 들어 보며 고르세요</b>(−100 지움 ~ +100 키움). 잡음 감쇠·게이트·자동 잡소리 구간은 말소리를 깎을 수 있어 껐습니다${keepB.length ? `(직접 넣은 잡소리 구간 ${keepB.length}곳은 남김)` : ''}.${s.warnings.length ? '<br>' + s.warnings.map((w) => '⚠ ' + esc(w.message)).join('<br>') : ''}<details class="small"><summary>잰 내용 자세히</summary>${esc(s.explain)}</details>`;
      return;
    } catch (e) {
      if (['ALL_SILENT', 'NEAR_SILENT', 'NO_INPUT'].includes(e.code)) {
        if (selectedChannels().includes(ch) && !await commit(null)) return;
        note.innerHTML = autoNotes[ch] = `<b>${tag}원본 그대로</b> — ${esc(e.message)}`;
        return;
      }
      if (!['SEPARATION_ENGINE_MISSING', 'SEPARATION_ENGINE_UNVERIFIED', 'SEPARATION_ENGINE_RUNTIME'].includes(e.code)) throw e;
      // 엔진이 없거나 검증되지 않음 → 예전 방식(아래)
    }
  }
  note.textContent = `${tag}잡음과 말소리를 재는 중…`;
  let s;
  try {
    ({ suggestion: s } = await api('/api/restore/auto', { tool: 'audio', frame: F.frame, channels: [ch] }));
  } catch (e) {
    if (!['ALL_SILENT', 'NEAR_SILENT', 'NO_INPUT'].includes(e.code)) throw e;
    if (selectedChannels().includes(ch) && !await commit(null)) return;
    note.innerHTML = autoNotes[ch] = `<b>${tag}원본 그대로</b> — ${esc(e.message)}`;
    return;
  }
  note.textContent = `${tag}갑자기 솟은 잡소리를 찾는 중…`;
  let r = null, bErr = '';
  try { ({ suggestion: r } = await api('/api/restore/auto', { tool: 'bursts', channel: ch, min_rise_db: Number($('burstRise').value) })); } catch (e) { if (e.code === 'STALE') throw e; bErr = e.message; }
  const f = audioFilter(), cur = n > 1 ? chParams(ch) : f.params;
  const { mine, add } = r ? burstMerge(cur, r) : { mine: cur.burst?.ranges || [], add: [] };
  const ranges = sortR([...mine, ...add]);
  const burst = ranges.length ? { depth_db: 40, from_hz: 2000, ...(cur.burst || {}), ranges } : null;
  if (!await commit({ ...s.params, sounds: null, stems: null, separation: null, strength_keyframes: [], burst })) return;
  if (r) setHtml($('burstInfo'), burstMsg(r, add));
  const q = add.filter((x) => x.quiet).length;
  note.innerHTML = autoNotes[ch] = `<b>${tag}자동 복구 적용</b> — 이 채널만 재서 맞췄습니다(다른 채널은 그대로).<br><b>잡음 줄이기</b> 강도 ${s.params.strength} (신호 대 잡음 ${s.measured.snr_db}dB)<br><b>잡소리 구간</b> ${bErr ? `<span style="color:var(--err-text)">찾지 못함: ${esc(bErr)}</span>` : add.length ? `${add.length}곳 넣음${q ? ` (말 없음 ${q}곳)` : ''} — '목록 보기·듣기'에서 시각을 눌러 들어 보고 말소리면 ✕로 지우세요.` : '갑자기 솟은 곳이 없습니다.'}${s.warnings.length ? '<br>' + s.warnings.map((w) => '⚠ ' + esc(w.message)).join('<br>') : ''}<details class="small"><summary>잰 내용 자세히</summary>${esc(s.explain)}</details>`;
}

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
  $('aChans').innerHTML = n ? Array.from({ length: n }, (_, i) => `<label><input type="checkbox" data-ch="${i}" ${sel.has(i) ? 'checked' : ''}>CH${i + 1}</label>`).join('')
    + (sel.size ? '' : '<span class="hint" style="margin-left:6px">복구할 채널을 고르세요 — 고르기 전에는 원본 그대로</span>') : '<span class="hint">—</span>';
  if (waveCh >= n) waveCh = 0;
  $('waveCh').innerHTML = Array.from({ length: n }, (_, i) => `<button data-c="${i}" class="${i === waveCh ? 'on' : ''}">CH${i + 1}</button>`).join('');
  const en = !!audioFilter()?.enabled;
  $('chBig').innerHTML = n ? Array.from({ length: n }, (_, i) => `<button data-c="${i}" class="${i === waveCh ? 'on' : ''}${en && sel.has(i) ? ' rest' : ''}" title="CH${i + 1}을 듣고 고칩니다(다른 채널은 소리 꺼짐)"><b>CH${i + 1}</b><span>${en && sel.has(i) ? '복구 켜짐' : '원본'}</span></button>`).join('') : '<span class="hint">음성이 없습니다</span>';
}
// 채널 고르기(D-141): 고른 채널 하나만 들리고(나머지는 소리 꺼짐), 아래 값·자동 복구가 그 채널 것이 된다
function selectCh(c) {
  if (!Number.isInteger(c) || c === waveCh) return;
  flushParams();
  audioEdit++;
  waveCh = c;
  renderListenMatch();
  renderAudioPanel();
  showAutoNote();
  specCache = {};
  if (liveAudio) routeLive();
  const was = playing; stop(); drawAll(); if (was) play();
}
$('chBig').onclick = (e) => { const b = e.target.closest('button[data-c]'); if (b) selectCh(Number(b.dataset.c)); };
$('aChans').onchange = (e) => {
  const boxes = [...$('aChans').querySelectorAll('input[data-ch]')];
  const chosen = boxes.filter((b) => b.checked).map((b) => Number(b.dataset.ch));
  // D-128: 늘 고른 채널을 그대로 보낸다(빈 목록 = 어느 채널도 복구하지 않음 = 원본 그대로). '전부'를 null(모든 채널)로 바꾸지 않는다
  setParams({ channels: chosen });
};
$('waveCh').onclick = (e) => { const c = e.target.dataset.c; if (c !== undefined) selectCh(Number(c)); };

// ---------------------------------------------------------------- 영상: 프레임 미리보기 (소스 = 원본, 프로그램 = 처리)
async function loadFrame(n, { seekAudio = true } = {}) {
  if (!hasVideo()) return;
  const total = totalFrames();
  F.frame = Math.max(0, Math.min(total - 1, Math.round(n) || 0));
  T.t = frameTime(F.frame);
  // 재생 중 옮기기: 보정음이 있는 자리면 그대로 이어 듣고, 아니면 그 자리부터 바로 재생하며 보정음을 새로 만든다(D-131)
  if (seekAudio && inPreview(T.t)) { if (vplay) { vplay = false; offset = T.t - S.preview.start; srcVideo.muted = true; play(); } else seek(T.t - S.preview.start); }
  else if (seekAudio && (playing || vplay)) { const t = T.t; if (playing) { playing = false; for (const n of nodes || []) { try { n.s.stop(); } catch {} } nodes = null; } dropNext(); startLive(t); clearTimeout(liveTimer); liveTimer = setTimeout(() => ensurePreview(t).catch(() => {}), 120); }
  $('fNum').value = F.frame;
  $('fScrub').max = Math.max(0, total - 1);
  if (!$('fScrub').dataset.drag) $('fScrub').value = F.frame;
  $('ftc').textContent = $('ptc').textContent = tcOf(T.t);
  if (!vplay && !playing) showLiveAt(T.t);
  drawTimelineHead();
  // 재생 중 옮기기: 처리 프레임은 재생 중에 보이지 않는다 — 만들면 재생할 구간과 CPU만 다툰다. 멈출 때 그 위치를 다시 부른다(D-131)
  if (vplay || playing) return;
  // 멈춘 채 옮기면 그 자리의 보정음을 미리 만든다 — 재생을 누르면 바로 전후를 바꿔 들을 수 있게
  clearTimeout(liveTimer);
  if (audioOn() && !inPreview(T.t)) liveTimer = setTimeout(() => { if (!playing && !vplay) ensurePreview(T.t).catch(() => {}); }, 400);
  if (F.inflight) { F.want = F.frame; return; }
  F.inflight = true;
  const sig = () => `${fxRev}`, sent = sig(), t0 = performance.now();
  let stale = false;
  try {
    // 그림은 화면 칸 크기(기기 픽셀)로 받는다 — 처리·스코프는 서버에서 원본 해상도 그대로(D-056). 4K 원본 PNG 2장 약 10MB → 약 2MB
    const maxWidth = Math.ceil(Math.max($('viewer').clientWidth, $('pviewer').clientWidth) * (window.devicePixelRatio || 1) / 64) * 64 || undefined;
    const v = await api('/api/restore/frame', { frame: F.frame, max_width: maxWidth });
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
    $('frameImg').dataset.origGeom = fr.geometry === 'stabilized' ? `/api/restore/image/orig_geom?t=${t}` : '';
    showView();
    // 미리보기에서 빠진 효과(D-079): 엄격한 렌더는 실패하는 설정 — 일부가 빠진 화면을 전체 적용 결과로 보이지 않게
    const skipped = (fr.skipped || []).map((x) => `${FX_LABEL[x.effect] || x.effect}(${x.code})`);
    status($('frStatus'), (fr.applied ? `처리: ${fr.steps.map((s) => s.split(' ')[0].replace('nrs-', '')).join(' → ')}${fr.interlaced ? ' · 인터레이스' : ''}` : '영상 효과 꺼짐 — 처리 = 원본') + (skipped.length ? ` · ⚠ 빠진 효과: ${skipped.join(', ')} — 이 화면은 전체 적용 결과가 아니며 렌더는 실패합니다` : ''), skipped.length ? 'err' : fr.applied ? 'ok' : '');
    renderRecBadge();
  } catch (e) {
    // 더 새 요청에 밀렸거나(SUPERSEDED) 파일이 바뀌어 취소된 요청은 오류가 아니다
    if (!['SUPERSEDED', 'CANCELLED', 'STALE'].includes(e.code)) status($('frStatus'), e.message, 'err');
  } finally {
    F.inflight = false;
    if (F.want != null && (F.want !== S.frame?.frame || stale)) { const w = F.want; F.want = null; loadFrame(w); } else if (stale) loadFrame(F.frame); else F.want = null;
  }
}
// 복구 결과 칸 표시(D-079): 흔들림 보정 화면은 원본과 좌표가 다르다 — 나눠 보기는 같은 기하 변환을 한 원본과 비교
const FX_LABEL = { white_balance: '화이트밸런스', 'white_balance.person': '화이트밸런스 인물 우선', masked_exposure: '인물 노출', stabilize: '흔들림', video_denoise: '노이즈' };
function renderRecBadge() {
  const fr = S.frame, b = $('recBadge');
  const skipped = (fr?.skipped || []).length;
  const txt = !fr ? '' : skipped ? '⚠ 일부 효과 빠짐 — 전체 적용 결과 아님' : F.view === 'split' && fr.geometry === 'stabilized' ? '나눠 보기: 왼쪽 = 원본에 같은 흔들림 변환만' : fr.geometry === 'stabilized' ? '흔들림 보정 화면' : '';
  b.textContent = txt;
  b.style.display = txt ? '' : 'none';
  b.style.top = 'auto'; b.style.bottom = '8px';
}
function showView() {
  const img = $('frameImg');
  if (!img.dataset.orig) return;
  img.src = F.view === 'orig' ? img.dataset.orig : img.dataset.processed;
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
  const k = e.target.closest('button')?.dataset.k;
  if (!k) return;
  if (k === 'wave') {
    $('pRecorder').classList.add('wavemode');
    [...$('vab').children].forEach((b) => b.classList.toggle('on', b.dataset.k === 'wave'));
    requestAnimationFrame(() => { specCache = {}; drawAll(); });
    return;
  }
  $('pRecorder').classList.remove('wavemode');
  F.view = k;
  showView();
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
let fxPending = {}, fxEpoch = null, fxTimer = null, videoEdit = 0, videoWrites = Promise.resolve(true);
function queueFx(id, p) {
  videoEdit++;
  if (fxEpoch !== S.clipEpoch) { fxPending = {}; fxEpoch = S.clipEpoch; }
  fxPending[id] = { ...fxPending[id], ...p };
  clearTimeout(fxTimer);
  fxTimer = setTimeout(flushFx, 300);
}
async function flushFx() {
  clearTimeout(fxTimer);
  if (fxEpoch !== S.clipEpoch) fxPending = {};
  const ids = Object.keys(fxPending);
  if (!ids.length) return videoWrites;
  const results = await Promise.all(ids.map((id) => sendFx(id, {}, false)));
  if (!results.every(Boolean)) return false;
  loadFrame(F.frame);
  return true;
}
function sendFx(id, body, reload = true) {
  const epoch = S.clipEpoch;
  videoEdit++;
  if (fxEpoch === epoch && fxPending[id]) {
    body = { ...body, params: { ...fxPending[id], ...body.params } };
    delete fxPending[id];
  }
  const task = videoWrites.then(() => writeFx(id, body, reload, epoch));
  videoWrites = task;
  task.then(() => { if (task === videoWrites) videoWrites = Promise.resolve(true); });
  return task;
}
async function writeFx(id, body, reload, epoch) {
  if (epoch !== S.clipEpoch) return false;
  try {
    const v = await api('/api/restore/filter', { id, clipEpoch: epoch, videoRevision: S.videoRevision, ...body });
    if (epoch !== S.clipEpoch || v.videoRevision < S.videoRevision) return false;
    apply(v, { meta: false });
    status($('fxStatus'), '영상 효과 설정을 바꿨습니다(저장 전).');
    if (body.enabled && /\.(mov|mxf|wav)$/i.test($('outPath').value)) $('outPath').value = $('outPath').value.replace(/\.[^.\\]+$/, '.mkv');
    if (reload) loadFrame(F.frame);
    if (id === 'stabilize') updateStabPlan();
    return true;
  } catch (e) {
    if (epoch !== S.clipEpoch) return false;
    status($('fxStatus'), e.message, 'err');
    try { apply(await api('/api/restore/state?light=1'), { meta: false }); } catch {}
    return false;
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
    ctx.fillStyle = uiColor('--plot-bg'); ctx.fillRect(0, 0, w, h);
    const pts = plan.points, end = pts.at(-1)?.[0] || 1;
    for (const [axis, cols] of [[0, [1, 3]], [1, [2, 4]]]) {
      const vals = pts.flatMap((p) => cols.map((c) => p[c]));
      const lo = Math.min(...vals), hi = Math.max(...vals), span = Math.max(1, hi - lo);
      const top = (axis * 65 + 8) * devicePixelRatio, height = 49 * devicePixelRatio;
      ctx.strokeStyle = uiColor('--plot-axis'); ctx.beginPath(); ctx.moveTo(0, top + height); ctx.lineTo(w, top + height); ctx.stroke();
      cols.forEach((col, j) => {
        ctx.strokeStyle = j ? uiColor('--plot-result') : uiColor('--plot-orig'); ctx.lineWidth = devicePixelRatio;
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
      hr && (hr.protect ? `헤드룸 보호: 검출 ${hr.auto} · 직접 지정 ${hr.manual} · 확인 불가 ${hr.unknown}${hr.absent ? ` · 사람 없음 확인 ${hr.absent}` : ''}${plan.units === 'field' ? '(필드)' : '(프레임)'}${hr.original_cut ? ` · <b>원본부터 머리가 잘린 곳 ${hr.original_cut}</b>(더 자르지 않음)` : ''} · <b>헤드룸 때문에 보정을 줄인 곳 ${hr.limited}</b>${hr.violations ? ` · <span style="color:var(--err-text)">지킬 수 없는 곳 ${hr.violations} — 최대 크롭을 낮추세요</span>` : ''}${hr.worst_margin_px != null ? ` · 머리 위 여유(원본 대비 최악) ${hr.worst_margin_px >= -1e-6 ? '줄지 않음' : `<span style="color:var(--err-text)">${hr.worst_margin_px}px</span>${plan.algorithm === 'nrs-stabilize-2' ? ' — v2는 높이 0.2%까지 허용, v3로 바꾸면 자르지 않음' : ''}`}` : ''}${hr.unknown ? ' · 확인 불가 구간은 위 가장자리를 자르지 않아 세로 보정이 거의 없습니다' : ''}${plan.heads_error ? ` · 얼굴 검출 실패: ${esc(plan.heads_error)}` : ''}` : '<span style="color:var(--err-text)">헤드룸 보호 꺼짐</span>'),
    ].filter(Boolean).map((t) => `<div>${t}</div>`).join(''));
  } catch (e) { if (seq === stabPlanSeq) $('stabSummary').textContent = e.message; }
}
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

// ---------------------------------------------------------------- 타임라인 (FilmCraft식: 눈금자 · V1 · A1 · 재생 헤드)
// opening = 지금 여는 중인 클립 { label, img }, still = 개요가 오기 전에 보일 그림 { path, img }(D-163)
const T = { t: 0, in: 0, out: 10, opening: null, still: null, sel: false, zoom: 1, scroll: 0 }; // 표시 배율·이동은 원본/작업 구간과 별개
// 원본마다 만든 개요(그림·파형). 지금 원본 것만 그리고(다른 클립 것이 남아 보이지 않게), 다시 연 클립은 기다리지 않고 바로 보인다
const overviews = new Map(); // 원본 key → { peaks, channel_peaks, thumbs }
const overviewNow = () => overviews.get(srcKey());
function updateWork() {
  const d = duration();
  T.in = Math.max(0, Math.min(T.in, d));
  T.out = Math.max(T.in + 0.25, Math.min(T.out, d || T.in + 0.25));
  $('workInfo').textContent = S.project ? `${tcOf(T.in)} ~ ${tcOf(T.out)} (${(T.out - T.in).toFixed(1)}초)` : '—';
  drawTimeline();
  schedulePv();
}
function loadThumbs() {
  const key = srcKey(), had = overviews.get(key);
  // 다시 연 클립이고 그림을 이미 다 받아 두었으면 그대로(다시 받느라 깜빡이지 않게)
  const same = had?.thumbs.length && had.thumbs.length === S.overview?.thumbs.length && had.thumbs.every((t) => t.img.naturalWidth);
  const thumbs = same ? had.thumbs : (S.overview?.thumbs || []).map((th) => {
    const img = new Image();
    img.onload = drawTimeline;
    img.src = `/api/restore/thumb/${th.index}?key=${encodeURIComponent(key)}&t=${Date.now()}`;
    return { ...th, img };
  });
  overviews.delete(key);
  overviews.set(key, { peaks: S.overview?.peaks, channel_peaks: S.overview?.channel_peaks, thumbs });
  while (overviews.size > 12) overviews.delete(overviews.keys().next().value);
  drawTimeline();
}
const SHOW_CH = 4;
// 그림 하나를 V1 줄에 나란히(전체 그림이 오기 전). 아직 받지 못했으면 빈 줄
function tileStill(g, img, W, top, hh, dpr) {
  if (!img?.complete || !img.naturalWidth) return;
  const ih = Math.max(1, hh - 14 * dpr), iw = Math.max(40 * dpr, ih * 16 / 9);
  g.globalAlpha = 0.55;
  for (let left = 0; left < W; left += iw) g.drawImage(img, left, top + 12 * dpr, iw, ih);
  g.globalAlpha = 1;
}
function tlLayout(h, opening = false) {
  const vid = opening || hasVideo(), aud = !opening && !!source()?.metadata.has_audio;
  const ruler = 24, rest = h - ruler;
  const rows = [{ k: 'ruler', y: 0, h: ruler }];
  // 음성 줄은 항상 4개 이상(편집 타임라인 A1~A4와 같음, D-126) — 원본에 없는 채널은 빈 줄로 표시
  const na = Math.max(SHOW_CH, aud ? nChannels() : 0);
  const vh = vid ? Math.round(rest * 0.4) : 0;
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
  const rows = tlLayout(H / dpr, !!T.opening).map((r) => ({ ...r, y: r.y * dpr, h: r.h * dpr }));
  const heads = rows.map((r) => `<div style="height:${r.h / dpr}px" class="${r.k === 'ruler' ? '' : 'on'}">${r.k === 'ruler' ? '' : r.k}</div>`).join('');
  if (heads !== tlHeadsHtml) $('tlHeads').innerHTML = tlHeadsHtml = heads; // 같으면 DOM을 건드리지 않는다(레이아웃 재계산 방지)
  if (T.opening) {
    // 여는 중: 앞 클립의 그림·파형·구간은 그리지 않는다
    tlStaticOk = false;
    g.fillStyle = uiColor('--tl-ruler'); g.fillRect(0, 0, W, rows[0].h);
    for (const r of rows.slice(1)) {
      const top = r.y + 3 * dpr, hh = r.h - 7 * dpr;
      g.fillStyle = uiColor(r.k === 'V1' ? '--tl-video' : '--tl-track'); g.fillRect(0, top, W, hh);
      if (r.k !== 'V1') continue;
      tileStill(g, T.opening.img, W, top, hh, dpr);
      g.fillStyle = uiColor('--tl-text'); g.font = `${12 * dpr}px "Malgun Gothic", sans-serif`;
      g.fillText(`${T.opening.label} · 여는 중…`, 4 * dpr, top + 9 * dpr);
    }
    $('tlName').textContent = `타임라인: ${T.opening.label}`;
    return;
  }
  const d = duration(), ov = overviewNow();
  TimelineView.sync('tl', T, d);
  if (!S.project || !d) { g.fillStyle = uiColor('--tl-text-faint'); g.font = `${13 * dpr}px "Malgun Gothic", sans-serif`; g.fillText('파일을 열면 클립이 표시됩니다.', 12 * dpr, H / 2); return; }
  const span = TimelineView.span(d, T.zoom);
  const x = (t) => TimelineView.toX(t, W, T, d);
  // 눈금자
  const ruler = rows[0];
  g.fillStyle = uiColor('--tl-ruler'); g.fillRect(0, 0, W, ruler.h);
  const fps = fpsOf() || 30;
  const steps = [1 / fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
  const step = steps.find((s) => (s / span) * W >= 85 * dpr) || 3600;
  g.strokeStyle = uiColor('--tl-ruler-tick'); g.fillStyle = uiColor('--tl-ruler-text'); g.font = `${12 * dpr}px Consolas, monospace`; g.lineWidth = 1;
  for (let t = Math.floor(T.scroll / step) * step; t <= Math.min(d, T.scroll + span) + 1e-9; t += step) {
    const xx = Math.round(x(t)) + 0.5;
    g.beginPath(); g.moveTo(xx, ruler.h - 8 * dpr); g.lineTo(xx, ruler.h); g.stroke();
    g.fillText(tcOf(t), xx + 3 * dpr, 11 * dpr);
    for (let k = 1; k < 4; k++) { const sx = Math.round(x(t + (k * step) / 4)) + 0.5; if (sx < W) { g.beginPath(); g.moveTo(sx, ruler.h - 4 * dpr); g.lineTo(sx, ruler.h); g.stroke(); } }
  }
  // 작업 구간(I/O) — 미리듣기 범위
  g.fillStyle = uiColor('--tl-work'); g.fillRect(x(T.in), ruler.h - 5 * dpr, Math.max(2, x(T.out) - x(T.in)), 5 * dpr);
  for (const r of rows.slice(1)) {
    g.fillStyle = uiColor('--tl-track'); g.fillRect(0, r.y, W, r.h);
    g.fillStyle = uiColor('--tl-line'); g.fillRect(0, r.y + r.h - 1, W, 1);
    const top = r.y + 3 * dpr, hh = r.h - 7 * dpr;
    if (r.k === 'V1') {
      g.fillStyle = uiColor('--tl-video'); g.fillRect(0, top, W, hh);
      // 썸네일
      const n = ov?.thumbs.length || 0;
      if (!n && T.still?.path === source().path) tileStill(g, T.still.img, W, top, hh, dpr);
      if (n) {
        const ih = Math.max(1, hh - 14 * dpr), iw = Math.max(40 * dpr, ih * 16 / 9);
        for (let left = 0; left < W; left += iw) {
          const t = TimelineView.toTime(left + iw / 2, W, T, d);
          const th = ov.thumbs.reduce((a, b) => Math.abs((a.time ?? 0) - t) <= Math.abs((b.time ?? 0) - t) ? a : b);
          if (th.img.complete && th.img.naturalWidth) g.drawImage(th.img, left, top + 12 * dpr, iw, ih);
        }
      }
      g.fillStyle = uiColor('--tl-text'); g.font = `${12 * dpr}px "Malgun Gothic", sans-serif`;
      g.fillText(source().path.split(/[\\/]/).pop(), 4 * dpr, top + 9 * dpr);
    } else if (r.k.startsWith('A') && r.ch >= (source()?.metadata.has_audio ? nChannels() : 0)) {
      // 원본(복구 대상 음성)에 없는 채널: 빈 줄. 음성 스트림이 여럿인 파일은 첫 스트림만 복구 대상이다
      g.fillStyle = uiColor('--tl-track'); g.fillRect(0, top, W, hh);
      g.fillStyle = uiColor('--tl-text-faint'); g.font = `${12 * dpr}px "Malgun Gothic", sans-serif`;
      g.fillText(`CH${r.ch + 1} — ${(S.info?.audio?.length || 0) > 1 ? '다른 음성 스트림(복구 대상 아님)' : '원본에 없음'}`, 4 * dpr, top + 10 * dpr);
    } else if (r.k.startsWith('A')) {
      g.fillStyle = uiColor('--tl-audio'); g.fillRect(0, top, W, hh);
      const pk = ov?.channel_peaks?.[r.ch] || (r.ch === 0 ? ov?.peaks : null);
      const mid = top + hh / 2;
      if (pk) {
        g.fillStyle = uiColor('--tl-wave');
        for (let px = 0; px < W; px++) {
          const p = pk[Math.floor(TimelineView.toTime(px, W, T, d) / d * pk.length)];
          if (!p) continue;
          const y1 = mid - p[1] * (hh / 2), y2 = mid - p[0] * (hh / 2);
          g.fillRect(px, y1, 1, Math.max(1, y2 - y1));
        }
      }
      const ap = chParams(r.ch);
      if (ap?.noise_profile) { g.fillStyle = uiColor('--io'); g.fillRect(x(ap.noise_profile.start_sec), top, Math.max(2, x(ap.noise_profile.end_sec) - x(ap.noise_profile.start_sec)), 4 * dpr); }
      g.fillStyle = uiColor('--danger');
      for (const b of ap?.bypass_ranges || []) g.fillRect(x(b.start_sec), top + hh - 4 * dpr, Math.max(2, x(b.end_sec) - x(b.start_sec)), 4 * dpr);
      g.fillStyle = uiColor('--tl-text'); g.font = `${12 * dpr}px "Malgun Gothic", sans-serif`;
      const on = audioFilter()?.enabled && selectedChannels().includes(r.ch);
      g.fillText(`CH${r.ch + 1}${on ? ' · 음성 복구 ●' : ''}`, 4 * dpr, top + 10 * dpr);
    }
  }
  // 고른 클립: 클립 줄 전체에 노란 테두리(편집 타임라인과 같은 색)
  if (T.sel && rows.length > 1) {
    const y0 = rows[1].y, y1 = rows[rows.length - 1].y + rows[rows.length - 1].h;
    const lw = 3 * dpr;
    g.strokeStyle = uiColor('--tl-pick'); g.lineWidth = lw;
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
  g.strokeStyle = uiColor('--playhead'); g.lineWidth = 1 * dpr;
  g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
  g.fillStyle = uiColor('--playhead');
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
$('tlBox').addEventListener('pointermove', (e) => {
  if (!e.buttons) $('tlBox').style.cursor = S.project && !T.opening && e.clientY - $('tlCanvas').getBoundingClientRect().top <= 24 ? 'var(--cur-head)' : '';
});
$('tlBox').addEventListener('pointerdown', (e) => {
  if (!S.project || T.opening) return;
  const c = $('tlCanvas'), r = c.getBoundingClientRect();
  const tAt = (cx) => Math.min(duration(), Math.max(0, TimelineView.toTime(cx - r.left, r.width, T, duration())));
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
  else if (e.key === 'Escape') { if (T.sel) { T.sel = false; drawTimeline(); } }
});

// ---------------------------------------------------------------- 렌더
$('renderBtn').onclick = () => guarded($('rStatus'), async () => {
  if (!await flushChannel()) return;
  if (mxfRunning()) return;
  const epoch = S.clipEpoch;
  if (!await flushFx() || epoch !== S.clipEpoch) return;
  // 작업 구간만(D-107): 미리보기와 같은 프레임 범위 [a, b)
  let range;
  if ($('outRange').checked) {
    const total = S.project.clips[0].out_frame_exclusive || totalFrames();
    const a = Math.min(Math.max(0, frameAtTime(T.in)), Math.max(0, total - 1));
    range = { in: a, out: Math.max(a + 1, Math.min(total, frameAtTime(T.out) + 1)) };
  }
  remember();
  if (rMode() === 'mxf') return renderMxf(range);
  M.want = null;
  const v = await api('/api/restore/render', { ...renderTarget(), output: $('outPath').value, removed: $('outRemoved').checked, overwrite: $('outOverwrite').checked, range });
  apply(v, { meta: false });
  pollJob();
});

// ---------------------------------------------------------------- 정제본 MXF 출력(D-148)
// ① 복구 렌더(앱 작업 폴더, 편집 타임라인에 넣는 것과 같은 형식) → ② 그 샷에 연결(/api/sequence/restored — 보고서·SHA-256·프레임 수 확인)
// → ③ 그 샷 하나로 된 출력용 MLT(편집 타임라인과 같은 채널 배치) → ④ 타임라인 출력과 같은 인코드·마무리·검증·보고서(/api/export restore)
async function shotForSource(src) {
  if (src.shot) return src.shot;
  const r = await api('/api/sequence/shots-for-file', { file: src.path });
  return r.names[0] || null;
}
async function renderMxf(range) {
  const src = source(), t = window.binExportTarget?.(), request = renderTarget();
  if (!src?.metadata.has_video) throw new Error('영상이 없는 원본은 MXF 파일로 만들 수 없습니다. 출력을 \'복구 결과 파일만\'으로 바꾸세요.');
  if (!t?.outDir) throw new Error('저장 위치를 고르세요(폴더 선택…).');
  const shot = await shotForSource(src);
  if (!shot) throw new Error('이 원본이 파일 서랍(빈)에 없어 MXF 파일로 내보낼 수 없습니다. 파일 서랍에 원본을 불러오거나 출력을 \'복구 결과 파일만\'으로 바꾸세요.');
  const target = t.outDir.replace(/[\\/]+$/, '') + '\\' + t.filename + '.mxf';
  const st = await api('/api/path-status', { path: target, file: true, planMxf: true });
  if (mxfRunning() || request.clipEpoch !== S.clipEpoch) return;
  if (st.error) throw new Error(st.error);
  if (st.existing?.length && !confirm(`같은 이름의 파일이 있습니다. 덮어쓸까요?\n${st.existing.join('\n')}`)) return;
  window.binRememberPhrase?.();
  M.want = { id: crypto.randomUUID(), approval: st.approval, shot, snapshot: window.seqRestoreSnapshot(shot), src: src.path, filename: t.filename, outDir: t.outDir, presetId: t.presetId, overwrite: !!st.existing?.length };
  M.phase = 'render'; M.error = null; M.ex = null; M.jobAt = null;
  setHtml($('report'), '');
  $('renderBtn').disabled = true;
  try {
    const v = await api('/api/restore/render', { ...request, intermediate: true, range, jobId: M.want.id });
    M.jobAt = v.job?.started_at ?? null;
    apply(v, { meta: false });
    pollJob();
  } catch (e) {
    M.phase = 'failed'; M.want = null; M.error = e.message;
    $('renderBtn').disabled = !S.project || !!(S.job && !S.job.finished);
    throw e;
  }
}
const MXF_PHASE = { link: '복구 결과 확인·연결', build: '출력 타임라인 구성', export: 'MXF 인코드', finalize: '마무리(오디오 트랙·타임코드)', verify: '출력 검증(ffprobe)', report: '보고서·SHA-256' };
async function continueMxf(j) {
  const w = M.want;
  const check = () => { if (w.cancelled || M.want !== w) throw new Error('내보내기를 취소했습니다.'); };
  try {
    check();
    M.phase = 'link'; renderJob();
    const link = await api('/api/sequence/restored', { name: w.shot, file: j.report.output.path });
    check();
    M.phase = 'build'; renderJob();
    await window.seqBuildRestored(w.shot, link, w.snapshot, w.id);
    check();
    M.phase = 'export'; renderJob();
    await api('/api/export', { requestId: w.id, approval: w.approval, filename: w.filename, outDir: w.outDir, overwrite: w.overwrite, presetId: w.presetId, restore: true });
    if (w.cancelled) await api('/api/export/cancel', { requestId: w.id });
    for (;;) {
      const p = await api('/api/progress');
      if (p.exportJob?.requestId !== w.id) throw new Error('출력 작업이 바뀌었습니다. 내보내기 결과를 확인하세요.');
      M.ex = p.exportJob;
      renderJob();
      if (!M.ex || M.ex.finished) break;
      await new Promise((r) => setTimeout(r, 600));
    }
    if (!M.ex?.ok) throw new Error(M.ex?.log?.trim().split('\n').at(-1) || 'MXF 출력 실패 또는 중지됨.');
    M.phase = 'done';
    window.binExportDone?.();
  } catch (e) { M.phase = 'failed'; M.error = e.message; }
  renderJob();
}
function renderMxfJob(j) {
  const ex = M.ex, running = !['done', 'failed'].includes(M.phase);
  const pct = M.phase === 'render' ? (j?.progress || 0) * 100 : M.phase === 'export' ? (ex?.percent ?? 0) : running ? 99 : 100;
  // 예상 남은 시간(D-160): ①에서는 이어질 MXF 저장까지 더한다. 지난번 속도가 없으면 ①만
  const left = M.phase === 'export' ? etaText(ex?.remaining_ms) : M.phase !== 'render' ? (j?.mxf_ms != null ? etaText(j.mxf_ms) : '') : j?.remaining_ms == null ? etaText(null) : j.mxf_ms != null ? etaText(j.remaining_ms + j.mxf_ms) : `①은 ${etaText(j.remaining_ms)}`;
  const tail = left && ` · ${left}`;
  const step = M.phase === 'render' ? `① 복구 렌더 ${j?.phase === 'hashing' ? '— 원본 확인(SHA-256) 기다리는 중' : ''}${j?.stage ? ' · ' + (STAGE_LABEL[j.stage] || j.stage) : ''}` : M.phase === 'export' ? `② ${MXF_PHASE[ex?.phase] || MXF_PHASE.export}` : `② ${MXF_PHASE[M.phase] || ''}`;
  $('cancelBtn').style.display = running ? '' : 'none';
  $('rProgress').style.display = running ? '' : 'none';
  $('rProgress').firstElementChild.style.width = Math.round(pct) + '%';
  if (running) { status($('rStatus'), `${step} … ${Math.round(pct)}%${tail}`); return; }
  if (M.phase === 'failed') {
    status($('rStatus'), M.error, 'err');
    if (ex?.verify) setHtml($('report'), window.binVerifyHtml?.(ex) || '');
    return;
  }
  $('rStatus').className = 'status ok';
  $('rStatus').innerHTML = `MXF 파일 완료 (${Math.round(ex.seconds)}초) · <span class="mono">${esc(ex.target)}</span> <a href="#" id="openMxf" style="color:var(--hot-text)">폴더 열기</a>`;
  $('openMxf').onclick = (e) => { e.preventDefault(); api('/api/reveal', { path: ex.target }); };
  const r = j?.report;
  setHtml($('report'), `${window.binVerifyHtml?.(ex) || ''}${r ? `<div class="kv" style="margin-top:8px">
    <div>복구 결과</div><div class="mono">${esc(r.output.path)}</div>
    <div>원본</div><div>${r.sources.every((s) => s.unchanged) ? '<span class="badge ok">변경 없음 (SHA-256 동일)</span>' : '<span class="badge bad">변경됨!</span>'}</div>
    <div>처리 순서</div><div>${esc(r.pipeline.join(' → '))}</div>
  </div>` : ''}`);
}
// 복구 결과를 편집 타임라인에 다시 넣기: 렌더가 성공했고, 타임라인에 그 샷 클립이 있을 때.
// 빈의 샷에서 연 작업은 그 샷, '파일 불러오기'로 연 작업은 그 파일 하나로 된 빈 샷(서버가 경로로 찾음)
const fileShots = { path: null, names: [] };
function toSeqTarget() {
  const j = S.job, src = S.project?.sources[0];
  if (!j?.finished || !j.ok || !src || j.report?.sources[0]?.path !== src.path) return null;
  // 구간 렌더 결과(D-109)는 그 구간 안에 다 들어가는 클립에만 넣는다(서버가 29.97·프레임 수를 다시 확인)
  const rf = j.report.range_frames, cut = src.cut; // 구간만 연 작업(D-178)의 프레임 0 = 샷 프레임 cut.in
  const range = rf && !rf.full ? { in: (cut?.in ?? 0) + rf.in, out: (cut?.in ?? 0) + rf.out_exclusive } : cut && { in: cut.in, out: cut.out };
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
$('cancelBtn').onclick = async () => {
  if (mxfRunning()) {
    M.want.cancelled = true;
    if (M.phase === 'export') await api('/api/export/cancel', { requestId: M.want.id });
    if (M.phase === 'render') await api('/api/restore/cancel', { jobId: M.want.id });
    return;
  }
  apply(await api('/api/restore/cancel', {}), { meta: false });
};
async function pollJob() {
  const v = await api('/api/restore/state?light=1');
  apply(v, { meta: false });
  if (v.job && !v.job.finished) setTimeout(pollJob, 400);
}
function renderJob() {
  const j = S.job;
  $('renderBtn').disabled = !S.project || mxfRunning() || !!(j && !j.finished);
  const running = j && !j.finished;
  // 내보내기 화면의 작업 목록: 서버 작업 상태 그대로(단계·진행률·실패 이유)
  // 정제본 MXF 출력 중(D-148): 복구 렌더가 끝나면 이어서 연결·출력, 표시는 두 단계를 합쳐서
  if (M.want && M.phase && (M.phase !== 'render' || (j && j.jobId === M.want.id))) {
    if (M.phase === 'render' && j.finished) {
      if (j.ok) { M.phase = 'link'; continueMxf(j); }
      else { M.phase = 'failed'; $('renderBtn').disabled = !S.project; M.error = `복구 렌더 실패: ${j.error.message} [${j.error.code}]`; }
    }
    renderToSeq();
    return renderMxfJob(j);
  }
  const stage = j?.stage ? ` · ${STAGE_LABEL[j.stage] || j.stage}` : ''; // status()는 글로 넣는다
  renderToSeq();
  $('cancelBtn').style.display = running ? '' : 'none';
  $('rProgress').style.display = running ? '' : 'none';
  if (!j) return;
  $('rProgress').firstElementChild.style.width = (j.progress * 100).toFixed(0) + '%';
  if (running && j.phase === 'hashing') return status($('rStatus'), `원본 확인(SHA-256)이 끝나면 렌더를 시작합니다… ${Math.round((S.hashing?.progress || 0) * 100)}%`);
  if (running) return status($('rStatus'), `렌더 중… ${(j.progress * 100).toFixed(0)}%${stage} · ${etaText(j.remaining_ms)}`);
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
// 창을 닫기 전에 묻기: 저장 안 한 복구 작업, 또는 렌더·출력 중(앱 창은 닫으면 서버도 끝나 작업이 멈춘다 — D-152)
const busy = () => (S.job && !S.job.finished) || (M.want && !['done', 'failed'].includes(M.phase)) || !!window.binExportRunning?.();
addEventListener('beforeunload', (e) => { if (!exited && (S.workspace?.dirty || busy())) { e.preventDefault(); e.returnValue = ''; } });
// 앱 창 연결(D-152): 열어 두는 동안 창이 살아 있는 것. 앱 모드에서는 연결이 모두 끊기면 서버가 끝난다
try { new EventSource('/api/window'); } catch { /* 오래된 브라우저 */ }
// 종료(D-165): 저장하면 다음 실행에 타임라인과 복구 작업을 이어서, 저장하지 않으면 빈 화면으로 새로 시작한다
let exited = false;
const workLeft = () => {
  const w = window.nrsWork.count(), n = S.workspace?.items.length || 0;
  return [w.clips && `타임라인 클립 ${w.clips}개`, !w.clips && w.marks && `마커 ${w.marks}개`, w.queue && `내보내기 목록 ${w.queue}개`, n && `복구 파일 ${n}개`].filter(Boolean);
};
function askExit() {
  const left = workLeft();
  $('exitMsg').textContent = left.length ? `${left.join(', ')} — 지금 작업을 저장할까요?` : '저장할 작업이 없습니다.';
  $('exitBusy').textContent = busy() ? '렌더 또는 출력이 진행 중입니다. 종료하면 그 작업은 멈춥니다.' : '';
  $('exitStatus').textContent = '';
  $('exitSave').style.display = left.length ? '' : 'none';
  $('exitDiscard').textContent = left.length ? '저장 안 하고 종료' : '종료';
  if (!$('exitDlg').open) $('exitDlg').showModal();
}
$('exitBtn').onclick = askExit;
// 프로그램 창(DISTILL.exe, D-153)의 X: 물을 것이 있으면 같은 창을 띄우고 true(창은 열어 둔다), 없으면 false(그대로 닫는다)
window.nrsAskExit = () => { if (exited || (!busy() && !workLeft().length)) return false; askExit(); return true; };
$('exitCancel').onclick = () => $('exitDlg').close();
const exitApp = (save) => guarded($('exitStatus'), async () => {
  if (save && (!await flushParams() || !await flushFx())) throw new Error('복구 설정을 저장하지 못했습니다. 복구 화면에서 설정을 확인하세요.');
  stop();
  window.seqStop?.();
  window.seqKeepPos?.();
  const work = await window.nrsWork.finish();
  try { await api('/api/restore/exit', { save, force: true, work: save ? work : null }); } catch (e) { window.nrsWork.resume(); throw e; }
  exited = true;
  $('exitDlg').close();
  document.body.innerHTML = `<div style="display:grid;place-items:center;height:100vh;font-size:15px;text-align:center">${save ? '작업을 저장하고 종료했습니다. 다음에 실행하면 이어서 할 수 있습니다.' : '저장하지 않고 종료했습니다. 다음에는 빈 화면으로 새로 시작합니다.'}<br><br>이 창을 닫으세요.</div>`;
  window.close();
});
$('exitSave').onclick = () => exitApp(true);
$('exitDiscard').onclick = () => exitApp(false);
addEventListener('resize', () => { specCache = {}; drawAll(); drawTimeline(); showView(); });
addEventListener('themechange', () => { drawAll(); drawTimeline(); if (S.project) updateStabPlan(); });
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
$('rMode').value = saved.mode === 'file' ? 'file' : 'mxf';
showRMode();
window.setMode('edit');
api('/api/restore/state').then(async (v) => {
  apply(v); // 복구 작업이 남아 있어도 첫 화면은 편집(D-135) — 복구는 "✦ 복구"를 눌러 이어 한다
  if (v.job && !v.job.finished) pollJob();
  // 새로고침·이어하기도 파일을 연 것과 같게: 첫 화면, 개요(서버에 있으면 바로), 미리듣기 준비
  if (v.project && v.info) await afterOpen();
});
drawAll();
