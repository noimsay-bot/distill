// 싱크/스케치 판정과 SYNC/SK 모음(D-157): 길이 20초 이상 + CH1 음성 = 싱크, 나머지 스케치. 스케치는 앞, 싱크는 뒤.
// 시험용 소리는 크기가 오르내리는 톤(말소리 흉내)·일정한 험·무음 — 시험 전용 합성 신호다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import vm from 'node:vm';
import { createClipKindService, hasVoice, measureLevels } from '../app/lib/clip_kind.mjs';
import { FFMPEG } from '../app/lib/paths.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-kind-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../app/public/seq_ops.js', import.meta.url), 'utf8'), ctx);
const O = ctx.window.SeqOps;
const plain = (v) => JSON.parse(JSON.stringify(v));

const VOICE = '0.1*sin(2*PI*300*t)*(0.1+0.9*gt(sin(2*PI*1.5*t),0))', HUM = '0.008*sin(2*PI*60*t)', SILENT = '0';
function wav(name, exprs, sec) {
  const f = path.join(dir, name);
  execFileSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='${exprs.join('|')}':s=48000:d=${sec}`, f], { windowsHide: true });
  return f;
}
const p2 = (id, seconds, inputs) => ({ id, key: `p2:${id}`, source: 'p2', seconds, channels: [{ role: 'voice', inputs }, { role: 'ambient', inputs: [] }], video: [] });

test('KIND-1 판정: 20초 이상이고 CH1에 음성이 있을 때만 싱크', async () => {
  const voice = wav('voice.wav', [VOICE], 21), hum = wav('hum.wav', [HUM], 21), silent = wav('silent.wav', [SILENT], 21);
  const stereo = wav('stereo.wav', [SILENT, VOICE], 21); // CH2에만 말소리
  let reads = 0;
  const shots = {
    sync: p2('sync', 21, [voice]), hum: p2('hum', 21, [hum]), silent: p2('silent', 21, [silent]),
    short: p2('short', 19.99, [voice]), edge: p2('edge', 20, [voice]),
    linked: p2('linked', 42, [silent, voice]), // 이어 붙인 클립: 뒤 조각에만 말소리
    file: { id: 'file', key: 'file:1', source: 'file', seconds: 21, hasAudio: true, channels: [{ role: 'voice', inputs: [] }, { role: 'ambient', inputs: [] }], video: [{ file: stereo }] },
    mute: { id: 'mute', key: 'file:2', source: 'file', seconds: 60, hasAudio: false, channels: [], video: [{ file: silent }] },
    gone: p2('gone', 21, [path.join(dir, 'no-card.mxf')]),
  };
  const make = () => createClipKindService({ getShot: (n) => shots[n], shotDir: (s) => path.join(dir, 'work', s.id), ffmpeg: FFMPEG, measure: (...a) => { reads++; return measureLevels(...a); } });
  const svc = make(), kind = async (n) => (await svc.kindOf(n)).kind;
  assert.equal(await kind('short'), 'sketch');
  assert.equal(reads, 0, '20초 미만은 소리를 읽지 않는다');
  assert.equal(await kind('sync'), 'sync');
  assert.equal(await kind('edge'), 'sync');
  assert.equal(await kind('hum'), 'sketch', '일정한 험은 음성이 아니다');
  assert.equal(await kind('silent'), 'sketch');
  assert.equal(await kind('linked'), 'sync');
  assert.equal(await kind('file'), 'sketch', 'CH1만 본다');
  assert.equal(await kind('mute'), 'sketch');
  // 카드를 뺀 것을 스케치로 판정하지 않는다
  await assert.rejects(svc.kindOf('gone'), /카드나 드라이브/);
  await assert.rejects(svc.kindOf('nope'), /빈에 없습니다/);
  // 앱을 다시 켜도 잰 값을 쓰고, 파일이 바뀌면 다시 잰다
  const n = reads;
  assert.equal((await make().kindOf('sync')).kind, 'sync');
  assert.equal(reads, n);
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(voice, t, t);
  await make().kindOf('sync');
  assert.equal(reads, n + 1);
});

test('KIND-2 음성 기준: 실제 카드에서 잰 값(2026-12-13)', () => {
  for (const [p95_db, spread_db] of [[-30.4, 12.99], [-22.8, 3.07], [-33.8, 6.76]]) assert.equal(hasVoice({ p95_db, spread_db }), true);
  // 마이크 안 씀, 전원 험, 마이크를 꽂다 뺀 소리
  for (const [p95_db, spread_db] of [[-89.7, 0.4], [-45.2, 0.75], [-44.6, 1.07], [-66.7, 22.24]]) assert.equal(hasVoice({ p95_db, spread_db }), false);
  assert.equal(hasVoice(null), false);
});

test('KIND-3 모으기: 스케치 앞 · 싱크 뒤, 묶음 안 순서·in/out·복구·뺀 채널 그대로', () => {
  const clips = [
    { id: 1, name: 'sk1', kind: 'sketch', in: 0, out: 9 },
    { id: 2, name: 'sy1', kind: 'sketch', in: 100, out: 119, chOff: [1] },
    { id: 3, name: 'sk2', kind: 'sketch', in: 5, out: 9, restored: { file: 'r' } },
    { id: 4, name: 'sy2', kind: 'sketch', in: 0, out: 29 },
    { id: 5, name: 'sy1', kind: 'sketch', in: 120, out: 121 }, // 나눈 싱크의 짧은 조각도 싱크
    { id: 6, name: 'sk1', kind: 'sketch', in: 20, out: 20 },
  ];
  const before = JSON.stringify(clips), kinds = { sk1: 'sketch', sk2: 'sketch', sy1: 'sync', sy2: 'sync' };
  const r = plain(O.gatherKinds(clips, kinds));
  assert.deepEqual(r.clips.map((c) => c.id), [1, 3, 6, 2, 4, 5]);
  assert.deepEqual([r.at, r.sketch, r.sync, r.moved], [16, 3, 3, true]);
  assert.deepEqual(r.clips[3], { ...clips[1], kind: 'sync' });
  assert.deepEqual(r.clips[1], clips[2]);
  assert.equal(JSON.stringify(clips), before, '받은 배열은 그대로');
  // 다시 눌러도 같다, 한 종류뿐이면 옮기지 않는다
  assert.equal(O.gatherKinds(r.clips, kinds).moved, false);
  assert.equal(O.gatherKinds(clips.slice(0, 1), kinds).moved, false);
});

test('KIND-4 In~Out 안에서만 모으기: 밖의 클립과 경계에 걸친 클립은 그대로(D-163)', () => {
  const clips = [
    { id: 1, name: 'sy1', kind: 'sync', in: 0, out: 9 }, // 0~9 밖
    { id: 2, name: 'sy2', kind: 'sketch', in: 0, out: 9 }, // 10~19
    { id: 3, name: 'sk1', kind: 'sketch', in: 0, out: 4 }, // 20~24
    { id: 4, name: 'sy1', kind: 'sketch', in: 0, out: 4 }, // 25~29
    { id: 5, name: 'sk2', kind: 'sketch', in: 0, out: 9 }, // 30~39
    { id: 6, name: 'sk1', kind: 'sketch', in: 0, out: 9 }, // 40~49
  ], kinds = { sk1: 'sketch', sk2: 'sketch', sy1: 'sync', sy2: 'sync' }, order = (r) => r.clips.map((c) => c.id).join('');
  let r = plain(O.gatherKinds(clips, kinds, [10, 39]));
  assert.equal(order(r), '135246');
  assert.deepEqual([r.at, r.sketch, r.sync, r.part, r.moved], [25, 2, 2, 0, true]);
  assert.equal(r.clips[0].kind, 'sync');
  // 걸친 클립(2번 앞부분, 5번 뒷부분)은 제자리, 개수를 알려 준다
  r = plain(O.gatherKinds(clips, kinds, [15, 35]));
  assert.equal(order(r), '123456');
  assert.deepEqual([r.part, r.sketch, r.sync], [2, 1, 1]);
  r = plain(O.gatherKinds(clips, kinds, [8, 45]));
  assert.equal(order(r), '135246');
  assert.equal(r.part, 2);
  // 통째로 든 클립이 없으면 아무것도 옮기지 않는다, 구간이 전체면 예전과 같다
  r = plain(O.gatherKinds(clips, kinds, [12, 14]));
  assert.deepEqual([order(r), r.moved, r.sketch + r.sync, r.part], ['123456', false, 0, 1]);
  assert.deepEqual(plain(O.gatherKinds(clips, kinds, [0, 49])), plain(O.gatherKinds(clips, kinds)));
});

test('KIND-5 파형 줄 높이·피크 읽기(D-163)', () => {
  assert.deepEqual(plain(O.rowHeights([false, false, false, false], 100)), [25, 25, 25, 25]);
  const h = plain(O.rowHeights([true, false, false, false], 100));
  assert.equal(h[0], 44);
  assert.ok(h.slice(1).every((x) => x === 18));
  assert.ok(plain(O.rowHeights([true, true, false, false], 60)).every((x) => x >= 18), '좁아도 줄이 사라지지 않는다');
  const p = Uint8Array.from([0, 0, 9, 0, 7]);
  assert.equal(O.peakIn(p, 2.2, 2.4, 4), 9, '한 칸이 한 프레임보다 좁아도 그 프레임');
  assert.equal(O.peakIn(p, 0, 2, 4), 0);
  assert.equal(O.peakIn(p, 3, 9, 3), 0, '클립 끝 뒤는 보지 않는다');
  assert.equal(O.peakIn(p, 3, 9, 4), 7);
});
