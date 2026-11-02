// sidecar 기본 확인: 원본 모드 프레임이 기존 decodeFrames와 바이트 동일한지, 메타데이터·음성 형태
import crypto from 'node:crypto';
import { inspect } from '../../../engine/media_io.mjs';
import { decodeFrames } from '../../../engine/video_render.mjs';
import { startSidecar, Conn } from './client.mjs';
const file = process.argv[2];
const sc = await startSidecar();
const c = await new Conn(sc.port, sc.token).connect();
const o = await c.req({ op: 'open', path: file });
console.log(JSON.stringify(o.head));
const v = (await inspect(file)).video[0];
const res = [];
for (const n of [0, Math.floor(o.head.info.frames / 2), o.head.info.frames - 1, 1]) {
  const t = performance.now();
  const r = await c.req({ op: 'frame', handle: o.head.handle, n });
  const ms = Math.round(performance.now() - t);
  const ref = (await decodeFrames(file, v, n, 1)).frames[0];
  res.push({ n, ms, ok: r.head.ok, bytes: r.body.length, identical: Buffer.compare(r.body, ref) === 0, sha: crypto.createHash('sha256').update(r.body).digest('hex').slice(0, 12), timing: r.head.timing });
}
console.log(JSON.stringify(res));
const a = await c.req({ op: 'audio', handle: o.head.handle, stream: 0, start: 48000, frames: 4800, rate: o.head.info.audio[0]?.sample_rate });
console.log(JSON.stringify({ audio: a.head, first: a.body.length ? a.body.readFloatLE(0) : null }));
console.log(JSON.stringify((await c.req({ op: 'stats' })).head));
c.close(); sc.stop();
