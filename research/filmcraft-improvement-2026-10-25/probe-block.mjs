// 진단: 메인 스레드를 막는 요청 찾기 — 요청마다 서버 이벤트 루프 지연 최대값(preload)을 잰다
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));
const MEDIA = path.join(HERE, '..', 'filmcraft-performance-2026-10-25', 'media', 'common-1080p.mp4');
const PORT = 4361, BASE = `http://127.0.0.1:${PORT}`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-probe-'));
const srv = spawn(process.execPath, ['--import', pathToFileURL(path.join(HERE, 'eld-preload.mjs')).href, path.join(ROOT, 'app', 'server.mjs'), '--no-open', '--port', String(PORT)], { env: { ...process.env, LOCALAPPDATA: data }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (p, b) => { const t = performance.now(); const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); const j = await r.json(); return { ms: Math.round(performance.now() - t), j, bytes: JSON.stringify(j).length }; };
const readEld = () => new Promise((r) => { srv.once('message', r); srv.send('read'); });
async function measure(label, fn) {
  srv.send('reset'); await sleep(50);
  const r = await fn();
  console.log(label, 'wall', r.ms, 'ms bytes', r.bytes, 'eld max', (await readEld()).eld_ms.max);
}
try {
  for (let i = 0; ; i++) { try { await fetch(BASE + '/api/restore/state?light=1'); break; } catch { await sleep(100); } }
  await post('/api/restore/add', { paths: [MEDIA] });
  await sleep(1000);
  await measure('frame off', () => post('/api/restore/frame', { frame: 5, max_width: 960 }));
  await measure('filter wb on', () => post('/api/restore/filter', { id: 'white_balance', enabled: true, params: { temperature: 25, assume_color: 'bt709' } }));
  await measure('frame wb', () => post('/api/restore/frame', { frame: 5, max_width: 960 }));
  for (let k = 0; k < 3; k++) {
    await measure('filter wb temp', () => post('/api/restore/filter', { id: 'white_balance', params: { temperature: 30 + k } }));
    await measure('frame wb', () => post('/api/restore/frame', { frame: 5, max_width: 960 }));
  }
} finally { srv.kill(); }
