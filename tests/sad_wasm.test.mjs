// 블록 정합 차 계산 WebAssembly SIMD(D-118): 결과는 JS 계산과 바이트까지 같아야 한다.
//  - 이 Node에서 SIMD를 실제로 쓴다(못 쓰면 시험이 아무것도 확인하지 않으므로 실패로 알린다)
//  - 크기가 16의 배수가 아닌 가장자리·32 블록·인터레이스·8bit·10bit, 12bit(16배가 Int16을 넘어 JS로)에서 mv·sad가
//    SIMD를 끈 프로세스(NRS_NO_WASM=1)의 결과와 같다
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { blockMotion } from '../engine/denoise.mjs';
import { wasmPlanes, wasmSadAvailable } from '../engine/sad_wasm.mjs';

const SELF = fileURLToPath(import.meta.url);
function synth(W, H, shift, max, seed0) {
  let seed = seed0;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const a = new Uint16Array(W * H);
  for (let i = 0; i < a.length; i++) {
    const x = i % W, y = Math.floor(i / W);
    a[i] = Math.max(0, Math.min(max, Math.round(max / 2 + (max / 6) * Math.sin((x + shift) / 7) * Math.cos((y + shift / 3) / 11) + (rnd() - 0.5) * (max / 16))));
  }
  return a;
}
const CASES = [
  [333, 187, 1023, { evenY: true }],
  [250, 141, 255, {}],
  [2100, 75, 1023, {}], // 32 블록, 가장자리 블록이 좁음
  [190, 130, 4095, {}], // 12bit — JS로
];
const hashes = () => CASES.map(([W, H, max, o], i) => {
  const m = blockMotion(synth(W, H, 0, max, 3 + i), synth(W, H, 4 + i, max, 9 + i), W, H, o);
  return crypto.createHash('sha256').update(Buffer.from(m.mv.buffer)).update(Buffer.from(m.sad.buffer)).digest('hex');
});

if (process.env.NRS_SAD_CHILD === '1') {
  process.stdout.write(JSON.stringify(hashes()));
} else {
  test('SIMD 차 계산 = JS 차 계산(정합 결과 바이트 같음)', () => {
    assert.ok(wasmSadAvailable, '이 Node에서 WebAssembly SIMD를 써야 함');
    assert.ok(wasmPlanes([{ a: Float32Array.from([1, 2.5, 1023.9375]) }]), '1/16 배수는 SIMD로');
    assert.equal(wasmPlanes([{ a: Float32Array.from([1, 1.03]) }]), null, '16배가 정수가 아닌 값(1/16 배수가 아님)은 JS로');
    assert.equal(wasmPlanes([{ a: Float32Array.from([0, 2048]) }]), null, '2047 넘음 → JS로');
    const child = spawnSync(process.execPath, [SELF], { env: { ...process.env, NRS_SAD_CHILD: '1', NRS_NO_WASM: '1' }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(hashes(), JSON.parse(child.stdout));
  });
}
