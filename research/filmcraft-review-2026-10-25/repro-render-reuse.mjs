import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createProject, addSource, validateProject } from '../../engine/project_store.mjs';
import { renderProject, reusableRender } from '../../engine/render.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(root, 'reuse-owned-source.mp4');
const output = path.join(root, 'reuse-owned-output.mp4');
const report = path.join(root, 'reuse-owned-output.restoration_report.json');
const fixture = path.resolve(root, '../filmcraft-performance-2026-10-25/media/common-1080p.mp4');
fs.copyFileSync(fixture, source);
const project = createProject('review-reuse');
await addSource(project, source);
await renderProject(project, output, { reportPath: report, overwrite: true });
assert.ok((await reusableRender(project, output, report))?.reused);
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const originalSha = hash(source);
fs.appendFileSync(source, Buffer.from('review-owned-source-modified'));
assert.notEqual(hash(source), originalSha);
const validation = await validateProject(project, { deep: true });
assert.equal(validation.ok, false);
const reusedAfterSourceChange = await reusableRender(project, output, report);
assert.ok(reusedAfterSourceChange?.reused, 'Reproduce: the stale cached render is incorrectly accepted');
let freshRenderCode;
try { await renderProject(project, path.join(root, 'fresh-should-fail.mp4'), { overwrite: true }); } catch (error) { freshRenderCode = error.code; }
assert.equal(freshRenderCode, 'MEDIA_MISMATCH');

// The real API caller also retains the source hash from opening the file.
const apiSource = path.join(root, 'api-owned-source.mp4');
const apiOutput = path.join(root, 'api-owned-output.mp4');
fs.copyFileSync(fixture, apiSource);
const base = 'http://127.0.0.1:4397';
async function call(route, body) {
  const response = await fetch(base + route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const value = await response.json();
  assert.equal(response.status, 200, JSON.stringify(value));
  return value;
}
async function finished() {
  for (let attempt = 0; attempt < 300; attempt++) {
    const state = await call('/api/restore/state');
    if (state.job?.finished) return state.job;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Render job did not finish');
}
await call('/api/restore/new', { path: apiSource });
await call('/api/restore/render', { output: apiOutput, overwrite: true });
const first = await finished();
assert.equal(first.ok, true, JSON.stringify(first));
fs.appendFileSync(apiSource, Buffer.from('review-api-source-modified'));
await call('/api/restore/render', { output: apiOutput });
const second = await finished();
assert.equal(second.ok, true, 'Reproduce: API incorrectly reports success after the source changed');
assert.equal(second.stage, 'reused');
const result = { issue: 'Render reuse bypasses current source validation', validation: { ok: validation.ok, issues: validation.issues }, freshRenderCode, reuseAcceptedChangedSource: !!reusedAfterSourceChange?.reused, apiAfterSourceChange: { ok: second.ok, stage: second.stage, reused: second.report?.reused } };
fs.writeFileSync(path.join(root, 'repro-render-reuse.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
