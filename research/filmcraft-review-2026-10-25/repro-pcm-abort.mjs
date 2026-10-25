import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createProject, addSource } from '../../engine/project_store.mjs';
import { renderProject } from '../../engine/render.mjs';
import { run, requireTool } from '../../engine/tools.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(root, 'pcm-abort-source.wav');
const output = path.join(root, 'pcm-abort-output.wav');
const generated = await run(requireTool('ffmpeg'), ['-v','error','-nostdin','-y','-f','lavfi','-i','anullsrc=sample_rate=48000:channel_layout=7.1','-t','60','-c:a','pcm_s16le',source]);
assert.equal(generated.code, 0, generated.stderr);
const project = createProject('review-pcm-abort');
await addSource(project, source);
const af = project.clips[0].filters.find(f => f.id === 'audio_restore');
af.enabled = true; af.params.highpass_hz = 80;
const prefix = `.pcm-abort-output.audio${process.pid}.f32.in.c`;
const ac = new AbortController();
let sawChannelFile = false;
const watcher = setInterval(() => {
  const file = path.join(root, prefix + '0');
  if (fs.existsSync(file) && fs.statSync(file).size > 0) { sawChannelFile = true; ac.abort(); }
}, 2);
const deadline = setTimeout(() => ac.abort(), 15000);
let error;
try { await renderProject(project, output, { overwrite: true, signal: ac.signal }); } catch (e) { error = { name: e.name, code: e.code, message: e.message }; }
clearInterval(watcher); clearTimeout(deadline);
await new Promise(resolve => setTimeout(resolve, 150));
const leftovers = fs.readdirSync(root).filter(name => name.startsWith(prefix)).map(name => ({ file: path.join(root, name), bytes: fs.statSync(path.join(root, name)).size }));
assert.ok(sawChannelFile, 'Abort must occur after the actual channel files were created');
assert.ok(error, 'Render must have been aborted');
assert.ok(leftovers.length > 0, 'Reproduce: channel temp files remain after cancellation');
const result = { issue: 'Cancelled planar PCM decode leaves temporary files', error, sawChannelFile, outputExists: fs.existsSync(output), leftovers };
fs.writeFileSync(path.join(root, 'repro-pcm-abort.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
