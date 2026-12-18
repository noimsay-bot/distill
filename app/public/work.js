// 편집 화면 작업을 서버 파일에 함께 저장한다(D-165) — seq.js·export_queue.js보다 먼저 읽는다.
// 화면 코드는 지금처럼 localStorage를 쓰고, 여기서 (1) 켤 때 서버 저장본을 localStorage에 풀고 (2) 바뀔 때마다 서버에 보낸다.
(() => {
  'use strict';
  const KEYS = ['nrs.seq', 'nrs.seqio', 'nrs.seqmarks', 'nrs.tracks', 'nrs.exqueue', 'nrs.seqpos'], AT = 'nrs.workat';
  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const put = (k, v) => {
    try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); return true; }
    catch { return false; }
  };
  const parse = (k, d) => { try { return JSON.parse(get(k)) ?? d; } catch { return d; } };
  const server = window.NRS_WORK0 || null; // { at, work } — work null = 저장 안 하고 끝냈다
  // 서버 것이 더 새것이면(다른 포트로 켰거나, 저장 안 하고 끝냈거나) 그것으로 바꾼다. 서버 저장본이 없으면(옛 버전에서 올라온 첫 실행) 그대로
  const useServer = server && server.at >= (Number(get(AT)) || 0);
  let at = useServer ? server.at : Number(get(AT)) || 0;
  const current = new Map();
  let localOk = true;
  for (const k of KEYS) {
    const raw = useServer ? JSON.stringify(server.work?.[k]) : get(k);
    if (raw != null) current.set(k, raw);
    if (useServer && !put(k, raw)) localOk = false;
  }
  if (useServer && localOk) put(AT, String(at));
  const value = (k, d) => { try { return JSON.parse(current.get(k)) ?? d; } catch { return d; } };
  const snapshot = () => Object.fromEntries([...current.keys()].map((k) => [k, value(k, undefined)]).filter(([, v]) => v !== undefined));
  function warn(message) {
    if (window.seqMsg) window.seqMsg(message, 10000);
    else window.console?.warn(message);
  }
  let timer = null, sending = Promise.resolve(), stopped = false;
  function push() {
    clearTimeout(timer); timer = null;
    const body = JSON.stringify({ at: at || Date.now(), work: snapshot() });
    sending = sending.then(async () => {
      const res = await fetch('/api/work', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      if (res === false || res?.ok === false || (res?.json && !(await res.json()).ok)) throw new Error('저장 거부');
    }).catch(() => warn('편집 내용을 서버에 저장하지 못했습니다. 종료할 때 작업 저장을 다시 시도하세요.'));
    return sending;
  }
  window.nrsWork = {
    has: (key) => KEYS.includes(key),
    get: value,
    // 브라우저 저장 공간이 부족해도 최신 편집은 메모리에서 직접 서버로 보낸다.
    touch(key, data) {
      if (!KEYS.includes(key) || stopped) return;
      const raw = arguments.length > 1 ? JSON.stringify(data) : get(key);
      if (raw == null) current.delete(key); else current.set(key, raw);
      at = Math.max(at + 1, Date.now());
      if (localOk && (!put(key, raw) || !put(AT, String(at)))) {
        localOk = false;
        warn('브라우저 저장 공간이 부족합니다. 현재 편집을 서버에 저장합니다.');
      }
      if (!timer) timer = setTimeout(push, 300);
    },
    // 종료 직전: 더 보내지 않고, 보내던 것이 끝나면 지금 작업을 돌려준다
    async finish() { stopped = true; clearTimeout(timer); timer = null; await sending; return { at: Math.max(at, Date.now()), work: snapshot() }; },
    resume() { stopped = false; },
    count: () => ({ clips: value('nrs.seq', []).length, marks: value('nrs.seqmarks', []).length, queue: value('nrs.exqueue', []).length }),
  };
  if (!server && parse('nrs.seq', []).length) push();
})();
