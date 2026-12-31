// 채널 파형(D-163) — 편집 타임라인의 음성 줄에 그 채널의 소리가 있는지, 어디부터 있는지 그려 준다.
// 프레임마다 그 사이 표본의 가장 큰 크기(피크) 하나를 1바이트로: 0 = −90dBFS 이하, 255 = 0dBFS. 평균은 짧은 소리를 놓친다.
// 측정만 하며 원본은 읽기만 하고, 잰 값은 샷 작업 폴더에 남긴다. 출력에는 쓰지 않는다.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { lowerPriority } from '../../engine/tools.mjs';
import { oneReader, yieldDisk } from './disk_turn.mjs';
import { fileChannelSource } from './library.mjs';

const VERSION = 1, SR = 48000, PER_FRAME = (SR * 1001) / 30000, FLOOR_DB = -90;
const byteOf = (peak) => (peak > 0 ? Math.max(0, Math.min(255, Math.round(((20 * Math.log10(peak / 32768) - FLOOR_DB) / -FLOOR_DB) * 255))) : 0);

// 한 파일의 여러 채널을 한 번에 — wanted: [[음성 스트림 순번, 그 스트림 안 채널]], delay = 앞에 비울 표본 수(파일 표본율). → 채널마다 Uint8Array(frames)
export function readPeaks(ffmpeg, file, wanted, frames, { delay = 0 } = {}) {
  const n = wanted.length, late = delay > 0 ? `adelay=delays=${delay}S:all=1,` : '';
  const fc = wanted.map(([k, c], i) => `[0:a:${k}]pan=mono|c0=c${c},${late}aformat=sample_fmts=s16:sample_rates=${SR}[c${i}]`);
  if (n > 1) fc.push(`${wanted.map((_, i) => `[c${i}]`).join('')}amerge=inputs=${n}[out]`);
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-filter_complex', fc.join(';'), '-map', n > 1 ? '[out]' : '[c0]', '-f', 's16le', '-c:a', 'pcm_s16le', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    lowerPriority(p); // 재생·보정이 먼저
    const out = wanted.map(() => new Uint8Array(frames)), peak = new Int32Array(n), size = 2 * n;
    let at = 0, f = 0, edge = Math.ceil(PER_FRAME), rest = null, err = '', got = false;
    const flush = () => { if (f < frames) for (let j = 0; j < n; j++) out[j][f] = byteOf(peak[j]); peak.fill(0); f++; edge = Math.ceil((f + 1) * PER_FRAME); };
    p.stdout.on('data', (d) => {
      got = true;
      const b = rest ? Buffer.concat([rest, d]) : d, end = b.length - (b.length % size);
      for (let o = 0; o < end; o += size) {
        for (let j = 0; j < n; j++) { const v = Math.abs(b.readInt16LE(o + 2 * j)); if (v > peak[j]) peak[j] = v; }
        if (++at === edge) flush();
      }
      rest = end < b.length ? b.subarray(end) : null;
    });
    yieldDisk(p); // 화면이 기다리는 동안 쉰다(D-178)
    p.stderr.on('data', (d) => { err = (err + d).slice(-400); });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0 || !got) return reject(new Error(`음성을 읽지 못했습니다(${path.basename(file)}): ${err.trim().slice(0, 200)}`));
      if (peak.some((v) => v > 0)) flush();
      resolve(out);
    });
  });
}

// getShot(name) → 빈의 샷, shotDir(shot) → 샷 작업 폴더
export function createWaveService({ getShot, shotDir, ffmpeg, read = readPeaks }) {
  const running = new Map(); // 캐시 파일 → 재는 중인 Promise
  let slots = 2; // 함께 읽는 수
  const waiting = [];
  const limited = async (fn) => {
    if (slots > 0) slots--; else await new Promise((r) => waiting.push(r));
    try { return await fn(); } finally { const next = waiting.shift(); if (next) next(); else slots++; }
  };
  const stampOf = (f) => { const s = fs.statSync(f); return `${path.resolve(f)}|${s.size}|${Math.round(s.mtimeMs)}`; };

  // jobs: [{ file, from(타임라인이 아니라 샷 프레임에서의 시작), frames, wanted, delay }], chans: 그 줄이 낼 채널들
  async function measure(shot, jobs, chans, total, tag, ch) {
    const gone = jobs.find((j) => j.file && !fs.existsSync(j.file));
    // 카드를 뺐는데 '소리 없음'으로 잘못 보이지 않게
    if (gone) throw new Error(`파일을 찾을 수 없습니다: ${gone.file}. 카드나 드라이브 연결을 확인하세요.`);
    const stamp = [VERSION, total, ...jobs.map((j) => (j.file ? `${stampOf(j.file)}|${j.delay || 0}` : '-'))].join('#');
    const cacheOf = (c) => path.join(shotDir(shot), `wave${tag}_ch${c + 1}.json`);
    const cached = () => { try { const j = JSON.parse(fs.readFileSync(cacheOf(ch), 'utf8')); if (j.stamp === stamp) return j.peaks; } catch {} return null; };
    const hit = cached();
    if (hit) return hit;
    const key = `${cacheOf(chans[0])}|${stamp}`;
    if (!running.has(key)) {
      running.set(key, limited(async () => {
        const peaks = chans.map(() => new Uint8Array(total));
        for (const j of jobs) {
          if (!j.file) continue; // 그 조각에는 이 채널 파일이 없다
          (await oneReader(j.file, () => read(ffmpeg, j.file, j.wanted, Math.min(j.frames, total - j.from), { delay: j.delay }))).forEach((p, i) => peaks[i].set(p, j.from));
        }
        const text = peaks.map((p) => Buffer.from(p).toString('base64'));
        fs.mkdirSync(shotDir(shot), { recursive: true });
        text.forEach((t, i) => fs.writeFileSync(cacheOf(chans[i]), JSON.stringify({ stamp, peaks: t })));
        return new Map(chans.map((c, i) => [c, text[i]]));
      }).finally(() => running.delete(key)));
    }
    return (await running.get(key)).get(ch);
  }

  // body { name, ch, restored? = 클립의 복구 결과 연결 } → { frames, peaks(base64, 프레임마다 1바이트, 샷 프레임 0부터) }
  async function waveOf({ name, ch, restored }) {
    const shot = getShot(String(name));
    if (!shot) throw new Error('이 클립의 원본이 지금 빈에 없습니다. 같은 카드·폴더를 불러오세요.');
    ch = Number(ch);
    if (!Number.isInteger(ch) || ch < 0 || ch >= shot.channels.length) throw new Error('이 클립에 그 채널이 없습니다.');
    const total = shot.frames;
    const answer = (peaks) => ({ frames: total, peaks });
    if (restored?.file) {
      // 복구 파일 음성 채널 k = 샷의 쓰는 채널 순서(restored_clip.mjs restoredShot과 같은 규칙). 구간 결과는 그 구간 자리에
      const used = shot.channels.map((c, i) => (c.inputs.length || shot.source === 'file' ? i : -1)).filter((i) => i >= 0), k = used.indexOf(ch);
      if (k < 0) return answer(Buffer.alloc(total).toString('base64'));
      const r = restored.range, from = r && restored.has_video ? r.in : 0, delay = restored.has_video ? 0 : Math.max(0, Math.round(Number(restored.audio_delay_samples) || 0));
      const tag = `_r${crypto.createHash('sha1').update(String(restored.file)).digest('hex').slice(0, 12)}`;
      return answer(await measure(shot, [{ file: path.resolve(String(restored.file)), from, frames: total - from, wanted: [[0, k]], delay }], [ch], total, tag, ch));
    }
    // P2는 채널마다 파일이 따로(연결 클립은 조각마다), 일반 파일은 한 번 읽을 때 모든 채널을 함께 잰다
    let from = 0;
    const jobs = shot.video.map((v, i) => {
      const j = shot.source === 'p2' ? { file: shot.channels[ch].inputs[i] || null, wanted: [[0, 0]] } : { file: v.file, wanted: shot.channels.map((_, c) => fileChannelSource(shot, c)) };
      Object.assign(j, { from, frames: v.frames });
      from += v.frames;
      return j;
    });
    return answer(await measure(shot, jobs, shot.source === 'p2' ? [ch] : shot.channels.map((_, c) => c), total, '', ch));
  }
  return { waveOf };
}
