import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { inspect } from '../../engine/media_io.mjs';
import { createProject, addSource } from '../../engine/project_store.mjs';
import { previewVideoFrame, decodeFrames, workerCount } from '../../engine/video_render.mjs';
import { renderProject } from '../../engine/render.mjs';
import { requireTool, run } from '../../engine/tools.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const mediaDir = path.join(root, 'media');
fs.mkdirSync(mediaDir, { recursive: true });
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sourceFiles = [];
for (const dir of ['app', 'engine', 'cli']) {
  for (const entry of fs.readdirSync(path.resolve(root, '../..', dir), { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.(mjs|js|css|html)$/.test(entry.name)) sourceFiles.push(path.join(entry.parentPath, entry.name));
  }
}
const before = sourceFiles.map(file => ({ file, sha256: sha(file) }));
fs.writeFileSync(path.join(root, 'source-hashes-before.json'), JSON.stringify(before, null, 2));
const result = { startedAt: new Date().toISOString(), fixture: { width: 1920, height: 1080, fps: '25/1', frames: 32, seconds: 1.28, codec: 'h264', audio: 'AAC stereo 48kHz', type: 'deterministic local test pattern; no user media' }, environment: { node: process.version, platform: process.platform, cpu: os.cpus()[0].model, logicalCpus: os.availableParallelism(), ramGiB: os.totalmem() / 2 ** 30, ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe'), videoWorkers: workerCount() }, commands: [], measurements: [] };
const save = () => fs.writeFileSync(path.join(root, 'benchmark-results.json'), JSON.stringify(result, null, 2));
async function command(exe, args, name, timeoutMs = 120000) {
  result.commands.push({ name, exe, args });
  const start = performance.now();
  const r = await run(exe, args, { timeoutMs });
  const wallMs = Math.round(performance.now() - start);
  fs.writeFileSync(path.join(root, name + '.stdout.txt'), r.stdout);
  fs.writeFileSync(path.join(root, name + '.stderr.txt'), r.stderr);
  result.measurements.push({ name, wallMs, code: r.code });
  save();
  assert.equal(r.code, 0, name + ': ' + r.stderr);
  return r;
}
async function timed(name, operation) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  await sleep(20);
  const start = performance.now();
  const value = await operation();
  const wallMs = Math.round(performance.now() - start);
  await sleep(20);
  delay.disable();
  const row = { name, wallMs, eventLoopMaxDelayMs: Math.round(delay.max / 1e6), eventLoopP99Ms: Math.round(delay.percentile(99) / 1e6) };
  if (value?.timings_ms) row.timings_ms = value.timings_ms;
  if (value?.display) row.display = value.display;
  if (typeof value?.applied === 'boolean') row.applied = value.applied;
  if (value?.skipped) row.skipped = value.skipped;
  if (name.startsWith('preview-WB')) assert.equal(value.applied, true, 'WB must actually run in this benchmark');
  if (value?.width) row.source = { width: value.width, height: value.height };
  if (value?.pipeline) row.pipeline = value.pipeline;
  if (value?.output) row.output = { video: value.output.video, audio: value.output.audio, bytes: fs.statSync(value.output.path).size };
  if (value?.sources) row.sourceIntegrity = value.sources.map(s => s.unchanged);
  result.measurements.push(row);
  save();
  console.log(JSON.stringify(row));
  return value;
}
const ff = requireTool('ffmpeg');
const input = path.join(mediaDir, 'common-1080p.mp4');
const proxy = path.join(mediaDir, 'explicit-research-540p.mp4');
if (!fs.existsSync(input)) await command(ff, ['-v','error','-nostdin','-n','-f','lavfi','-i','testsrc2=size=1920x1080:rate=25:duration=1.28','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=1.28','-map','0:v:0','-map','1:a:0','-c:v','libx264','-preset','ultrafast','-crf','20','-pix_fmt','yuv420p','-g','12','-bf','0','-threads','2','-color_primaries','bt709','-color_trc','bt709','-colorspace','bt709','-color_range','tv','-c:a','aac','-ac','2','-b:a','192k',input], 'make-fixture');
if (!fs.existsSync(proxy)) await command(ff, ['-v','error','-nostdin','-n','-i',input,'-vf','scale=960:540','-c:v','libx264','-preset','ultrafast','-crf','18','-threads','2','-c:a','copy',proxy], 'make-explicit-research-proxy');
result.input = { path: input, sha256: sha(input), bytes: fs.statSync(input).size };
result.proxy = { path: proxy, sha256: sha(proxy), bytes: fs.statSync(proxy).size, purpose: 'Processing-size sensitivity experiment, not a product preview quality replacement.' };
save();
const info = await timed('inspect-first-process-cache-miss', () => inspect(input));
await timed('inspect-process-cache-hit', () => inspect(input));
const project = createProject('performance-research');
await timed('add-source-including-sha256-after-metadata-cache', () => addSource(project, input));
assert.equal(project.clips[0].out_frame_exclusive, 32);
const hashes = { input: result.input.sha256, proxy: result.proxy.sha256 };
await timed('ffmpeg-decode-32-raw-frames-includes-spawn-and-pipe', async () => { const d = await decodeFrames(input, info.video[0], 0, 32); assert.equal(d.frames.length, 32); return null; });
for (let repeat = 1; repeat <= 2; repeat++) await timed('preview-effects-off-display960-repeat' + repeat, () => previewVideoFrame(project, 5, { info, outDir: path.join(root, 'preview-off'), maxWidth: 960 }));
const wb = project.clips[0].filters.find(f => f.id === 'white_balance');
wb.enabled = true;
wb.params.temperature = 25;
wb.params.assume_color = 'bt709'; // This test pattern's known color model; not a policy for unknown user media.
for (let repeat = 1; repeat <= 2; repeat++) await timed('preview-WB-full-process-display960-repeat' + repeat, () => previewVideoFrame(project, 5, { info, outDir: path.join(root, 'preview-wb'), maxWidth: 960 }));
await timed('preview-WB-full-process-display1920', () => previewVideoFrame(project, 5, { info, outDir: path.join(root, 'preview-wb-full'), maxWidth: 1920 }));
const small = createProject('explicit-research-proxy');
await addSource(small, proxy);
const swb = small.clips[0].filters.find(f => f.id === 'white_balance');
swb.enabled = true;
swb.params.temperature = 25;
swb.params.assume_color = 'bt709';
const smallInfo = await inspect(proxy);
await timed('preview-WB-actual960x540-process-sensitivity-only', () => previewVideoFrame(small, 5, { info: smallInfo, outDir: path.join(root, 'preview-actual-540'), maxWidth: 960 }));
wb.enabled = false;
await timed('export-effects-off-stream-copy', () => renderProject(project, path.join(mediaDir, 'bypass.mp4'), { reportPath: path.join(root, 'render-bypass.json'), overwrite: true }));
wb.enabled = true;
await timed('export-WB-FFV1-lossless-intermediate', () => renderProject(project, path.join(mediaDir, 'wb.mkv'), { reportPath: path.join(root, 'render-wb.json'), overwrite: true, signal: AbortSignal.timeout(180000) }));
const fc = 'C:/Program Files/FilmCraft/filmcraft-cli.exe';
await command(fc, ['bench-decode', input, '--frames', '32'], 'filmcraft-bench-decode');
await command(fc, ['probe', input], 'filmcraft-probe');
const script = [
  { id: 'mediaBrowser.openInSource', params: { path: input } },
  { id: 'perf.stats', params: {} },
  ...[0, 0, 254016000000, 0].flatMap((time, index) => [
    { id: 'file.exportFrame', params: { path: path.join(root, `fc-source-${index}.png`), target: 'source', format: 'png', time } },
    { id: 'perf.stats', params: {} }
  ])
];
const jsonl = path.join(root, 'filmcraft-cache-probe.jsonl');
fs.writeFileSync(jsonl, script.map(row => JSON.stringify(row)).join('\n') + '\n');
await command(fc, ['--compact', 'run', jsonl], 'filmcraft-cache-probe');
assert.equal(sha(input), hashes.input);
assert.equal(sha(proxy), hashes.proxy);
for (const item of before) assert.equal(sha(item.file), item.sha256, 'App source changed: ' + item.file);
result.integrity = { inputUnchanged: true, proxyUnchanged: true, appSourceFilesUnchanged: before.length };
result.finishedAt = new Date().toISOString();
save();
console.log('Benchmark complete; source integrity passed.');
