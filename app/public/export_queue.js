// 구간 내보내기 창(F11, D-154) — EDIUS처럼 타임라인 In~Out을 바로 내보내거나, 여러 구간을 목록에 모아 순서대로 파일 하나씩 내보낸다.
// 목록의 구간은 추가할 때의 타임라인(잘린 클립·트랙 상태)을 담아 둔다: 그 뒤에 편집해도 처음 정한 대로 나간다(달라졌으면 알리고 '지금 것으로' 바꿀 수 있음).
// 실제 출력은 서버(/api/export/batch)가 하나씩 하고, 여기서는 진행만 읽는다 — 창을 닫고 편집을 계속해도 된다.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const api = async (path, body) => {
    const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), j);
    return j;
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const clean = (s) => String(s).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim(); // 서버 sanitizeName과 같은 규칙
  const KEY = 'nrs.exqueue';
  const dlg = $('exqDlg');
  // 구간 하나: { id, name, range: { in, out }, clips, tracks, status: waiting | running | done | failed | cancelled, error, target, seconds, verify }
  let items = (() => { try { const v = JSON.parse(localStorage.getItem(KEY)); return Array.isArray(v) ? v : []; } catch { return []; } })();
  let batch = null, job = null, starting = false, polling = false, seq = 0;
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(items)); } catch {} window.nrsWork?.touch(KEY); };
  const running = () => starting || (!!batch && !batch.finished);
  window.xqRunning = running;
  const left = () => items.filter((it) => it.status !== 'done');
  const frames = (it) => it.range.out - it.range.in + 1;
  const tc = (f) => window.seqTc(f);
  const say = (text, cls = '') => { const el = $('exqStatus'); el.textContent = text; el.className = `status ${cls}`; };
  const snapKey = (s) => JSON.stringify([s.range, s.clips, s.tracks]);
  const changedSince = (it) => snapKey(window.seqSnapshot(it.range.in, it.range.out)) !== snapKey(it);

  // 목록 안에서 겹치지 않는 이름: 같으면 _2, _3 …
  function freeName(base, except) {
    const used = new Set(items.filter((it) => it !== except).map((it) => it.name.toLowerCase()));
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}`;
    return name;
  }
  const nowRange = () => { const r = window.seqRange(); return r.in == null ? null : r; };
  // 지금 구간이 그대로 목록에서 기다리고 있으면 그것
  function queuedNow() {
    const r = nowRange();
    if (!r) return null;
    const k = snapKey(window.seqSnapshot(r.in, r.out));
    return left().find((it) => snapKey(it) === k) || null;
  }
  function addNow() {
    const r = nowRange();
    if (!r) return null;
    const it = { id: `${Date.now().toString(36)}-${++seq}`, name: freeName(clean(window.binExportTarget().filename)), ...window.seqSnapshot(r.in, r.out), status: 'waiting' };
    items.push(it);
    save();
    return it;
  }

  // ---------------------------------------------------------------- 그리기
  function renderNow() {
    const all = window.seqRange(), r = nowRange(), t = window.binExportTarget();
    $('exqNow').innerHTML = !all.total ? '<span class="warn">타임라인에 클립이 없습니다.</span>'
      : !r ? '<span class="warn">In·Out이 타임라인 밖에 있습니다. X로 지우고 다시 잡으세요.</span>'
      : `<b class="mono">${tc(r.in)} ~ ${tc(r.out)}</b> <span class="muted">길이 ${tc(r.out - r.in + 1)}${all.hasIO ? '' : ' · In·Out을 잡지 않아 타임라인 전체입니다'}</span>`;
    $('exqContent').value = $('content').value;
    $('exqReporter').value = $('reporter').value;
    $('exqPool').checked = $('pool').checked;
    $('exqReporter').disabled = $('pool').checked;
    const q = queuedNow();
    $('exqName').textContent = `${q ? q.name : freeName(clean(t.filename))}.mxf`;
    $('exqDir').textContent = t.outDir || '아직 고르지 않음';
    $('exqPreset').textContent = t.preset?.name || '—';
    $('exqOnce').disabled = !r || running();
    $('exqAdd').disabled = !r || !!q;
    $('exqAdd').textContent = q ? '목록에 있음' : '목록에 추가';
  }
  const PHASE = { finalize: '마무리 중(오디오 트랙·타임코드)', verify: '검증 중', report: '보고서 쓰는 중' };
  const pct = () => (job && !job.finished && job.origin === 'range' ? job.percent ?? 0 : 0);
  const eta = () => (job && !job.finished && job.origin === 'range' ? job.remaining_ms : null);
  // 확인 못 한 항목만 있으면 '다름'이 아니다(1초 안팎의 짧은 구간은 GOP 길이를 잴 수 없다)
  const verifyText = (v) => (v?.ok ? '검증 통과' : `<span class="warn">${!v || v.error ? '검증 못 함' : v.fails ? `프리셋과 다른 항목 ${v.fails}개` : `확인 못 한 항목 ${v.unknown}개(아주 짧은 구간은 GOP를 잴 수 없음)`} — 보고서 확인</span>`);
  function stateHtml(it) {
    if (it.status === 'running') return `<span class="run">${batch?.phase === 'prepare' ? '준비 중' : PHASE[job?.phase] || `출력 중 ${pct()}% · ${etaText(eta())}`}</span>`;
    if (it.status === 'done') {
      const v = it.verify;
      return `<span class="badge ok">완료</span> ${Math.round(it.seconds || 0)}초 · ${verifyText(v)}`;
    }
    if (it.status === 'failed') return `<span class="badge bad">실패</span> ${esc(it.error)}`;
    if (it.status === 'cancelled') return '<span class="badge off">멈춤</span>';
    return running() && batch?.items.some((x) => x.id === it.id) ? '차례를 기다리는 중' : '대기';
  }
  function renderList() {
    const busy = running(), inBatch = new Set(busy ? (batch?.items || []).map((x) => x.id) : []);
    $('exqList').innerHTML = items.map((it, i) => {
      const lock = it.status === 'done' || inBatch.has(it.id) || starting;
      const stale = !lock && changedSince(it);
      return `<div class="exq-row ${it.status}" data-id="${it.id}">
        <div class="n">${i + 1}</div>
        <div class="b">
          <div class="row"><input type="text" data-name value="${esc(it.name)}" aria-label="${i + 1}번째 파일 이름" ${lock ? 'disabled' : ''}><span class="small muted">.mxf</span>
            <button class="btn small" data-show title="이 구간을 타임라인 In~Out으로 다시 잡고 보기">구간 보기</button>${it.status === 'done' ? '<button class="btn small" data-open title="폴더에서 보기">📂</button>' : ''}<button class="btn small" data-del title="목록에서 빼기(만들어진 파일은 지우지 않음)" ${inBatch.has(it.id) && it.status !== 'done' || starting ? 'disabled' : ''}>✕</button></div>
          <div class="small"><span class="mono">${tc(it.range.in)} ~ ${tc(it.range.out)}</span> <span class="muted">(${tc(frames(it))} · 클립 ${it.clips.length}개)</span> · <span data-state>${stateHtml(it)}</span></div>
          ${stale ? '<div class="small warn">추가한 뒤 타임라인이 바뀌었습니다. 추가할 때 모습으로 나갑니다. <button class="btn small" data-fresh title="같은 In~Out 위치를 지금 타임라인으로 다시 담습니다">지금 것으로 바꾸기</button></div>' : ''}
        </div></div>`;
    }).join('') || '<div class="hint">아직 없습니다. 구간을 잡고(I · O) F11 → 목록에 추가를 되풀이한 뒤 한꺼번에 내보내세요.</div>';
    renderState();
  }
  // 진행만 바뀔 때(이름을 고치는 중인 글 칸을 다시 만들지 않는다)
  function renderState() {
    const busy = running(), wait = left(), b = batch;
    for (const row of $('exqList').querySelectorAll('.exq-row')) {
      const it = items.find((x) => x.id === row.dataset.id), el = row.querySelector('[data-state]'), html = it && stateHtml(it);
      if (it && el.innerHTML !== html) el.innerHTML = html;
    }
    $('exqCount').textContent = items.length ? `${items.length}개 · 남은 것 ${wait.length}개(${tc(wait.reduce((s, it) => s + frames(it), 0))})` : '';
    $('exqAll').textContent = `모두 내보내기 (${wait.length})`;
    $('exqAll').disabled = busy || !wait.length;
    $('exqClear').disabled = busy || !items.some((it) => it.status === 'done');
    $('exqStop').style.display = busy && !starting ? '' : 'none';
    $('exqBar').style.display = busy ? '' : 'none';
    const n = b?.items.length || 1, done = b ? b.items.filter((x) => !['waiting', 'running'].includes(x.status)).length : 0;
    $('exqEta').textContent = !busy || !b || b.phase === 'prepare' ? '' : `${n > 1 ? `전체 ${n}개 중 ${done}개 끝남 · ` : ''}${etaText(b.remaining_ms)}`;
    $('exqBar').firstElementChild.style.width = `${((done + pct() / 100) / n) * 100}%`;
    $('exportOpen').textContent = starting ? '내보내기 준비 중' : busy && b ? `내보내기 ${Math.min(n, b.index + 1)}/${n} · ${pct()}%${b.phase === 'prepare' ? '' : ` · ${etaText(b.remaining_ms)}`}` : '내보내기';
  }
  const render = () => { if (dlg.open) { renderNow(); renderList(); } else renderState(); };

  // ---------------------------------------------------------------- 출력
  // 서버 작업 상태를 목록에 옮긴다
  function sync(p) {
    batch = p.exportBatch || null;
    job = p.exportJob || null;
    let changed = false;
    for (const b of batch?.items || []) {
      const it = items.find((x) => x.id === b.id);
      // 멈춘 뒤 차례가 오지 않은 것은 다시 '대기'로
      if (!it || it.status === b.status) continue;
      Object.assign(it, { status: b.status, error: b.error, target: b.target, seconds: b.seconds, verify: b.verify && { ok: b.verify.ok, fails: b.verify.fails, unknown: b.verify.unknown, error: b.verify.error } });
      changed = true;
    }
    if (changed) save();
    return changed;
  }
  async function poll() {
    if (polling) return;
    polling = true;
    let miss = 0;
    try {
      for (;;) {
        let p;
        try { p = await api('/api/progress'); miss = 0; } catch (e) { if (++miss > 10) { say(`진행 상태를 읽지 못했습니다: ${e.message}`, 'err'); return; } }
        if (p) {
          const changed = sync(p);
          if (p.exportJob) window.binUpdateExport?.(p.exportJob);
          if (!batch || batch.finished) break;
          if (changed && dlg.open) renderList(); else renderState();
        }
        await new Promise((r) => setTimeout(r, 600));
      }
    } finally { polling = false; }
    finish();
  }
  function finish() {
    if (batch) {
      const n = batch.items.length, ok = batch.items.filter((x) => x.status === 'done').length, bad = batch.items.filter((x) => x.status === 'failed').length;
      const odd = batch.items.filter((x) => x.status === 'done' && !x.verify?.ok).length;
      const text = batch.cancelled ? `내보내기를 멈췄습니다. 끝난 파일 ${ok}개는 그대로 있습니다.` : bad ? `${n}개 중 ${bad}개가 실패했습니다. 목록에서 이유를 확인하세요.` : `${n}개를 모두 내보냈습니다 (${Math.round(batch.seconds)}초).${odd ? ` 검증을 다 통과하지 못한 파일 ${odd}개는 보고서를 확인하세요.` : ''}`;
      say(text, bad || odd ? 'err' : batch.cancelled ? '' : 'ok');
      if (!dlg.open) window.seqMsg?.(text);
      if (ok === n) window.binExportDone?.(); // 취재기자는 출력마다 새로 입력
    }
    render();
  }
  async function run(list, overwrite = false) {
    const t = window.binExportTarget();
    if (!t.outDir) { say('저장 위치를 먼저 고르세요(폴더 선택…).', 'err'); return false; }
    starting = true;
    say('준비 중… (구간과 파일 이름 확인)');
    render();
    try {
      window.binRememberPhrase?.();
      const b = await api('/api/export/batch', { outDir: t.outDir, presetId: t.presetId, overwrite, items: list.map((it) => ({ id: it.id, filename: it.name, range: it.range, clips: it.clips, tracks: it.tracks })) });
      sync({ exportBatch: b });
      say('내보내는 중… 이 창을 닫고 편집을 계속해도 됩니다.');
      poll();
      return true;
    } catch (e) {
      if (e.code !== 'EXISTS') { say(e.message, 'err'); return false; }
      starting = false;
      if (confirm(`같은 이름의 파일이 있습니다. 덮어쓸까요?\n${e.target}`)) return run(list, true);
      say('내보내지 않았습니다. 이름을 바꾸거나 저장 위치를 바꾸세요.');
      return false;
    } finally { starting = false; render(); }
  }

  // ---------------------------------------------------------------- 조작
  window.openExportDialog = () => {
    if (dlg.open) return;
    window.seqStop?.();
    if (!running()) say('');
    dlg.showModal();
    render();
    $('exqContent').focus();
    $('exqContent').select();
  };
  $('exqClose').onclick = () => dlg.close();
  // Esc로 닫은 직후에도 포커스가 잠깐 글 칸에 남아 바로 누른 단축키(I·O·X)가 걸러졌다 — 닫기 시작할 때 놓는다
  const release = () => { if (dlg.contains(document.activeElement)) document.activeElement.blur(); };
  dlg.addEventListener('cancel', release);
  dlg.addEventListener('close', release);
  $('exqAdd').onclick = () => { const it = addNow(); if (it) { if (!running()) say(`목록에 추가했습니다: ${it.name}.mxf — Esc로 돌아가 다음 구간을 잡거나, 모두 내보내기를 누르세요.`, 'ok'); render(); } };
  $('exqOnce').onclick = async () => {
    const had = queuedNow(), it = had || addNow();
    if (it && !(await run([it])) && !had) { items = items.filter((x) => x !== it); save(); render(); } // 시작하지 못했으면 목록에 남기지 않는다
  };
  $('exqAll').onclick = () => run(left());
  $('exqStop').onclick = async () => { say('멈추는 중…'); try { await api('/api/export/cancel', {}); } catch (e) { say(e.message, 'err'); } };
  $('exqClear').onclick = () => { items = left(); save(); render(); };
  $('exqPick').onclick = async () => { await window.binPickOutDir(); if (dlg.open) renderNow(); };
  $('exqRules').onclick = () => { dlg.close(); window.setMode('export'); };
  // 내용·취재기자·풀취재는 내보내기 화면의 같은 칸과 하나다
  for (const [a, b] of [['exqContent', 'content'], ['exqReporter', 'reporter']]) $(a).addEventListener('input', () => { $(b).value = $(a).value; $(b).dispatchEvent(new Event('input')); renderNow(); });
  $('exqPool').addEventListener('input', () => { $('pool').checked = $('exqPool').checked; $('pool').dispatchEvent(new Event('input')); renderNow(); });
  $('exqList').addEventListener('change', (e) => {
    const it = items.find((x) => x.id === e.target.closest('.exq-row')?.dataset.id);
    if (!it || !e.target.matches('[data-name]')) return;
    const name = clean(e.target.value);
    if (name) it.name = freeName(name, it);
    e.target.value = it.name;
    if (!name) say('파일 이름을 비울 수 없습니다.', 'err'); else if (it.name !== name) say(`목록에 같은 이름이 있어 ${it.name}(으)로 바꿨습니다.`);
    save();
    renderNow();
  });
  $('exqList').addEventListener('click', (e) => {
    const b = e.target.closest('button'), it = items.find((x) => x.id === e.target.closest('.exq-row')?.dataset.id);
    if (!b || !it) return;
    if (b.dataset.del !== undefined) items = items.filter((x) => x !== it);
    else if (b.dataset.open !== undefined) return void api('/api/reveal', { path: it.target }).catch((x) => say(x.message, 'err'));
    else if (b.dataset.show !== undefined) { dlg.close(); if (window.getMode() !== 'edit') window.setMode('edit'); return window.seqShowRange(it.range.in, it.range.out); }
    else if (b.dataset.fresh !== undefined) {
      const end = Math.min(it.range.out, window.seqRange().total - 1);
      if (end < it.range.in) return say('지금 타임라인이 이 구간보다 짧습니다. 목록에서 빼고 다시 잡으세요.', 'err');
      Object.assign(it, window.seqSnapshot(it.range.in, end));
    }
    save();
    render();
  });
  $('xqOpen').onclick = () => window.openExportDialog();
  // F11: 편집·내보내기 화면에서 이 창, 복구 화면에서는 그 클립의 렌더 화면. 브라우저 전체 화면으로 넘어가지 않게 늘 막는다
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'F11' || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    if (e.repeat || document.querySelector('dialog[open]')) return;
    if (window.getMode() === 'restore') $('goRender').click(); else window.openExportDialog();
  });

  // 시작: 서버에서 아직 도는 출력이 있으면(화면 새로 고침) 이어서 보이고, 아니면 지난번에 끝난 것은 치운다
  (async () => {
    const st = await api('/api/state').catch(() => ({}));
    const on = st.exportBatch && !st.exportBatch.finished;
    sync(st);
    if (!on) items = left().map((it) => (it.status === 'running' ? { ...it, status: 'waiting' } : it));
    save();
    if (on) poll();
    render();
  })();
})();
