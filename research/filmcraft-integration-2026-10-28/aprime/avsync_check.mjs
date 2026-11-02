// A/V 동기 판정: 흰 번쩍임 프레임 시각과 1kHz 삐 소리 시작 시각의 차이(ms). 시험 파일 media/avsync_720p_flash_beep.mov
// (1.001초마다 번쩍임 1프레임 + 같은 시각에 33ms 삐)과, 그것을 거쳐 나온 출력 파일에 같은 방법을 쓴다.
// 사용: node avsync_check.mjs <file>  → { flashes, beeps, offsets_ms(삐−번쩍임), median, max_abs }
import { spawn } from 'node:child_process';
import { requireTool } from '../../../engine/tools.mjs';
import { inspect } from '../../../engine/media_io.mjs';

const read = (args) => new Promise((resolve, reject) => {
  const p = spawn(requireTool('ffmpeg'), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = []; let err = '';
  p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => (err += d));
  p.on('close', (c) => (c === 0 ? resolve(Buffer.concat(out)) : reject(new Error(err.slice(-300)))));
});

export async function avsync(file) {
  const info = await inspect(file), v = info.video[0];
  const fps = v.fps_num / v.fps_den;
  const W = 32, H = 18;
  const vid = await read(['-v', 'error', '-i', file, '-map', '0:v:0', '-vf', `scale=${W}:${H}`, '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1']);
  const n = vid.length / (W * H);
  const flashes = [];
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < W * H; k++) s += vid[i * W * H + k]; if (s / (W * H) > 128 && (!flashes.length || i - flashes.at(-1) > 5)) flashes.push(i); }
  const rate = 48000;
  const aud = await read(['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1']);
  const ns = aud.length / 2, win = 48; // 1ms 창
  const beeps = [];
  let last = -1e9;
  for (let s = 0; s + win <= ns; s += win) {
    let e = 0; for (let k = 0; k < win; k++) { const x = aud.readInt16LE((s + k) * 2); e += x * x; }
    if (Math.sqrt(e / win) > 2000 && s - last > rate * 0.5) {
      // 창 안에서 처음 큰 표본까지 좁힌다
      let o = s; while (o < s + win && Math.abs(aud.readInt16LE(o * 2)) < 1000) o++;
      beeps.push(o); last = s;
    }
  }
  const ft = flashes.map((f) => (f / fps) * 1000), bt = beeps.map((b) => (b / rate) * 1000);
  const offsets = [];
  for (const t of ft) { const b = bt.reduce((m, x) => (Math.abs(x - t) < Math.abs(m - t) ? x : m), Infinity); if (Math.abs(b - t) < 400) offsets.push(+(b - t).toFixed(2)); }
  const sorted = [...offsets].sort((a, b) => a - b);
  return { file, video_frames: n, flashes: flashes.length, beeps: beeps.length, offsets_ms: offsets, median_ms: sorted[sorted.length >> 1] ?? null, max_abs_ms: offsets.length ? Math.max(...offsets.map(Math.abs)) : null, frame_ms: +(1000 / fps).toFixed(2) };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await avsync(process.argv[2])));
