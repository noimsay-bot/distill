// 보정 정지 프레임(/api/restore/frame) 전후 비교 벤치: 실제 서버를 띄워 HTTP로 측정한다(같은 입력·설정·순서).
// 사용: node bench-preview.mjs --root <앱 루트> --label before|after --media <파일> [--port 4351] [--out 결과.json]
// 측정: 요청 전체 시간(중앙값·각 회), 서버 timings_ms, 같은 시각 상태 요청(/api/restore/state?light=1) 응답 지연, 서버 이벤트 루프 지연·RSS(preload),
//       마지막 요청의 원본/처리 PNG SHA-256(전후 픽셀 동일성 비교용). 예열 1회 뒤 5회.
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
const MEDIA = path.resolve(arg('media', path.join(HERE, '..', 'filmcraft-performance-2026-10-25', 'media', 'common-1080p.mp4')));
const PORT = Number(arg('port', 4351));
const OUT = arg('out', path.join(HERE, `bench-preview-${LABEL}-${path.basename(MEDIA).replace(/\W+/g, '_')}.json`));
const REPS = Number(arg('reps', 5));
const MAXW = Number(arg('maxw', 960));
const BASE = `http://127.0.0.1:${PORT}`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), `nrs-bench-${LABEL}-`));

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function post(p, body) {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(`${p}: ${j.error} [${j.code}]`), { code: j.code });
  return j;
}
const get = async (p) => (await fetch(BASE + p)).json();
const sha = async (p) => crypto.createHash('sha256').update(Buffer.from(await (await fetch(BASE + p)).arrayBuffer())).digest('hex');

const server = spawn(process.execPath, ['--import', pathToFileURL(path.join(HERE, 'eld-preload.mjs')).href, path.join(ROOT, 'app', 'server.mjs'), '--no-open', '--port', String(PORT)], {
  env: { ...process.env, LOCALAPPDATA: data }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
});
// 서버 이벤트 루프 지연·메모리(preload가 IPC로 답한다)
const eldRead = () => new Promise((resolve) => { server.once('message', resolve); server.send('read'); });
const eldReset = () => server.send('reset');
let serverErr = '';
server.stderr.on('data', (d) => (serverErr = (serverErr + d).slice(-4000)));
server.stdout.on('data', () => {});
const results = { label: LABEL, root: ROOT, media: MEDIA, media_sha256: crypto.createHash('sha256').update(fs.readFileSync(MEDIA)).digest('hex'), node: process.version, cpus: os.cpus().length, cpu: os.cpus()[0]?.model, max_width: MAXW, reps: REPS, started_at: new Date().toISOString(), scenarios: [] };
try {
  for (let i = 0; ; i++) { try { await get('/api/restore/state?light=1'); break; } catch { if (i > 100) throw new Error('서버가 뜨지 않음: ' + serverErr); await sleep(100); } }
  const added = await post('/api/restore/add', { paths: [MEDIA] });
  if (added.failed?.length) throw new Error('불러오기 실패: ' + JSON.stringify(added.failed));
  for (;;) { const s = await get('/api/restore/state?light=1'); if (!s.hashing || s.hashing.done) break; await sleep(100); }
  const total = added.project.clips[0].out_frame_exclusive;
  results.total_frames = total;
  const C = Math.min(5, total - 1); // 중심 프레임

  async function frame(n) {
    const t0 = performance.now();
    const v = await post('/api/restore/frame', { frame: n, max_width: MAXW });
    return { wall: performance.now() - t0, fr: v.frame };
  }
  // 상태 요청을 20ms마다 보내 응답 지연을 잰다(브라우저의 진행률·상태 조회와 같은 요청)
  function pinger() {
    const lat = [];
    let on = true;
    // 서버가 오래 막혀 연결이 끊기면(ECONNRESET) 실패로 세고 계속한다(예전 서버 4K 노이즈 미리보기에서 실제로 일어남)
    const loop = (async () => { while (on) { const t = performance.now(); try { await get('/api/restore/state?light=1'); lat.push(performance.now() - t); } catch { lat.errors = (lat.errors || 0) + 1; } await sleep(20); } })();
    return async () => { on = false; await loop; return lat; };
  }
  async function scenario(name, setup, step, { warm = true } = {}) {
    if (setup) await setup();
    if (warm) await step(-1);
    await sleep(100);
    eldReset();
    const stop = pinger();
    const runs = [];
    for (let i = 0; i < REPS; i++) {
      const r = await step(i);
      runs.push({ wall_ms: Math.round(r.wall * 10) / 10, timings_ms: r.fr.timings_ms, cache: r.fr.cache || null, applied: r.fr.applied, skipped: r.fr.skipped?.map((x) => x.effect) || [], frame: r.fr.frame });
    }
    const lat = await stop();
    const eld = await eldRead();
    const last = runs.at(-1);
    const s = {
      name, runs, wall_median_ms: median(runs.map((r) => r.wall_ms)), wall_ms: runs.map((r) => r.wall_ms),
      status_latency_ms: { n: lat.length, errors: lat.errors || 0, p50: Math.round(pct(lat, 50) * 10) / 10, p95: Math.round(pct(lat, 95) * 10) / 10, max: Math.round(Math.max(...lat) * 10) / 10 },
      server: eld,
      images: { orig: await sha(`/api/restore/image/orig?t=${Date.now()}`), processed: await sha(`/api/restore/image/processed?t=${Date.now()}`) },
      applied: last.applied, skipped: last.skipped,
    };
    results.scenarios.push(s);
    console.log(`${LABEL} ${name}: median ${s.wall_median_ms}ms [${s.wall_ms.join(', ')}] status p95 ${s.status_latency_ms.p95}ms max ${s.status_latency_ms.max}ms eld max ${eld.eld_ms.max}ms rss ${eld.peak_rss_mb}MB applied=${s.applied} skipped=${s.skipped}`);
  }
  const wb = (p) => post('/api/restore/filter', { id: 'white_balance', ...p });
  // 1. 효과 끔 — 같은 프레임 반복
  await scenario('off_same_frame', null, () => frame(C));
  // 2. WB 켬 — 같은 프레임 반복
  await scenario('wb_same_frame', () => wb({ enabled: true, params: { temperature: 25, assume_color: 'bt709' } }), () => frame(C));
  // 3. WB — 이웃 프레임으로 한 장씩(새 프레임)
  await scenario('wb_adjacent', null, (i) => frame(i < 0 ? C : Math.min(total - 1, C + 1 + i)));
  // 4. WB 값만 바꾸고 같은 프레임(원본 디코드 재사용 가능, 결과는 새로)
  await scenario('wb_param_change', null, async (i) => { await wb({ params: { temperature: 26 + i + 1 } }); return frame(C); });
  // 5. 인물 노출(마스크·피부 모델 기준 프레임) — 마스크를 매번 조금 옮기고 같은 프레임
  const mask = (cx) => post('/api/restore/mask', { id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx, cy: 0.45, rx: 0.18, ry: 0.28, angle: 0 }] });
  await scenario('expo_mask_change', async () => {
    await wb({ params: { temperature: 25 } });
    await mask(0.5);
    await post('/api/restore/filter', { id: 'masked_exposure', enabled: true, params: { ev: 1, feather: 20, skin_mask: 50, assume_transfer: 'bt709' } });
  }, async (i) => { await mask(0.5 + (i + 1) * 0.01); return frame(C); });
  // 6. 같은 설정 그대로 같은 프레임 반복(기준 프레임·마스크 재사용 가능)
  await scenario('expo_same_frame', null, () => frame(C));
  // 7. 노이즈(시간축 반경 1) + 위 효과 — 이웃 프레임 이동
  await scenario('dn_adjacent', () => post('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 40, chroma: 40, temporal_radius: 1 } }), (i) => frame(i < 0 ? C : Math.min(total - 1, C + 1 + i)));
  results.finished_at = new Date().toISOString();
  results.server_stderr_tail = serverErr.slice(-500);
} catch (e) {
  results.error = String(e.stack || e);
  console.error(e);
} finally {
  server.kill();
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log('결과:', OUT);
  try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
}
