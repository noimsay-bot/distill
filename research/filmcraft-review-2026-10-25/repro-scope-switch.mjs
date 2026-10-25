import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(root, '../filmcraft-performance-2026-10-25/media/common-1080p.mp4');
const sources = ['scope-a', 'scope-b'].map(name => path.join(root, `${name}-${process.pid}.mp4`));
for (const source of sources) fs.copyFileSync(fixture, source);
const base = 'http://127.0.0.1:4397';
async function call(route, body) {
  const response = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const added = await call('/api/restore/add', { paths: sources });
assert.equal(added.status, 200);
const indices = sources.map(source => added.body.workspace.items.findIndex(item => item.path === source));
assert.ok(indices.every(index => index >= 0));
const attempts = [];
for (let attempt = 0; attempt < 5; attempt++) {
  assert.equal((await call('/api/restore/select', { index: indices[0] })).status, 200);
  assert.equal((await call('/api/restore/frame', { frame: 5 + attempt, max_width: 320 })).status, 200);
  const scope = call('/api/restore/scope', { src: 'processed', kind: 'waveform' });
  await new Promise(resolve => setTimeout(resolve, 2));
  const switched = await call('/api/restore/select', { index: indices[1] });
  const result = await scope;
  attempts.push({ attempt, switchedStatus: switched.status, scope: result });
  if (result.body.code === 'INTERNAL') break;
}
const result = { issue: 'Scope request races with source switch', attempts };
fs.writeFileSync(path.join(root, 'repro-scope-switch.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
assert.ok(attempts.some(attempt => attempt.scope.body.code === 'INTERNAL' && attempt.scope.body.error.includes('made_at')), 'Race did not reproduce in this run');
