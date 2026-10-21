// VFR 판정 지름길(D-071): MXF(고정 편집 단위)만 전체 패킷 읽기를 건너뛰고, 그 밖의 형식·의심스러운 경우는 전체 읽기 그대로
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixedEditUnitTiming, inspect, variablePacketTiming } from '../engine/media_io.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-vfrmxf-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const files = {};
const ff = (args) => run(requireTool('ffmpeg'), ['-v', 'error', '-y', ...args]);
async function probe(file) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-show_format', '-show_streams', '-select_streams', 'v:0', '-of', 'json', file]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  return { format: j.format, stream: j.streams[0] };
}

before(async () => {
  // fast_paths 시험과 같은 VFR 원본(간격 40ms, 20번째 뒤 +25ms, 50번째 뒤 +60ms)
  files.mkv = path.join(dir, 'vfr.mkv');
  let r = await ff(['-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=25:duration=3', '-vf', "settb=1/1000,setpts='N*40+if(gte(N,20),25,0)+if(gte(N,50),60,0)'", '-fps_mode', 'passthrough', '-c:v', 'ffv1', files.mkv]);
  assert.equal(r.code, 0, r.stderr);
  files.mp4 = path.join(dir, 'vfr.mp4');
  r = await ff(['-i', files.mkv, '-c:v', 'libx264', '-crf', '18', '-g', '12', '-bf', '2', '-fps_mode', 'passthrough', files.mp4]);
  assert.equal(r.code, 0, r.stderr);
  // 내용은 MP4인데 확장자만 .mxf — 형식은 이름이 아니라 내용으로 판정해야 한다
  files.fakeMxf = path.join(dir, 'fake.mxf');
  fs.copyFileSync(files.mp4, files.fakeMxf);
  // VFR 원본을 MXF로 감싼 것(긴 GOP MPEG-2 B-프레임, 프레임 그대로) — MXF는 간격을 담지 못한다
  files.mxf = path.join(dir, 'vfr_in.mxf');
  r = await ff(['-i', files.mkv, '-c:v', 'mpeg2video', '-g', '15', '-bf', '2', '-fps_mode', 'passthrough', files.mxf]);
  assert.equal(r.code, 0, r.stderr);
  files.mxfOne = path.join(dir, 'one.mxf');
  r = await ff(['-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=25', '-frames:v', '1', '-c:v', 'mpeg2video', files.mxfOne]);
  assert.equal(r.code, 0, r.stderr);
});

test('MP4·MKV의 실제 VFR은 그대로 VFR(지름길 미사용)', async () => {
  for (const f of [files.mkv, files.mp4, files.fakeMxf]) {
    const { format, stream } = await probe(f);
    assert.equal(await fixedEditUnitTiming(f, format, stream), false, path.basename(f));
    assert.equal((await inspect(f)).video[0].vfr, true, path.basename(f));
  }
});

test('MXF: 지름길 판정 = 전체 패킷 읽기 판정(CFR), inspect도 CFR', async () => {
  const { format, stream } = await probe(files.mxf);
  assert.equal(await fixedEditUnitTiming(files.mxf, format, stream), true);
  assert.equal(await variablePacketTiming(files.mxf, stream), false, '전체 읽기도 CFR이어야 지름길이 같은 답');
  assert.equal((await inspect(files.mxf)).video[0].vfr, false);
});

test('MXF라도 확인할 수 없으면 전체 읽기로(fail closed)', async () => {
  const { format, stream } = await probe(files.mxf);
  // time_base가 1/프레임레이트가 아님 · avg가 다름 · 형식 정보 없음
  assert.equal(await fixedEditUnitTiming(files.mxf, format, { ...stream, time_base: '1/1000' }), false);
  assert.equal(await fixedEditUnitTiming(files.mxf, format, { ...stream, avg_frame_rate: '24/1' }), false);
  assert.equal(await fixedEditUnitTiming(files.mxf, {}, stream), false);
  assert.equal(await fixedEditUnitTiming(files.mxf, format, { ...stream, index: 99 }), false, '없는 스트림 → 패킷 0개');
  // 패킷 1개뿐이면 간격을 확인할 수 없다
  const one = await probe(files.mxfOne);
  assert.equal(await fixedEditUnitTiming(files.mxfOne, one.format, one.stream), false);
  assert.equal((await inspect(files.mxfOne)).video[0].vfr, false);
});

// 저장소의 실제 기기 표본(있을 때만): 판정이 전체 읽기와 같아야 한다
const media = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test-media');
const samples = ['PHONE/IMG_0001.MOV', 'DJI/DCIM/100MEDIA/DJI_0007.MP4', 'GOPRO/DCIM/100GOPRO/GX010042.MP4'].map((p) => path.join(media, p)).filter((p) => fs.existsSync(p));
test('실제 기기 표본: inspect의 VFR = 전체 패킷 읽기', { skip: samples.length ? false : 'test-media 없음' }, async () => {
  for (const f of samples) {
    const { format, stream } = await probe(f);
    assert.equal(await fixedEditUnitTiming(f, format, stream), false, path.basename(f));
    assert.equal((await inspect(f)).video[0].vfr, await variablePacketTiming(f, stream), path.basename(f));
  }
});
