// MP4/MOV VFR 판정을 표본 표(moov stts·ctts)로(D-110): 전체 패킷 읽기(variablePacketTiming)와 같은 답이어야 하고,
// 조각 MP4·해석 못 하는 파일은 null(부르는 쪽이 전체 읽기로 — fail closed). 합성 시험 자료만 쓴다(실제 기기 표본은 있을 때만).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect, variablePacketTiming } from '../engine/media_io.mjs';
import { mp4VideoTiming } from '../engine/mp4_timing.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-mp4t-'));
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
const src = ['-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=30000/1001:duration=3'];
const vfrVf = ['-vf', "settb=1/1000,setpts='N*33+if(gte(N,20),25,0)+if(gte(N,50),60,0)'", '-fps_mode', 'passthrough'];

before(async () => {
  files.cfrB = await ff('cfr_b.mp4', [...src, '-c:v', 'libx264', '-g', '12', '-bf', '2']);
  files.faststart = await ff('fast.mp4', [...src, '-c:v', 'libx264', '-g', '12', '-bf', '3', '-movflags', '+faststart']);
  files.mov = await ff('mpeg2.mov', [...src, '-c:v', 'mpeg2video', '-g', '15', '-bf', '2']);
  files.vfr = await ff('vfr.mp4', [...src, ...vfrVf, '-c:v', 'libx264', '-g', '12', '-bf', '2']);
  files.vfrMov = await ff('vfr.mov', [...src, ...vfrVf, '-c:v', 'mpeg4', '-enc_time_base', '1/1000']);
  files.frag = await ff('frag.mp4', [...src, '-c:v', 'libx264', '-g', '12', '-movflags', '+frag_keyframe+empty_moov']);
  files.audioFirst = await ff('av.mp4', [...src, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-map', '1:a', '-map', '0:v', '-c:v', 'libx264', '-bf', '2', '-c:a', 'aac']);
});

test('MP4/MOV 표본 표 판정 = 전체 패킷 읽기(CFR·B-프레임·faststart·VFR·음성 먼저)', async () => {
  const expect = { cfrB: false, faststart: false, mov: false, vfr: true, vfrMov: true, audioFirst: false };
  for (const [k, want] of Object.entries(expect)) {
    const s = await stream(files[k]);
    const t = mp4VideoTiming(files[k], s.id);
    assert.ok(t, `${k}: 표본 표로 판정해야 함`);
    assert.equal(t.vfr, want, k);
    assert.equal(await variablePacketTiming(files[k], s), want, `${k}: 전체 읽기`);
    assert.equal((await inspect(files[k])).video[0].vfr, want, `${k}: inspect`);
    assert.equal(t.samples, Number(s.nb_frames), `${k}: 표본 수`);
  }
});

test('판정 못 하면 null → inspect는 전체 읽기로(fail closed)', async () => {
  const s = await stream(files.frag);
  assert.equal(mp4VideoTiming(files.frag, s.id), null, '조각 MP4');
  assert.equal((await inspect(files.frag)).video[0].vfr, await variablePacketTiming(files.frag, s));
  // 잘린 파일·MP4가 아닌 파일·없는 트랙 번호
  const cut = path.join(dir, 'cut.mp4');
  const b = fs.readFileSync(files.faststart);
  fs.writeFileSync(cut, b.subarray(0, 200));
  assert.equal(mp4VideoTiming(cut, '0x1'), null, '잘린 moov');
  const junk = path.join(dir, 'junk.mp4');
  fs.writeFileSync(junk, Buffer.alloc(4096, 0x41));
  assert.equal(mp4VideoTiming(junk, '0x1'), null, 'MP4 아님');
  assert.equal(mp4VideoTiming(path.join(dir, 'none.mp4'), '0x1'), null, '파일 없음');
  const av = await stream(files.audioFirst);
  assert.equal(mp4VideoTiming(files.audioFirst, '0x9'), null, '없는 트랙 번호(영상 하나지만 번호가 다름)');
  assert.ok(mp4VideoTiming(files.audioFirst, av.id), '맞는 트랙 번호');
});

const media = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test-media');
const samples = ['PHONE/IMG_0001.MOV', 'DJI/DCIM/100MEDIA/DJI_0007.MP4', 'GOPRO/DCIM/100GOPRO/GX010042.MP4'].map((p) => path.join(media, p)).filter((p) => fs.existsSync(p));
test('실제 기기 표본: 표본 표 판정 = 전체 패킷 읽기', { skip: samples.length ? false : 'test-media 없음' }, async () => {
  for (const f of samples) {
    const s = await stream(f);
    const t = mp4VideoTiming(f, s.id);
    assert.ok(t, path.basename(f));
    assert.equal(t.vfr, await variablePacketTiming(f, s), path.basename(f));
  }
});
