// CH1 대비 대역별 말소리 평균 스펙트럼 차(dB, 전체 음량 차 뺌) — 톤 맞추기가 어디서 못 맞추는지
import { speechLtas } from '../../engine/audio_match.mjs';
import { decodePcm } from '../../engine/pcm.mjs';
const d = 'p2-test/20261113/0001P4_';
const L = async (f) => speechLtas((await decodePcm(d + f, {})).channels[0], 48000);
const ref = await L('ch1.wav');
const files = process.argv.slice(2);
const n = ref.db.length;
const rows = [];
for (const f of files) {
  const x = await L(f), diff = Array.from(x.db, (v, k) => v - ref.db[k]);
  const m = diff.reduce((a, b) => a + b, 0) / n;
  rows.push([f, diff.map((v) => v - m)]);
}
console.log('점 수', n, '말소리 초 CH1', ref.speech_sec);
for (let k = 0; k < n; k += Math.max(1, Math.floor(n / 24))) console.log(String(k).padStart(3), rows.map(([f, r]) => r[k].toFixed(1).padStart(7)).join(''));
