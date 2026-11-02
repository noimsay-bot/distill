// 결과 파일 캐시 무손실 확인 진단: 사이드카 restored 결과와 결과 MKV의 프레임을 순차 디코드·탐색 디코드 각각으로 대조한다.
// 사용: node lossless_probe.mjs <label> <result.mkv>
import crypto from 'node:crypto';
import fs from 'node:fs';
import { startSidecar, Conn } from './client.mjs';
import { decodeFrames } from '../../../engine/video_render.mjs';
import { inspect } from '../../../engine/media_io.mjs';

const [label, out] = process.argv.slice(2);
const media = JSON.parse(fs.readFileSync(new URL('./work/media.json', import.meta.url)))[label];
const h = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16);
const oi = await inspect(out), ov = oi.video[0];
const { frames } = await decodeFrames(out, { ...ov, vfr: false }, 0, media.frames);
const all = frames.map(h);
const sc = await startSidecar({}, 0);
const c = await new Conn(sc.port, sc.token).connect();
const o = (await c.req({ op: 'open', path: media.file, mode: 'restored', project: media.project, assume709: media.assume709 })).head;
const res = { decoded_sequential: frames.length, vfr: ov.vfr ?? null, checks: [] };
for (const n of [0, 1, 150, media.frames - 1]) {
  const r = await c.req({ op: 'frame', handle: o.handle, n });
  const x = h(r.body);
  const { frames: [s] } = await decodeFrames(out, ov, n, 1);
  res.checks.push({ n, sequential_same: all[n] === x, seek_same: h(s) === x, found_at: all.indexOf(x), seek_found_at: all.indexOf(h(s)) });
}
// 같은 프레임을 사이드카에 두 번(결과 캐시 비움 뒤) 요청해 계산이 결정적인지
await c.req({ op: 'invalidate' });
const r0 = await c.req({ op: 'frame', handle: o.handle, n: 0 });
await c.req({ op: 'invalidate' });
const r150 = await c.req({ op: 'frame', handle: o.handle, n: 150 });
res.deterministic = { n0_vs_seq: h(r0.body) === all[0], n150_vs_seq: h(r150.body) === all[150] };
console.log(JSON.stringify(res));
c.close(); sc.stop();
setTimeout(() => process.exit(0), 800).unref();
