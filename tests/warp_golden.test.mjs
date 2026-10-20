// 흔들림 보정 재표본(warpFrame) 결과 고정: 속도를 위해 고친 뒤에도(D-053) 출력 바이트가 그대로인지.
// 기대값은 고치기 전 코드(2026-10-20 83ebf89)로 같은 입력을 워프한 결과의 SHA-256 앞 16자.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { warpFrame } from '../engine/stabilize.mjs';

const WANT = { yuv422p10le: 'f10d5a137d2deb32', 'yuv422p10le-i': '09f3f14a14d4c808', yuv420p: '6fe1341cb40b113e', yuv444p: 'a043dad8083be33d' };

test('WARP 재표본 출력이 고치기 전과 바이트 동일(4:2:2 10bit 프레임·필드, 4:2:0 8bit 홀수 크기, 4:4:4)', () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const got = {};
  for (const [fmt, W, H, il] of [['yuv422p10le', 96, 54, false], ['yuv422p10le', 96, 54, true], ['yuv420p', 70, 41, false], ['yuv444p', 33, 20, false]]) {
    const f = pixelFormat(fmt, W, H, 'tv'), buf = Buffer.alloc(f.frameSize), p = planesOf(buf, f);
    for (const k of ['y', 'u', 'v']) for (let i = 0; i < p[k].length; i++) p[k][i] = Math.floor(rnd() * f.max);
    const h = crypto.createHash('sha256');
    // 소수 이동·회전·확대, 경계 밖으로 많이 나가는 이동까지
    for (const [c, zoom] of [[[3.37, -2.11, 0.004, 0.002], 1.04], [[-0.5, 0.25, -0.01, 0], 1], [[12, -9, 0.03, -0.01], 1.12]]) h.update(warpFrame(buf, f, { zoom, corr: [c, c.map((v) => v * 0.7)] }, 0, { interlaced: il, tff: true }));
    got[`${fmt}${il ? '-i' : ''}`] = h.digest('hex').slice(0, 16);
  }
  assert.deepEqual(got, WANT);
});
