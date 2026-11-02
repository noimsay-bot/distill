import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sha256File } from '../../engine/hash.mjs';
const dir = new URL('./', import.meta.url), base = 'http://localhost:4310';
async function api(path, body) { const r = await fetch(base + '/api/restore/' + path, body == null ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json(); if (!r.ok) throw Error(JSON.stringify(j)); return j; }
const before = await api('state');
assert.equal(before.workspace.items.length, 2); assert.equal(before.workspace.active, 1);
assert.equal(before.project.project_name, '0153K1'); assert.equal(before.validation.ok, true);
fs.writeFileSync(new URL('state-before-apply.json', dir), JSON.stringify(before));
const params = { region_mode: 'fixed', region_frame: 0, reference_frame: 0, adaptation_sec: 1.5 };
await api('filter', { id: 'masked_exposure', params });
await api('session/save', {});
const after = await api('state'), expected = structuredClone(before.project);
Object.assign(expected.clips[0].filters.find(x => x.id === 'masked_exposure').params, params);
expected.history = after.project.history;
assert.deepEqual(after.project, expected);
assert.deepEqual(after.workspace.items, before.workspace.items);
assert.equal(after.workspace.active, before.workspace.active);
const integrity = [];
for (const s of after.project.sources) {
  assert.equal(await sha256File(s.path), s.sha256);
  if (s.audio) assert.equal(await sha256File(s.audio.path), s.audio.sha256);
  integrity.push({ source: s.path, sha256: s.sha256, audio_sha256: s.audio?.sha256, unchanged: true });
}
const result = { server: 4310, applied: params, items: after.workspace.items.length, active: after.workspace.active, existing_settings_preserved: true, integrity, validation: after.validation };
fs.writeFileSync(new URL('apply-verification.json', dir), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
