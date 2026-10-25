// 불러오기 단계별 시간 전후 비교: 실제 서버를 띄워 화면과 같은 순서로 요청한다(같은 입력·같은 순서).
// 사용: node bench-import.mjs --root <앱 루트> --label before|after --media <파일> [--port 4371]
// 잰다: 첫 API 응답(/api/restore/add) · 첫 원본 화면 스트림 첫 바이트(/api/restore/video) · 첫 보정 화면(/api/restore/frame 0)
//       · 원본 해시 완료 · 표시 프록시 완성(스트림 끝) · 뒤쪽 탐색(프록시가 만들어지는 동안 끝 근처 프레임) · 타임라인 개요
//       · 같은 시각 상태 요청 응답 지연 · 서버 이벤트 루프 지연(preload)
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const ROOT = path.resolve(arg('root', path.join(HERE, '..', '..')));
const LABEL = arg('label', 'run');
const MEDIA = path.resolve(arg('media'));
const PORT = Number(arg('port', 4371));
const OUT = arg('out', path.join(HERE, `bench-import-${LABEL}-${path.basename(MEDIA).replace(/\W+/g, '_')}.json`));
const BASE = `http://127.0.0.1:${PORT}`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), `nrs-imp-${LABEL}-`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 10) / 10 : null; };
const server = spawn(process.execPath, ['--import', pathToFileURL(path.join(HERE, 'eld-preload.mjs')).href, path.join(ROOT, 'app', 'server.mjs'), '--no-open', '--port', String(PORT)], { env: { ...process.env, LOCALAPPDATA: data }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
let err = '';
server.stderr.on('data', (d) => (err = (err + d).slice(-3000)));
const eldRead = () => new Promise((resolve) => { server.once('message', resolve); server.send('read'); });
async function post(p, b) { const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw Object.assign(new Error(`${p}: ${j.error}`), { code: j.code }); return j; }
const get = async (p) => (await fetch(BASE + p)).json();
const res = { label: LABEL, root: ROOT, media: MEDIA, size_bytes: fs.statSync(MEDIA).size, cpus: os.cpus().length, started_at: new Date().toISOString(), t_ms: {} };
try {
  for (let i = 0; ; i++) { try { await get('/api/restore/state?light=1'); break; } catch { if (i > 100) throw new Error(err); await sleep(100); } }
  server.send('reset');
  const lat = [];
  let on = true;
  const ping = (async () => { while (on) { const t = performance.now(); try { await get('/api/restore/state?light=1'); lat.push(performance.now() - t); } catch { lat.errors = (lat.errors || 0) + 1; } await sleep(25); } })();
  const t0 = performance.now();
  const T = (k) => (res.t_ms[k] = Math.round(performance.now() - t0));
  const added = await post('/api/restore/add', { paths: [MEDIA] });
  T('api_add');
  const total = added.project.clips[0].out_frame_exclusive, info = added.info;
  res.info = { duration: info.duration, video: info.video.map((v) => ({ codec: v.codec, w: v.width, h: v.height, pix: v.pix_fmt, vfr: v.vfr, field: v.field_order })), audio: info.audio.map((a) => ({ codec: a.codec, ch: a.channels })) };
  res.total_frames = total;
  // 원본 화면(브라우저 재생 스트림): 첫 바이트와 끝(프록시를 만들면 완성 시각)
  const video = (async () => {
    const r = await fetch(`${BASE}/api/restore/video?sha=x`);
    const rd = r.body.getReader();
    let bytes = 0, first = true;
    for (;;) { const { done, value } = await rd.read(); if (done) break; if (first) { T('first_original_byte'); first = false; } bytes += value.length; }
    T('original_stream_end');
    res.original_stream_bytes = bytes;
    res.original_stream_kind = r.headers.get('content-length') ? 'file(range)' : 'proxy(growing)';
  })();
  // 첫 보정 화면(효과 끔 = 원본 프레임 처리 경로)
  await post('/api/restore/frame', { frame: 0, max_width: 960 });
  T('first_frame');
  // 뒤쪽 탐색: 프록시가 만들어지는 동안 끝 근처
  await post('/api/restore/frame', { frame: Math.max(0, total - 5), max_width: 960 });
  T('late_seek_frame');
  const overview = post('/api/restore/overview', {}).then(() => T('overview'));
  for (;;) { const s = await get('/api/restore/state?light=1'); if (!s.hashing || s.hashing.done) break; await sleep(100); }
  T('hash_done');
  await Promise.all([video, overview]);
  on = false;
  await ping;
  res.status_latency_ms = { n: lat.length, errors: lat.errors || 0, p50: pct(lat, 50), p95: pct(lat, 95), max: Math.round(Math.max(...lat)) };
  res.server = await eldRead();
  console.log(LABEL, path.basename(MEDIA), JSON.stringify(res.t_ms), 'status p95', res.status_latency_ms.p95, 'max', res.status_latency_ms.max, 'eld max', res.server.eld_ms.max, 'stream', res.original_stream_kind);
} catch (e) {
  res.error = String(e.stack || e);
  console.error(e);
} finally {
  server.kill();
  fs.writeFileSync(OUT, JSON.stringify(res, null, 2));
  try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
}
