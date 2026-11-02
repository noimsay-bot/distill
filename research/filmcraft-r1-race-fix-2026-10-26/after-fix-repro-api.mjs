// AFTER FIX (D-093): same flow as the 2026-10-25 reproducer; healthy expectation is a failed job (MEDIA_MISMATCH), no reuse.
// Real HTTP service, owned temporary workspace, only scheduling the disk mutation.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { sha256File } from '../../engine/hash.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(root, 'api-race-work-'));
process.env.LOCALAPPDATA = path.join(work, 'appdata');
const { createRestoreService } = await import('../../app/lib/restore_api.mjs');
const handle = createRestoreService({ workDir: path.join(work, 'service'), getShot: () => null });
const server = http.createServer(async (req, res) => {
  if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
async function call(route, body) {
  const r = await fetch(base + route, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(r.status, 200);
  return r.json();
}
async function finished() {
  for (let i = 0; i < 1200; i++) {
    const s = await call('/api/restore/state');
    if (s.job?.finished) return s.job;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('job timeout');
}
const fixture = path.resolve(root, '../filmcraft-performance-2026-10-25/media/common-1080p.mp4');
const fixtureSha = await sha256File(fixture);
const src = path.join(work, 'source.mp4'), out = path.join(work, 'output.mp4'), reportFile = path.join(work, 'output.restoration_report.json');
fs.copyFileSync(fixture, src);
const originalRead = fs.createReadStream;
try {
  await call('/api/restore/new', { path: src });
  let t0 = performance.now();
  await call('/api/restore/render', { output: out });
  assert.equal((await finished()).ok, true);
  const renderMs = Math.round(performance.now() - t0);
  const outSha = await sha256File(out), reportText = fs.readFileSync(reportFile, 'utf8');
  t0 = performance.now();
  await call('/api/restore/render', { output: out });
  const normal = await finished();
  const reuseMs = Math.round(performance.now() - t0);
  assert.equal(normal.stage, 'reused');
  let fired = false;
  fs.createReadStream = function (file, ...args) {
    if (!fired && path.resolve(String(file)) === out) {
      fired = true;
      const b = fs.readFileSync(src); b[b.length >> 1] ^= 255; fs.writeFileSync(src, b);
    }
    return originalRead.call(this, file, ...args);
  };
  await call('/api/restore/render', { output: out });
  const job = await finished();
  fs.createReadStream = originalRead;
  const sourceChanged = await sha256File(src) !== fixtureSha;
  const result = { hook_fired: fired, same_size: fs.statSync(src).size === fs.statSync(fixture).size,
    source_hash_changed: sourceChanged, job: { ok: job.ok, stage: job.stage, error: job.error ?? null },
    fixture_unchanged: await sha256File(fixture) === fixtureSha,
    output_unchanged: await sha256File(out) === outSha, report_unchanged: fs.readFileSync(reportFile, 'utf8') === reportText,
    api_render_ms: renderMs, api_normal_reuse_ms: reuseMs, output_bytes: fs.statSync(out).size };
  fs.writeFileSync(path.join(root, 'after-fix-repro-api.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  assert.ok(fired && sourceChanged);
  assert.equal(job.ok, false); assert.equal(job.error.code, 'MEDIA_MISMATCH'); assert.notEqual(job.stage, 'reused');
  assert.ok(result.output_unchanged && result.report_unchanged && result.fixture_unchanged);
} finally {
  fs.createReadStream = originalRead;
  await handle.close();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  assert.equal(path.dirname(work), root);
  fs.rmSync(work, { recursive: true, force: true });
}
