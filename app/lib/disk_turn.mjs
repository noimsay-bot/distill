// 긴 파일을 뒤에서 통째로 읽는 일(파형, 채널 소리, 싱크 판정)의 차례(D-178).
// 외장 드라이브의 37GB 파일을 셋이 함께 읽는 동안 커서를 옮기면 화면이 9초 넘게 나오지 않고 복구 준비도 함께 늦어졌다.
// - 화면이 구간을 읽는 동안, 복구로 여는 동안에는 쉰다. ffmpeg의 출력을 받지 않으면 파이프가 차서 ffmpeg도 파일을 더 읽지 않는다(멈췄다 이어 읽을 뿐 잰 값은 같다)
// - 같은 파일은 한 번에 하나만 읽는다
import path from 'node:path';
import { segsReading } from './proxy_segments.mjs';

const QUIET_MS = 1000; // 옮기기를 잇달아 할 때 그 사이마다 다시 끼어들지 않게
let opens = 0, last = 0;
// 복구로 여는 동안. 돌려준 함수를 부르면 끝
export function holdDisk() {
  opens++;
  let off = false;
  return () => { if (!off) { off = true; opens--; last = Date.now(); } };
}
export function diskBusy() {
  if (opens > 0 || segsReading()) { last = Date.now(); return true; }
  return Date.now() - last < QUIET_MS;
}
// p.stdout을 읽는 쪽이 'data' 처리기를 단 뒤에 부른다
export function yieldDisk(p, busy = diskBusy) {
  let paused = false;
  const t = setInterval(() => {
    const b = busy();
    if (b === paused) return;
    paused = b;
    if (b) p.stdout.pause(); else p.stdout.resume();
  }, 50);
  const end = () => { clearInterval(t); if (paused) { paused = false; p.stdout.resume(); } }; // 남은 출력을 받아야 close가 온다
  p.once('exit', end); p.once('error', end);
}

const tails = new Map(); // 파일 → 앞사람이 끝나는 Promise
export async function oneReader(file, fn) {
  const k = path.resolve(file).toLowerCase(), before = tails.get(k);
  let done;
  const mine = new Promise((r) => { done = r; });
  tails.set(k, mine);
  await before;
  try { return await fn(); } finally { done(); if (tails.get(k) === mine) tails.delete(k); }
}
