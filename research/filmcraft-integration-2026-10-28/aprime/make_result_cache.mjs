// A′ 비교안 "결과 파일 캐시": 기존 복구 체인 결과(사이드카 restored 모드와 같은 계산)를 무손실 FFV1 MKV로 한 번 써 두고,
// FilmCraft에는 그 파일을 원본 모드(orig)로 공급한다. 원본 파일은 읽기만 한다. 결과는 미리보기 전용 캐시이며 원본을 대체하지 않는다.
// 사용: node make_result_cache.mjs <label> [start=0] [count=전체]
// 출력: work/rescache/<label>.<fx>.mkv, work/manifests/<label>.rescache.ffsrc, out/rescache/<label>.json
//       (무손실 확인: 몇 프레임을 다시 디코드해 사이드카가 준 결과 바이트와 SHA-256 대조)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { startSidecar, Conn } from './client.mjs';
import { requireTool } from '../../../engine/tools.mjs';
import { sha256File } from '../../../engine/hash.mjs';
import { decodeFrames } from '../../../engine/video_render.mjs';
import { inspect } from '../../../engine/media_io.mjs';

const [label, startArg = '0', countArg] = process.argv.slice(2);
const W = import.meta.dirname;
const media = JSON.parse(fs.readFileSync(path.join(W, 'work', 'media.json'), 'utf8'))[label];
const restoredManifest = JSON.parse(fs.readFileSync(path.join(W, 'work', 'manifests', `${label}.restored.ffsrc`), 'utf8'));
const start = Number(startArg), count = countArg ? Number(countArg) : media.frames - start;
const before = await sha256File(media.file);
const sc = await startSidecar({}, 0);
const conn = await new Conn(sc.port, sc.token).connect();
const t0 = performance.now();
const o = (await conn.req({ op: 'open', path: media.file, mode: 'restored', project: media.project, assume709: media.assume709 })).head;
if (!o.ok) throw new Error(o.error);
const d = o.info;
const fx = crypto.createHash('sha1').update(fs.readFileSync(media.project)).digest('hex').slice(0, 12);
const dir = path.join(W, 'work', 'rescache'); fs.mkdirSync(dir, { recursive: true });
const out = path.join(dir, `${label}.${fx}.mkv`);
const fo = { tt: 'tt', bb: 'bb', tb: 'tb', bt: 'bt', progressive: 'progressive' }[d.field_order] ?? (d.interlaced ? (d.top_field_first ? 'tt' : 'bb') : 'progressive');
// 입력 쪽에도 같은 색 표기를 준다. 안 주면 FFmpeg 필터 그래프가 출력 표기에 맞춰 몰래 색 변환을 넣는다(첫 시도에서 Y 235→231로 확인).
const ctag = [...(d.color_space ? ['-colorspace', d.color_space] : []), ...(d.color_primaries ? ['-color_primaries', d.color_primaries] : []), ...(d.color_transfer ? ['-color_trc', d.color_transfer] : []), '-color_range', 'tv'];
const args = ['-v', 'error', '-nostdin', '-y',
  '-f', 'rawvideo', ...ctag, '-pix_fmt', d.pix_fmt, '-s', `${d.width}x${d.height}`, '-framerate', `${d.fps_num}/${d.fps_den}`, '-i', 'pipe:0',
  '-ss', String((start * d.fps_den) / d.fps_num), '-t', String((count * d.fps_den) / d.fps_num), '-i', media.file,
  '-map', '0:v:0', '-map', '1:a?', '-c:v', 'ffv1', '-level', '3', '-g', '1', '-slicecrc', '1',
  '-field_order', fo, ...ctag,
  '-aspect', `${(d.width * d.par[0]) / d.par[1]}:${d.height}`,
  '-c:a', 'pcm_s16le', out];
const ff = spawn(requireTool('ffmpeg'), args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
let ferr = ''; ff.stderr.on('data', (x) => (ferr += x));
const done = new Promise((r) => ff.on('close', r));
const hashes = new Map(); const checkAt = new Set([start, start + (count >> 1), start + count - 1]);
let procMs = 0, applied = null;
for (let n = start; n < start + count; n++) {
  const r = await conn.req({ op: 'frame', handle: o.handle, n });
  if (!r.head.ok) throw new Error(r.head.error);
  procMs += r.head.timing?.process ?? 0; applied = r.head.applied;
  if (checkAt.has(n)) hashes.set(n, crypto.createHash('sha256').update(r.body).digest('hex'));
  if (!ff.stdin.write(r.body)) await new Promise((res) => ff.stdin.once('drain', res));
}
ff.stdin.end();
const code = await done;
const buildMs = Math.round(performance.now() - t0);
conn.close(); sc.stop();
// 무손실 확인: 결과 파일에서 같은 프레임을 다시 디코드해 바이트 대조
const oi = await inspect(out), ov = oi.video[0];
const check = [];
for (const [n, h] of hashes) {
  const { frames: [buf] } = await decodeFrames(out, ov, n - start, 1);
  check.push({ n, identical: crypto.createHash('sha256').update(buf).digest('hex') === h });
}
const manifest = { aprime_ffsrc: 1, sidecar: restoredManifest.sidecar, path: out, mode: 'orig', project: null, assume709: false, display_color_assumption: restoredManifest.display_color_assumption, result_cache_of: { source: media.file, project: media.project, fx, start, count } };
fs.writeFileSync(path.join(W, 'work', 'manifests', `${label}.rescache.ffsrc`), JSON.stringify(manifest));
const res = { label, out, ffmpeg_code: code, ffmpeg_err: ferr.slice(-400), start, count, applied, build_ms: buildMs, per_frame_ms: +(buildMs / count).toFixed(1), process_ms_total: Math.round(procMs), bytes: fs.statSync(out).size,
  output: { codec: ov.codec, pix_fmt: ov.pix_fmt, field_order: ov.field_order, sar: ov.sample_aspect_ratio, fps: `${ov.fps_num}/${ov.fps_den}`, color: [ov.color_range, ov.color_space, ov.color_primaries, ov.color_transfer], audio: oi.audio.map((a) => `${a.codec} ${a.channels}ch ${a.sample_rate}`), frames: Math.round((oi.duration * ov.fps_num) / ov.fps_den) },
  lossless_check: check, source_unchanged: (await sha256File(media.file)) === before };
fs.mkdirSync(path.join(W, 'out', 'rescache'), { recursive: true });
fs.writeFileSync(path.join(W, 'out', 'rescache', `${label}.json`), JSON.stringify(res, null, 1));
console.log(JSON.stringify(res, null, 1));
setTimeout(() => process.exit(0), 1500).unref();
