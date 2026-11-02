// 표시 프록시: 예전(앞에서부터 전체 변환) 대 구간 변환(D-106) — 같은 원본·같은 PC·같은 변환 인수, 5회 중앙값.
// 사용: node bench.mjs --media <원본> --data <시험 서버 LOCALAPPDATA> --port 4330 [--at 150]
// 예전 = 서버와 같은 ffmpeg 인수로 전체 변환을 돌려 -progress의 out_time이 --at초에 닿는 시각(그 전에는 그 위치로 이동 불가).
// 구간 = 캐시를 비우고 실행 중인 서버에 ?seg=v·a&i=(--at 구간)을 동시에 요청해 둘 다 받을 때까지(첫 화면은 i=0).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chainPreviewDisplayFilter } from '../../engine/chain_preview.mjs';
import { inspect } from '../../engine/media_io.mjs';
import { displaySize, frameInterlace } from '../../engine/video_render.mjs';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const MEDIA = arg('media'), DATA = arg('data'), PORT = Number(arg('port', 4330)), AT = Number(arg('at', 150)), N = Number(arg('n', 5));
const FF = process.env.NRS_FFMPEG || 'C:/Program Files/Shotcut/ffmpeg.exe';
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const BASE = `http://127.0.0.1:${PORT}`;
// 서버(browser_proxy.mjs)와 같은 변환 인수: 편집 = 540p ultrafast CRF24, 복구 = 표시 필터 veryfast CRF15
const LEGACY = {
  edit: ['-vf', 'scale=-2:540:flags=fast_bilinear,format=yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '4', '-crf', '24', '-g', '15', '-fps_mode', 'passthrough'],
  restore: ['-vf', null, '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '4', '-crf', '15', '-color_range', 'tv', '-g', '15', '-fps_mode', 'passthrough'],
};
function legacyReach(kind) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let first = null, reach = null;
    const p = spawn(FF, ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-i', MEDIA, '-map', '0:v:0', '-map', '0:a:0?', ...LEGACY[kind], '-c:a', 'aac', '-ac', '2', '-b:a', '128k', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '500000', '-f', 'mp4', 'NUL'], { windowsHide: true });
    p.stdout.on('data', (d) => {
      for (const m of String(d).matchAll(/out_time_us=(\d+)/g)) {
        const t = Number(m[1]) / 1e6;
        if (first === null && t > 0) first = performance.now() - t0;
        if (reach === null && t >= AT) { reach = performance.now() - t0; p.kill(); }
      }
    });
    p.on('close', () => resolve({ first_ms: Math.round(first), reach_ms: Math.round(reach) }));
  });
}
async function segTimes(kind) {
  const url = kind === 'edit' ? '/api/proxy/long' : '/api/restore/video?sha=bench';
  const cache = path.join(DATA, 'NewsEditor', kind === 'edit' ? 'preview' : 'restore-video');
  for (const d of fs.readdirSync(cache)) if (d.endsWith('seg-v1')) fs.rmSync(path.join(cache, d), { recursive: true, force: true });
  const sep = url.includes('?') ? '&' : '?';
  const info = await (await fetch(`${BASE}${url}${sep}seg=info`)).json();
  const get = async (i) => { const t = performance.now(); await Promise.all(['v', 'a'].map((k) => fetch(`${BASE}${url}${sep}seg=${k}&i=${i}`).then((r) => r.arrayBuffer()))); return Math.round(performance.now() - t); };
  const first = await get(0);
  await new Promise((r) => setTimeout(r, 6000)); // 앞 구간의 미리 바꾸기가 끝나게(같은 조건: 대기열 비움)
  const seek = await get(Math.floor(AT / ((info.seg_frames * info.fps_den) / info.fps_num)));
  return { first_ms: first, seek_ms: seek };
}
// 복구 원본 표시 필터 = 서버(restore_api.mjs)와 같은 계산
{ const v = (await inspect(MEDIA)).video[0]; LEGACY.restore[1] = chainPreviewDisplayFilter(v, await frameInterlace(MEDIA), displaySize(v.width, v.height, 1280)); }
const out = { media: MEDIA, at: AT, n: N, legacy: {}, seg: {} };
for (const kind of ['edit', 'restore']) {
  const L = [], S = [];
  for (let r = 0; r < N; r++) { L.push(await legacyReach(kind)); S.push(await segTimes(kind)); await new Promise((x) => setTimeout(x, 6000)); }
  out.legacy[kind] = { first_ms: med(L.map((x) => x.first_ms)), reach_ms: med(L.map((x) => x.reach_ms)), runs: L };
  out.seg[kind] = { first_ms: med(S.map((x) => x.first_ms)), seek_ms: med(S.map((x) => x.seek_ms)), runs: S };
}
fs.writeFileSync(new URL('./bench-result.json', import.meta.url), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ legacy: Object.fromEntries(Object.entries(out.legacy).map(([k, v]) => [k, { first_ms: v.first_ms, reach_ms: v.reach_ms }])), seg: Object.fromEntries(Object.entries(out.seg).map(([k, v]) => [k, { first_ms: v.first_ms, seek_ms: v.seek_ms }])) }));
