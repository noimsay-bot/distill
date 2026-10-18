// 동일 입력을 외부 보정 도구와 비교: 공통 분석기로 잔여 경로 2차 차분을 측정한다.
import { inspect } from '../engine/media_io.mjs';
import { analyzeShake } from '../engine/stabilize.mjs';
import { frameInterlace } from '../engine/video_render.mjs';

if (process.argv.length < 5) throw new Error('사용법: node tools/stab-compare.mjs INPUT NRS_OUTPUT OTHER_OUTPUT');
const results = [];
for (const file of process.argv.slice(2, 5)) {
  const v = (await inspect(file)).video[0], il = await frameInterlace(file);
  const a = await analyzeShake(file, v, { interlaced: il.interlaced, tff: il.top_field_first });
  let x = 0, y = 0, sum = 0, count = 0;
  for (let i = 1; i < a.motion.length; i++) {
    if (a.motion[i][4]) { x = 0; y = 0; continue; }
    x += a.motion[i][0]; y += a.motion[i][1];
    if (i > 1 && !a.motion[i - 1][4]) {
      sum += (a.motion[i][0] - a.motion[i - 1][0]) ** 2 + (a.motion[i][1] - a.motion[i - 1][1]) ** 2;
      count++;
    }
  }
  results.push({ file, frames: a.motion.length, pix_fmt: v.pix_fmt, cuts: a.motion.filter((m) => m[4]).length - 1,
    jitter_px: Math.sqrt(sum / Math.max(1, count)), net_motion_px: [x, y] });
}
console.log(JSON.stringify(results, null, 2));
