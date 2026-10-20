// PCM 입출력: FFmpeg로 원본 채널·샘플레이트를 보존한 채 32비트 부동소수점으로 디코드/인코드
import fs from 'node:fs';
import { EngineError, requireTool, run } from './tools.mjs';

export async function decodePcm(file, { start = null, end = null, streamIndex = 0, signal } = {}) {
  const ffmpeg = requireTool('ffmpeg');
  const trim = start != null ? ['-ss', start.toFixed(6), '-to', end.toFixed(6)] : [];
  // 채널 수와 샘플레이트를 바꾸지 않는다(-ac/-ar 지정 없음)
  const probe = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', `a:${streamIndex}`, '-show_entries', 'stream=sample_rate,channels', '-of', 'csv=p=0', file]);
  const [sr, ch] = probe.stdout.trim().split(',').map(Number);
  if (!sr || !ch) throw new EngineError('NO_AUDIO', '음성 스트림을 찾을 수 없습니다.', 3);
  const r = await run(ffmpeg, ['-v', 'error', '-nostdin', ...trim, '-i', file, '-map', `0:a:${streamIndex}`, '-f', 'f32le', '-c:a', 'pcm_f32le', '-'], { binary: true, signal });
  if (r.code !== 0) throw new EngineError('DECODE_FAILED', `음성 디코드 실패: ${r.stderr.slice(-300)}`, 5);
  const all = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.length));
  const n = Math.floor(all.length / ch);
  const channels = Array.from({ length: ch }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) channels[c][i] = all[i * ch + c];
  return { channels, sampleRate: sr };
}

export function writeRawF32(file, channels) {
  const ch = channels.length, n = channels[0].length;
  const inter = new Float32Array(n * ch);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) inter[i * ch + c] = channels[c][i];
  fs.writeFileSync(file, Buffer.from(inter.buffer));
}

// ---- 긴 파일 렌더용(D-049): 디코드 결과를 메모리 대신 파일로, 채널 하나씩 읽고 쓴다(바이트는 decodePcm·writeRawF32와 같다)
// 디코드: decodePcm과 같은 ffmpeg 출력(인터리브 32비트 부동소수점)을 파일로. 반환 { sampleRate, channels(수), frames }
export async function decodePcmToFile(file, out, { start = null, end = null, streamIndex = 0, signal } = {}) {
  const ffmpeg = requireTool('ffmpeg');
  const trim = start != null ? ['-ss', start.toFixed(6), '-to', end.toFixed(6)] : [];
  const probe = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', `a:${streamIndex}`, '-show_entries', 'stream=sample_rate,channels', '-of', 'csv=p=0', file]);
  const [sr, ch] = probe.stdout.trim().split(',').map(Number);
  if (!sr || !ch) throw new EngineError('NO_AUDIO', '음성 스트림을 찾을 수 없습니다.', 3);
  const r = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...trim, '-i', file, '-map', `0:a:${streamIndex}`, '-f', 'f32le', '-c:a', 'pcm_f32le', out], { signal });
  if (r.code !== 0) { fs.rmSync(out, { force: true }); throw new EngineError('DECODE_FAILED', `음성 디코드 실패: ${r.stderr.slice(-300)}`, 5); }
  return { sampleRate: sr, channels: ch, frames: Math.floor(fs.statSync(out).size / 4 / ch) };
}

const BLOCK = 1 << 16; // 한 번에 읽고 쓰는 샘플 프레임 수
// Buffer.alloc은 풀을 쓰지 않아 byteOffset 0 → Float32Array로 바로 본다(리틀 엔디언 — decodePcm과 같은 해석)
const f32 = (buf) => new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
// 인터리브 파일에서 채널 c만 Float32Array로
export function readChannelF32(file, c, ch, frames) {
  const x = new Float32Array(frames), buf = Buffer.alloc(BLOCK * ch * 4), v = f32(buf);
  const fd = fs.openSync(file, 'r');
  try {
    for (let i0 = 0; i0 < frames; i0 += BLOCK) {
      const k = Math.min(BLOCK, frames - i0);
      if (fs.readSync(fd, buf, 0, k * ch * 4, i0 * ch * 4) !== k * ch * 4) throw new EngineError('DECODE_FAILED', '음성 작업 파일을 끝까지 읽지 못했습니다.', 5);
      for (let i = 0; i < k; i++) x[i0 + i] = v[i * ch + c];
    }
  } finally { fs.closeSync(fd); }
  return x;
}
export function writeMonoF32(file, x) {
  fs.writeFileSync(file, Buffer.from(x.buffer, x.byteOffset, x.byteLength));
}
// 채널 파일(모노 32비트 부동소수점) 여러 개 → 인터리브 파일(writeRawF32와 같은 바이트)
export function interleaveF32Files(inputs, out, frames) {
  const ch = inputs.length, fds = inputs.map((f) => fs.openSync(f, 'r')), fo = fs.openSync(out, 'w');
  const ins = inputs.map(() => Buffer.alloc(BLOCK * 4)), iv = ins.map(f32), o = Buffer.alloc(BLOCK * ch * 4), ov = f32(o);
  try {
    for (let i0 = 0; i0 < frames; i0 += BLOCK) {
      const k = Math.min(BLOCK, frames - i0);
      fds.forEach((fd, c) => { if (fs.readSync(fd, ins[c], 0, k * 4, i0 * 4) !== k * 4) throw new EngineError('RENDER_FAILED', '채널 작업 파일을 끝까지 읽지 못했습니다.', 5); });
      for (let i = 0; i < k; i++) for (let c = 0; c < ch; c++) ov[i * ch + c] = iv[c][i];
      fs.writeSync(fo, o, 0, k * ch * 4);
    }
  } finally { fds.forEach((fd) => fs.closeSync(fd)); fs.closeSync(fo); }
}
