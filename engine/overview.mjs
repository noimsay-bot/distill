// 타임라인 표시용 개요: 클립 전체 음성 파형(채널 1, 화면용으로 낮은 샘플레이트) + 영상 썸네일 몇 장.
// 표시 전용이다 — 처리·렌더에는 쓰지 않는다. 외부 프로세스는 낮은 우선순위(D-086): 첫 화면·보정 미리보기에 CPU를 양보
import fs from 'node:fs';
import path from 'node:path';
import { waveformPeaks } from './audio.mjs';
import { requireTool, run } from './tools.mjs';
import { sourceAudioPath } from './media_io.mjs';

// 큰 파일(big 넘음)은 음성만 뽑아도 파일 전체를 읽는다(14GB면 수십 초) — chunkSec씩 나눠, 조각 사이마다 turn()으로 사용자 조작에 양보한다(D-131)
export async function buildOverview(src, info, outDir, { thumbs = 12, buckets = 2000, signal, turn = null, chunkSec = 60, big = 1024 ** 3 } = {}) {
  const ffmpeg = requireTool('ffmpeg');
  fs.mkdirSync(outDir, { recursive: true });
  const duration = info.duration || 0;
  const result = { duration, peaks: null, thumbs: [] };
  const heavy = fs.statSync(src.path).size > big;
  // 파형과 썸네일을 동시에, 썸네일은 4개씩 병렬로 뽑는다(순서대로 하나씩이면 4K에서 수 초).
  const wave = (async () => {
    if (info.audio.length && duration > chunkSec && fs.statSync(sourceAudioPath(src)).size > big) {
      const ch = info.audio[0].channels || 1, n = Math.round(duration * 4000);
      const xs = Array.from({ length: ch }, () => new Float32Array(n));
      for (let t = 0; t < duration; t += chunkSec) {
        await turn?.();
        const r = await run(ffmpeg, ['-v', 'error', '-nostdin', '-ss', String(t), '-i', sourceAudioPath(src), '-t', String(chunkSec), '-map', '0:a:0', '-ar', '4000', '-f', 'f32le', '-c:a', 'pcm_f32le', '-'], { binary: true, signal, background: true });
        if (r.code !== 0) return;
        const all = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + (r.stdout.length & ~3))), o = t * 4000, m = Math.min(Math.floor(all.length / ch), n - o);
        for (let c = 0; c < ch; c++) for (let i = 0; i < m; i++) xs[c][o + i] = all[i * ch + c];
      }
      result.channel_peaks = xs.map((x) => waveformPeaks(x, buckets));
      result.peaks = result.channel_peaks[0];
    } else if (info.audio.length) {
      // 4kHz로 줄여 채널별 파형만 얻는다(채널 수는 그대로 — P2 4채널이면 4개)
      const ch = info.audio[0].channels || 1;
      await turn?.();
      const r = await run(ffmpeg, ['-v', 'error', '-nostdin', '-i', sourceAudioPath(src), '-map', '0:a:0', '-ar', '4000', '-f', 'f32le', '-c:a', 'pcm_f32le', '-'], { binary: true, signal, background: true });
      if (r.code === 0) {
        const all = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.length));
        const n = Math.floor(all.length / ch);
        result.channel_peaks = Array.from({ length: ch }, (_, c) => {
          const x = new Float32Array(n);
          for (let i = 0; i < n; i++) x[i] = all[i * ch + c];
          return waveformPeaks(x, buckets);
        });
        result.peaks = result.channel_peaks[0];
      }
    }
  })();
  const shots = (async () => {
    if (!info.video.length || !(duration > 0)) return;
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < thumbs; i = next++) {
        const t = ((i + 0.5) / thumbs) * duration;
        await turn?.();
        const file = path.join(outDir, `thumb_${i}.jpg`);
        const r = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-ss', t.toFixed(3), '-i', src.path, '-frames:v', '1', '-vf', 'scale=-2:72', '-q:v', '5', file], { signal, background: true });
        if (r.code === 0 && fs.existsSync(file)) result.thumbs.push({ index: i, time: t, file });
      }
    };
    await Promise.all(Array.from({ length: Math.min(heavy ? 1 : 4, thumbs) }, worker));
    result.thumbs.sort((x, y) => x.index - y.index);
  })();
  await Promise.all([wave, shots]);
  return result;
}
