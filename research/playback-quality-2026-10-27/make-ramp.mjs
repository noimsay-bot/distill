// 회색 단계 시험 전용. 실제 취재 영상에 새 내용을 추가하지 않는다.
import fs from 'node:fs';
import { requireTool, run } from '../../engine/tools.mjs';
const dir = new URL('./', import.meta.url);
const raw = new URL('ramp.raw', dir);
const W = 320, H = 180, b = Buffer.alloc(W * H * 3);
for (let i = 0; i < W * H; i++) b.writeUInt16LE(Math.floor((i % W) / 80) * 341, i * 2);
for (let i = W * H * 2; i < b.length; i += 2) b.writeUInt16LE(512, i);
fs.writeFileSync(raw, b);
for (const [name, filter, args] of [
  ['old', 'scale=160:90:flags=area,format=yuv420p', []],
  ['fixed', 'scale=160:90:flags=area:in_range=pc:out_range=tv,format=yuv420p', ['-color_range', 'tv']],
]) {
  const { fileURLToPath } = await import('node:url');
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p10le', '-s', `${W}x${H}`, '-color_range', 'pc', '-colorspace', 'bt709', '-i', fileURLToPath(raw), '-vf', filter, '-c:v', 'libx264', '-crf', '18', ...args, fileURLToPath(new URL(`ramp-${name}.mp4`, dir))]);
  if (r.code) throw new Error(r.stderr);
}
console.log('브라우저 대조용 시험 회색 단계 생성 완료');
