// P2 카드(리더기)에서 바로 작업하기(D-132): 카드 안 폴더·영상 파일도 카드 클립으로, 미리 만든 음성 이어받기, WAV 직접 읽기 = ffmpeg,
// 보정음을 만드는 동안 구간 만들기 쉬기, AVC-Intra 부분 구간의 프레임, 멈춘 화면 PNG의 색 꼬리표
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Library, findP2Contents } from '../app/lib/library.mjs';
import { holdSegs, openSeg, probeSegSource, requestSeg, segDir, segQueueState } from '../app/lib/proxy_segments.mjs';
import { shotWorkingSource, warmP2Audio } from '../app/lib/restore_source.mjs';
import { removedComponent } from '../engine/audio.mjs';
import { measureLoudness, measureLoudnessPair } from '../engine/loudness.mjs';
import { audioTimeline, wavTimeline } from '../engine/media_io.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { PngPipe, rawToPngBuffer } from '../engine/preview_cache.mjs';
import { requireTool } from '../engine/tools.mjs';
import { pixelFormat } from '../engine/exposure.mjs';

let dir, ffmpeg, ffprobe, tools, contents;
const ff = (args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true, maxBuffer: 1 << 30 });
const FRAMES = 180;
const clipXml = (name, t) => `<?xml version="1.0"?><P2Main><ClipContent><ClipName>${name}</ClipName><Duration>${FRAMES}</Duration><EssenceList><Video><Codec Class="50">AVC-I_1080/59.94i</Codec><StartTimecode>00:00:00:00</StartTimecode></Video><Audio></Audio><Audio></Audio></EssenceList><ClipMetadata><Device><ModelName>T</ModelName></Device><Shoot><StartDate>2026-12-01T08:0${t}:00+00:00</StartDate></Shoot></ClipMetadata></ClipContent></P2Main>`;

before(() => {
  ffmpeg = requireTool('ffmpeg'); ffprobe = requireTool('ffprobe'); tools = { ffmpeg, ffprobe };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-p2-'));
  contents = path.join(dir, 'CARD', 'CONTENTS');
  for (const d of ['CLIP', 'VIDEO', 'AUDIO', 'PROXY', 'ICON', 'VOICE']) fs.mkdirSync(path.join(contents, d), { recursive: true });
  // AVC-Intra 50(1440×1080 10비트 인터레이스, 모든 프레임 키프레임) — 카드와 같은 형식, 6초
  const v = path.join(contents, 'VIDEO', '0001AA.MXF');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1440x1080:rate=30000/1001', '-frames:v', String(FRAMES), '-vf', 'format=yuv420p10le,setfield=tff', '-c:v', 'libx264', '-x264-params', 'avcintra-class=50:tff=1', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-f', 'mxf', v]);
  fs.copyFileSync(v, path.join(contents, 'VIDEO', '0002BB.MXF'));
  // 채널 음성(내용은 WAV — ffmpeg는 음성만 든 MXF를 쓰지 못한다. 앱은 확장자가 아니라 내용으로 읽는다)
  for (const [n, t] of [['0001AA', 1], ['0002BB', 2]]) {
    fs.writeFileSync(path.join(contents, 'CLIP', `${n}.XML`), clipXml(n, t));
    for (const ch of [0, 1]) ff(['-f', 'lavfi', '-i', `anoisesrc=color=pink:seed=${ch + t}:sample_rate=48000:amplitude=0.3`, '-t', String((FRAMES * 1001) / 30000), '-c:a', 'pcm_s24le', '-ac', '1', '-f', 'wav', path.join(contents, 'AUDIO', `${n}0${ch}.MXF`)]);
  }
});
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test('P2-1 카드·CONTENTS·그 안의 VIDEO 폴더를 골라도 같은 카드 클립(채널 음성 포함), 다른 폴더의 video는 카드가 아니다', () => {
  for (const d of [path.dirname(contents), contents, path.join(contents, 'VIDEO'), path.join(contents, 'AUDIO')]) {
    assert.equal(findP2Contents(d), contents, d);
    const lib = new Library();
    lib.add(d);
    assert.deepEqual(lib.shots.map((s) => [s.source, s.id, s.channels.filter((c) => c.inputs.length).length]), [['p2', '0001AA', 2], ['p2', '0002BB', 2]], d);
  }
  const plain = path.join(dir, 'other', 'VIDEO');
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(findP2Contents(plain), null);
});

test('P2-2 카드의 영상 MXF 하나를 파일로 고르면 그 카드 클립 하나, 다시 골라도 하나', () => {
  const lib = new Library(), f = path.join(contents, 'VIDEO', '0002BB.MXF');
  for (let i = 0; i < 2; i++) assert.deepEqual(lib.addPaths([f]).map((s) => [s.source, s.id]), [['p2', '0002BB']]);
  assert.equal(lib.shots.length, 1);
  assert.equal(lib.shots[0].channels.filter((c) => c.inputs.length).length, 2);
});

test('P2-3 미리 만들던 음성은 열 때 이어받는다: 한 번만 합치고, 카드에는 쓰지 않는다', async () => {
  const lib = new Library();
  lib.add(contents);
  const shot = lib.shots[0], work = path.join(dir, 'work');
  const list = () => fs.readdirSync(contents, { recursive: true }).sort().join('|'), was = list();
  const warm = warmP2Audio(shot, work, tools);
  const r = await shotWorkingSource(shot, work, tools);
  assert.equal(await warm, true);
  assert.equal(r.file, shot.video[0].file); // 영상은 카드 원본 그대로
  assert.deepEqual(fs.readdirSync(work).filter((f) => f.endsWith('.wav')), ['0001AA.audio.wav']);
  const m = fs.statSync(r.audio.path).mtimeMs;
  await warmP2Audio(shot, work, tools);
  assert.equal(fs.statSync(r.audio.path).mtimeMs, m, '이미 만든 음성을 다시 만들지 않는다');
  const a = await decodePcm(r.audio.path), c = await decodePcm(shot.channels[1].inputs[0]);
  assert.deepEqual(Buffer.from(a.channels[1].buffer), Buffer.from(c.channels[0].buffer), '둘째 채널 = 카드의 둘째 음성 파일');
  assert.equal(list(), was, '카드 파일 목록 그대로');
});

test('P2-4 WAV 직접 읽기 = ffmpeg 디코드(비트까지), 시간축 = ffprobe 전체 검사 — 16·24·32비트·부동소수점·RF64, 전체와 구간', async () => {
  const src = ['-f', 'lavfi', '-i', 'anoisesrc=color=pink:seed=5:sample_rate=48000:amplitude=0.9', '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000', '-filter_complex', '[0:a][1:a]amerge=inputs=2[a]', '-map', '[a]', '-t', '13.0217'];
  for (const [codec, extra] of [['pcm_s16le', []], ['pcm_s24le', ['-rf64', 'always']], ['pcm_s24le', []], ['pcm_s32le', []], ['pcm_f32le', []]]) {
    const f = path.join(dir, `d_${codec}${extra.length}.wav`), raw = path.join(dir, `d_${codec}${extra.length}.mkv`);
    ff([...src, '-c:a', codec, ...extra, f]);
    ff(['-i', f, '-c', 'copy', raw]); // 같은 표본을 ffmpeg로만 읽는 형식에
    const tl = wavTimeline(f);
    assert.ok(tl, codec);
    const pk = execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'frame=nb_samples', '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim().split(/\s+/).reduce((n, x) => n + parseInt(x, 10), 0);
    assert.equal(tl.samples, pk);
    assert.equal((await audioTimeline(f)).samples, pk);
    const ref = ff(['-i', raw, '-f', 'f32le', '-c:a', 'pcm_f32le', '-']), all = new Float32Array(ref.buffer.slice(ref.byteOffset, ref.byteOffset + ref.length));
    const cut = (a, b) => [0, 1].map((c) => Float32Array.from({ length: b - a }, (_, i) => all[(a + i) * 2 + c]));
    const same = (x, y, what) => { assert.equal(x.length, y.length, what); assert.ok(Buffer.from(x.buffer, x.byteOffset, x.byteLength).equals(Buffer.from(y.buffer, y.byteOffset, y.byteLength)), `${codec} ${what}`); };
    const whole = await decodePcm(f), w = cut(0, pk);
    whole.channels.forEach((x, c) => same(x, w[c], `전체 CH${c + 1}`));
    const part = await decodePcm(f, { start: 11.2345, end: 12.5 }), a0 = Math.round(11.2345 * 48000), p = cut(a0, Math.round(12.5 * 48000));
    assert.equal(part.startSec, a0 / 48000);
    part.channels.forEach((x, c) => same(x, p[c], `구간 CH${c + 1}`));
  }
  fs.writeFileSync(path.join(dir, 'cut.wav'), fs.readFileSync(path.join(dir, 'd_pcm_s16le0.wav')).subarray(0, 50000)); // 잘린 파일은 직접 읽지 않는다
  assert.equal(wavTimeline(path.join(dir, 'cut.wav')), null);
});

test('P2-5 음량 측정 한 번에 = 두 번 따로, 처리하지 않은 채널의 제거 성분은 0', () => {
  const sr = 48000, noise = (seed, g) => { let s = seed; return Float32Array.from({ length: sr * 4 }, () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s / 0x3fffffff - 1) * g; }); };
  const a = [noise(1, 0.4), noise(2, 0.1), new Float32Array(sr * 4)], b = [Float32Array.from(a[0], (v) => v * 0.5), a[1], a[2]];
  assert.deepEqual(measureLoudnessPair(a, b, sr), [measureLoudness(a, sr), measureLoudness(b, sr)]);
  assert.deepEqual(measureLoudnessPair(a, a, sr), [measureLoudness(a, sr), measureLoudness(a, sr)]);
  const r = removedComponent(a, b);
  assert.ok(r[0].every((v, i) => v === Math.fround(a[0][i] - b[0][i])));
  assert.ok(r[1].every((v) => v === 0) && r[1] !== a[1]);
});

const until = async (f, ms = 240000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('시간 초과'); await new Promise((r) => setTimeout(r, 10)); } };
test('P2-6 AVC-Intra 부분 구간: 같은 프레임(from부터 끝까지), 첫 보정음을 만드는 동안 다음 구간은 쉬고 끝나면 이어서', async () => {
  const shot = { id: 'p6', proxy: path.join(contents, 'VIDEO', '0001AA.MXF'), displayFilter: 'field=top,scale=640:480:flags=area,format=yuv420p' };
  const info = await probeSegSource(ffprobe, shot);
  assert.equal(info.sliceDec, true, '카드와 같은 AVC-Intra로 알아본다');
  const sd = segDir(shot, dir, path.join(dir, 'p6_x_preview.mp4'));
  const gray = (f) => ff(['-i', f, '-vf', 'scale=80:46:flags=area,format=gray', '-f', 'rawvideo', '-']), px = 80 * 46;
  const release = holdSegs({ first: true, maxMs: 600000 }); // 시험 여럿이 함께 돌아 느려도 중간에 풀리지 않게
  const base = await requestSeg(ffmpeg, shot, info, sd, 0, { from: 45 });
  await new Promise((r) => setTimeout(r, 200));
  let q = segQueueState();
  assert.equal(q.running, 0, '쉬는 동안 미리 만들기를 시작하지 않는다');
  assert.ok(q.queued.length >= 1);
  const part = gray(`${base}.v.mp4`); // 구간 전체가 생기면 부분 파일은 지운다
  release();
  await until(() => { q = segQueueState(); return !q.running && !q.queued.length; });
  const whole = gray(`${path.join(sd, '00000')}.v.mp4`);
  assert.equal(part.length / px, 120, '45번째부터 구간 끝 + 15프레임');
  const diff = (j, k) => { let s = 0; for (let i = 0; i < px; i++) s += Math.abs(part[j * px + i] - whole[k * px + i]); return s / px; };
  for (const j of [0, 1, 50, 104]) { const k = 45 + j, d = diff(j, k); assert.ok(d < 1 && d < diff(j, k - 1) && (k + 1 >= 150 || d < diff(j, k + 1)), `부분 ${j} = 구간 ${k} (${d})`); }
});

test('P2-7 떠난 자리의 미리 만들기는 멈춘 뒤 되살리지 않는다', async () => {
  const src = path.join(dir, 'long.mxf');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30000/1001', '-t', '60', '-vf', 'format=yuv422p', '-c:v', 'mpeg2video', '-b:v', '20M', '-g', '15', '-f', 'mxf', src]);
  const shot = { id: 'p7', proxy: src }, info = await probeSegSource(ffprobe, shot);
  const sd = segDir(shot, dir, path.join(dir, 'p7_x_preview.mp4'));
  await openSeg(ffmpeg, shot, info, sd, 0).done;
  await until(() => segQueueState().active.some((j) => j.prio > 0), 5000).catch(() => {});
  await openSeg(ffmpeg, shot, info, sd, 7).done;
  const left = segQueueState();
  assert.ok([...left.active, ...left.queued].every((j) => j.i >= 7), JSON.stringify(left));
  await until(() => { const q = segQueueState(); return !q.running && !q.queued.length; });
});

test('P2-8 멈춘 화면 PNG: BT.709 곡선 꼬리표를 적지 않고(브라우저가 다시 변환해 어두워짐) 화소는 그대로', async () => {
  const w = 64, h = 48, buf = ff(['-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=30`, '-frames:v', '1', '-pix_fmt', 'yuv420p10le', '-f', 'rawvideo', '-']);
  const f = pixelFormat('yuv420p10le', w, h, 'pc');
  const v = { pix_fmt: 'yuv420p10le', color_primaries: 'bt709', color_transfer: 'bt709', color_space: 'bt709', color_range: 'pc' };
  const chunks = (b) => { const o = {}; for (let p = 8; p < b.length; p += 12 + b.readUInt32BE(p)) o[b.toString('latin1', p + 4, p + 8)] = b.subarray(p + 8, p + 8 + b.readUInt32BE(p)); return o; };
  const px = (b) => { const x = path.join(dir, 'x.png'); fs.writeFileSync(x, b); return ff(['-i', x, '-f', 'rawvideo', '-pix_fmt', 'rgb48le', '-']); };
  const raw = path.join(dir, 'x.raw'), old = path.join(dir, 'old.png');
  fs.writeFileSync(raw, buf);
  ff(['-f', 'rawvideo', '-pix_fmt', 'yuv420p10le', '-s', `${w}x${h}`, '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'pc', '-i', raw, '-frames:v', '1', old]);
  const pipe = new PngPipe(f, v);
  for (const png of [await rawToPngBuffer(buf, f, v), await pipe.encode(buf)]) {
    const c = chunks(png);
    assert.ok(c.sRGB || !c.cICP || c.cICP[1] === 13, '전달 곡선은 sRGB(또는 적지 않음)');
    assert.ok(px(png).equals(px(fs.readFileSync(old))), '화소 값 그대로');
  }
  pipe.close();
  const hdr = chunks(await rawToPngBuffer(buf, f, { ...v, color_transfer: 'smpte2084', color_primaries: 'bt2020', color_space: 'bt2020nc' }));
  assert.ok(hdr.cICP && hdr.cICP[1] === 16, 'HDR은 그대로');
});
