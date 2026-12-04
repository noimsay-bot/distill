// PCM 입출력: FFmpeg로 원본 채널·샘플레이트를 보존한 채 32비트 부동소수점으로 디코드/인코드
import fs from 'node:fs';
import { audioTimeline, wavLayout } from './media_io.mjs';
import { EngineError, requireTool, run } from './tools.mjs';

// 시간 기준(D-081)
//   미디어 시각 = 원본 PTS − 형식 시작 시각(format start_time). 화면 시간축(재생 위치·인/아웃)·clipRange·키프레임·잡음 샘플이 모두 이 기준이다.
//   디코드 결과 표본 i의 미디어 시각 = startSec + i / sampleRate. startSec = 음성 첫 표본 시각과 자른 시작 중 늦은 쪽(음성 앞은 비워 둠 — 무음을 채우지 않는다).
// 자르기는 입력 -ss/-to(찾기)로 하지 않는다: 매트로스카는 음성 찾기가 목표를 넘어가(실측 -ss 0.5 → 첫 표본 0.556초) 표본 위치가 틀렸다.
// 앞당겨 찾은 뒤(-ss 시작−10초, 빠름) 원래 PTS(-copyts) 그대로 atrim으로 자르고, 나온 표본 수를 원본 음성 시간축과 맞춰 본다(다르면 실패).
const PREROLL_SEC = 10;
async function trimPlan(file, start, end, streamIndex, signal, timeline = null) {
  const tl = timeline || await audioTimeline(file, { streamIndex, signal });
  const sr = tl.sample_rate, a0 = tl.start - tl.origin, a1 = tl.end - tl.origin;
  const i0 = Math.max(0, Math.round((start - a0) * sr)), i1 = Math.min(tl.samples, Math.round((end - a0) * sr));
  if (!(i1 > i0)) throw new EngineError('NO_AUDIO_IN_RANGE', `${start.toFixed(3)}~${end.toFixed(3)}초에는 원본 음성이 없습니다(음성은 ${a0.toFixed(3)}~${a1.toFixed(3)}초).`, 2);
  // 자를 첫 표본 10초 앞에서 찾는다. 예전 식(min(시작, 음성 첫 시각) − 10)은 늘 0이라 파일 처음부터 풀었다 — 30분 뒤쪽이면 2.8초(D-131)
  const seek = Math.max(0, Math.max(start, a0) - PREROLL_SEC);
  // atrim 경계는 원래 PTS(초)로: 표본 i0·i1의 시각에서 1/4 표본 앞(초→표본 반올림이 어느 쪽이든 i0부터 i1 앞까지)
  const abs = (i) => (tl.start + (i - 0.25) / sr).toFixed(9);
  return {
    // 처음부터면 찾기를 하지 않는다: AAC(MP4)는 -ss 0이 첫 패킷(1024표본)을 건너뛰어 표본 수가 어긋났다(D-131)
    args: seek > 0 ? ['-copyts', '-ss', seek.toFixed(6), '-noaccurate_seek'] : ['-copyts'],
    filter: ['-af', `atrim=start=${abs(i0)}:end=${abs(i1)}`],
    startSec: a0 + i0 / sr, i0, frames: i1 - i0, checked: tl.issue_count === 0 && !tl.pending,
  };
}
const checkFrames = (plan, n) => {
  if (plan?.checked && Math.abs(n - plan.frames) > 1) throw new EngineError('DECODE_FAILED', `자른 음성 표본 수(${n})가 원본 시간축에서 기대한 수(${plan.frames})와 다릅니다. 표본 위치를 보장할 수 없어 중단합니다.`, 5);
};
// 자르지 않은 디코드의 첫 표본 미디어 시각(원본 음성 시간축 기준)
export async function audioStartSec(file, { streamIndex = 0, signal } = {}) {
  const tl = await audioTimeline(file, { streamIndex, signal });
  return tl.start - tl.origin;
}

// timeline(미리듣기만): 이미 아는 음성 시간축(audioTimelineFast). 없으면 전체 검사
// PCM WAV(P2 카드의 채널 음성을 합친 작업 파일 등)는 프로세스를 띄우지 않고 그 표본만 바로 읽는다(D-132 — ffprobe·ffmpeg를 띄우는 데 0.5초,
// 컴퓨터가 바쁘면 1초 넘게 걸렸다). 값은 ffmpeg 디코드와 비트까지 같다(정수 ÷ 2^(비트−1)). 다른 형식은 null
const WAV_READ = {
  i16: (b, n, out, ch) => { for (let i = 0, p = 0; i < n; i++) for (let c = 0; c < ch; c++, p += 2) out[c][i] = ((b[p] | (b[p + 1] << 8)) << 16 >> 16) / 32768; },
  i24: (b, n, out, ch) => { for (let i = 0, p = 0; i < n; i++) for (let c = 0; c < ch; c++, p += 3) out[c][i] = (((b[p] << 8) | (b[p + 1] << 16) | (b[p + 2] << 24)) >> 8) / 8388608; },
  i32: (b, n, out, ch) => { for (let i = 0, p = 0; i < n; i++) for (let c = 0; c < ch; c++, p += 4) out[c][i] = (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) / 2147483648; },
  f32: (b, n, out, ch) => { const v = new DataView(b.buffer, b.byteOffset, b.byteLength); for (let i = 0, p = 0; i < n; i++) for (let c = 0; c < ch; c++, p += 4) out[c][i] = v.getFloat32(p, true); },
};
const wavReader = (w) => (w && w.ch > 0 && w.align === (w.ch * w.bits) / 8 ? WAV_READ[(w.float ? 'f' : 'i') + w.bits] : null);
async function decodeWav(file, w, read, plan, signal) {
  const i0 = plan ? plan.i0 : 0, n = plan ? plan.frames : w.samples;
  const channels = Array.from({ length: w.ch }, () => new Float32Array(n));
  const STEP = 1 << 18; // 표본 26만 개씩 — 긴 파일도 중간에 취소할 수 있게
  const buf = Buffer.alloc(Math.min(STEP, n) * w.align);
  const fh = await fs.promises.open(file, 'r');
  try {
    for (let a = 0; a < n; a += STEP) {
      signal?.throwIfAborted();
      const m = Math.min(STEP, n - a), want = m * w.align;
      let got = 0;
      while (got < want) {
        const r = await fh.read(buf, got, want - got, w.data + (i0 + a) * w.align + got);
        if (!r.bytesRead) throw new EngineError('DECODE_FAILED', '음성 파일이 중간에 끝났습니다.', 5);
        got += r.bytesRead;
      }
      read(buf, m, channels.map((x) => x.subarray(a, a + m)), w.ch);
    }
  } finally { await fh.close(); }
  return { channels, sampleRate: w.sr, ...(plan && { startSec: plan.startSec }) };
}

export async function decodePcm(file, { start = null, end = null, streamIndex = 0, signal, timeline = null } = {}) {
  const wav = streamIndex === 0 ? wavLayout(file) : null, read = wavReader(wav);
  if (read) return decodeWav(file, wav, read, start != null ? await trimPlan(file, start, end, streamIndex, signal, timeline) : null, signal);
  const ffmpeg = requireTool('ffmpeg');
  // 채널 수와 샘플레이트를 바꾸지 않는다(-ac/-ar 지정 없음)
  const probe = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', `a:${streamIndex}`, '-show_entries', 'stream=sample_rate,channels', '-of', 'csv=p=0', file]);
  const [sr, ch] = probe.stdout.trim().split(',').map(Number);
  if (!sr || !ch) throw new EngineError('NO_AUDIO', '음성 스트림을 찾을 수 없습니다.', 3);
  const plan = start != null ? await trimPlan(file, start, end, streamIndex, signal, timeline) : null;
  const r = await run(ffmpeg, ['-v', 'error', '-nostdin', ...(plan?.args || []), '-i', file, '-map', `0:a:${streamIndex}`, ...(plan?.filter || []), '-f', 'f32le', '-c:a', 'pcm_f32le', '-'], { binary: true, signal });
  if (r.code !== 0) throw new EngineError('DECODE_FAILED', `음성 디코드 실패: ${r.stderr.slice(-300)}`, 5);
  const all = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.length));
  const n = Math.floor(all.length / ch);
  checkFrames(plan, n);
  const channels = Array.from({ length: ch }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) channels[c][i] = all[i * ch + c];
  // startSec: 자른 경우만(자르지 않은 디코드는 audioStartSec로)
  return { channels, sampleRate: sr, ...(plan && { startSec: plan.startSec }) };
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
  const probe = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', `a:${streamIndex}`, '-show_entries', 'stream=sample_rate,channels', '-of', 'csv=p=0', file]);
  const [sr, ch] = probe.stdout.trim().split(',').map(Number);
  if (!sr || !ch) throw new EngineError('NO_AUDIO', '음성 스트림을 찾을 수 없습니다.', 3);
  const plan = start != null ? await trimPlan(file, start, end, streamIndex, signal) : null;
  const r = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...(plan?.args || []), '-i', file, '-map', `0:a:${streamIndex}`, ...(plan?.filter || []), '-f', 'f32le', '-c:a', 'pcm_f32le', out], { signal });
  if (r.code !== 0) { fs.rmSync(out, { force: true }); throw new EngineError('DECODE_FAILED', `음성 디코드 실패: ${r.stderr.slice(-300)}`, 5); }
  const frames = Math.floor(fs.statSync(out).size / 4 / ch);
  try { checkFrames(plan, frames); } catch (e) { fs.rmSync(out, { force: true }); throw e; }
  return { sampleRate: sr, channels: ch, frames, ...(plan && { startSec: plan.startSec }) };
}

// 채널별 파일로 디코드(D-088): 디코드 한 번에 채널마다 모노 32비트 부동소수점 파일을 쓴다(asplit → pan 채널 하나 그대로).
// 예전에는 인터리브 작업 파일을 만든 뒤 채널을 처리할 때마다 파일 전체를 다시 읽었다(4채널이면 4번). 표본은 decodePcmToFile + readChannelF32와 같다(시험).
// 반환 { sampleRate, channels(수), frames, files: [채널별 경로], startSec? }
export async function decodePcmToChannelFiles(file, outBase, { start = null, end = null, streamIndex = 0, signal } = {}) {
  const ffmpeg = requireTool('ffmpeg');
  const probe = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', `a:${streamIndex}`, '-show_entries', 'stream=sample_rate,channels', '-of', 'csv=p=0', file]);
  const [sr, ch] = probe.stdout.trim().split(',').map(Number);
  if (!sr || !ch) throw new EngineError('NO_AUDIO', '음성 스트림을 찾을 수 없습니다.', 3);
  const plan = start != null ? await trimPlan(file, start, end, streamIndex, signal) : null;
  const files = Array.from({ length: ch }, (_, c) => `${outBase}.c${c}`);
  const trim = plan ? `${plan.filter[1]},` : '';
  const graph = ch === 1 ? `[0:a:${streamIndex}]${trim}anull[o0]` : `[0:a:${streamIndex}]${trim}asplit=${ch}${files.map((_, c) => `[s${c}]`).join('')};${files.map((_, c) => `[s${c}]pan=mono|c0=c${c}[o${c}]`).join(';')}`;
  const outs = files.flatMap((f, c) => ['-map', `[o${c}]`, '-f', 'f32le', '-c:a', 'pcm_f32le', f]);
  // 실패·취소한 이 작업의 채널 파일만 지운다(run은 ffmpeg가 끝난 뒤에 거부 — 파일을 잡고 있지 않다). 지우지 못하면 숨기지 않고 CLEANUP_FAILED
  const cleanup = (cause) => {
    const left = [];
    for (const f of files) { try { fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 20 }); } catch { left.push(f); } }
    if (left.length) throw new EngineError('CLEANUP_FAILED', `음성 디코드를 멈췄지만(${cause?.code || cause?.name || '오류'}) 작업 파일 ${left.length}개를 지우지 못했습니다: ${left.join(', ')}`, 5, { cause: cause?.code || cause?.name, files: left });
  };
  try {
    const r = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...(plan?.args || []), '-i', file, '-filter_complex', graph, ...outs], { signal });
    if (r.code !== 0) throw new EngineError('DECODE_FAILED', `음성 디코드 실패: ${r.stderr.slice(-300)}`, 5);
    if (signal?.aborted) throw new EngineError('CANCELLED', '음성 디코드를 취소했습니다.', 130);
    const sizes = files.map((f) => fs.statSync(f).size);
    const frames = Math.floor(sizes[0] / 4);
    if (sizes.some((s) => s !== sizes[0])) throw new EngineError('DECODE_FAILED', '채널별 음성 작업 파일의 길이가 서로 다릅니다.', 5);
    checkFrames(plan, frames);
    return { sampleRate: sr, channels: ch, frames, files, ...(plan && { startSec: plan.startSec }) };
  } catch (e) { cleanup(e); throw e; }
}
// 모노 32비트 부동소수점 파일 → Float32Array(한 번 읽기)
export function readMonoF32(file, frames) {
  const b = fs.readFileSync(file);
  if (b.length !== frames * 4) throw new EngineError('DECODE_FAILED', '채널 음성 작업 파일을 끝까지 읽지 못했습니다.', 5);
  const x = new Float32Array(frames);
  new Uint8Array(x.buffer).set(b); // byteOffset이 4의 배수가 아닐 수 있어(작은 파일은 Buffer 풀) 복사로 맞춘다 — 리틀 엔디언(decodePcm과 같은 해석)
  return x;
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
