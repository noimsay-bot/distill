// 채널 파형(D-163): 소리가 있는지, 어디부터 있는지가 프레임 단위로 맞는지. 시험용 톤은 시험 전용 합성 신호다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createWaveService, readPeaks } from '../app/lib/channel_wave.mjs';
import { FFMPEG } from '../app/lib/paths.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-wave-'));
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const SEC = 1001 / 30000;
function wav(name, exprs, frames) {
  const f = path.join(dir, name);
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='${exprs.join('|')}':s=48000:d=${(frames * SEC).toFixed(6)}`, '-c:a', 'pcm_s24le', f], { windowsHide: true });
  return f;
}
const tone = (from, amp = 0.5) => `${amp}*sin(2*PI*400*t)*gte(t,${(from * SEC).toFixed(6)})`;
const bytes = (r) => [...Buffer.from(r.peaks, 'base64')], first = (p) => p.findIndex((v) => v > 0);
const p2 = (id, parts, channels) => ({ id, key: `p2:x:${id}`, source: 'p2', frames: parts.reduce((a, b) => a + b, 0), video: parts.map((frames) => ({ file: 'x', frames })), channels: channels.map((inputs) => ({ inputs })) });

test('WAVE-1 카드 클립: 늦게 시작하는 소리, 무음, 조각 이음, 빈 채널', async () => {
  let reads = 0;
  const shots = {
    late: p2('late', [90], [[wav('late.wav', [tone(60)], 90)], [wav('mute.wav', ['0'], 90)], [null]]),
    two: p2('two', [40, 50], [[wav('t1.wav', ['0'], 40), wav('t2.wav', [tone(10)], 50)]]),
    gone: p2('gone', [90], [[path.join(dir, 'no-card.wav')]]),
  };
  const make = () => createWaveService({ getShot: (n) => shots[n], shotDir: (s) => path.join(dir, 'work', s.id), ffmpeg: FFMPEG, read: (...a) => { reads++; return readPeaks(...a); } });
  const svc = make(), r = await svc.waveOf({ name: 'late', ch: 0 }), p = bytes(r);
  assert.deepEqual([r.frames, p.length, first(p)], [90, 90, 60], '소리가 시작하는 프레임');
  // 0.5 = −6dBFS → (90−6)/90×255 = 238
  assert.ok(p.slice(61, 89).every((v) => Math.abs(v - 238) <= 1), String(p.slice(61, 70)));
  assert.equal(first(bytes(await svc.waveOf({ name: 'late', ch: 1 }))), -1);
  const n = reads;
  assert.equal(first(bytes(await svc.waveOf({ name: 'late', ch: 2 }))), -1);
  assert.equal(reads, n, '파일이 없는 채널은 읽을 것이 없다');
  assert.equal(first(bytes(await svc.waveOf({ name: 'two', ch: 0 }))), 50);
  // 다시 켜도 잰 값을 쓴다
  const m = reads;
  assert.deepEqual(bytes(await make().waveOf({ name: 'late', ch: 0 })), p);
  assert.equal(reads, m);
  await assert.rejects(svc.waveOf({ name: 'gone', ch: 0 }), /카드나 드라이브/); // 뺀 카드를 '소리 없음'으로 보이지 않는다
  await assert.rejects(svc.waveOf({ name: 'nope', ch: 0 }), /빈에 없습니다/);
  await assert.rejects(svc.waveOf({ name: 'late', ch: 3 }), /채널/);
});

test('WAVE-2 여러 채널 파일은 한 번 읽어 모두 재고, 복구 결과는 구간·늦춤 자리에 놓는다', async () => {
  const f = wav('multi.wav', ['0', tone(30), tone(0, 0.05)], 90), part = wav('part.wav', ['0', tone(5)], 40);
  let reads = 0;
  const shot = { id: 'm', key: 'file:m', source: 'file', frames: 90, video: [{ file: f, frames: 90 }], audioStreams: [3], channels: [{ inputs: [] }, { inputs: [] }, { inputs: [] }] };
  const svc = createWaveService({ getShot: () => shot, shotDir: () => path.join(dir, 'work', 'm'), ffmpeg: FFMPEG, read: (...a) => { reads++; return readPeaks(...a); } });
  const [a, b, c] = await Promise.all([0, 1, 2].map((ch) => svc.waveOf({ name: 'm', ch })));
  assert.equal(reads, 1);
  assert.deepEqual([a, b, c].map((r) => first(bytes(r))), [-1, 30, 0]);
  assert.ok(Math.abs(bytes(c)[40] - 181) <= 1); // 0.05 = −26dBFS
  // 영상까지 복구한 구간 결과: 구간 시작(20)부터
  const v = await svc.waveOf({ name: 'm', ch: 1, restored: { file: part, has_video: true, range: { in: 20, out: 60 } } });
  assert.equal(first(bytes(v)), 25);
  // 음성만: 늦출 표본 수만큼 뒤로
  const d = await svc.waveOf({ name: 'm', ch: 1, restored: { file: part, has_video: false, range: { in: 20, out: 60 }, audio_delay_samples: Math.round(20 * SEC * 48000) } });
  assert.equal(first(bytes(d)), 25);
});
