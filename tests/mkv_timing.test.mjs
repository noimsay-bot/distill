// MKV/WebM VFR 판정을 블록 머리로(D-117): 전체 패킷 읽기(variablePacketTiming)와 같은 답·같은 패킷 수여야 하고,
// 해석 못 하는 파일(잘림·영상 트랙 둘·MKV 아님)은 null(부르는 쪽이 전체 읽기로 — fail closed). 합성 시험 자료만 쓴다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { inspect, variablePacketTiming } from '../engine/media_io.mjs';
import { mkvVideoTiming } from '../engine/mkv_timing.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-mkvt-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const files = {};
const ff = async (name, args) => {
  const out = path.join(dir, name);
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', ...args, out]);
  assert.equal(r.code, 0, r.stderr);
  return out;
};
async function stream(file) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-show_streams', '-select_streams', 'v:0', '-of', 'json', file]);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout).streams[0];
}
async function packetCount(file) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts', '-of', 'csv=p=0', file]);
  return r.stdout.split(/\r?\n/).filter((x) => x.trim()).length;
}
const src = ['-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=30000/1001:duration=4'];
const vfrVf = ['-vf', "settb=1/1000,setpts='N*33+if(gte(N,20),25,0)+if(gte(N,50),60,0)'", '-fps_mode', 'passthrough'];

before(async () => {
  files.cfrB = await ff('cfr_b.mkv', [...src, '-c:v', 'libx264', '-g', '12', '-bf', '2']);
  files.ffv1 = await ff('ffv1.mkv', [...src, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'ffv1', '-c:a', 'pcm_s24le']);
  files.audioFirst = await ff('av.mkv', [...src, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-map', '1:a', '-map', '0:v', '-c:v', 'libx264', '-bf', '2', '-c:a', 'pcm_s16le']);
  files.smallClusters = await ff('clusters.mkv', [...src, '-c:v', 'mpeg2video', '-g', '15', '-bf', '2', '-cluster_size_limit', '2000', '-cluster_time_limit', '100']);
  files.vfr = await ff('vfr.mkv', [...src, ...vfrVf, '-c:v', 'libx264', '-g', '12', '-bf', '2']);
  files.webm = await ff('vfr.webm', [...src, ...vfrVf, '-c:v', 'libvpx', '-b:v', '200k']);
  files.twoVideo = await ff('two.mkv', [...src, '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=25:duration=4', '-map', '0:v', '-map', '1:v', '-c:v', 'ffv1']);
});

test('MKV 블록 머리 판정 = 전체 패킷 읽기(CFR·B-프레임·FFV1+음성·음성 먼저·작은 클러스터·VFR·WebM)', async () => {
  const expect = { cfrB: false, ffv1: false, audioFirst: false, smallClusters: false, vfr: true, webm: true };
  for (const [k, want] of Object.entries(expect)) {
    const s = await stream(files[k]);
    const t = mkvVideoTiming(files[k]);
    assert.ok(t, `${k}: 블록 머리로 판정해야 함`);
    assert.equal(t.vfr, want, k);
    assert.equal(await variablePacketTiming(files[k], s), want, `${k}: 전체 읽기`);
    assert.equal((await inspect(files[k])).video[0].vfr, want, `${k}: inspect`);
    assert.equal(t.packets, await packetCount(files[k]), `${k}: 패킷 수`);
  }
});

test('판정 못 하면 null → inspect는 전체 읽기로(fail closed)', async () => {
  assert.equal(mkvVideoTiming(files.twoVideo), null, '영상 트랙 둘');
  const s = await stream(files.twoVideo);
  assert.equal((await inspect(files.twoVideo)).video[0].vfr, await variablePacketTiming(files.twoVideo, s));
  const cut = path.join(dir, 'cut.mkv');
  fs.writeFileSync(cut, fs.readFileSync(files.cfrB).subarray(0, 300));
  assert.equal(mkvVideoTiming(cut), null, '잘린 파일');
  const junk = path.join(dir, 'junk.mkv');
  fs.writeFileSync(junk, Buffer.alloc(4096, 7));
  assert.equal(mkvVideoTiming(junk), null, 'MKV 아님');
  assert.equal(mkvVideoTiming(path.join(dir, 'none.mkv')), null, '없는 파일');
});
