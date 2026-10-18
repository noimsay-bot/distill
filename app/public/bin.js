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

  // ---------------- 타임라인 MPEG-2 출력 (Shotcut 정렬본)
  async function doExport(overwrite) {
    try {
      // 지금 화면 타임라인으로 MLT를 만든 뒤 출력(원본 해상도·채널 배치는 샷별 규칙)
    if (window.seqHasClips?.()) await window.seqBuild();
    const r = await api('/api/export', { filename: fileBase(), outDir: $('outDir').value, overwrite });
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
    $('exProgress').firstElementChild.style.width = `${ex.percent}%`;
    if (!ex.finished) { status($('exStatus'), `출력 중… ${ex.percent}%`); return; }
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
    } else status($('exStatus'), '출력 실패 또는 중지됨. 로그는 서버 창을 확인하세요.', 'err');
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
