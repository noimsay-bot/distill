// 편집 타임라인 계산(화면 전용, 순수 함수) — EDIUS 단축키(D-136)가 쓰는 편집점 이동·자르기·구간 지우기·끼워 넣기·덮어쓰기·트림.
// 타임라인 = 빈틈 없이 이어 붙인 클립 배열(리플). 클립 { id, name, in, out, ... }은 샷 프레임, out 포함.
// 시각 t는 타임라인 프레임. 구간 [a, b)는 b를 뺀다. 함수는 받은 배열을 바꾸지 않고 새 배열을 돌려준다.
// newId: 새 클립 번호를 주는 함수. maxOut(c): 그 클립이 늘릴 수 있는 마지막 샷 프레임, minIn(c): 처음 샷 프레임.
window.SeqOps = (() => {
  const len = (c) => c.out - c.in + 1;
  const total = (clips) => clips.reduce((s, c) => s + len(c), 0);
  const startOf = (clips, i) => clips.slice(0, i).reduce((s, c) => s + len(c), 0);
  // 재생·스크럽 중 길이를 반복해서 합산하지 않고, 편집할 때만 다시 만든다.
  function timelineIndex(clips) {
    const starts = new Float64Array(clips.length + 1);
    for (let i = 0; i < clips.length; i++) starts[i + 1] = starts[i] + len(clips[i]);
    return {
      total: starts[clips.length],
      startOf: (i) => starts[Math.max(0, Math.min(clips.length, i < 0 ? clips.length + i : i))],
      at(t) {
        let lo = 0, hi = clips.length;
        while (lo < hi) { const m = (lo + hi) >>> 1; if (t < starts[m + 1]) hi = m; else lo = m + 1; }
        return lo < clips.length ? { i: lo, clip: clips[lo], local: t - starts[lo], start: starts[lo] } : null;
      },
    };
  }
  function at(clips, t) {
    let s = 0;
    for (let i = 0; i < clips.length; i++) {
      const L = len(clips[i]);
      if (t < s + L) return { i, clip: clips[i], local: t - s, start: s };
      s += L;
    }
    return null;
  }
  // 편집점 = 클립 경계(처음 0과 끝 total 포함)
  function editPoints(clips) {
    const p = [0];
    for (const c of clips) p.push(p[p.length - 1] + len(c));
    return clips.length ? p : [];
  }
  const prevEdit = (clips, t) => { const p = editPoints(clips).filter((x) => x < t); return p.length ? p[p.length - 1] : null; };
  const nextEdit = (clips, t) => editPoints(clips).find((x) => x > t) ?? null;
  const nearestEdit = (clips, t) => editPoints(clips).reduce((b, x) => (b == null || Math.abs(x - t) < Math.abs(b - t) ? x : b), null);
  const copy = (clips) => clips.map((c) => ({ ...c }));
  // t에서 자른다(t가 클립 가운데일 때만). 반환: 새 배열
  function splitAt(clips, t, newId) {
    const h = at(clips, t);
    if (!h || h.local === 0) return copy(clips);
    const out = copy(clips), c = out[h.i];
    const b = { ...c, id: newId(), in: c.in + h.local };
    c.out = c.in + h.local - 1;
    out.splice(h.i + 1, 0, b);
    return out;
  }
  // t 자리의 클립 번호(t에서 자른 뒤): 그 앞에 끼워 넣을 자리
  const indexAt = (clips, t) => { const h = at(clips, t); return h ? h.i + (h.local > 0 ? 1 : 0) : clips.length; };
  // [a, b) 프레임을 지우고 뒤를 당긴다(리플)
  function removeRange(clips, a, b, newId) {
    a = Math.max(0, a); b = Math.min(total(clips), b);
    if (b <= a) return copy(clips);
    let out = splitAt(splitAt(clips, a, newId), b, newId);
    let s = 0;
    out = out.filter((c) => { const keep = s < a || s >= b; s += len(c); return keep; });
    return out;
  }
  // t에 끼워 넣는다(가운데면 잘라서). items의 클립은 새 번호를 받는다
  function insertAt(clips, t, items, newId) {
    const out = splitAt(clips, Math.min(t, total(clips)), newId);
    const i = indexAt(out, Math.min(t, total(out)));
    out.splice(i, 0, ...items.map((c) => ({ ...c, id: newId() })));
    return out;
  }
  // t부터 items 길이만큼을 덮어쓴다(타임라인 끝을 넘으면 그만큼 길어진다)
  function overwriteAt(clips, t, items, newId) {
    const L = items.reduce((s, c) => s + len(c), 0);
    return insertAt(removeRange(clips, t, t + L, newId), t, items, newId);
  }
  // 커서 자리의 클립 앞부분을 커서까지 잘라 낸다(N): 커서 프레임이 새 처음
  function trimInTo(clips, t) {
    const h = at(clips, t);
    if (!h || h.local === 0) return null;
    const out = copy(clips);
    out[h.i].in += h.local;
    return { clips: out, t: h.start };
  }
  // 커서 자리의 클립 뒷부분을 커서부터 잘라 낸다(M): 커서 앞 프레임이 새 끝
  function trimOutTo(clips, t) {
    const h = at(clips, t);
    if (!h || h.local === 0) return null;
    const out = copy(clips);
    out[h.i].out = out[h.i].in + h.local - 1;
    return { clips: out, t: h.start + h.local };
  }
  // 편집점 t를 d프레임 옮긴다(, . 트림): t 앞 클립의 끝을, t가 0이면 첫 클립의 처음을. 리플(뒤가 따라 움직임)
  //   +는 편집점을 오른쪽으로: 끝이면 늘어나고, 처음이면 앞이 잘린다
  function trimEdit(clips, t, d, { minIn = () => 0, maxOut = (c) => c.out } = {}) {
    const p = editPoints(clips);
    if (!p.includes(t) || !d) return null;
    const out = copy(clips);
    if (t === 0) {
      const c = out[0];
      const v = Math.max(minIn(c), Math.min(c.out, c.in + d));
      if (v === c.in) return null;
      c.in = v;
      return { clips: out, t: 0 };
    }
    const i = p.indexOf(t) - 1, c = out[i];
    const v = Math.max(c.in, Math.min(maxOut(c), c.out + d));
    if (v === c.out) return null;
    c.out = v;
    return { clips: out, t: startOf(out, i) + len(c) };
  }
  // 편집점 t의 앞뒤가 이어지는 같은 미디어면 하나로 합친다(Ctrl+Delete: 자른 자리 없애기)
  function joinAt(clips, t, sameMedia = (a, b) => a.name === b.name && JSON.stringify(a.restored || null) === JSON.stringify(b.restored || null)
    && JSON.stringify(a.chOff || []) === JSON.stringify(b.chOff || []) && JSON.stringify(a.chMap || {}) === JSON.stringify(b.chMap || {})) { // 뺀 채널(D-143)이 다르면 합치지 않는다
    const p = editPoints(clips), k = p.indexOf(t);
    if (k <= 0 || k >= clips.length) return null;
    const a = clips[k - 1], b = clips[k];
    if (!sameMedia(a, b) || b.in !== a.out + 1) return null;
    const out = copy(clips);
    out[k - 1].out = b.out;
    out.splice(k, 1);
    return out;
  }
  // 클립 i의 타임라인 구간 [시작, 끝 프레임](끝 포함 — I/O와 같은 규칙)
  const clipSpan = (clips, i) => { const s = startOf(clips, i); return [s, s + len(clips[i]) - 1]; };
  // 앞뒤 흔들림 제안(D-142)을 클립 하나에 맞춘다. prop = 샷의 제안 { head: { frames }, tail: { frames } }(샷 처음·끝에서 뺄 프레임 수),
  // frames = 샷 프레임 수. 클립이 샷 처음(끝)의 흔들린 부분을 담고 있을 때만 그쪽을 자른다 — 이미 더 잘랐거나 나눈 뒤쪽 조각이면 그대로.
  // 반환 { in, out, cutIn, cutOut, remain } 또는 null(자를 것 없음, 또는 클립 전체가 흔들린 부분 안)
  function edgeTrimFor(c, prop, frames) {
    if (!prop || !(frames > 0)) return null;
    let a = c.in, b = c.out;
    if (prop.head?.frames > 0 && c.in < prop.head.frames) a = prop.head.frames;
    if (prop.tail?.frames > 0 && c.out > frames - 1 - prop.tail.frames) b = frames - 1 - prop.tail.frames;
    if ((a === c.in && b === c.out) || a > b) return null;
    return { in: a, out: b, cutIn: a - c.in, cutOut: c.out - b, remain: b - a + 1 };
  }
  // 고른 클립들의 in/out을 한꺼번에 바꾼다(리플 — 뒤 클립은 저절로 당겨짐). trims = { 클립 id: { in, out } }.
  // 클립을 늘리지 않는다(원래 구간 안으로만). 반환: 새 배열, 바뀐 것이 없으면 null
  function applyEdgeTrims(clips, trims) {
    let n = 0;
    const out = clips.map((c) => {
      const t = trims[c.id];
      if (!t) return { ...c };
      const a = Math.max(c.in, Math.round(t.in)), b = Math.min(c.out, Math.round(t.out));
      if (!(a <= b) || (a === c.in && b === c.out)) return { ...c };
      n++;
      return { ...c, in: a, out: b };
    });
    return n ? out : null;
  }
  // 끌어서 고르기(D-143): 타임라인 구간 [t0, t1)에 걸친 클립 번호들
  function clipsInSpan(clips, t0, t1) {
    const a = Math.min(t0, t1), b = Math.max(t0, t1), out = [];
    let s = 0;
    clips.forEach((c, i) => { const e = s + len(c); if (e > a && s < b) out.push(i); s = e; });
    return out;
  }
  // 타임라인 In~Out(끝 포함, 없는 쪽은 null = 처음/끝) → 내보낼 구간 [a, b](끝 포함). 타임라인 밖은 잘라 낸다. 남는 것이 없으면 null (D-154)
  function ioSpan(clips, tIn, tOut) {
    const n = total(clips), a = Math.max(0, tIn ?? 0), b = Math.min(n - 1, tOut ?? n - 1);
    return n && a <= b ? [a, b] : null;
  }
  // 구간 [a, b](끝 포함)에 든 클립만, 구간에 맞춰 in/out을 줄여서(D-154 구간 내보내기). 받은 배열은 그대로
  function sliceRange(clips, a, b) {
    const out = [];
    let s = 0;
    for (const c of clips) {
      const L = len(c), x = Math.max(a, s), y = Math.min(b, s + L - 1);
      if (x <= y) out.push({ ...c, in: c.in + x - s, out: c.in + y - s });
      s += L;
    }
    return out;
  }
  // 고른 것 지우기(D-143): ids = 통째로 지울 클립(뒤를 당김), chans = { 클립 id: [채널 번호…] } 그 클립에서만 뺄 음성 채널.
  // 채널을 빼면 clip.chOff에 더한다(원본은 그대로 — 재생·출력에서만 뺌). 반환: 새 배열, 바뀐 것이 없으면 null
  function deleteSelection(clips, ids, chans = {}) {
    let n = 0;
    const out = [];
    for (const c of clips) {
      if (ids.has(c.id)) { n++; continue; }
      const add = chans[c.id];
      if (!add?.length) { out.push({ ...c }); continue; }
      const off = [...new Set([...(c.chOff || []), ...add])].sort((x, y) => x - y);
      if (off.length === (c.chOff || []).length) { out.push({ ...c }); continue; }
      n++;
      out.push({ ...c, chOff: off });
    }
    return n ? out : null;
  }
  // 음성 채널 옮기기(D-179): clip.chMap = { 자리: 원본 채널 } — 그 자리(A1 = 0…)에서 그 채널의 소리를 쓴다. 표에 없는 자리는 제 채널 그대로.
  const srcOf = (c, slot) => c.chMap?.[slot] ?? slot;
  // from = { 클립 id: 옮길 자리 }, to = 놓은 자리. 옮긴 소리가 놓은 자리의 소리를 대신하고, 떠난 자리는 뺀 채널(chOff)이 된다 —
  // 섞거나 복사하지 않는다. 그 클립에 없는 자리, 이미 뺀 자리에서는 옮기지 않는다. 반환: 새 배열, 바뀐 것이 없으면 null
  function moveChannel(clips, from, to, countOf) {
    let n = 0;
    const out = clips.map((c) => {
      const f = from[c.id];
      if (f === undefined || f === to || f >= countOf(c) || to >= countOf(c) || c.chOff?.includes(f)) return { ...c };
      n++;
      const src = srcOf(c, f), map = { ...c.chMap };
      delete map[f];
      if (src === to) delete map[to]; else map[to] = src;
      const r = { ...c, chOff: [...new Set([...(c.chOff || []).filter((x) => x !== to), f])].sort((x, y) => x - y), chMap: map };
      if (!Object.keys(map).length) delete r.chMap;
      return r;
    });
    return n ? out : null;
  }
  // 편집 모니터(왼쪽 = A1, 오른쪽 = A2)가 들려줄 원본 채널 둘. 옮긴 채널이 없으면 null(늘 하던 대로)
  const monitorPair = (c) => (c?.chMap && Object.keys(c.chMap).some((k) => k < 2) ? [srcOf(c, 0), srcOf(c, 1)] : null);
  // 구간 [a, b](끝 포함) 안에 통째로 들어온 클립 번호의 범위 { from, to(빼고), part(경계에 걸친 클립 수) } (D-163). 구간이 없으면 전체
  function wholeClips(clips, range) {
    if (!range) return { from: 0, to: clips.length, part: 0 };
    let s = 0, from = -1, to = -1, part = 0;
    clips.forEach((c, i) => {
      const e = s + len(c) - 1;
      if (s >= range[0] && e <= range[1]) { if (from < 0) from = i; to = i + 1; } else if (e >= range[0] && s <= range[1]) part++;
      s = e + 1;
    });
    return from < 0 ? { from: 0, to: 0, part } : { from, to, part };
  }
  // SYNC/SK 모음(D-157): 스케치는 앞, 싱크는 뒤로. 각 묶음 안의 순서는 그대로. kinds = { 샷 이름: 'sync' | 'sketch' }.
  // range(D-163) = 타임라인 In~Out [a, b]: 그 안에 통째로 들어온 클립끼리만 자리를 바꾼다 — 밖의 클립과 경계에 걸친 클립은 그대로라 구간 길이도 그대로다.
  // 반환 { clips(새 배열, kind를 판정대로), at(싱크가 시작하는 프레임), sketch, sync(클립 수), part(걸쳐서 그대로 둔 클립 수), moved(순서가 바뀌었는가) }
  function gatherKinds(clips, kinds, range = null) {
    const { from, to, part } = wholeClips(clips, range);
    const all = clips.map((c, i) => (i >= from && i < to ? { ...c, kind: kinds[c.name] } : { ...c })), mid = all.slice(from, to);
    const sketch = mid.filter((c) => c.kind !== 'sync'), sync = mid.filter((c) => c.kind === 'sync');
    const out = [...all.slice(0, from), ...sketch, ...sync, ...all.slice(to)];
    return { clips: out, at: startOf(clips, from) + total(sketch), sketch: sketch.length, sync: sync.length, part, moved: out.some((c, i) => c !== all[i]) };
  }
  // 음성 줄로 보일 채널 번호(0부터, D-162): CH1~CH4는 늘, CH5부터는 소리가 있는 클립이 하나라도 있을 때만.
  // countOf(clip) = 그 클립의 채널 수, soundOf(clip) = 소리가 있는 채널 번호들. 아직 모르면(null) 숨기지 않는다
  function audioRows(clips, countOf, soundOf) {
    const rows = new Set([0, 1, 2, 3]);
    for (const c of clips) {
      const n = countOf(c);
      if (n <= 4) continue;
      const sound = soundOf(c);
      for (let ch = 4; ch < n; ch++) if (!sound || sound.includes(ch)) rows.add(ch);
    }
    return [...rows].sort((a, b) => a - b);
  }
  // 음성 줄 높이(D-163): 파형을 켠 줄은 크게(적어도 44px), 나머지는 18px까지 줄여 자리를 낸다. wide = 줄마다 파형을 켰는가, H = 음성 줄 전체 높이
  function rowHeights(wide, H) {
    const n = wide.length, w = wide.filter(Boolean).length, even = Math.max(18, Math.floor(H / n));
    if (!w || w === n) return wide.map(() => even);
    const big = Math.max(even, Math.min(44, Math.floor((H - 18 * (n - w)) / w))), small = Math.max(18, Math.min(even, Math.floor((H - big * w) / (n - w))));
    return wide.map((x) => (x ? big : small));
  }
  // 파형(프레임마다 1바이트)에서 샷 프레임 [a, b)의 가장 큰 값. 한 칸이 한 프레임보다 좁아도 그 프레임을 읽고, last(클립 마지막 프레임) 뒤는 보지 않는다
  function peakIn(peaks, a, b, last) {
    const i0 = Math.max(0, Math.floor(a)), i1 = Math.min(peaks.length, last + 1, Math.max(i0 + 1, Math.ceil(b)));
    let v = 0;
    for (let i = i0; i < i1; i++) if (peaks[i] > v) v = peaks[i];
    return v;
  }
  // 오늘 일정 내보내기(D-171): 촬영 시각(P2 클립 XML의 Shoot/StartDate — 카메라가 UTC로 적는다)을 이 PC의 날짜로 바꾼 'YYYY-MM-DD'. 읽지 못하면 null
  function localDay(when) {
    const d = when instanceof Date ? when : new Date(when || NaN);
    if (isNaN(d)) return null;
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  // 클립 목록에서 그날(이 PC 날짜) 찍은 것만, 받은 순서 그대로. latest = 목록에서 가장 늦은 촬영 날짜(그날 것이 없을 때 알리려고)
  function clipsOfDay(clips, day) {
    const pick = [];
    let latest = null;
    for (const c of clips) {
      const d = localDay(c.shootStart);
      if (!d) continue;
      if (!latest || d > latest) latest = d;
      if (d === day) pick.push(c);
    }
    return { clips: pick, latest };
  }
  return { timelineIndex, len, total, startOf, at, editPoints, prevEdit, nextEdit, nearestEdit, splitAt, indexAt, removeRange, insertAt, overwriteAt, trimInTo, trimOutTo, trimEdit, joinAt, clipSpan, edgeTrimFor, applyEdgeTrims, clipsInSpan, deleteSelection, srcOf, moveChannel, monitorPair, ioSpan, sliceRange, wholeClips, gatherKinds, audioRows, rowHeights, peakIn, localDay, clipsOfDay };
})();
