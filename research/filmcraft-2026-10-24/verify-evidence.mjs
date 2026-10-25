import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, ''));
const hash = name => crypto.createHash('sha256').update(fs.readFileSync(name)).digest('hex');
const checks = [];
for (const name of ['filmcraft.exe', 'filmcraft-cli.exe']) {
  const observed = read(name + '.strings.json');
  const current = hash(observed.path);
  assert.equal(current, observed.sha256, name + ' changed');
  checks.push({ check: 'target SHA-256 unchanged', path: observed.path, sha256: current });
}
for (const file of read('app-source-hashes-before.json')) {
  const current = hash(file.Path);
  assert.equal(current.toUpperCase(), file.Hash, file.Path + ' changed');
  checks.push({ check: 'app source unchanged', path: file.Path, sha256: current });
}
assert.equal(read('cli/commands.json').length, 701);
assert.equal(read('cli/effects.json').length, 303);
assert.equal(read('cli/export-presets.json').length, 39);
const probe = fs.readFileSync(path.join(root, 'cli/behavior-output.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
assert.equal(probe.length, 13);
assert.ok(probe.every(row => row.ok === true));
const states = probe.filter(row => row.id === 'sequence.inspect').map(row => row.result);
const opacity = state => state.video[0].items[0].effects.find(effect => effect.effect === 'opacity').params.opacity.value;
assert.deepEqual(states.slice(0, 4).map(opacity), ['Float(100.0)', 'Float(75.0)', 'Float(100.0)', 'Float(75.0)']);
assert.equal(probe.find(row => row.id === 'timeline.razor').result.cuts, 2);
assert.equal(states[4].video[0].items.length, states[0].video[0].items.length + 1);
assert.equal(states[4].audio[0].items.length, states[0].audio[0].items.length + 1);
assert.deepEqual(states[5].video, states[0].video);
assert.deepEqual(states[5].audio, states[0].audio);
assert.equal(states[4].duration, states[0].duration);
checks.push({ check: 'headless demo behavior', commands: 13, effectChangeUndoRedo: 'passed', linkedVideoAudioCut: 'passed', undoRestoresTrackData: 'passed', boundary: 'In-memory project state; no render, no save, no media-quality claim.' });
for (const name of ['edit-overview', 'clip-properties', 'effect-controls', 'export', 'window-menu', 'workspace-menu']) {
  const file = path.join(root, 'gui', name + '.jpg');
  const jpeg = fs.readFileSync(file);
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  let width, height;
  for (let offset = 2; offset + 9 < jpeg.length;) {
    assert.equal(jpeg[offset], 0xff);
    const marker = jpeg[offset + 1];
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      height = jpeg.readUInt16BE(offset + 5);
      width = jpeg.readUInt16BE(offset + 7);
      break;
    }
    offset += 2 + jpeg.readUInt16BE(offset + 2);
  }
  assert.equal(width, 1602);
  assert.equal(height, 1012);
  checks.push({ check: 'observed screenshot dimensions', name, width: 1602, height: 1012, sha256: hash(file) });
}
const result = { checkedAt: new Date().toISOString(), status: 'passed', checks, counts: { commands: 701, effects: 303, exportPresets: 39 } };
fs.writeFileSync(path.join(root, 'verification.json'), JSON.stringify(result, null, 2));
console.log('PASS: 2 target hashes, 8 app source hashes, 3 catalog counts, 13 demo commands with state assertions, 6 captured screenshots.');
