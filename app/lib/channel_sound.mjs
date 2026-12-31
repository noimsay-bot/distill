// CH5 이후 채널에 소리가 있는지(D-162) — 편집 타임라인이 소리 없는 채널의 줄을 숨길 때 쓴다.
// P2 녹화기(AJ-HPM200E)로 받은 클립은 8채널이 모두 무음이어도 음성 파일이 8개다.
// 측정만 하며 원본은 읽기만 하고, 잰 값은 샷 작업 폴더에 남긴다. 출력 배치에는 쓰지 않는다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { oneReader, yieldDisk } from './disk_turn.mjs';
import { fileChannelSource } from './library.mjs';

export const BASE_ROWS = 4; // CH1~CH4 줄은 소리가 없어도 늘 보인다
// 100ms 크기가 한 번이라도 이 값 이상이면 소리가 있다. 평균이나 분위로 보면 잠깐 난 소리를 놓치고 숨기게 된다.
// 마이크가 없는 입력의 쉬익 소리가 −68.5dBFS였다(D-139).
export const SOUND_DB = -65;
const VERSION = 1, SR = 48000, WIN = SR / 10, MIN_POWER = 10 ** (SOUND_DB / 10);

// 한 파일의 여러 채널 — wanted: [[음성 스트림 순번, 그 스트림 안 채널]] → 채널마다 소리가 있는가.
// 흘려 읽고, 모든 채널에서 소리를 찾으면 거기서 멈춘다(채널이 다 쓰인 긴 파일을 끝까지 읽지 않는다)
export function findSound(ffmpeg, file, wanted) {
  // 채널마다 모노로 골라(섞지 않음) 순서대로 나란히 놓는다
  const n = wanted.length;
  const fc = wanted.map(([k, c], i) => `[0:a:${k}]pan=mono|c0=c${c},aformat=sample_fmts=s16:sample_rates=${SR}[c${i}]`);
  if (n > 1) fc.push(`${wanted.map((_, i) => `[c${i}]`).join('')}amerge=inputs=${n}[out]`);
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-filter_complex', fc.join(';'), '-map', n > 1 ? '[out]' : '[c0]', '-f', 's16le', '-c:a', 'pcm_s16le', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const loud = wanted.map(() => false), sum = new Float64Array(n), size = 2 * n;
    let m = 0, rest = null, err = '', found = false;
    const window = () => {
      for (let j = 0; j < n; j++) { if (sum[j] / m >= MIN_POWER) loud[j] = true; sum[j] = 0; }
      m = 0;
      if (!found && loud.every(Boolean)) { found = true; p.kill(); }
    };
    p.stdout.on('data', (d) => {
      if (found) return;
      const b = rest ? Buffer.concat([rest, d]) : d, end = b.length - (b.length % size);
      for (let o = 0; o < end && !found; o += size) {
        for (let j = 0; j < n; j++) { const v = b.readInt16LE(o + 2 * j) / 32768; sum[j] += v * v; }
        if (++m === WIN) window();
      }
      rest = end < b.length ? b.subarray(end) : null;
    });
    yieldDisk(p); // 화면이 기다리는 동안 쉰다(D-178)
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (!found && code !== 0) return reject(new Error(`음성 채널을 읽지 못했습니다(${path.basename(file)}): ${err.trim().slice(0, 200)}`));
      if (m && !found) window();
      resolve(loud);
    });
  });
}

// getShot(name) → 빈의 샷, shotDir(shot) → 샷 작업 폴더
export function createChannelSoundService({ getShot, shotDir, ffmpeg, find = findSound }) {
  const running = new Map(); // 샷 key → 재는 중인 Promise
  const stampOf = (f) => { const s = fs.statSync(f); return `${path.resolve(f)}|${s.size}|${Math.round(s.mtimeMs)}`; };

  async function measure(shot, chans) {
    // 읽을 것: P2는 채널마다 파일이 따로(연결 클립은 조각마다), 일반 파일은 파일마다 여러 채널을 한 번에
    const jobs = shot.source === 'p2'
      ? chans.flatMap((c) => shot.channels[c].inputs.filter(Boolean).map((file) => ({ file, chans: [c], wanted: [[0, 0]] })))
      : shot.video.map((v) => ({ file: v.file, chans, wanted: chans.map((c) => fileChannelSource(shot, c)) }));
    const gone = jobs.find((j) => !fs.existsSync(j.file));
    // 카드를 뺐는데 '소리 없음'으로 잘못 숨기지 않게
    if (gone) throw new Error(`파일을 찾을 수 없습니다: ${gone.file}. 카드나 드라이브 연결을 확인하세요.`);
    const stamp = [VERSION, ...jobs.map((j) => stampOf(j.file))].join('#'), cache = path.join(shotDir(shot), 'channel_sound.json');
    try { const j = JSON.parse(fs.readFileSync(cache, 'utf8')); if (j.stamp === stamp) return j.sound; } catch {}
    const sound = new Set();
    // 네 개씩 함께 읽는다(P2 한 클립의 CH5~CH8). 다른 조각에서 이미 소리를 찾은 채널은 건너뛴다
    const left = [...jobs];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let j; (j = left.shift());) {
        if (j.chans.every((c) => sound.has(c))) continue;
        (await oneReader(j.file, () => find(ffmpeg, j.file, j.wanted))).forEach((yes, i) => { if (yes) sound.add(j.chans[i]); });
      }
    }));
    const list = [...sound].sort((a, b) => a - b);
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, JSON.stringify({ stamp, sound: list }));
    return list;
  }

  // → { sound: [소리가 있는 채널 번호(0부터), CH5 이후만] }
  async function soundOf(name) {
    const shot = getShot(name);
    if (!shot) throw new Error('이 클립의 원본이 지금 빈에 없습니다. 같은 카드·폴더를 불러오세요.');
    const chans = shot.channels.map((_, c) => c).filter((c) => c >= BASE_ROWS);
    if (!chans.length) return { sound: [] };
    if (!running.has(shot.key)) running.set(shot.key, measure(shot, chans).finally(() => running.delete(shot.key)));
    return { sound: await running.get(shot.key) };
  }
  return { soundOf };
}
