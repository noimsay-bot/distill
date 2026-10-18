// 브라우저 미리보기용 프록시. 크롬은 ProRes·DNxHD·MPEG-2·10비트/4:2:2 H.264(AVC-Intra) 등을 재생하지 못한다.
// 그런 파일이면 저해상도 H.264(8비트 4:2:0) + AAC 스테레오 MP4를 한 번 만들어 캐시한다. 표시 전용 — 출력에는 원본을 쓴다.
// 프레임 수·시간은 원본과 같게(-fps_mode passthrough) 만들어 타임라인 위치가 어긋나지 않게 한다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const pending = new Map();
function run(bin, args) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err = (err + d).slice(-3000)));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

export async function browserPlayable(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'json', file]);
  const s = JSON.parse(r.out || '{}').streams?.[0];
  if (!s) return false;
  return ['h264', 'vp8', 'vp9', 'av1'].includes(s.codec_name) && ['yuv420p', 'yuvj420p'].includes(s.pix_fmt);
}

// 반환: 재생할 파일 경로(원래 프록시 그대로이거나 만든 MP4)
export async function browserProxy(shot, cacheDir, { ffmpeg, ffprobe }) {
  const src = shot.proxy;
  if (!src || !fs.existsSync(src)) return null;
  if (await browserPlayable(ffprobe, src)) return src;
  const out = path.join(cacheDir, `${shot.id}_preview.mp4`);
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) return out;
  if (pending.has(out)) return pending.get(out);
  const job = (async () => {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = out.replace(/\.mp4$/, `.part${process.pid}.mp4`);
    const r = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=-2:540,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-g', '15', '-fps_mode', 'passthrough', '-c:a', 'aac', '-ac', '2', '-b:a', '128k', '-movflags', '+faststart', tmp]);
    if (r.code !== 0) {
      fs.rmSync(tmp, { force: true });
      return null;
    }
    fs.renameSync(tmp, out);
    return out;
  })().finally(() => pending.delete(out));
  pending.set(out, job);
  return job;
}
