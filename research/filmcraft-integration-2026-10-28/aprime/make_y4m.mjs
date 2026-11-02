// 컴파일 없이 쓸 수 있는 A′ 변형(파일 경계): FFmpeg가 디코드한 원래 Y'CbCr 평면을 Y4M(무압축)으로, 각 음성 스트림을 WAV로 써서
// FilmCraft 0.13.0 GUI가 읽게 한다. 결과 파일 캐시(make_result_cache.mjs의 FFV1 MKV)도 같은 방법으로 넘길 수 있다.
// Y4M에 남지 않는 것(필드 순서·TC·색 행렬 표기·별도 음성 묶음)은 옆 JSON에 그대로 적어 둔다 — FilmCraft가 그 값을 쓰지는 않는다.
// 사용: node make_y4m.mjs <label> <orig|rescache> [start=0] [count=전체]
// 출력: work/y4m/<label>.<kind>.y4m, .a<i>.wav, .json(바이트 대조 포함)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { requireTool } from '../../../engine/tools.mjs';
import { inspect } from '../../../engine/media_io.mjs';
import { sha256File } from '../../../engine/hash.mjs';
import { decodeFrames, frameInterlace } from '../../../engine/video_render.mjs';

const [label, kind = 'orig', startArg = '0', countArg] = process.argv.slice(2);
const W = import.meta.dirname;
const media = JSON.parse(fs.readFileSync(path.join(W, 'work', 'media.json'), 'utf8'))[label];
const src = kind === 'rescache' ? JSON.parse(fs.readFileSync(path.join(W, 'work', 'manifests', `${label}.rescache.ffsrc`), 'utf8')).path : media.file;
const info = await inspect(src), v = info.video[0];
const total = Math.round((info.duration * v.fps_num) / v.fps_den);
const start = Number(startArg), count = countArg ? Number(countArg) : total - start;
const before = await sha256File(media.file);
const dir = path.join(W, 'work', 'y4m'); fs.mkdirSync(dir, { recursive: true });
const base = path.join(dir, `${label}.${kind}${start || countArg ? `.${start}_${count}` : ''}`);
const run = (args) => new Promise((resolve) => { const p = spawn(requireTool('ffmpeg'), args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let e = ''; p.stderr.on('data', (d) => (e += d)); p.on('close', (c) => resolve({ code: c, err: e.slice(-400) })); });
const ss = start ? ['-ss', String((start * v.fps_den) / v.fps_num)] : [];
const t0 = performance.now();
// 같은 픽셀 형식 그대로(-pix_fmt 원래 값), 프레임 수 고정. 색 표기를 입력 그대로 두어 FFmpeg가 변환을 끼우지 않게 한다
const rv = await run(['-v', 'error', '-nostdin', '-y', ...ss, '-i', src, '-map', `0:${v.index}`, '-frames:v', String(count), '-fps_mode', 'passthrough', '-pix_fmt', v.pix_fmt, '-strict', '-1', '-f', 'yuv4mpegpipe', `${base}.y4m`]);
const wavs = [];
for (const [i, a] of info.audio.entries()) {
  const out = `${base}.a${i}.wav`;
  const r = await run(['-v', 'error', '-nostdin', '-y', ...ss, '-i', src, '-map', `0:${a.index}`, '-t', String((count * v.fps_den) / v.fps_num), '-c:a', 'pcm_s16le', out]);
  wavs.push({ file: out, code: r.code, channels: a.channels, sample_rate: a.sample_rate });
}
const writeMs = Math.round(performance.now() - t0);
// 바이트 대조: Y4M의 프레임 평면 == 현재 엔진 decodeFrames 결과(같은 원본·같은 프레임)
const y = fs.openSync(`${base}.y4m`, 'r');
const head = Buffer.alloc(4096); fs.readSync(y, head, 0, 4096, 0);
const hdrEnd = head.indexOf(10);
const header = head.subarray(0, hdrEnd).toString();
const { frames: [probe], f } = await decodeFrames(src, v, start, 1);
const fsz = probe.length, frameLine = 6; // 'FRAME\n'
const check = [];
for (const k of [0, count >> 1, count - 1]) {
  const { frames: [ref] } = await decodeFrames(src, v, start + k, 1);
  const b = Buffer.alloc(fsz); fs.readSync(y, b, 0, fsz, hdrEnd + 1 + k * (frameLine + fsz) + frameLine);
  check.push({ k, n: start + k, identical: crypto.createHash('sha256').update(b).digest('hex') === crypto.createHash('sha256').update(ref).digest('hex') });
}
fs.closeSync(y);
const il = await frameInterlace(src);
const res = { label, kind, src, start, count, y4m: `${base}.y4m`, y4m_header: header, y4m_bytes: fs.statSync(`${base}.y4m`).size, wavs, write_ms: writeMs, ffmpeg_code: rv.code, ffmpeg_err: rv.err,
  not_carried_by_y4m: { field_order: v.field_order, interlaced: il.interlaced, top_field_first: il.top_field_first ?? null, timecode: info.timecode ?? null, color: [v.color_range, v.color_space, v.color_primaries, v.color_transfer], audio_streams: info.audio.length },
  byte_check: check, frame_bytes: fsz, plane_format: f?.pix_fmt ?? v.pix_fmt, source_unchanged: (await sha256File(media.file)) === before };
fs.writeFileSync(`${base}.json`, JSON.stringify(res, null, 1));
console.log(JSON.stringify(res, null, 1));
