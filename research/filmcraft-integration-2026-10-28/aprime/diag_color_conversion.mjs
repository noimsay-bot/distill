// 결과 캐시 1차 시도의 불일치 진단(번쩍임 프레임 Y 235→231): 사이드카 결과 대 MKV 프레임의 평면 평균. 사용: node diag_color_conversion.mjs <mkv>
import crypto from 'node:crypto'; import fs from 'node:fs';
import { startSidecar, Conn } from './client.mjs';
import { decodeFrames } from '../../../engine/video_render.mjs';
import { inspect } from '../../../engine/media_io.mjs';
const media = JSON.parse(fs.readFileSync(new URL('./work/media.json', import.meta.url)))['avsync_720p'];
const out = process.argv[2]; const oi = await inspect(out), ov = oi.video[0];
const h = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 12);
const sc = await startSidecar({}, 0); const c = await new Conn(sc.port, sc.token).connect();
const o = (await c.req({ op: 'open', path: media.file, mode: 'restored', project: media.project, assume709: true })).head;
const oo = (await c.req({ op: 'open', path: media.file, mode: 'orig' })).head;
const a = (await c.req({ op: 'frame', handle: o.handle, n: 30 })).body;
await c.req({ op: 'invalidate' });
const b = (await c.req({ op: 'frame', handle: o.handle, n: 30 })).body;
const orig = (await c.req({ op: 'frame', handle: oo.handle, n: 30 })).body;
const { frames: [m] } = await decodeFrames(out, ov, 30, 1);
const W = 1280 * 720; const stat = (x) => { const r = {}; for (const [k, s, e] of [['Y', 0, W], ['U', W, W * 1.25], ['V', W * 1.25, W * 1.5]]) { let mn = 255, mx = 0, sum = 0; for (let i = s; i < e; i++) { mn = Math.min(mn, x[i]); mx = Math.max(mx, x[i]); sum += x[i]; } r[k] = [mn, mx, +(sum / (e - s)).toFixed(2)]; } return r; };
let diff = 0, maxd = 0; for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - m[i]); if (d) diff++; maxd = Math.max(maxd, d); }
console.log(JSON.stringify({ same_twice: h(a) === h(b), a_eq_mkv: h(a) === h(m), diff_bytes: diff, max_diff: maxd, len: [a.length, m.length], orig: stat(orig), restored: stat(a), mkv: stat(m), mkv_info: [ov.pix_fmt, ov.color_range] }));
c.close(); sc.stop(); setTimeout(() => process.exit(0), 500).unref();
