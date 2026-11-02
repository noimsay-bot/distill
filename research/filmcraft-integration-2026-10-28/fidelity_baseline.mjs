// 기준선: FilmCraft 없이 FFmpeg만으로 원래 평면 → R'G'B' 16bit PNG → rgbToPlanar 왕복 오차.
// FilmCraft 입력 오차(experiment.mjs fidelity)가 이 값과 비슷하면 차이는 디코더가 아니라 RGB 왕복(색차 보간·클리핑) 때문이다.
// 사용: node fidelity_baseline.mjs <media> <frame>
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from '../../engine/media_io.mjs';
import { decodeFrames } from '../../engine/video_render.mjs';
import { requireTool, run } from '../../engine/tools.mjs';
import { decodePng, rgbToPlanar, comparePlanar } from './fc_session.mjs';

const [media, nArg] = process.argv.slice(2);
const n = Number(nArg);
const v = (await inspect(media)).video[0];
const ref = (await decodeFrames(media, v, n, 1)).frames[0];
const tmp = path.join(import.meta.dirname, 'out', `baseline_${process.pid}.png`);
const raw = tmp + '.raw';
fs.writeFileSync(raw, ref);
const range = v.color_range === 'pc' ? 'full' : 'tv';
const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, '-s', `${v.width}x${v.height}`, '-i', raw, '-vf', `scale=in_range=${range}:in_color_matrix=bt709:out_range=full:flags=bilinear+accurate_rnd,format=rgb48be`, '-frames:v', '1', tmp]);
if (r.code) throw new Error(r.stderr);
const back = rgbToPlanar(decodePng(fs.readFileSync(tmp)), v.pix_fmt);
console.log(JSON.stringify({ media: path.basename(media), n, pix_fmt: v.pix_fmt, ffmpeg_rgb48_roundtrip: comparePlanar(back, ref, v.width, v.height, v.pix_fmt) }));
fs.rmSync(tmp); fs.rmSync(raw);
