// 재생 쪽 같은 조건 비교(실험 전용, 사용자 데이터 폴더 대신 out/ 아래에 만든다):
//  1) 연속 디코드 처리량: FilmCraft bench-decode vs FFmpeg(같은 프레임 수, 처음부터, 출력 버림)
//  2) 현재 앱 원본 재생 준비: /api/restore/video가 쓰는 proxyState(표시 변환 필요하면 H.264 다시 인코딩) — 첫 바이트·완성 시간·크기
//  3) 현재 앱 보정 재생(D-094): renderChainPreviewIsolated로 5초 구간, 효과 ON(WB) — 준비 시간
// 사용: node bench_playback.mjs <label> <media> [frames=300]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { inspect } from '../../engine/media_io.mjs';
import { createProject, addSource } from '../../engine/project_store.mjs';
import { sha256File } from '../../engine/hash.mjs';
import { requireTool } from '../../engine/tools.mjs';
import { displaySize, frameInterlace } from '../../engine/video_render.mjs';
import { chainPreviewDisplayFilter, renderChainPreviewIsolated } from '../../engine/chain_preview.mjs';
import { browserPlayable, proxyState } from '../../app/lib/browser_proxy.mjs';
import { FC_CLI } from './fc_session.mjs';

const [label, media, nArg] = process.argv.slice(2);
const N = Number(nArg) || 300;
const assume709 = process.argv.includes('--assume709'); // 색 표기 없는 원본: 사용자가 'BT.709로 간주'를 고른 조건(엔진은 묻지 않고 가정하지 않는다)
const chainOnly = process.argv.includes('--chain-only');
const OUT = path.join(import.meta.dirname, 'out', label);
fs.mkdirSync(OUT, { recursive: true });
const res = { label, media, frames: N };
const save = () => fs.writeFileSync(path.join(OUT, chainOnly ? 'playback_chain_assume709.json' : 'playback.json'), JSON.stringify(res, null, 1));
const timed = (file, args) => new Promise((resolve) => {
  const t0 = performance.now();
  const p = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  p.on('close', (code) => resolve({ code, ms: Math.round(performance.now() - t0), out: out.slice(-400) }));
});
res.sha256_before = await sha256File(media);
const info = await inspect(media), v = info.video[0];

// 1) 연속 디코드
if (!chainOnly) res.decode = {
  filmcraft: await timed(FC_CLI, ['bench-decode', media, '--frames', String(N)]),
  ffmpeg: await timed(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', media, '-map', `0:${v.index}`, '-frames:v', String(N), '-f', 'null', '-']),
  ffmpeg_rawpipe: await timed(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', media, '-map', `0:${v.index}`, '-frames:v', String(N), '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'NUL']),
};
if (!chainOnly) res.decode.ffmpeg.fps = +(N / (res.decode.ffmpeg.ms / 1000)).toFixed(1);
if (!chainOnly) res.decode.ffmpeg_rawpipe.fps = +(N / (res.decode.ffmpeg_rawpipe.ms / 1000)).toFixed(1);
save();

// 2) 원본 재생 준비(현재 앱 /api/restore/video와 같은 판단·같은 함수)
if (!chainOnly) {
  const il = await frameInterlace(media);
  const size = displaySize(v.width, v.height, 1280);
  const identity = !il.interlaced && !size.scaled && v.color_range !== 'pc' && !v.pix_fmt?.startsWith('yuvj') && await browserPlayable(requireTool('ffprobe'), media);
  const displayFilter = identity ? undefined : chainPreviewDisplayFilter(v, il, size);
  const cache = path.join(OUT, 'restore-video');
  fs.rmSync(cache, { recursive: true, force: true });
  const t0 = performance.now();
  const st = await proxyState({ id: 'exp', proxy: media, displayFilter }, cache, { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') });
  const r = { identity, displayFilter: displayFilter || null, state_ms: Math.round(performance.now() - t0) };
  if (st?.file) { r.reencoded = false; r.file_is_source = st.file === media; }
  else if (st?.tmp) {
    r.reencoded = true;
    let first = null;
    const poll = setInterval(() => { try { if (first == null && fs.statSync(st.tmp).size >= 512 * 1024) first = Math.round(performance.now() - t0); } catch {} }, 50);
    const out = await st.job;
    clearInterval(poll);
    r.first_512kb_ms = first; r.total_ms = Math.round(performance.now() - t0); r.bytes = out ? fs.statSync(out).size : null;
    r.media_seconds = info.duration; r.realtime_x = r.total_ms ? +((info.duration * 1000) / r.total_ms).toFixed(2) : null;
    if (out) fs.rmSync(out, { force: true });
  }
  res.playback_proxy = r;
  save();
}

// 3) 보정 재생 미리보기(작업 구간 5초, WB +20). 앱과 같은 함수·같은 폭 960
{
  const project = createProject(label);
  await addSource(project, media, { info, sha256: res.sha256_before });
  const clip = project.clips[0], total = clip.out_frame_exclusive;
  const w = clip.filters.find((x) => x.id === 'white_balance'); w.enabled = true; w.params = { ...w.params, temperature: 20, ...(assume709 ? { assume_color: 'bt709' } : {}) };
  const count = Math.min(total, Math.round((5 * v.fps_num) / v.fps_den));
  const start = Math.max(0, Math.floor(total / 2) - (count >> 1));
  const output = path.join(OUT, 'chain_preview.mp4');
  const t0 = performance.now();
  let firstProgress = null;
  try {
    const r = await renderChainPreviewIsolated(project, { start, count, output, maxWidth: 960, info, onProgress: (p) => { if (firstProgress == null && p > 0) firstProgress = Math.round(performance.now() - t0); } });
    res.chain_preview = { ok: true, frames: count, seconds: +(count * v.fps_den / v.fps_num).toFixed(2), ms: Math.round(performance.now() - t0), first_progress_ms: firstProgress, bytes: fs.statSync(output).size, realtime_x: +((count * v.fps_den / v.fps_num) * 1000 / (performance.now() - t0)).toFixed(3), result: { ...r, warnings: r?.warnings?.length } };
  } catch (e) {
    res.chain_preview = { ok: false, code: e.code, error: e.message, ms: Math.round(performance.now() - t0) };
  }
  fs.rmSync(output, { force: true });
}
res.sha256_after = await sha256File(media);
res.source_unchanged = res.sha256_after === res.sha256_before;
save();
console.log(JSON.stringify(res, null, 1));
process.exit(0);
