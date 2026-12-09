// 편집 타임라인의 "앞뒤 흔들림 찾기"(D-142): 클립(샷)마다 처음·끝을 재고 자를 길이를 제안한다. 적용은 화면에서 사용자가 수락할 때만.
// 측정은 작업자 스레드(engine/edge_shake_worker.mjs)에서 하고, 샷 작업 폴더에 남긴다(원본·카드에는 쓰지 않는다).
// 제안(proposeEdgeTrims)은 남긴 측정으로 그때그때 계산한다 — 민감도·최대 길이를 바꿔도 다시 읽지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { EDGE_SHAKE_VERSION, edgeOptions, proposeEdgeTrims } from '../../engine/edge_shake.mjs';

const THREADS = 2;
const stampOf = (f) => { try { const s = fs.statSync(f); return `${path.resolve(f)}|${s.size}|${Math.round(s.mtimeMs)}`; } catch { return `${f}|missing`; } };

// getShot(name) → 빈의 샷, shotDir(shot) → 샷 작업 폴더, quiet() → 화면이 기다리는 동안 쉬기
export function createEdgeShakeService({ getShot, shotDir, quiet = async () => {} }) {
  const memo = new Map(); // shot.key → { stamp, analysis }
  let job = null; // { total, done, failed, running, finished, cancelled, names, errors: { name: message }, abort }

  function inputsOf(shot) {
    const parts = shot.video.map((v) => ({ file: v.file, frames: v.frames }));
    let proxies = null;
    if (shot.source === 'p2') proxies = (shot.partProxies || []).map((p) => (p && fs.existsSync(p) ? p : null));
    else if (shot.video.length === 1 && shot.proxy && path.resolve(shot.proxy) !== path.resolve(shot.video[0].file) && fs.existsSync(shot.proxy)) proxies = [shot.proxy];
    const stamp = [EDGE_SHAKE_VERSION, ...parts.map((p) => stampOf(p.file)), ...(proxies || []).map((p) => (p ? stampOf(p) : '-'))].join('#');
    return { parts, proxies, stamp };
  }
  const cacheFile = (shot) => path.join(shotDir(shot), 'edge_shake.json');
  function cached(shot) {
    const { stamp } = inputsOf(shot);
    const m = memo.get(shot.key);
    if (m?.stamp === stamp) return m.analysis;
    try {
      const j = JSON.parse(fs.readFileSync(cacheFile(shot), 'utf8'));
      if (j.stamp === stamp && j.analysis?.version === EDGE_SHAKE_VERSION) { memo.set(shot.key, j); return j.analysis; }
    } catch {}
    return null;
  }

  function measureInWorker(input, windowSec, signal) {
    return new Promise((resolve, reject) => {
      const wk = new Worker(new URL('../../engine/edge_shake_worker.mjs', import.meta.url), { execArgv: [] });
      let done = false;
      const finish = (fn, v) => { if (done) return; done = true; signal.removeEventListener('abort', onAbort); setTimeout(() => wk.terminate(), 2000).unref?.(); fn(v); };
      const onAbort = () => wk.postMessage({ abort: true });
      signal.addEventListener('abort', onAbort, { once: true });
      wk.on('message', (r) => (r.ok ? finish(resolve, r.analysis) : finish(reject, Object.assign(new Error(r.error.message), { code: r.error.code }))));
      wk.on('error', (e) => finish(reject, e));
      wk.on('exit', (code) => finish(reject, new Error(`흔들림 측정 작업자가 끝났습니다(코드 ${code}).`)));
      wk.postMessage({ parts: input.parts, proxies: input.proxies, windowSec });
    });
  }

  function start(names, options = {}) {
    const opts = edgeOptions(options);
    if (job && !job.finished) return view(names, options);
    const shots = [...new Set(names)].map((n) => getShot(n)).filter(Boolean);
    const queue = shots.filter((s) => !cached(s));
    const ac = new AbortController();
    const j = { names: new Set(queue.map((s) => s.id)), total: queue.length, done: 0, failed: 0, running: 0, finished: !queue.length, cancelled: false, errors: {}, abort: ac, windowSec: opts.windowSec };
    job = j;
    const worker = async () => {
      while (queue.length && !ac.signal.aborted) {
        const shot = queue.shift();
        await quiet();
        if (ac.signal.aborted) break;
        j.running++;
        try {
          const input = inputsOf(shot);
          const analysis = await measureInWorker(input, opts.windowSec, ac.signal);
          const rec = { stamp: input.stamp, analysis };
          memo.set(shot.key, rec);
          fs.mkdirSync(shotDir(shot), { recursive: true });
          fs.writeFileSync(cacheFile(shot), JSON.stringify(rec));
        } catch (e) {
          if (!ac.signal.aborted) { j.failed++; j.errors[shot.id] = e.message; }
        } finally {
          j.running--;
          j.done++;
        }
      }
    };
    if (queue.length) Promise.all(Array.from({ length: Math.min(THREADS, queue.length) }, worker)).then(() => { j.finished = true; j.cancelled = ac.signal.aborted; });
    return view(names, options);
  }

  function cancel() {
    if (job && !job.finished) job.abort.abort();
    return { ok: true };
  }

  // 지금 남아 있는 측정으로 제안을 만든다. results[샷 이름] = 제안 | { pending } | { error }
  function view(names = [], options = {}) {
    const opts = edgeOptions(options);
    const results = {};
    for (const name of new Set(names)) {
      const shot = getShot(name);
      if (!shot) continue;
      const a = cached(shot);
      if (a) {
        try { results[name] = { ...proposeEdgeTrims(a, shot.frames, opts), source: a.source }; } catch (e) { results[name] = { error: e.message }; }
      } else if (job?.errors[name]) results[name] = { error: job.errors[name] };
      else if (job && !job.finished && job.names.has(name)) results[name] = { pending: true };
      else results[name] = { missing: true };
    }
    const jv = job && { total: job.total, done: job.done, failed: job.failed, running: job.running, finished: job.finished, cancelled: job.cancelled };
    return { job: jv, results, options: { sensitivity: opts.sensitivity, maxCutSec: opts.maxCutSec, minRemainSec: opts.minRemainSec } };
  }

  async function route(p, body) {
    if (p === '/api/sequence/edge-shake/start') return start(Array.isArray(body.names) ? body.names.map(String) : [], body.options || {});
    if (p === '/api/sequence/edge-shake/state') return view(Array.isArray(body.names) ? body.names.map(String) : [], body.options || {});
    if (p === '/api/sequence/edge-shake/cancel') return cancel();
    return undefined;
  }
  return { route, start, view, cancel, cached };
}
