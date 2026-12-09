// 옮겨 담기(D-137): 브라우저가 직접 푸는 H.264 인트라(P2 AVC-Intra 50·100)는 다시 압축하지 않고 MP4 구간으로 옮겨 담는다.
// 구간·부분 구간의 프레임이 원본과 비트까지 같은지, 첫 시각 0, 채널별 음성 파일(P2) → 왼쪽·오른쪽, 브라우저가 못 열 때(nodirect) 예전 길
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { directOk, openSeg, probeSegSource, segArgs, segDir, segManifest } from '../app/lib/proxy_segments.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { requireTool } from '../engine/tools.mjs';

let dir, ffmpeg, ffprobe;
const ff = (args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true, maxBuffer: 1 << 30 });
const md5s = (f) => ff(['-i', f, '-map', '0:v:0', '-f', 'framemd5', '-']).toString().split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').at(-1).trim());
const probe = (f, sel, e) => execFileSync(ffprobe, ['-v', 'error', '-select_streams', sel, '-show_entries', e, '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim();
const FRAMES = 330; // 구간 3개(150·150·30)
const mk = {};

before(() => {
  ffmpeg = requireTool('ffmpeg'); ffprobe = requireTool('ffprobe');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-direct-'));
  // 카드와 같은 AVC-Intra 50(1440×1080 10bit 4:2:0)·100(1920×1080 10bit 4:2:2), 인터레이스, 모든 프레임 키프레임
  for (const [cls, size, pix] of [[50, '1440x1080', 'yuv420p10le'], [100, '1920x1080', 'yuv422p10le']]) {
    mk[cls] = path.join(dir, `v${cls}.mxf`);
    ff(['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30000/1001`, '-frames:v', String(FRAMES), '-vf', `format=${pix},setfield=tff`, '-c:v', 'libx264', '-x264-params', `avcintra-class=${cls}:tff=1`, '-f', 'mxf', mk[cls]]);
  }
  // P2 채널별 음성 파일 둘(왼쪽 440Hz, 오른쪽 1000Hz)
  const dur = String((FRAMES * 1001) / 30000);
  mk.ch1 = path.join(dir, 'ch1.wav'); mk.ch2 = path.join(dir, 'ch2.wav');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', dur, '-c:a', 'pcm_s24le', mk.ch1]);
  ff(['-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000', '-t', dur, '-c:a', 'pcm_s24le', mk.ch2]);
  // 브라우저가 바로 못 여는 긴 GOP(옮겨 담기 대상 아님)
  mk.gop = path.join(dir, 'gop.mxf');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30000/1001', '-frames:v', '90', '-vf', 'format=yuv422p', '-c:v', 'mpeg2video', '-g', '15', '-f', 'mxf', mk.gop]);
});
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test('DIR-1 AVC-Intra 50·100은 옮겨 담기 대상, 긴 GOP·표시 필터·nodirect는 아님', async () => {
  for (const cls of [50, 100]) {
    const info = await probeSegSource(ffprobe, { proxy: mk[cls] });
    assert.equal(info.direct, true, `class ${cls}`);
    assert.ok(info.bps > 1e6, '초당 바이트(화면 버퍼 크기용)');
    const m = segManifest(info);
    assert.equal(m.direct, true);
    assert.equal(m.bps, info.bps);
    assert.equal((await probeSegSource(ffprobe, { proxy: mk[cls] }, { direct: false })).direct, false, '브라우저가 못 엶');
    assert.equal((await probeSegSource(ffprobe, { proxy: mk[cls], displayFilter: 'scale=640:-2' })).direct, false, '표시 필터(복구 비교 화면)는 다시 압축');
  }
  assert.equal((await probeSegSource(ffprobe, { proxy: mk.gop })).direct, false);
  assert.equal(directOk({ codec_name: 'h264', profile: 'High', pix_fmt: 'yuv420p' }), false, '긴 GOP H.264');
  assert.equal(directOk({ codec_name: 'h264', profile: 'High 10 Intra', pix_fmt: 'yuv420p10le' }), true);
  // 옮겨 담은 구간은 다시 압축한 구간과 다른 폴더(한 화면 버퍼에 섞이지 않게)
  const shot = { id: 'x', proxy: mk[50] }, base = path.join(dir, 'x_1_preview.mp4');
  const d1 = segDir(shot, dir, base, await probeSegSource(ffprobe, shot)), d0 = segDir(shot, dir, base, await probeSegSource(ffprobe, shot, { direct: false }));
  assert.notEqual(d1, d0);
});

test('DIR-2 옮겨 담은 구간 = 원본 프레임(비트까지), 첫 시각 0, 다시 압축하지 않음 — 구간 처음·가운데·끝', async () => {
  for (const cls of [50, 100]) {
    const shot = { id: `c${cls}`, proxy: mk[cls] }, info = await probeSegSource(ffprobe, shot), orig = md5s(mk[cls]);
    for (const [i, from] of [[0, 0], [1, 0], [2, 0], [1, 45], [0, 135]]) {
      const vo = path.join(dir, `s${cls}_${i}_${from}.v.mp4`);
      const args = segArgs(shot, info, i, vo, null, from);
      assert.ok(args.includes('copy') && !args.includes('libx264'), '영상은 복사만');
      execFileSync(ffmpeg, args, { windowsHide: true });
      const k0 = i * info.segFrames + from, k1 = Math.min(info.frames, (i + 1) * info.segFrames + (from ? 15 : 0)), got = md5s(vo);
      assert.equal(got.length, k1 - k0, `class ${cls} 구간 ${i} from ${from} 프레임 수`);
      got.forEach((m, k) => assert.equal(m, orig[k0 + k], `class ${cls} 구간 ${i} from ${from}의 ${k}번째 = 원본 ${k0 + k}`));
      assert.equal(Number(probe(vo, 'v:0', 'packet=pts').split(/\s+/)[0]), 0, '첫 프레임 시각 0');
      assert.match(probe(vo, 'v:0', 'stream=profile'), cls === 50 ? /High 10 Intra/ : /High 4:2:2 Intra/);
    }
  }
});

test('DIR-3 채널별 음성 파일(P2): 첫째 → 왼쪽, 둘째 → 오른쪽, 구간 앞뒤 여유 포함, 서버 구간으로 받기', async () => {
  const shot = { id: 'p2o', proxy: mk[50], audioInputs: [mk.ch1, mk.ch2] }, info = await probeSegSource(ffprobe, shot);
  assert.equal(info.direct, true);
  assert.equal(info.audio.files, 2);
  const sd = segDir(shot, dir, path.join(dir, 'p2o_1_preview.mp4'), info);
  const { done } = openSeg(ffmpeg, shot, info, sd, 1);
  const base = await done;
  assert.ok(base, '구간을 만들었다');
  const a = await decodePcm(`${base}.a.mp4`);
  assert.equal(a.channels.length, 2);
  // 왼쪽·오른쪽 주파수: 영점 교차 수로 어림(440Hz·1000Hz)
  const hz = (x) => { let n = 0; for (let k = 1; k < x.length; k++) if ((x[k - 1] < 0) !== (x[k] < 0)) n++; return (n / 2) / (x.length / a.sampleRate); };
  const mid = (x) => x.subarray(4800, x.length - 4800);
  assert.ok(Math.abs(hz(mid(a.channels[0])) - 440) < 15, `왼쪽 ${hz(mid(a.channels[0]))}`);
  assert.ok(Math.abs(hz(mid(a.channels[1])) - 1000) < 15, `오른쪽 ${hz(mid(a.channels[1]))}`);
  const secs = a.channels[0].length / a.sampleRate, seg = (info.segFrames * 1001) / 30000;
  assert.ok(secs > seg + 0.3 && secs < seg + 0.5, `구간 + 앞뒤 여유 0.2초씩(${secs})`);
  assert.equal(md5s(`${base}.v.mp4`).length, info.segFrames);
});
