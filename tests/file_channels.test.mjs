// 일반 파일의 모든 음성 채널(D-127): 음성 스트림이 여럿(XDCAM MXF처럼 채널마다 스트림)이거나 한 스트림에 채널이 여럿이어도
// 채널마다 따로 불러오고(편집), 복구 작업 원본은 모든 채널을 한 스트림으로 합치며(엔진은 첫 음성 스트림만 처리), 편집 모니터는 CH1·CH2를 그대로 왼쪽·오른쪽으로.
// 채널마다 다른 주파수의 사인파로 만들어 채널이 섞이거나 바뀌지 않았는지 주파수로 확인한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { proxyState } from '../app/lib/browser_proxy.mjs';
import { fileChannelRoles, fileChannelSource, Library, prepareFileAudio } from '../app/lib/library.mjs';
import { shotWorkingSource } from '../app/lib/restore_source.mjs';
import { applyChannelState, basePlan, shotXml } from '../app/lib/shotxml.mjs';
import { sha256File } from '../engine/hash.mjs';
import { requireTool, run } from '../engine/tools.mjs';

let dir, tools, file;
// 채널 순서대로 주파수: 스트림 a:0 = 300Hz(모노), a:1 = 600Hz(모노), a:2 = 900Hz(L)·1200Hz(R)
const FREQ = [300, 600, 900, 1200];
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-filech-'));
  tools = { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') };
  file = path.join(dir, 'XDCAM.mxf');
  const r = await run(tools.ffmpeg, ['-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30000/1001:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=48000:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=900:sample_rate=48000:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=1200:sample_rate=48000:duration=2',
    '-filter_complex', '[3:a][4:a]amerge=inputs=2[st]',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '[st]', '-c:v', 'mpeg2video', '-pix_fmt', 'yuv422p', '-c:a', 'pcm_s16le', file]);
  assert.equal(r.code, 0, r.stderr);
});
after(() => dir && fs.rmSync(dir, { recursive: true, force: true }));

// 채널 ch의 0.2~1.2초 구간에서 네 시험 주파수의 세기(Goertzel) — 가장 센 주파수(Hz)와 그 세기 / 다음 세기
async function freqOf(f, ch = 0) {
  const r = await run(tools.ffmpeg, ['-v', 'error', '-i', f, '-map', '0:a:0', '-af', `pan=mono|c0=c${ch}`, '-ss', '0.2', '-t', '1', '-f', 'f32le', '-c:a', 'pcm_f32le', '-ar', '48000', '-'], { binary: true });
  const buf = r.stdout;
  const x = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
  const power = FREQ.map((hz) => {
    const k = 2 * Math.cos((2 * Math.PI * hz) / 48000);
    let s1 = 0, s2 = 0;
    for (const v of x) { const s = v + k * s1 - s2; s2 = s1; s1 = s; }
    return s1 * s1 + s2 * s2 - k * s1 * s2;
  });
  const order = power.map((p, i) => [p, i]).sort((a, b) => b[0] - a[0]);
  return { hz: FREQ[order[0][1]], ratio: order[0][0] / Math.max(1e-12, order[1][0]) };
}
// 기대한 주파수가 가장 세고, 다른 채널 소리가 섞이지 않았다(다음 세기보다 30dB 이상)
const near = (got, want, msg) => assert.ok(got.hz === want && got.ratio > 1000, `${msg}: 가장 센 주파수 ${got.hz}Hz(기대 ${want}Hz), 다른 주파수와 차 ${(10 * Math.log10(got.ratio)).toFixed(1)}dB`);

test('FILECH-1 모든 음성 스트림의 모든 채널을 채널마다 불러온다(역할: 홀수 = 음성, 짝수 = 현장음)', async () => {
  const lib = new Library();
  const shot = lib.makeFileShot([file]);
  assert.deepEqual(shot.audioStreams, [1, 1, 2]);
  assert.deepEqual(shot.channels.map((c) => c.role), ['voice', 'ambient', 'voice', 'ambient']);
  assert.deepEqual([0, 1, 2, 3, 4].map((c) => fileChannelSource(shot, c)), [[0, 0], [1, 0], [2, 0], [2, 1], null]);
  assert.equal(shot.monitorStreams, 3);
  assert.deepEqual(fileChannelRoles(1), ['mixed']);
  const before = await sha256File(file);
  const outs = await prepareFileAudio(shot, path.join(dir, 'work'), tools.ffmpeg);
  assert.equal(outs.length, 4);
  for (const [c, f] of outs.entries()) {
    near(await freqOf(f), FREQ[c], `CH${c + 1}`);
    assert.deepEqual(shot.channels[c].inputs, [f]);
  }
  assert.equal(await sha256File(file), before, '원본이 바뀜');
  // 다시 부르면 캐시를 쓴다
  const again = lib.makeFileShot([file]);
  assert.deepEqual(await prepareFileAudio(again, path.join(dir, 'work'), tools.ffmpeg), outs);
});

test('FILECH-2 출력 배치: CH1 음성·CH2 현장음, 삭제한 채널은 같은 역할 채널이 대신, 음소거는 자리 유지', async () => {
  const shot = new Library().makeFileShot([file]);
  await prepareFileAudio(shot, path.join(dir, 'work'), tools.ffmpeg);
  let p = basePlan(shot, null);
  assert.deepEqual([p.voiceChannels, p.ambientChannels], [[0], [1]]);
  applyChannelState(shot, p, { off: [true, false, false, false], mute: [] });
  assert.deepEqual([p.voiceChannels, p.ambientChannels], [[2], [1]], 'CH1을 빼면 CH3이 음성');
  p = basePlan(shot, null);
  applyChannelState(shot, p, { off: [], mute: [false, true, false, false] });
  assert.deepEqual(p.mutedChannels, [1]);
  const xml = shotXml(shot, p);
  assert.match(xml, /XDCAM_ch1\.wav/);
  assert.match(xml, /XDCAM_ch2\.wav/);
  // 채널이 하나뿐인 파일은 예전처럼 양쪽 현장음
  assert.deepEqual(basePlan({ channels: [{ role: 'mixed', inputs: [] }] }, null).ambientChannels, [0]);
});

test('FILECH-3 복구 작업 원본: 영상은 원본 그대로, 음성 스트림을 채널 순서대로 한 WAV로(표본 그대로)', async () => {
  const shot = new Library().makeFileShot([file]);
  const w = await shotWorkingSource(shot, path.join(dir, 'restore-src'), tools);
  assert.equal(w.file, file, '영상은 원본 파일');
  assert.ok(w.audio?.path && fs.existsSync(w.audio.path));
  assert.equal(w.audio.sha256, await sha256File(w.audio.path));
  const pr = JSON.parse((await run(tools.ffprobe, ['-v', 'error', '-show_entries', 'stream=channels,sample_rate,codec_name', '-of', 'json', w.audio.path])).stdout).streams[0];
  assert.equal(pr.channels, 4);
  assert.equal(pr.codec_name, 'pcm_s16le');
  for (let c = 0; c < 4; c++) near(await freqOf(w.audio.path, c), FREQ[c], `작업 WAV CH${c + 1}`);
  assert.match(w.note, /음성 스트림 3개/);
  // 다시 열면 만든 파일을 다시 쓴다
  const again = await shotWorkingSource(shot, path.join(dir, 'restore-src'), tools);
  assert.match(again.note, /다시 씀/);
  assert.equal(again.audio.sha256, w.audio.sha256);
});

test('FILECH-4 편집 모니터 프록시: CH1 → 왼쪽, CH2 → 오른쪽(섞지 않음)', async () => {
  const shot = new Library().makeFileShot([file]);
  const st = await proxyState(shot, path.join(dir, 'preview'), tools);
  const done = st.file || (await st.job);
  const f = typeof done === 'string' ? done : done?.file;
  assert.ok(f && fs.existsSync(f), '프록시가 만들어지지 않음');
  near(await freqOf(f, 0), FREQ[0], '왼쪽');
  near(await freqOf(f, 1), FREQ[1], '오른쪽');
});
