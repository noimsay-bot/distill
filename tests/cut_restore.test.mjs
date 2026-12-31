// D-178: 긴 파일에서 자른 구간만 복구로 연다 — 프레임·음성 표본이 원본의 그 자리와 같은지, 결과가 타임라인의 제자리로 돌아가는지.
// 뒤에서 통째로 읽는 일이 화면에 양보해도 잰 값이 같은지. 소리·그림은 시험 전용 합성 신호다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { readPeaks } from '../app/lib/channel_wave.mjs';
import { holdDisk, oneReader } from '../app/lib/disk_turn.mjs';
import { createRestoreService } from '../app/lib/restore_api.mjs';
import { cutRange, shiftTimecode, shotWorkingSource } from '../app/lib/restore_source.mjs';
import { linkRestored, reportPathFor } from '../app/lib/restored_clip.mjs';
import { sha256File } from '../engine/hash.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool } from '../engine/tools.mjs';
import { frameInterlace } from '../engine/video_render.mjs';

const FRAMES = 150, CUT = { in: 41, out: 113 }, sample = (f) => Math.round((f * 1001 * 48000) / 30000);
let dir, tools, shot, src, sha, work;
const ff = (args) => execFileSync(tools.ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true, maxBuffer: 1 << 30 });
const md5s = (f) => ff(['-i', f, '-map', '0:v:0', '-f', 'framemd5', '-']).toString().split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').at(-1).trim());
const pcm = (f, stream) => { const b = ff(['-i', f, '-map', `0:a:${stream}`, '-f', 's32le', '-c:a', 'pcm_s32le', '-']); return new Int32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };

before(() => {
  tools = { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-cut-'));
  work = path.join(dir, 'work');
  src = path.join(dir, 'long.mxf');
  const sec = (FRAMES * 1001) / 30000;
  // 카메라 파일과 같은 모양: AVC-Intra 50 1440×1080i + 모노 음성 스트림 4개(채널마다 다른 잡음)
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1440x1080:rate=30000/1001', ...[1, 2, 3, 4].flatMap((k) => ['-f', 'lavfi', '-i', `anoisesrc=r=48000:d=${sec}:seed=${k}:a=0.2`]),
    '-frames:v', String(FRAMES), '-map', '0:v', ...[1, 2, 3, 4].flatMap((k) => ['-map', `${k}:a`]), '-vf', 'format=yuv420p10le,setfield=tff,setsar=4/3', '-c:v', 'libx264', '-x264-params', 'avcintra-class=50:tff=1', '-c:a', 'pcm_s24le', '-timecode', '00:00:58;20', src]);
  shot = { id: 'long', key: 'file:long', label: 'LONG.MXF', source: 'file', frames: FRAMES, seconds: sec, video: [{ file: src, frames: FRAMES }], audioStreams: [1, 1, 1, 1], channels: [0, 1, 2, 3].map(() => ({ role: 'x', inputs: [] })) };
});
before(async () => { sha = await sha256File(src); });
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));

test('CUT-1 구간 파일 = 원본의 그 프레임·그 표본(재인코딩 없음), 원본 전체 해시를 확인한 척하지 않는다', async () => {
  const cut = await cutRange(shot, CUT);
  assert.deepEqual(cut, CUT);
  const phases = [];
  const w = await shotWorkingSource(shot, work, tools, (p) => phases.push(p), { cut });
  assert.deepEqual(md5s(w.file), md5s(src).slice(CUT.in, CUT.out));
  const all = pcm(w.file, 0), n = sample(CUT.out) - sample(CUT.in);
  assert.equal(all.length, n * 4);
  for (let c = 0; c < 4; c++) {
    const o = pcm(src, c).subarray(sample(CUT.in), sample(CUT.out));
    let bad = 0;
    for (let i = 0; i < n; i++) if (all[i * 4 + c] !== o[i]) bad++;
    assert.equal(bad, 0, `CH${c + 1} 표본이 다름`);
  }
  assert.equal(w.sha256, await sha256File(w.file));
  assert.deepEqual([w.origin[0].path, w.origin[0].sha256, w.origin[0].range_frames], [src, null, { in: 41, out_exclusive: 113 }]);
  const probe = JSON.parse(execFileSync(tools.ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', w.file])), v = probe.streams.find((s) => s.codec_type === 'video');
  assert.deepEqual([v.sample_aspect_ratio, v.r_frame_rate, Number(v.nb_frames)], ['4:3', '30000/1001', 72]);
  // MOV의 스트림 표기(field_order)는 컨테이너마다 달라 쓰지 않는다 — 엔진과 같이 프레임 값으로 확인
  assert.deepEqual(await frameInterlace(w.file), { interlaced: true, top_field_first: true });
  assert.equal(v.tags.timecode, '00:01:00;03', '드롭 프레임을 건너뛴 시작 타임코드');
  assert.ok(phases.includes('자른 구간 읽는 중'));
  const again = await shotWorkingSource(shot, work, tools, () => {}, { cut });
  assert.match(again.note, /다시 씀/);
  const later = await shotWorkingSource(shot, path.join(dir, 'defer'), tools, () => {}, { cut, deferHash: true });
  assert.equal(later.sha256, null);
  assert.equal((await later.hashing).sha256, await sha256File(later.file));
  assert.equal((await shotWorkingSource(shot, path.join(dir, 'defer'), tools, () => {}, { cut, deferHash: true })).sha256, await sha256File(later.file));
  assert.equal(await sha256File(src), sha, '원본이 바뀜');
});

test('CUT-2 구간으로 열 수 없으면 예전 길: 전체·범위 밖·키프레임이 띄엄띄엄한 영상·P2', async () => {
  for (const r of [undefined, { in: 0, out: FRAMES }, { in: 5, out: 5 }, { in: -1, out: 9 }, { in: 1, out: FRAMES + 1 }, { in: 1.5, out: 9 }]) assert.equal(await cutRange(shot, r), null);
  assert.equal(await cutRange({ ...shot, source: 'p2' }, CUT), null);
  assert.equal(await cutRange({ ...shot, audioStreams: [2] }, CUT), null);
  const gop = path.join(dir, 'gop.mov');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001', '-frames:v', '60', '-c:v', 'libx264', gop]);
  assert.equal(await cutRange({ ...shot, frames: 60, video: [{ file: gop, frames: 60 }] }, { in: 3, out: 20 }), null);
});

test('CUT-3 시작 타임코드 옮기기(드롭·논드롭)', () => {
  assert.equal(shiftTimecode('00:00:00;00', 1800), '00:01:00;02');
  assert.equal(shiftTimecode('00:00:00;00', 17982), '00:10:00;00');
  assert.equal(shiftTimecode('01:00:00;00', 107892), '02:00:00;00');
  assert.equal(shiftTimecode('00:00:59;29', 1), '00:01:00;02');
  assert.equal(shiftTimecode('00:00:00:00', 1800), '00:01:00:00');
  assert.equal(shiftTimecode('23:59:59;29', 1), '00:00:00;00');
  assert.equal(shiftTimecode(null, 5), null);
});

test('CUT-4 복구 결과 연결: 구간 작업의 프레임 0 = 샷 프레임 41', async () => {
  const w = await shotWorkingSource(shot, work, tools, () => {}, { cut: CUT });
  const render = async (name, range) => {
    const p = createProject('t'), out = path.join(dir, name);
    await addSource(p, w.file);
    const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
    f.enabled = true;
    f.params = { ...f.params, strength: 50, noise_profile: { start_sec: 0.5, end_sec: 1.5 }, channels: [0] };
    if (range) Object.assign(p.clips[0], { in_frame: range[0], out_frame_exclusive: range[1] });
    await renderProject(p, out, { reportPath: reportPathFor(out) });
    return linkRestored(shot, out, { ffprobe: tools.ffprobe, restoreSrcDir: work });
  };
  const full = await render('full.mov');
  assert.deepEqual([full.range, full.shift, full.frames], [{ in: 41, out: 113 }, 41, FRAMES]);
  const wav = await render('full_audio.wav');
  assert.deepEqual([wav.range, wav.shift, wav.audio_delay_samples], [{ in: 41, out: 113 }, 0, sample(41)]);
  const part = await render('part.wav', [10, 50]);
  assert.deepEqual(part.range, { in: 51, out: 91 });
  assert.ok(Math.abs(part.audio_delay_samples - sample(51)) <= 1, String(part.audio_delay_samples));
  // 다른 샷에는 연결하지 않는다
  await assert.rejects(linkRestored({ ...shot, id: 'other' }, path.join(dir, 'full.mov'), { ffprobe: tools.ffprobe, restoreSrcDir: work }), (e) => e.code === 'RESTORED_OTHER_SHOT');
});

test('CUT-5 복구 열기 요청: 구간만 열고, 담는 구간이면 그 작업을 다시, 다른 구간이면 새 작업', async () => {
  const handle = createRestoreService({ workDir: path.join(dir, 'api'), getShot: (n) => (n === 'long' ? shot : null) });
  const srv = http.createServer(async (q, r) => { if (!(await handle(q, r, new URL(q.url, 'http://localhost')))) r.writeHead(404).end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const post = async (range) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/restore/new-shot`, { method: 'POST', body: JSON.stringify({ name: 'long', range }) }), j = await r.json(); assert.ok(r.ok, j.error); return j; };
  try {
    const a = await post(CUT);
    assert.deepEqual(a.project.sources[0].cut, CUT);
    assert.equal(a.project.clips[0].out_frame_exclusive, 72);
    assert.equal(a.project.project_name, 'LONG_구간000001');
    assert.equal(a.info.audio[0].channels, 4);
    // 구간 파일 확인은 뒤에서: 열 때는 null(자리표시자 없음), 끝나면 실제 값
    const state = async () => (await fetch(`http://127.0.0.1:${srv.address().port}/api/restore/state`)).json();
    let s = await state();
    for (let i = 0; i < 100 && !s.validation?.ok; i++) { await new Promise((r) => setTimeout(r, 200)); s = await state(); }
    assert.equal(s.project.sources[0].sha256, await sha256File(s.project.sources[0].path));
    assert.equal(s.project.sources[0].origin[0].sha256, null);
    assert.ok(!fs.existsSync(path.join(dir, 'api', 'restore-src', 'long.audio.wav')), '전체 음성을 뽑지 않는다');
    assert.equal((await post({ in: 50, out: 100 })).reopened, true);
    const b = await post({ in: 0, out: 30 });
    assert.ok(!b.reopened);
    assert.equal(b.workspace.items.length, 2);
    const c = await post(undefined);
    assert.ok(!c.reopened, '구간 작업을 전체로 잘못 열지 않는다');
    assert.equal(c.project.sources[0].cut, undefined);
  } finally { srv.closeAllConnections(); srv.close(); await handle.close(); }
});

test('DISK-1 화면에 양보해 멈췄다 이어 읽어도 파형이 같고, 멈춘 동안 끝나지 않는다', async () => {
  const wav = path.join(dir, 'long.wav');
  ff(['-f', 'lavfi', '-i', 'anoisesrc=r=48000:d=120:seed=9:a=0.3', '-c:a', 'pcm_s16le', wav]);
  const frames = 3596, base = await readPeaks(tools.ffmpeg, wav, [[0, 0]], frames);
  const release = holdDisk();
  let done = false;
  const p = readPeaks(tools.ffmpeg, wav, [[0, 0]], frames).then((r) => { done = true; return r; });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(done, false);
  release();
  assert.deepEqual(await p, base);
});

test('DISK-2 같은 파일은 한 번에 하나, 앞이 실패해도 다음이 읽는다', async () => {
  let now = 0, most = 0;
  const job = (bad) => async () => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 30)); now--; if (bad) throw new Error('x'); return 1; };
  const r = await Promise.allSettled([oneReader('a.mxf', job()), oneReader('a.mxf', job(true)), oneReader('A.mxf', job())]);
  assert.deepEqual([r.map((x) => x.status), most], [['fulfilled', 'rejected', 'fulfilled'], 1]);
});
