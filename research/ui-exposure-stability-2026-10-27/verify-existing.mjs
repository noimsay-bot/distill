import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspect, videoTimestamps } from '../../engine/media_io.mjs';
import { requireTool, run } from '../../engine/tools.mjs';
import { sha256File } from '../../engine/hash.mjs';
import { previewChainFrame } from '../../engine/video_render.mjs';

const dir = new URL('./', import.meta.url), p = structuredClone(JSON.parse(fs.readFileSync(new URL('state-before.json', dir))).project);
Object.assign(p.clips[0].filters.find(x => x.id === 'masked_exposure').params, { region_mode: 'fixed', region_frame: 0, reference_frame: 0, adaptation_sec: 1.5 });
const source = p.sources[0].path, out = fileURLToPath(new URL('real-stable-corrected.mkv', dir));
const info = await inspect(source), oi = await inspect(out), v = oi.video[0];
const size = v.width * v.height * 3; // yuv420p10le: 16bit words
const ns = [0, 139, 278], r = await run(requireTool('ffmpeg'), ['-v', 'error', '-i', out, '-map', '0:v:0', '-vf', 'select=eq(n\\,0)+eq(n\\,139)+eq(n\\,278)', '-frames:v', '3', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { binary: true });
if (r.code || r.stdout.length !== size * 3) throw Error(r.stderr || 'raw frame count');
const equal = [];
for (let i = 0; i < ns.length; i++) equal.push({ n: ns[i], equal: r.stdout.subarray(i * size, (i + 1) * size).equals((await previewChainFrame(p, ns[i], { info })).out) });
const a = await videoTimestamps(source), b = await videoTimestamps(out);
const result = { ...JSON.parse(fs.readFileSync(new URL('real-media-corrected.json', dir))), preview_equals_render: equal, verification: 'output ordinal select from start; corrected shared CFR seek in preview', color_range: v.color_range, sar: v.sample_aspect_ratio, pts_max_error_s: Math.max(...a.map((t, i) => Math.abs(t - b[i]))), unchanged: await sha256File(source) === p.sources[0].sha256 };
fs.writeFileSync(new URL('real-media-verified.json', dir), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
if (!result.unchanged || equal.some(x => !x.equal) || a.length !== b.length) throw Error('source/preview/frame verification failed');

