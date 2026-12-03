// 낮출 목소리 구간 제안(D-124): 카메라 마이크 하나에 인터뷰이와 기자(카메라 가까이)가 함께 들어 있을 때, 기자 쪽으로 보이는 말 덩어리를 찾는다.
// 제안만 한다 — 편집자가 구간을 고치고 지우고 더한다(늘 맞힐 수는 없다: 사용자 2026-11-17).
//  1) 말 덩어리: 유성음 프레임(voicingTrack voiced)을 300ms보다 짧은 틈은 잇고 앞뒤 100ms 넓힌 것. 유성음 5프레임(50ms) 미만은 버림
//  2) 덩어리마다 유성음 프레임의 중앙값: 크기(dB) · 음높이(log2 Hz) · 주기성(0~1, 가까운 마이크일수록 울림이 적어 높다)
//  3) 표준화한 세 값(가중 1·1·0.5)으로 두 무리(k-평균, 초기값 = 가장 작은·큰 덩어리)
//  4) 더 큰 무리 = 카메라 가까운 목소리(기자 추정). 두 무리 거리(표준편차 단위)로 확신도 — 낮으면 화면에 그렇게 알린다
// 생성 없음: 구간만 고르고, 적용(duck)은 지정 구간 이득을 낮추기만 한다.
import { voicingTrack } from './audio.mjs';

const med = (v) => { if (!v.length) return NaN; const s = [...v].sort((a, b) => a - b); return s[s.length >> 1]; };
export function suggestSpeakers(x, sr, { clipStartSec = 0 } = {}) {
  const tr = voicingTrack(x, sr), F = tr.frames, H = tr.hopS;
  const segs = [];
  let cur = null;
  for (let f = 0; f < F; f++) {
    if (!tr.voiced[f]) continue;
    if (cur && f - cur.b <= 30) cur.b = f + 1; else { cur = { a: f, b: f + 1 }; segs.push(cur); }
  }
  const items = [];
  for (const s of segs) {
    const L = [], P = [], Q = [];
    for (let f = s.a; f < s.b; f++) if (tr.voiced[f] && tr.f0[f] > 0) { L.push(tr.en[f]); P.push(Math.log2(tr.f0[f])); Q.push(tr.harm[f]); }
    if (L.length < 5) continue;
    const a = Math.max(0, s.a - 10), b = Math.min(F, s.b + 10);
    items.push({ a, b, level: med(L), pitch: med(P), periodic: med(Q), n: L.length });
  }
  const r2 = (v) => Math.round(v * 100) / 100;
  const toSec = (f) => Math.round((clipStartSec + (f * H) / sr) * 1000) / 1000;
  if (items.length < 2) return { ranges: [], speakers: [], confidence: 'low', segments: items.length };
  // 표준화(덩어리 길이로 가중하지 않음 — 짧은 끼어들기 말도 한 표)
  const keys = [['level', 1], ['pitch', 1], ['periodic', 0.5]];
  const z = items.map(() => []);
  for (const [k, w] of keys) {
    const v = items.map((it) => it[k]), m = v.reduce((p, q) => p + q, 0) / v.length;
    const sd = Math.sqrt(v.reduce((p, q) => p + (q - m) ** 2, 0) / v.length) || 1;
    items.forEach((it, i) => z[i].push(((it[k] - m) / sd) * w));
  }
  const dist = (p, q) => Math.sqrt(p.reduce((s, v, i) => s + (v - q[i]) ** 2, 0));
  let lo = 0, hi = 0;
  items.forEach((it, i) => { if (it.level < items[lo].level) lo = i; if (it.level > items[hi].level) hi = i; });
  let c = [z[lo].slice(), z[hi].slice()], lab = new Uint8Array(items.length);
  for (let it = 0; it < 30; it++) {
    let moved = false;
    z.forEach((v, i) => { const l = dist(v, c[0]) <= dist(v, c[1]) ? 0 : 1; if (l !== lab[i]) { lab[i] = l; moved = true; } });
    for (const k of [0, 1]) { const mem = z.filter((_, i) => lab[i] === k); if (mem.length) c[k] = mem[0].map((_, d) => mem.reduce((s, v) => s + v[d], 0) / mem.length); }
    if (!moved && it > 0) break;
  }
  const groups = [0, 1].map((k) => {
    const mem = items.filter((_, i) => lab[i] === k);
    return { k, mem, level: med(mem.map((m) => m.level)), pitch: med(mem.map((m) => m.pitch)), periodic: med(mem.map((m) => m.periodic)), sec: mem.reduce((s, m) => s + ((m.b - m.a) * H) / sr, 0) };
  }).filter((g) => g.mem.length);
  if (groups.length < 2) return { ranges: [], speakers: [], confidence: 'low', segments: items.length };
  // 두 무리 거리 ÷ 무리 안 퍼짐
  const spread = Math.sqrt(z.reduce((s, v, i) => s + dist(v, c[lab[i]]) ** 2, 0) / z.length) || 1;
  const sepScore = dist(c[0], c[1]) / spread;
  const near = groups[0].level >= groups[1].level ? groups[0] : groups[1], far = near === groups[0] ? groups[1] : groups[0];
  // 크기 차가 작으면 '가까운 목소리'라는 가정 자체가 서지 않는다 — 무리가 갈려도 낮음(실제 0001P4 CH2: 기자·인터뷰이 크기 차 0.6dB, 음높이 121·126Hz로 섞임, 2026-11-17)
  const gap = near.level - far.level;
  // 실제 0001P4 두 채널 모두 거리 1.7에서 두 사람이 섞였다(CH1 크기 차 7.1dB인데도 후보의 60%가 인터뷰이) → 2 미만은 낮음
  const confidence = sepScore >= 2.2 && gap >= 6 ? 'high' : sepScore >= 2 && gap >= 4 ? 'medium' : 'low';
  const desc = (g) => ({ seconds: Math.round(g.sec * 10) / 10, segments: g.mem.length, level_db: Math.round(g.level * 10) / 10, pitch_hz: Math.round(2 ** g.pitch), periodicity: r2(g.periodic) });
  const ranges = near.mem.map((m) => ({ start_sec: toSec(m.a), end_sec: toSec(m.b) }));
  return { ranges, speakers: [{ role: 'near', ...desc(near) }, { role: 'far', ...desc(far) }], confidence, separation: r2(sepScore), level_gap_db: Math.round(gap * 10) / 10, segments: items.length, other_ranges: far.mem.map((m) => ({ start_sec: toSec(m.a), end_sec: toSec(m.b) })) };
}

// 화면 '낮출 목소리 찾기'(제안만)
export async function autoSpeakers(src, { channel, signal } = {}) {
  const { decodePcm } = await import('./pcm.mjs');
  const { sourceAudioPath } = await import('./media_io.mjs');
  const pcm = await decodePcm(sourceAudioPath(src), { signal });
  if (!(Number.isInteger(channel) && channel >= 0 && channel < pcm.channels.length)) throw new Error(`CH${channel + 1}이 없습니다.`);
  return { channel, ...suggestSpeakers(pcm.channels[channel], pcm.sampleRate, { clipStartSec: pcm.startSec ?? 0 }) };
}
