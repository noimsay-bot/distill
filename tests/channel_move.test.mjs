// 음성 채널 옮기기(D-179): 타임라인에서 CH2 막대를 끌어 CH1 자리에 놓으면 CH2의 소리가 CH1 자리로 나간다.
// 채널마다 다른 주파수의 사인파로, 출력(melt)과 편집 모니터에서 실제로 어느 채널이 들리는지 확인한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { after, before, test } from 'node:test';
import { proxyState } from '../app/lib/browser_proxy.mjs';
import { emptyCandidates } from '../app/lib/channel_presence.mjs';
import { canPickMonitor, Library, prepareFileAudio } from '../app/lib/library.mjs';
import { probeSegSource, segArgs } from '../app/lib/proxy_segments.mjs';
import { restoredPreview } from '../app/lib/restored_clip.mjs';
import { applyChannelState, basePlan, channelMap, clipChannels, mapChannels, writeShotMlt } from '../app/lib/shotxml.mjs';
import { sha256File } from '../engine/hash.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../app/public/seq_ops.js', import.meta.url), 'utf8'), ctx);
const O = ctx.window.SeqOps, plain = (v) => JSON.parse(JSON.stringify(v));
const melt = process.env.SHOTCUT_DIR && path.join(process.env.SHOTCUT_DIR, 'melt.exe');

let dir, tools, file;
const FREQ = [300, 600, 900, 1200];
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-chmove-'));
  tools = { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') };
  file = path.join(dir, 'ENG.mxf');
  const r = await run(tools.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30000/1001:duration=2',
    ...FREQ.flatMap((hz) => ['-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=2`]),
    '-map', '0:v', ...FREQ.flatMap((_, i) => ['-map', `${i + 1}:a`]), '-c:v', 'mpeg2video', '-pix_fmt', 'yuv422p', '-c:a', 'pcm_s16le', file]);
  assert.equal(r.code, 0, r.stderr);
});
after(() => dir && fs.rmSync(dir, { recursive: true, force: true }));

// 채널 ch에서 가장 센 시험 주파수. 소리가 없으면 0, 다른 채널이 섞였으면(30dB 안) 실패
async function heard(f, ch) {
  const r = await run(tools.ffmpeg, ['-v', 'error', '-i', f, '-map', '0:a:0', '-af', `pan=mono|c0=c${ch}`, '-ss', '0.3', '-t', '1', '-f', 'f32le', '-ar', '48000', '-'], { binary: true });
  assert.equal(r.code, 0, String(r.stderr));
  const x = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + (r.stdout.length & ~3)));
  assert.ok(x.length > 24000, `들을 소리가 모자람: ${x.length}`);
  if (x.every((v) => Math.abs(v) < 1e-4)) return 0;
  const p = FREQ.map((hz) => { const k = 2 * Math.cos((2 * Math.PI * hz) / 48000); let a = 0, b = 0; for (const v of x) { const s = v + k * a - b; b = a; a = s; } return [a * a + b * b - k * a * b, hz]; }).sort((a, b) => b[0] - a[0]);
  assert.ok(p[0][0] > 1000 * p[1][0], `${path.basename(f)} ${ch}: 채널이 섞임 ${JSON.stringify(p)}`);
  return p[0][1];
}

test('CHMOVE-1 옮기기 계산: 놓은 자리를 대신하고 떠난 자리는 비운다, 되돌려 놓기·자르기·합치기', () => {
  const four = () => 4;
  const c = [{ id: 1, name: 'a', in: 0, out: 9, chOff: [0] }, { id: 2, name: 'a', in: 10, out: 19 }];
  const r = plain(O.moveChannel(c, { 1: 1 }, 0, four));
  assert.deepEqual(r, [{ id: 1, name: 'a', in: 0, out: 9, chOff: [1], chMap: { 0: 1 } }, c[1]], '고른 클립만');
  assert.deepEqual(c[0], { id: 1, name: 'a', in: 0, out: 9, chOff: [0] }, '넘긴 배열은 그대로(되돌리기용)');
  assert.deepEqual(plain(O.moveChannel(r, { 1: 0 }, 1, four))[0], c[0], '제자리로 다시 끌면 옮기기 전과 같다');
  assert.deepEqual(plain(O.moveChannel(r, { 1: 0 }, 2, four))[0].chMap, { 2: 1 }, '옮긴 것을 또 옮기면 원래 채널(CH2)을 따라간다');
  assert.deepEqual(plain(O.moveChannel(c, { 2: 2 }, 0, four))[1], { ...c[1], chOff: [2], chMap: { 0: 2 } }, '소리가 있는 자리에 놓아도 교체(섞지 않음)');
  assert.equal(O.moveChannel(c, { 1: 0 }, 1, four), null, '이미 뺀 채널은 옮길 것이 없다');
  assert.equal(O.moveChannel(c, { 2: 1 }, 1, four), null);
  assert.equal(O.moveChannel(c, { 2: 1 }, 2, () => 2), null, '클립에 없는 자리');
  assert.deepEqual([O.monitorPair(c[1]), plain(O.monitorPair(r[0])), O.monitorPair({ chMap: { 2: 1 } })], [null, [1, 1], null]);
  assert.equal(O.joinAt(r, 10), null, '채널 배치가 다르면 합치지 않는다');
  assert.deepEqual(plain(O.sliceRange(r, 5, 12))[0].chMap, { 0: 1 }, '구간 내보내기에도 따라간다');
});

test('CHMOVE-2 서버 확인: 표가 없으면 예전 그대로, 틀린 표·없는 채널은 거부, 배치마다 다른 파일', () => {
  const tracks = { off: [], mute: [true] };
  assert.deepEqual(clipChannels(tracks, [1], {}), clipChannels(tracks, [1]));
  assert.equal(channelMap({ 1: 1 }), null);
  const o = clipChannels(tracks, [1], { 0: 1 });
  assert.deepEqual([o.map, o.tag, o.channels.off, o.channels.mute], [{ 0: 1 }, '_x1_m0f1', [false, true], [true]]);
  assert.notEqual(clipChannels(tracks, [1], { 0: 3 }).tag, o.tag);
  for (const bad of [{ 0: '1' }, { 0: -1 }, { x: 1 }, [1], 'x', { 0: 99 }]) assert.throws(() => channelMap(bad), /다시 옮기세요/);
  assert.throws(() => mapChannels({ label: 'S', channels: [{ inputs: [] }, { inputs: [] }] }, { 0: 2 }), /없는 음성 채널\(CH3\)/);
});

test('CHMOVE-3 출력: CH1을 지우고 CH2를 CH1 자리로 — 왼쪽에 CH2의 소리, 원본은 그대로', { skip: !(melt && fs.existsSync(melt)) }, async () => {
  const before = await sha256File(file);
  const shot = new Library().makeFileShot([file]);
  await prepareFileAudio(shot, path.join(dir, 'work'), tools.ffmpeg);
  const render = async (name, chOff, map, tracks = null) => {
    const o = clipChannels(tracks, chOff, map), s = mapChannels(shot, o.map), plan = basePlan(s, null);
    applyChannelState(s, plan, o.channels, o.channels ? await emptyCandidates(tools.ffmpeg, s, plan, o.channels) : null);
    const mlt = writeShotMlt(s, plan, path.join(dir, 'mlt'), o.tag), wav = path.join(dir, `${name}.wav`);
    const r = await run(melt, [mlt, '-consumer', `avformat:${wav}`, 'vn=1', 'acodec=pcm_s16le', 'ar=48000', 'channels=2', 'real_time=-1']);
    assert.ok(fs.existsSync(wav), r.stderr);
    return [await heard(wav, 0), await heard(wav, 1)];
  };
  assert.deepEqual(await render('base', undefined, undefined), [300, 600]);
  assert.deepEqual(await render('move', [1], { 0: 1 }), [600, 1200], '왼쪽 = CH2, 빈 CH2 자리는 채널 삭제와 같게 CH4가 대신');
  assert.deepEqual(await render('move2', [1, 3], { 0: 1 }), [600, 0], 'CH4도 뺐으면 오른쪽은 소리 없음');
  assert.deepEqual(await render('ch3', [2], { 0: 2 }), [900, 600]);
  assert.deepEqual(await render('mute', [1], { 0: 1 }, { mute: [true], off: [] }), [0, 1200], '음소거는 놓은 자리를 따른다');
  assert.equal(await sha256File(file), before, '원본이 바뀜');
});

test('CHMOVE-4 편집 모니터: CH3부터도 옮긴 대로 들린다(전체 미리보기·구간·복구 결과)', async () => {
  const shot = new Library().makeFileShot([file]);
  assert.equal(canPickMonitor(shot), true);
  assert.equal(canPickMonitor({ source: 'p2', video: [1, 2] }), false);
  const both = async (s, name) => {
    const st = await proxyState(s, path.join(dir, 'pv'), tools), f = st.file || await st.job;
    assert.ok(f, name);
    return [await heard(f, 0), await heard(f, 1)];
  };
  assert.deepEqual(await both(shot, '기본'), [300, 600]);
  assert.deepEqual(await both({ ...shot, monitorPick: [2, 1] }, 'CH3 → CH1'), [900, 600], '캐시가 기본 배치와 섞이지 않는다');
  const s = { ...shot, monitorPick: [3, 2] }, info = await probeSegSource(tools.ffprobe, s), out = path.join(dir, 'seg');
  const r = await run(tools.ffmpeg, segArgs(s, info, 0, `${out}.v.mp4`, `${out}.a.mp4`));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([await heard(`${out}.a.mp4`, 0), await heard(`${out}.a.mp4`, 1)], [1200, 900]);
  // 복구 결과: 네 채널이 한 스트림에 든 파일
  const rest = path.join(dir, 'restored.mov');
  const m = await run(tools.ffmpeg, ['-v', 'error', '-y', '-i', file, '-filter_complex', '[0:a:0][0:a:1][0:a:2][0:a:3]amerge=inputs=4[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'pcm_s16le', rest]);
  assert.equal(m.code, 0, m.stderr);
  assert.deepEqual(await both(restoredPreview(shot, rest, true, 'k1', 0, [1, 1]), '영상까지 복구'), [600, 600]);
  assert.deepEqual(await both(restoredPreview(shot, rest, false, 'k2', 0, [2, 1]), '음성만 복구'), [900, 600]);
});
