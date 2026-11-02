import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sha256File } from '../../engine/hash.mjs';
const dir = new URL('./', import.meta.url);
const before = JSON.parse(fs.readFileSync(new URL('state-session-backup.json', dir)));
const after = JSON.parse(fs.readFileSync('C:/Users/Jnote/AppData/Local/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Local/NewsEditor/restore-session.json'));
assert.equal(after.active, before.active); assert.equal(after.items.length, before.items.length);
const expected = structuredClone(before.items);
Object.assign(expected[before.active].project.clips[0].filters.find(x => x.id === 'masked_exposure').params, { region_mode: 'fixed', region_frame: 0, reference_frame: 0, adaptation_sec: 1.5 });
expected[before.active].project.history = after.items[after.active].project.history;
assert.deepEqual(after.items, expected);
const integrity = [];
for (const item of after.items) for (const s of item.project.sources) {
  assert.equal(await sha256File(s.path), s.sha256);
  if (s.audio) assert.equal(await sha256File(s.audio.path), s.audio.sha256);
  integrity.push({ name: item.project.project_name, sha256: s.sha256, audio_sha256: s.audio?.sha256, unchanged: true });
}
const result = { all_items_preserved_except_requested_parameters_and_history: true, active: after.active, integrity };
fs.writeFileSync(new URL('workspace-verification.json', dir), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
