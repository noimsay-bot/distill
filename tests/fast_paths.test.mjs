// 속도 개선 경로가 기존(전체 디코드) 결과와 같은지: VFR 프레임 시각(패킷 PTS), VFR 프레임 디코드(탐색), 검사 캐시
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { inspect, videoTimestamps } from '../engine/media_io.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrames, decodeFramesVfrSeek, frameInterlace } from '../engine/video_render.mjs';
import { pixelFormat } from '../engine/exposure.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-fast-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const h = (b) => crypto.createHash('sha256').update(b).digest('hex');
const files = {};

before(async () => {
  const ff = requireTool('ffmpeg');
  // 프레임 간격이 일정하지 않은(VFR) 3초 영상: 무손실 FFV1/MKV(nb_frames 없음)와 B-프레임·짧은 GOP의 H.264/MP4
  files.mkv = path.join(dir, 'vfr.mkv');
  let r = await run(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=25:duration=3', '-vf', "settb=1/1000,setpts='N*40+if(gte(N,20),25,0)+if(gte(N,50),60,0)'", '-fps_mode', 'passthrough', '-c:v', 'ffv1', files.mkv]);
  assert.equal(r.code, 0, r.stderr);
  files.mp4 = path.join(dir, 'vfr.mp4');
  r = await run(ff, ['-v', 'error', '-y', '-i', files.mkv, '-c:v', 'libx264', '-crf', '18', '-g', '12', '-bf', '2', '-fps_mode', 'passthrough', files.mp4]);
  assert.equal(r.code, 0, r.stderr);
});

// 기존 방식: 프레임 번호로 처음부터 디코드
async function reference(file, v, start, count) {
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', file, '-map', `0:${v.index}`, '-vf', `select=gte(n\\,${start})`, '-frames:v', String(count), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { binary: true });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout;
}
async function decodedPts(file) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', file]);
  return JSON.parse(r.stdout).frames.map((f) => Number(f.best_effort_timestamp_time));
}

test('VFR 프레임 시각: 디코드 없이 읽은 패킷 PTS = 디코드한 프레임 PTS', async () => {
  for (const f of [files.mkv, files.mp4]) {
    const fast = await videoTimestamps(f);
    assert.deepEqual(fast, await decodedPts(f), path.basename(f));
    assert.ok(new Set(fast.slice(1).map((p, i) => Math.round((p - fast[i]) * 1000))).size > 1, 'VFR이어야 함');
  }
});

test('VFR 프레임 디코드: 탐색 방식 = 처음부터 디코드(바이트 동일, 끝에서 잘림 포함)', async () => {
  for (const f of [files.mkv, files.mp4]) {
    const v = (await inspect(f)).video[0];
    assert.equal(v.vfr, true);
    const n = (await videoTimestamps(f)).length;
    for (const [start, count] of [[0, 1], [1, 3], [19, 3], [20, 2], [49, 2], [n - 2, 2], [n - 1, 3]]) {
      // 되돌아가기(기존 방식)가 아니라 탐색 경로가 실제로 쓰였는지
      assert.ok(await decodeFramesVfrSeek(f, v, pixelFormat(v.pix_fmt, v.width, v.height, v.color_range), start, count), `${path.basename(f)} ${start}: 탐색 경로 미사용`);
      const { frames, f: fmt } = await decodeFrames(f, v, start, count);
      const ref = await reference(f, v, start, count);
      assert.equal(frames.length, ref.length / fmt.frameSize, `${path.basename(f)} ${start}+${count} 프레임 수`);
      assert.equal(h(Buffer.concat(frames)), h(ref), `${path.basename(f)} ${start}+${count} 픽셀`);
    }
  }
});

test('검사 캐시: 같은 파일은 같은 결과의 복사본, 파일이 바뀌면 다시 검사', async () => {
  const f = path.join(dir, 'copy.mkv');
  fs.copyFileSync(files.mkv, f);
  const a = await inspect(f), b = await inspect(f);
  assert.deepEqual(a, b);
  a.video[0].width = 1;
  assert.notEqual((await inspect(f)).video[0].width, 1, '캐시를 바깥에서 바꿀 수 없어야 함');
  const il = await frameInterlace(f);
  il.interlaced = 'x';
  assert.equal((await frameInterlace(f)).interlaced, false);
  // 다른 영상으로 바꾸면(크기·수정시각 변경) 새로 읽는다
  fs.copyFileSync(files.mp4, f);
  fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  assert.equal((await inspect(f)).video[0].codec, 'h264');
  assert.equal((await videoTimestamps(f)).length, (await decodedPts(files.mp4)).length);
});
