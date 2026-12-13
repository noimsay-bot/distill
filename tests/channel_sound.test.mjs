// 소리 없는 CH5 이후 줄 숨기기(D-162). 시험용 소리는 톤·무음·잡음 — 시험 전용 합성 신호다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import vm from 'node:vm';
import { createChannelSoundService, findSound } from '../app/lib/channel_sound.mjs';
import { FFMPEG } from '../app/lib/paths.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-chsound-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../app/public/seq_ops.js', import.meta.url), 'utf8'), ctx);
const O = ctx.window.SeqOps;

const TONE = '0.05*sin(2*PI*300*t)', SILENT = '0', BLIP = '0.02*sin(2*PI*500*t)*between(t,6,6.2)', HISS = '0.0006*(random(0)-0.5)';
// streams: 음성 스트림마다 채널 식 목록
function media(name, streams, sec = 8) {
  const f = path.join(dir, name);
  execFileSync(FFMPEG, ['-v', 'error', '-y', ...streams.flatMap((ex) => ['-f', 'lavfi', '-i', `aevalsrc='${ex.join('|')}':s=48000:d=${sec}`]), ...streams.flatMap((_, i) => ['-map', `${i}:a`]), '-c:a', 'pcm_s24le', f], { windowsHide: true });
  return f;
}
const p2 = (id, inputs) => ({ id, key: `p2:${id}`, source: 'p2', channels: inputs.map((x) => ({ inputs: [].concat(x) })), video: [] });
const file = (id, f, audioStreams) => ({ id, key: `file:${id}`, source: 'file', audioStreams, channels: Array.from({ length: audioStreams.reduce((a, b) => a + b) }, () => ({ inputs: [] })), video: [].concat(f).map((x) => ({ file: x })) });

test('CHS-1 소리가 있는 CH5 이후 채널만 찾는다(P2·스트림 여럿·한 스트림 여러 채널)', async () => {
  const tone = media('tone.wav', [[TONE]]), silent = media('silent.wav', [[SILENT]]), blip = media('blip.wav', [[BLIP]]), hiss = media('hiss.wav', [[HISS]]);
  const mono8 = media('mono8.mov', [[TONE], [TONE], [SILENT], [SILENT], [SILENT], [SILENT], [TONE], [SILENT]]);
  const mixed = media('mixed.mov', [[TONE, TONE], [SILENT, SILENT, SILENT, BLIP]]);
  let reads = 0;
  const shots = {
    silent8: p2('silent8', Array(8).fill(silent)),
    some: p2('some', [tone, tone, silent, silent, silent, blip, hiss, tone]),
    linked: p2('linked', [tone, tone, tone, tone, [silent, tone], [silent, silent]]), // 뒤 조각에만 소리
    four: p2('four', Array(4).fill(silent)),
    noFile: p2('noFile', [tone, tone, tone, tone, null, tone]),
    mono8: file('mono8', mono8, Array(8).fill(1)),
    mixed: file('mixed', mixed, [2, 4]),
    gone: p2('gone', Array(8).fill(path.join(dir, 'no-card.mxf'))),
  };
  const make = () => createChannelSoundService({ getShot: (n) => shots[n], shotDir: (s) => path.join(dir, 'work', s.id), ffmpeg: FFMPEG, find: (...a) => { reads++; return findSound(...a); } });
  const svc = make(), sound = async (n) => (await svc.soundOf(n)).sound;
  assert.deepEqual(await sound('four'), []);
  assert.equal(reads, 0, '4채널 클립은 읽지 않는다');
  assert.deepEqual(await sound('silent8'), []);
  assert.equal(reads, 4, 'CH5~CH8만 읽는다');
  assert.deepEqual(await sound('some'), [5, 7], '잠깐 난 소리도 소리, 마이크 없는 입력의 쉬익은 아님');
  assert.deepEqual(await sound('linked'), [4]);
  assert.deepEqual(await sound('noFile'), [5]);
  assert.deepEqual(await sound('mono8'), [6]);
  assert.deepEqual(await sound('mixed'), [5]);
  // 카드를 뺀 것을 소리 없음으로 보지 않는다
  await assert.rejects(svc.soundOf('gone'), /카드나 드라이브/);
  await assert.rejects(svc.soundOf('nope'), /빈에 없습니다/);
  // 다시 켜도 잰 값을 쓰고, 파일이 바뀌면 다시 잰다
  const n = reads;
  assert.deepEqual((await make().soundOf('some')).sound, [5, 7]);
  assert.equal(reads, n);
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(blip, t, t);
  await make().soundOf('some');
  assert.ok(reads > n);
});

test('CHS-2 읽지 못한 파일은 오류(소리 없음이 아님)', async () => {
  const bad = path.join(dir, 'bad.wav');
  fs.writeFileSync(bad, 'not audio');
  await assert.rejects(findSound(FFMPEG, bad, [[0, 0]]), /읽지 못했습니다/);
});

test('CHS-3 음성 줄: CH1~CH4는 늘, 그 뒤는 소리 있는 클립이 있을 때만, 모르면 숨기지 않는다', () => {
  const rows = (clips) => [...O.audioRows(clips, (c) => c.n, (c) => c.sound)];
  assert.deepEqual(rows([]), [0, 1, 2, 3]);
  assert.deepEqual(rows([{ n: 2 }, { n: 8, sound: [] }]), [0, 1, 2, 3]);
  assert.deepEqual(rows([{ n: 8, sound: [6] }, { n: 8, sound: [4, 6] }, { n: 4 }]), [0, 1, 2, 3, 4, 6]);
  assert.deepEqual(rows([{ n: 6, sound: null }, { n: 8, sound: [] }]), [0, 1, 2, 3, 4, 5]);
});
