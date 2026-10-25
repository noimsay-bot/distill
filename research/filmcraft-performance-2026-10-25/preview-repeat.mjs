import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { inspect } from '../../engine/media_io.mjs';
import { addSource, createProject } from '../../engine/project_store.mjs';
import { previewVideoFrame } from '../../engine/video_render.mjs';
const root = path.dirname(fileURLToPath(import.meta.url));
const cases = [];
for (const [label, file] of [['1080p', 'common-1080p.mp4'], ['540p-sensitivity-only', 'explicit-research-540p.mp4']]) {
  const input = path.join(root, 'media', file), info = await inspect(input), project = createProject(label);
  await addSource(project, input);
  const wb = project.clips[0].filters.find(f => f.id === 'white_balance');
  wb.enabled = true;
  wb.params = { ...wb.params, temperature: 25, assume_color: 'bt709' };
  cases.push({ label, project, opts: { info, outDir: path.join(root, 'repeat-' + label), maxWidth: 960 } });
}
const rows = [];
for (let iteration = 0; iteration <= 5; iteration++) for (const item of cases) {
  const start = performance.now();
  const value = await previewVideoFrame(item.project, 5, item.opts);
  assert.equal(value.applied, true);
  assert.equal(value.skipped.length, 0);
  if (iteration) rows.push({ label: item.label, iteration, wallMs: Math.round(performance.now() - start), timings_ms: value.timings_ms });
}
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const summary = cases.map(({ label }) => { const matching = rows.filter(row => row.label === label); return { label, n: matching.length, wallMedianMs: median(matching.map(row => row.wallMs)), processMedianMs: median(matching.map(row => row.timings_ms.process)), decodeMedianMs: median(matching.map(row => row.timings_ms.decode)), scopesMedianMs: median(matching.map(row => row.timings_ms.scopes)) }; });
fs.writeFileSync(path.join(root, 'preview-repeat-results.json'), JSON.stringify({ purpose: 'Warm-up each case once, then alternate five repetitions. Processing-size sensitivity, not quality equivalence.', summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
