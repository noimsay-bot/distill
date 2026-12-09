// 잡소리 구간 후보 찾기(D-140): 화면 '잡소리 후보 찾기'(제안만 — 적용은 편집자가 들어 보고 고른 뒤)
// 원본 채널 하나만 읽는다(다른 채널을 참고하지 않음).
import { findBursts } from './audio.mjs';

export async function autoBursts(src, { channel, minRiseDb = 20, signal } = {}) {
  const { decodePcm } = await import('./pcm.mjs');
  const { sourceAudioPath } = await import('./media_io.mjs');
  const pcm = await decodePcm(sourceAudioPath(src), { signal });
  if (!(Number.isInteger(channel) && channel >= 0 && channel < pcm.channels.length)) throw new Error(`CH${channel + 1}이 없습니다.`);
  return { channel, ...findBursts(pcm.channels[channel], pcm.sampleRate, { clipStartSec: pcm.startSec ?? 0, minRiseDb }) };
}
