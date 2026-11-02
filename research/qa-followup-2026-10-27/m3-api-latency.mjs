// M3 API 렌더(tests/restore_api.test.mjs:224 'M3-gui WB 영역 마스크·회색 지점·노이즈 → 렌더')의 대기시간 진단.
// 같은 합성 시험 자료·같은 API 순서로 렌더를 시작하고, 시험의 waitJob(100ms × 300번)과 달리 끝까지 기다리며 100ms마다
// 작업 상태(phase·stage·progress)를 기록한다. 부하: none | cpu(N개 작업자 스레드가 정수 연산만 — 미디어 생성 없음).
// 판정: 상태가 계속 바뀌며 끝나면 '느려짐(부하)', 상태 변화 없이 오래 멈추면 '정지'. 사용: node m3-api-latency.mjs [none|cpu] [작업자 수]
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createRestoreService } from '../../app/lib/restore_api.mjs';
import { cleanupContext, makeContext } from '../../engine/checks.mjs';
import { sha256File } from '../../engine/hash.mjs';

const mode = process.argv[2] || 'none';
const nWorkers = Number(process.argv[3]) || os.cpus().length;
const busy = mode === 'cpu' ? Array.from({ length: nWorkers }, () => new Worker('let x=0; for(;;){ x = (x * 1103515245 + 12345) | 0; }', { eval: true })) : [];

const ctx = await makeContext();
const handle = createRestoreService({ workDir: path.join(ctx.dir, 'work'), getShot: () => null });
const server = http.createServer(async (req, res) => { if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end(); });
server.keepAliveTimeout = 120000;
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (p, body) => {
  const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

const src = ctx.files.video422, before = await sha256File(src);
const t0 = performance.now();
await call('/api/restore/new', { path: src });
const k = { frame: 0, cx: 0.3, cy: 0.5, rx: 0.1, ry: 0.2, angle: 0 };
await call('/api/restore/mask', { id: 'wb1', type: 'ellipse', keyframes: [k] });
const st = (await call('/api/restore/state')).body;
await call('/api/restore/neutral', { frame: 5, x: 0.5, y: 0.5 });
const regions = st.project.clips[0].filters.find((f) => f.id === 'white_balance').params.regions;
regions[0].temperature = -30;
await call('/api/restore/filter', { id: 'white_balance', enabled: true, params: { regions, temperature: 15 } });
await call('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 50, chroma: 40, spatial: 20, temporal_radius: 1 } });
await call('/api/restore/frame', { frame: 10 });
const setupMs = performance.now() - t0;

const out = path.join(ctx.dir, 'm3gui.mkv');
await call('/api/restore/render', { output: out });
const r0 = performance.now(), trace = [];
let job, last = '', lastChange = r0, maxStill = 0, polls = 0, pollMax = 0;
for (;;) {
  const q0 = performance.now();
  job = (await call('/api/restore/state')).body.job;
  const q = performance.now() - q0;
  polls++; pollMax = Math.max(pollMax, q);
  const sig = `${job?.phase}|${job?.stage}|${(job?.progress ?? 0).toFixed(4)}`;
  const now = performance.now();
  if (sig !== last) { maxStill = Math.max(maxStill, now - lastChange); lastChange = now; last = sig; trace.push({ t_ms: Math.round(now - r0), phase: job?.phase ?? null, stage: job?.stage ?? null, progress: Number((job?.progress ?? 0).toFixed(4)) }); }
  if (job?.finished) break;
  if (now - r0 > 600000) break; // 10분: 정지로 본다
  await new Promise((r) => setTimeout(r, 100));
}
const renderMs = performance.now() - r0;
const result = {
  mode, workers: busy.length, cpus: os.cpus().length, cpu_model: os.cpus()[0].model, nrs_threads: process.env.NRS_THREADS ?? null,
  setup_ms: Math.round(setupMs), render_wait_ms: Math.round(renderMs), finished: !!job?.finished, ok: job?.ok ?? null, error: job?.error ?? null,
  // 시험의 waitJob 한도: 300번 × (100ms + 상태 요청 시간)
  test_budget_ms_estimate: Math.round(300 * (100 + (renderMs / polls - 100 > 0 ? renderMs / polls - 100 : 0))),
  polls, state_request_max_ms: Math.round(pollMax), longest_unchanged_ms: Math.round(Math.max(maxStill, performance.now() - lastChange)),
  timings_ms: job?.report?.timings_ms ?? null, frames: job?.report?.frame_check ? { decoded: job.report.frame_check.decoded, output: job.report.frame_check.output } : null,
  source_sha_unchanged: (await sha256File(src)) === before, trace,
};
console.log(JSON.stringify(result, null, 1));
fs.writeFileSync(path.join(import.meta.dirname, `m3-latency-${mode}${busy.length ? busy.length : ''}.json`), JSON.stringify(result, null, 1));
busy.forEach((w) => w.terminate());
server.close();
await handle.close();
cleanupContext(ctx);
