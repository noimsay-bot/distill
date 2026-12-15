// 편집 화면 작업을 서버 파일에 함께 저장한다(D-165) — seq.js·export_queue.js보다 먼저 읽는다.
// 화면 코드는 지금처럼 localStorage를 쓰고, 여기서 (1) 켤 때 서버 저장본을 localStorage에 풀고 (2) 바뀔 때마다 서버에 보낸다.
(() => {
  'use strict';
  const KEYS = ['nrs.seq', 'nrs.seqio', 'nrs.seqmarks', 'nrs.tracks', 'nrs.exqueue', 'nrs.seqpos'], AT = 'nrs.workat';
  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const put = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch {} };
  const parse = (k, d) => { try { return JSON.parse(get(k)) ?? d; } catch { return d; } };
  const server = window.NRS_WORK0 || null; // { at, work } — work null = 저장 안 하고 끝냈다
  // 서버 것이 더 새것이면(다른 포트로 켰거나, 저장 안 하고 끝냈거나) 그것으로 바꾼다. 서버 저장본이 없으면(옛 버전에서 올라온 첫 실행) 그대로
  if (server && server.at >= (Number(get(AT)) || 0)) {
    for (const k of KEYS) put(k, server.work?.[k] === undefined ? null : JSON.stringify(server.work[k]));
    put(AT, String(server.at));
  }
  const snapshot = () => Object.fromEntries(KEYS.map((k) => [k, parse(k, undefined)]).filter(([, v]) => v !== undefined));
  let timer = null, sending = Promise.resolve(), stopped = false;
  function push() {
    clearTimeout(timer); timer = null;
    const body = JSON.stringify({ at: Number(get(AT)) || Date.now(), work: snapshot() });
    sending = sending.then(() => fetch('/api/work', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).catch(() => {}); // 못 보내도 localStorage에 있다
    return sending;
  }
  window.nrsWork = {
    // 저장소에 쓴 뒤 부른다
    touch(key) {
      if (!KEYS.includes(key) || stopped) return;
      put(AT, String(Date.now()));
      if (!timer) timer = setTimeout(push, 300);
    },
    // 종료 직전: 더 보내지 않고, 보내던 것이 끝나면 지금 작업을 돌려준다
    async finish() { stopped = true; clearTimeout(timer); timer = null; await sending; return { at: Date.now(), work: snapshot() }; },
    resume() { stopped = false; },
    count: () => ({ clips: parse('nrs.seq', []).length, marks: parse('nrs.seqmarks', []).length, queue: parse('nrs.exqueue', []).length }),
  };
  if (!server && parse('nrs.seq', []).length) push();
})();
