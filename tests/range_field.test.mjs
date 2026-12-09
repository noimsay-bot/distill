// D-138: P2 AVC-Intra의 '전체 범위' 꼬리표(값은 방송 범위)를 방송 범위로 읽기 — 엔진·복구 표시·원본 모니터(옮겨 담기)·내보내기(melt).
// 실제 카드처럼 H.264 AVC-Intra 50에 video_full_range_flag=1을 단 원본을 만들어, 값이 눌리지 않고 꼬리표만 고쳐지는지 본다.
// 옮겨 담은 원본은 화면이 첫 필드로 그린다(manifest.fields), 다 만든 전체 프록시가 있어도 옮겨 담기를 쓴다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { avcIntraFullFile, serveProxy } from '../app/lib/browser_proxy.mjs';
import { buildProject, exportXdcam } from '../app/lib/project.mjs';
import { probeSegSource, segArgs, segDir, segManifest } from '../app/lib/proxy_segments.mjs';
import { shotXml } from '../app/lib/shotxml.mjs';
import { chainPreviewDisplayFilter } from '../engine/chain_preview.mjs';
import { avcIntraFullTag, inspect } from '../engine/media_io.mjs';
import { requireTool } from '../engine/tools.mjs';

let dir, ffmpeg, ffprobe;
const ff = (args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true, maxBuffer: 1 << 30 });
const probe = (f, e) => execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', e, '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim();
const md5s = (f, n) => ff(['-i', f, '-map', '0:v:0', ...(n ? ['-frames:v', String(n)] : []), '-f', 'framemd5', '-']).toString().split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').at(-1).trim());
// 프레임 하나의 밝기(Y) 값 분위수 — 10bit는 8bit 눈금으로
const yPct = (f, at, bits) => {
  const raw = ff(['-ss', String(at), '-i', f, '-frames:v', '1', '-vf', `extractplanes=y${bits > 8 ? ',format=gray16le' : ''}`, '-f', 'rawvideo', '-']);
  const n = bits > 8 ? raw.length / 2 : raw.length, v = new Float64Array(n);
  for (let i = 0; i < n; i++) v[i] = bits > 8 ? raw.readUInt16LE(i * 2) / 256 : raw[i]; // gray16le는 16bit 눈금
  v.sort();
  return (p) => v[Math.floor(p * (n - 1))];
};
const FRAMES = 60;
const mk = {};

before(() => {
  ffmpeg = requireTool('ffmpeg'); ffprobe = requireTool('ffprobe');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-range-'));
  // 카드와 같은 AVC-Intra 50(1440×1080 10bit, TFF). 값은 방송 범위(testsrc2는 16~235 눈금), 꼬리표만 '전체 범위'(카메라와 같음)
  const plain = path.join(dir, 'plain.mxf');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1440x1080:rate=30000/1001', '-frames:v', String(FRAMES), '-vf', 'format=yuv420p10le,setfield=tff', '-c:v', 'libx264', '-x264-params', 'avcintra-class=50:tff=1', '-f', 'mxf', plain]);
  mk.full = path.join(dir, 'full.mxf');
  ff(['-i', plain, '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'h264_metadata=video_full_range_flag=1', '-color_range', 'pc', '-f', 'mxf', mk.full]);
  mk.plain = plain;
  // 긴 GOP H.264에 전체 범위 꼬리표 — 진짜 전체 범위일 수 있으므로 그대로 둔다
  mk.gop = path.join(dir, 'gop.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30000/1001', '-frames:v', '30', '-vf', 'format=yuvj420p', '-c:v', 'libx264', '-color_range', 'pc', mk.gop]);
});
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test('RNG-1 AVC-Intra의 전체 범위 꼬리표만 방송 범위로 읽는다(엔진·복구 표시)', async () => {
  assert.equal(probe(mk.full, 'stream=color_range'), 'pc', '시험 원본은 카드처럼 전체 범위 꼬리표');
  assert.equal(avcIntraFullTag('h264', 'High 10 Intra', 'pc'), true);
  assert.equal(avcIntraFullTag('h264', 'High 4:2:2 Intra', 'pc'), true);
  assert.equal(avcIntraFullTag('h264', 'High 10 Intra', 'tv'), false);
  assert.equal(avcIntraFullTag('h264', 'High', 'pc'), false, '긴 GOP H.264의 전체 범위는 그대로');
  const info = await inspect(mk.full);
  assert.equal(info.video[0].color_range, 'tv');
  assert.equal(info.video[0].color_range_tag, 'pc', '원래 꼬리표는 남긴다');
  assert.ok(info.warnings.some((w) => w.code === 'RANGE_TAG_IGNORED'));
  const g = await inspect(mk.gop);
  assert.equal(g.video[0].color_range, 'pc');
  assert.ok(!g.warnings.some((w) => w.code === 'RANGE_TAG_IGNORED'));
  // 복구 비교 화면의 표시 변환은 방송 범위 입력으로(예전에는 전체 범위로 읽어 16~235로 눌렀다 — 검정이 뜸)
  const vf = chainPreviewDisplayFilter(info.video[0], { interlaced: true, top_field_first: true }, { width: 1280, height: 720, scaled: true });
  assert.match(vf, /in_range=tv:out_range=tv/);
  assert.equal(await avcIntraFullFile(ffprobe, mk.full), true);
  assert.equal(await avcIntraFullFile(ffprobe, mk.plain), false);
});

test('RNG-2 원본 모니터 옮겨 담기: 꼬리표만 방송 범위, 화소는 비트까지 같음, 첫 필드 안내', async () => {
  const shot = { id: 'r', proxy: mk.full }, info = await probeSegSource(ffprobe, shot);
  assert.equal(info.direct, true);
  assert.equal(info.limited, true);
  assert.equal(segManifest(info).fields, 'tff', '화면이 위 필드로 그린다');
  const vo = path.join(dir, 'seg.v.mp4');
  execFileSync(ffmpeg, segArgs(shot, info, 0, vo, null), { windowsHide: true });
  assert.equal(probe(vo, 'stream=color_range'), 'tv');
  assert.deepEqual(md5s(vo), md5s(mk.full, FRAMES), '프레임 화소가 원본과 같다');
  // 꼬리표를 고친 구간은 예전 구간과 다른 폴더
  const base = path.join(dir, 'r_1_preview.mp4');
  const plainInfo = await probeSegSource(ffprobe, { id: 'p', proxy: mk.plain });
  assert.equal(plainInfo.limited, false);
  assert.notEqual(segDir(shot, dir, base, info), segDir(shot, dir, base, { ...info, limited: false }));
  // 다시 압축하는 길(브라우저가 옮겨 담은 형식을 못 열 때)도 값은 그대로 꼬리표만 방송 범위
  const nd = await probeSegSource(ffprobe, shot, { direct: false });
  const args = segArgs(shot, nd, 0, path.join(dir, 'nd.v.mp4'), null);
  assert.ok(args.some((a) => /setparams=range=tv,scale=/.test(a)));
});

test('RNG-4 다 만든 전체 프록시(다시 압축)가 있어도 옮겨 담을 수 있는 원본은 옮겨 담는다', async () => {
  const shots = { o: { id: 'o_orig', proxy: mk.full } }, cache = path.join(dir, 'http');
  const srv = http.createServer((req, res) => serveProxy(req, res, shots[new URL(req.url, 'http://x').pathname.slice(1)], cache, { ffmpeg, ffprobe }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    // 화면이 안내 요청에 실패해 이 주소를 통째로 열면 서버는 전체 프록시(960×540로 다시 압축)를 만든다 — 예전에는 그 뒤로 늘 이 파일이었다
    const whole = Buffer.from(await (await fetch(`${base}/o`)).arrayBuffer());
    assert.ok(whole.length > 1000);
    for (let k = 0; k < 100 && !fs.readdirSync(cache).some((f) => /_preview\.mp4$/.test(f)); k++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.readdirSync(cache).some((f) => /_preview\.mp4$/.test(f)), '전체 프록시가 생겼다');
    const info = await (await fetch(`${base}/o?seg=info`)).json();
    assert.equal(info.mode, 'seg');
    assert.equal(info.direct, true, '옮겨 담기');
    assert.equal(info.fields, 'tff');
    // 브라우저가 옮겨 담은 형식을 못 여는 경우(nodirect)는 다 만든 전체 프록시를 그대로 쓴다(예전과 같음)
    assert.equal((await (await fetch(`${base}/o?seg=info&nodirect=1`)).json()).mode, 'file');
  } finally {
    srv.close();
  }
});

test('RNG-3 내보내기(melt XDCAM): 방송 범위로 읽어 값이 눌리지 않는다', async () => {
  const shot = { id: 'r', label: 'R', source: 'file', hasAudio: false, frames: FRAMES, video: [{ file: mk.full, frames: FRAMES }], channels: [] };
  const run = async (limited) => {
    const tag = limited ? 'fix' : 'tag';
    const shotMlt = path.join(dir, `shot_${tag}.mlt`);
    const xml = shotXml(shot, { voiceFile: null, voiceChannels: [], ambientChannels: [], limitedVideo: [limited] });
    assert.equal(xml.includes('<property name="force_full_range">0</property>'), limited);
    fs.writeFileSync(shotMlt, xml);
    const r = buildProject([{ shot: { ...shot, name: `r_${tag}` }, kind: 'sync', mltPath: shotMlt, range: [0, FRAMES - 1] }], {});
    const mlt = path.join(dir, `seq_${tag}.mlt`), out = path.join(dir, `out_${tag}.mxf`);
    fs.writeFileSync(mlt, r.xml);
    const ex = await exportXdcam(mlt, out);
    assert.equal(ex.ok, true, ex.log.slice(-600));
    return yPct(out, 0.5, 8);
  };
  const src = yPct(mk.full, 0.5, 10), fixed = await run(true), tagged = await run(false);
  for (const p of [0.02, 0.5, 0.98]) {
    assert.ok(Math.abs(fixed(p) - src(p)) <= 3, `방송 범위로 읽음 p${p}: 원본 ${src(p)} 출력 ${fixed(p)}`);
  }
  // 고치기 전(꼬리표대로)은 값이 16 + 219/255배로 눌렸다 — 이 시험이 그 차이를 실제로 가려내는지
  const squeezed = (x) => 16 + (x * 219) / 255;
  assert.ok(Math.abs(tagged(0.02) - squeezed(src(0.02))) <= 3, `꼬리표대로 p0.02: ${tagged(0.02)} ≈ ${squeezed(src(0.02))}`);
  assert.ok(Math.abs(tagged(0.02) - fixed(0.02)) >= 5, '두 경우가 구분된다');
});
