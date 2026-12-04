// 블록 정합의 차 계산(절대 차 합)을 WebAssembly SIMD 정수로(D-118). npm 의존성·빌드 도구 없이 바이트를 여기서 직접 만든다.
// 결과가 같은 이유: 정합에 쓰는 값은 원해상도 정수 코드, 1/2 해상도 1/4 배수, 1/4 해상도 1/16 배수다(half()가 4개 평균).
// 모두 16배 하면 정수(코드 ≤ 2047이면 ≤ 32752)라 Int16에 들어가고, 정수 합은 정확하다 — JS의 double 합(같은 값들의 정확한 합)과 같은 수.
// 쓰지 않는 경우(부르는 쪽이 예전 JS로): SIMD를 못 씀, 값이 정수 코드가 아니거나 2047 넘음(16배가 Int16을 넘음), 블록 평균을 빼는 비교(dc).
//
// sad(a, as, b, bs, w, h, thr) → f64: a·b = 첫 화소 바이트 위치, as·bs = 줄 바이트 간격, w×h 화소(Int16).
//   줄마다 누적 합 T(16배 단위)가 thr을 넘으면 −1(어차피 쓰지 않는 후보 — 부르는 쪽이 여유를 두고 thr을 정한다), 아니면 T.

const u = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
const s = (n) => { const o = []; for (;;) { const b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { o.push(b); return o; } o.push(b | 0x80); } };
const f64 = (x) => [...new Uint8Array(new Float64Array([x]).buffer)];
const sect = (id, bytes) => [id, ...u(bytes.length), ...bytes];

// 지역 번호: 인자 0 a,1 as,2 b,3 bs,4 w,5 h,6 thr(f64) / 7 y,8 x,9 pa,10 pb,11 rs,12 d(i32) / 13 t(f64) / 14 acc(v128)
const A = 0, AS = 1, B = 2, BS = 3, W = 4, H = 5, THR = 6, Y = 7, X = 8, PA = 9, PB = 10, RS = 11, D = 12, T = 13, ACC = 14;
const get = (i) => [0x20, ...u(i)], set = (i) => [0x21, ...u(i)];
const I32 = (n) => [0x41, ...s(n)];
const simd = (op, ...imm) => [0xfd, ...u(op), ...imm];
const at2x = (p) => [...get(p), ...get(X), ...I32(1), 0x74, 0x6a]; // p + 2x
const LOOP = [0x02, 0x40, 0x03, 0x40], NEXT = [0x0c, 0, 0x0b, 0x0b]; // block{loop{ … br 0 }}
const code = [
  0x03, ...u(6), 0x7f, ...u(1), 0x7c, ...u(1), 0x7b, // 지역 6 i32, 1 f64, 1 v128
  0x44, ...f64(0), ...set(T),
  ...I32(0), ...set(Y),
  ...LOOP, // 줄
  ...get(Y), ...get(H), 0x4e, 0x0d, 1, // y >= h → 나감
  ...get(A), ...get(Y), ...get(AS), 0x6c, 0x6a, ...set(PA),
  ...get(B), ...get(Y), ...get(BS), 0x6c, 0x6a, ...set(PB),
  ...simd(0x0c, ...new Array(16).fill(0)), ...set(ACC),
  ...I32(0), ...set(X),
  ...LOOP, // 8화소씩
  ...get(X), ...I32(8), 0x6a, ...get(W), 0x4a, 0x0d, 1, // x + 8 > w → 나감
  ...get(ACC),
  ...at2x(PA), ...simd(0x00, 0, 0), // v128.load
  ...at2x(PB), ...simd(0x00, 0, 0),
  ...simd(0x91), ...simd(0x80), ...simd(0x7e), ...simd(0xae), ...set(ACC), // i16x8.sub → i16x8.abs → i32x4.extadd_pairwise_i16x8_s → i32x4.add
  ...get(X), ...I32(8), 0x6a, ...set(X),
  ...NEXT,
  ...get(ACC), ...simd(0x1b, 0), ...get(ACC), ...simd(0x1b, 1), 0x6a, ...get(ACC), ...simd(0x1b, 2), 0x6a, ...get(ACC), ...simd(0x1b, 3), 0x6a, ...set(RS),
  ...LOOP, // 남은 화소 하나씩
  ...get(X), ...get(W), 0x4e, 0x0d, 1,
  ...at2x(PA), 0x2e, 1, 0, ...at2x(PB), 0x2e, 1, 0, 0x6b, ...set(D), // d = a − b (i32.load16_s)
  ...get(RS), ...get(D), ...get(D), ...I32(31), 0x75, 0x73, ...get(D), ...I32(31), 0x75, 0x6b, 0x6a, ...set(RS), // rs += |d|
  ...get(X), ...I32(1), 0x6a, ...set(X),
  ...NEXT,
  ...get(T), ...get(RS), 0xb7, 0xa0, ...set(T), // t += rs
  ...get(T), ...get(THR), 0x64, 0x04, 0x40, 0x44, ...f64(-1), 0x0f, 0x0b, // t > thr → −1
  ...get(Y), ...I32(1), 0x6a, ...set(Y),
  ...NEXT,
  ...get(T), 0x0b,
];
// sad8(a, as, b, bs, w, h, out): 후보 8개(b, b+2, … 가로로 한 화소씩 옮긴 자리)의 합을 한 번에 — out에 i32 8개.
//   블록 화소 하나를 8칸에 퍼뜨려(splat) 이웃 8화소와 뺀다. 좁은 줄(1/4 해상도 4화소)의 전부 탐색용
const at2 = (p, i) => [...get(p), ...get(i), ...I32(1), 0x74, 0x6a];
const R = 7, C = 8, QA = 9, QB = 10, LO = 11, HI = 12, DV = 13, OUT = 6;
const code8 = [
  0x02, ...u(4), 0x7f, ...u(3), 0x7b,
  ...simd(0x0c, ...new Array(16).fill(0)), 0x22, ...u(LO), ...set(HI),
  ...I32(0), ...set(R),
  ...LOOP,
  ...get(R), ...get(H), 0x4e, 0x0d, 1,
  ...get(A), ...get(R), ...get(AS), 0x6c, 0x6a, ...set(QA),
  ...get(B), ...get(R), ...get(BS), 0x6c, 0x6a, ...set(QB),
  ...I32(0), ...set(C),
  ...LOOP,
  ...get(C), ...get(W), 0x4e, 0x0d, 1,
  ...at2(QA, C), 0x2e, 1, 0, ...simd(0x10), ...at2(QB, C), ...simd(0x00, 0, 0), ...simd(0x91), ...simd(0x80), ...set(DV), // |splat(a) − b[0..8)|
  ...get(LO), ...get(DV), ...simd(0xa7), ...simd(0xae), ...set(LO),
  ...get(HI), ...get(DV), ...simd(0xa8), ...simd(0xae), ...set(HI),
  ...get(C), ...I32(1), 0x6a, ...set(C),
  ...NEXT,
  ...get(R), ...I32(1), 0x6a, ...set(R),
  ...NEXT,
  ...get(OUT), ...get(LO), ...simd(0x0b, 0, 0), ...get(OUT), ...get(HI), ...simd(0x0b, 0, 16),
  0x0b,
];
const bytes = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  ...sect(1, [2, 0x60, 7, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7c, 1, 0x7c, 0x60, 7, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0]),
  ...sect(3, [2, 0, 1]),
  ...sect(5, [1, 0x00, 1]), // 메모리 최소 1쪽(64KB), 필요하면 늘림
  ...sect(7, [3, 3, ...[0x73, 0x61, 0x64], 0x00, 0, 4, ...[0x73, 0x61, 0x64, 0x38], 0x00, 1, 3, ...[0x6d, 0x65, 0x6d], 0x02, 0]),
  ...sect(10, [2, ...u(code.length), ...code, ...u(code8.length), ...code8]),
]);

let inst = null;
try {
  if (process.env.NRS_NO_WASM !== '1' && WebAssembly.validate(bytes)) inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
} catch { inst = null; }
export const wasmSadAvailable = !!inst;

// 판(Float32 값)들을 16배 Int16으로 메모리에 놓는다. 하나라도 16배가 정수가 아니거나 Int16을 넘으면 null(예전 JS로)
// 반환 { sad, offsets: Map(판 → 바이트 위치) }
// { a, raw: true }: a가 이미 작은 정수(Uint8, 4개 합 Uint16)면 16배 하지 않고 그대로 옮긴다 — 합도 1배 단위로 나온다
export function wasmPlanes(planes) {
  if (!inst) return null;
  // 0~31: sad8 결과 칸. 판마다 앞뒤 1KB 여백 — sad8이 탐색 창 가장자리에서 판 밖(버릴 후보)을 읽어도 메모리 안
  let total = 1024;
  const offs = [];
  for (const p of planes) { offs.push(total); total += ((p.a.length * 2 + 15) & ~15) + 1024; }
  const memory = inst.exports.mem;
  const need = total + 64;
  if (memory.buffer.byteLength < need) memory.grow(Math.ceil((need - memory.buffer.byteLength) / 65536));
  const buf = memory.buffer;
  for (let i = 0; i < planes.length; i++) {
    const src = planes[i].a, dst = new Int16Array(buf, offs[i], src.length);
    if (planes[i].raw) { dst.set(src); continue; }
    for (let k = 0; k < src.length; k++) {
      const v = src[k] * 16;
      if (!(v >= 0 && v <= 32767) || v !== Math.floor(v)) return null;
      dst[k] = v;
    }
  }
  return { sad: inst.exports.sad, sad8: inst.exports.sad8, out: new Int32Array(buf, 0, 8), offsets: new Map(planes.map((p, i) => [p, offs[i]])) };
}
