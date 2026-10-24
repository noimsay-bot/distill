// 테스트 전용 합성 자료 (DEVELOPMENT_SPEC §7.1: 비민감·합성 fixture. 실제 취재 원본에 섞지 않는다)
// 결정적 난수로 매번 같은 파일을 만든다.
import fs from 'node:fs';
import path from 'node:path';
import { writeRawF32 } from './pcm.mjs';
import { EngineError, requireTool, run } from './tools.mjs';

export const SR = 48000;

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

// 말소리 비슷한 신호: 기본음 + 배음, 음절 단위(약 4Hz) 진폭 변조, 사이사이 쉼
export function speechLike(seconds, { silenceHead = 1.5, seed = 7 } = {}) {
  const n = Math.round(seconds * SR);
  const x = new Float32Array(n);
  const rnd = prng(seed);
  let f0 = 140, t = 0;
  const syllables = [];
  for (let s = silenceHead; s < seconds - 0.3; ) {
    const dur = 0.18 + rnd() * 0.22;
    if (rnd() < 0.8) syllables.push([s, s + dur, 110 + rnd() * 90]);
    s += dur + 0.05 + rnd() * 0.25;
  }
  for (const [a, b, f] of syllables) {
    const i0 = Math.round(a * SR), i1 = Math.round(b * SR);
    for (let i = i0; i < i1 && i < n; i++) {
      const tt = (i - i0) / (i1 - i0);
      const env = Math.sin(Math.PI * tt) ** 2;
      f0 = f;
      t = i / SR;
      let v = 0;
      for (let h = 1; h <= 12; h++) {
        const fh = f0 * h;
        // 성도 공명 근사(700Hz, 1200Hz, 2600Hz 부근 강조)
        const formant = Math.exp(-((fh - 700) ** 2) / 2e5) + 0.7 * Math.exp(-((fh - 1200) ** 2) / 3e5) + 0.4 * Math.exp(-((fh - 2600) ** 2) / 5e5);
        v += (0.15 + formant) * Math.sin(2 * Math.PI * fh * t) / h;
      }
      x[i] = 0.18 * env * v;
    }
  }
  return { x, syllables };
}

// 말소리 비슷한 신호 v2(D-073 평가용, 실제 말소리 아님): 음높이가 움직이는 성대음(배음 ~5kHz, −12dB/oct) × 모음 포먼트(전이 40ms),
// 자음(ㅅ 4.5~9kHz 마찰 잡음, ㅎ 숨소리, ㅌ 막힘+파열+기식), 낱말 끝 모음은 150ms에 걸쳐 잦아듦(말끝).
// 구간 표시를 함께 돌려준다: words [{start,end}], fricatives [[a,b]], bursts [[a,b]], tails [[a,b]], voiced [[a,b]]
// opts: { seed, start(첫 말 시작초), pause(낱말 사이 쉼 [최소,최대]초), f0(기본 음높이), gain }
const VOWELS = [[750, 1250, 2600], [500, 1850, 2550], [300, 2250, 3000], [480, 900, 2500], [330, 800, 2400], [420, 1500, 2500]];
export function speechLikeV2(seconds, { seed = 21, start = 0.6, pause = [0.15, 0.5], f0 = 160, gain = 0.25 } = {}) {
  const n = Math.round(seconds * SR), x = new Float32Array(n), rnd = prng(seed);
  const marks = { words: [], fricatives: [], bursts: [], tails: [], voiced: [] };
  const noiseBand = (len, lo, hi) => { // 결정적 대역 잡음(바이쿼드 두 개 근사: 1차 고역 + 1차 저역 4번)
    const out = new Float32Array(len);
    let h = 0, prev = 0, l1 = 0, l2 = 0;
    const ah = Math.exp((-2 * Math.PI * lo) / SR), al = Math.exp((-2 * Math.PI * hi) / SR);
    for (let i = 0; i < len; i++) { const w = rnd() * 2 - 1; h = ah * (h + w - prev); prev = w; l1 = al * l1 + (1 - al) * h; l2 = al * l2 + (1 - al) * l1; out[i] = l2; }
    let p = 0; for (const v of out) p += v * v;
    const s = 1 / Math.sqrt(p / len + 1e-20);
    for (let i = 0; i < len; i++) out[i] *= s;
    return out;
  };
  let t = start, phase = 0;
  while (t < seconds - 0.6) {
    const ws = t, syl = 2 + Math.floor(rnd() * 3), base = f0 * (0.85 + 0.3 * rnd());
    let prevV = VOWELS[Math.floor(rnd() * VOWELS.length)];
    for (let k = 0; k < syl && t < seconds - 0.4; k++) {
      // 첫소리
      const c = rnd();
      if (c < 0.3) { // ㅅ
        const len = Math.round((0.09 + 0.05 * rnd()) * SR), i0 = Math.round(t * SR), nz = noiseBand(len, 4500, 9000);
        for (let i = 0; i < len && i0 + i < n; i++) x[i0 + i] += gain * 0.16 * Math.sin((Math.PI * i) / len) ** 0.7 * nz[i];
        marks.fricatives.push([t, t + len / SR]); t += len / SR;
      } else if (c < 0.45) { // ㅌ: 막힘 40ms + 파열 8ms + 기식 30ms
        t += 0.04;
        const len = Math.round(0.038 * SR), i0 = Math.round(t * SR), nz = noiseBand(len, 1500, 7000);
        for (let i = 0; i < len && i0 + i < n; i++) x[i0 + i] += gain * (i < 0.008 * SR ? 0.35 : 0.08 * (1 - i / len)) * nz[i];
        marks.bursts.push([t, t + 0.008]); t += len / SR;
      } else if (c < 0.55) { // ㅎ
        const len = Math.round(0.06 * SR), i0 = Math.round(t * SR), nz = noiseBand(len, 400, 6000);
        for (let i = 0; i < len && i0 + i < n; i++) x[i0 + i] += gain * 0.06 * Math.sin((Math.PI * i) / len) * nz[i];
        marks.fricatives.push([t, t + len / SR]); t += len / SR;
      }
      // 모음(유성음)
      const V = VOWELS[Math.floor(rnd() * VOWELS.length)], last = k === syl - 1;
      const dur = 0.12 + 0.1 * rnd() + (last ? 0.15 : 0), i0 = Math.round(t * SR), len = Math.round(dur * SR);
      const fStart = base * (1 + 0.08 * (rnd() - 0.5)), fEnd = base * (last ? 0.82 : 0.95 + 0.1 * rnd());
      for (let i = 0; i < len && i0 + i < n; i++) {
        const u = i / len, tr = Math.min(1, i / (0.04 * SR));
        const F = [0, 1, 2].map((j) => prevV[j] + (V[j] - prevV[j]) * tr);
        const fo = (fStart + (fEnd - fStart) * u) * (1 + 0.01 * Math.sin(2 * Math.PI * 5.5 * (i0 + i) / SR));
        phase += (2 * Math.PI * fo) / SR;
        let v = 0;
        for (let h = 1; h * fo < 5000; h++) {
          const fh = h * fo;
          const env = 1 / (1 + ((fh - F[0]) / 90) ** 2) + 0.6 / (1 + ((fh - F[1]) / 130) ** 2) + 0.3 / (1 + ((fh - F[2]) / 200) ** 2);
          v += ((0.05 + env) * Math.sin(h * phase)) / h;
        }
        const att = Math.min(1, i / (0.015 * SR)), rel = last ? Math.exp(-Math.max(0, u * dur - (dur - 0.15)) / 0.05) : Math.min(1, (len - i) / (0.02 * SR));
        x[i0 + i] += gain * 0.5 * att * rel * v;
      }
      marks.voiced.push([t, t + dur]);
      if (last) marks.tails.push([t + dur - 0.15, t + dur]);
      prevV = V;
      t += dur;
    }
    marks.words.push([ws, t]);
    t += pause[0] + (pause[1] - pause[0]) * rnd();
  }
  return { x, marks };
}

// 말소리 비슷한 신호 v3(D-082 자음 진단용 — 여전히 실제 말소리 아님). v2의 자음은 모음과 따로 만든 대역 잡음이었다.
// v3는 자음을 성도 공명으로 걸러 다음 모음과 겹쳐 잇는다(실제 발화처럼 자음 → 모음 전이가 한 흐름):
//   ㅅ: 고역 공명(5.5kHz·7.5kHz, 대역 2kHz) 잡음 110~150ms, 다음 모음과 25ms 겹침
//   ㅎ: 다음 모음 포먼트(F1·F2·F3)를 거친 기식 70ms, 25ms 겹침
//   ㅌ: 막힘 45ms + 파열 6ms(지수 감쇠 광대역) + 다음 모음 F2·F3·4.5kHz 공명 기식 45ms, 모음과 15ms 겹침
// 구간 표시: fricatives(ㅅ·ㅎ 전체), bursts(파열 6ms), aspirations(ㅌ 기식), voiced, tails, words
export function speechLikeV3(seconds, { seed = 21, start = 0.6, pause = [0.15, 0.5], f0 = 160, gain = 0.25 } = {}) {
  const n = Math.round(seconds * SR), x = new Float32Array(n), rnd = prng(seed);
  const marks = { words: [], fricatives: [], bursts: [], aspirations: [], tails: [], voiced: [] };
  // RBJ 대역 통과(봉우리 0dB) 공명 여러 개의 합 → RMS 1
  const shaped = (len, bands) => {
    const out = new Float64Array(len);
    const w0 = Array.from({ length: len }, () => rnd() * 2 - 1);
    for (const [f, bw, wt] of bands) {
      const w = (2 * Math.PI * Math.min(f, SR / 2 - 500)) / SR, al = Math.sin(w) / (2 * (f / bw)), a0 = 1 + al;
      const b0 = al / a0, b2 = -al / a0, a1 = (-2 * Math.cos(w)) / a0, a2 = (1 - al) / a0;
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let i = 0; i < len; i++) { const y = b0 * w0[i] + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = w0[i]; y2 = y1; y1 = y; out[i] += wt * y; }
    }
    let p = 0; for (const v of out) p += v * v;
    const s = 1 / Math.sqrt(p / len + 1e-20);
    return Float32Array.from(out, (v) => v * s);
  };
  const addAt = (sig, t0, env) => { const i0 = Math.round(t0 * SR); for (let i = 0; i < sig.length && i0 + i < n; i++) x[i0 + i] += env(i, sig.length) * sig[i]; };
  let t = start, phase = 0;
  while (t < seconds - 0.6) {
    const ws = t, syl = 2 + Math.floor(rnd() * 3), base = f0 * (0.85 + 0.3 * rnd());
    let prevV = VOWELS[Math.floor(rnd() * VOWELS.length)];
    for (let k = 0; k < syl && t < seconds - 0.4; k++) {
      const V = VOWELS[Math.floor(rnd() * VOWELS.length)], last = k === syl - 1, c = rnd();
      let overlap = 0;
      const fadeOut = (ov) => (i, len) => { const r = Math.min(1, i / (0.012 * SR)), f = (len - i) / (ov * SR); return r * (f < 1 ? 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, f)) : 1); };
      if (c < 0.3) { // ㅅ
        const dur = 0.11 + 0.04 * rnd(), len = Math.round(dur * SR);
        addAt(shaped(len, [[5500, 2000, 1], [7500, 2000, 0.8], [3000, 1500, 0.2]]).map((v) => v * gain * 0.14), t, fadeOut(0.025));
        marks.fricatives.push([t, t + dur]); overlap = 0.025; t += dur;
      } else if (c < 0.45) { // ㅌ
        t += 0.045;
        const bl = Math.round(0.006 * SR), b = shaped(bl, [[2500, 4000, 1], [5000, 4000, 0.8]]);
        addAt(b.map((v) => v * gain * 0.4), t, (i) => Math.exp(-i / (0.0015 * SR)));
        marks.bursts.push([t, t + 0.006]);
        const al = Math.round(0.045 * SR);
        addAt(shaped(al, [[V[1], 200, 1], [V[2], 300, 0.8], [4500, 1500, 0.5]]).map((v) => v * gain * 0.07), t + 0.006, fadeOut(0.015));
        marks.aspirations.push([t + 0.006, t + 0.051]); overlap = 0.015; t += 0.051;
      } else if (c < 0.55) { // ㅎ
        const len = Math.round(0.07 * SR);
        addAt(shaped(len, [[V[0], 150, 0.6], [V[1], 200, 1], [V[2], 300, 0.7]]).map((v) => v * gain * 0.06), t, fadeOut(0.025));
        marks.fricatives.push([t, t + 0.07]); overlap = 0.025; t += 0.07;
      }
      t -= overlap; // 모음은 자음 끝과 겹쳐 시작
      const dur = 0.12 + 0.1 * rnd() + (last ? 0.15 : 0), i0 = Math.round(t * SR), len = Math.round(dur * SR);
      const fStart = base * (1 + 0.08 * (rnd() - 0.5)), fEnd = base * (last ? 0.82 : 0.95 + 0.1 * rnd());
      for (let i = 0; i < len && i0 + i < n; i++) {
        const u = i / len, tr = Math.min(1, i / (0.04 * SR));
        const F = [0, 1, 2].map((j) => prevV[j] + (V[j] - prevV[j]) * tr);
        const fo = (fStart + (fEnd - fStart) * u) * (1 + 0.01 * Math.sin(2 * Math.PI * 5.5 * (i0 + i) / SR));
        phase += (2 * Math.PI * fo) / SR;
        let v = 0;
        for (let h = 1; h * fo < 5000; h++) {
          const fh = h * fo, env = 1 / (1 + ((fh - F[0]) / 90) ** 2) + 0.6 / (1 + ((fh - F[1]) / 130) ** 2) + 0.3 / (1 + ((fh - F[2]) / 200) ** 2);
          v += ((0.05 + env) * Math.sin(h * phase)) / h;
        }
        const att = Math.min(1, i / (0.015 * SR)), rel = last ? Math.exp(-Math.max(0, u * dur - (dur - 0.15)) / 0.05) : Math.min(1, (len - i) / (0.02 * SR));
        x[i0 + i] += gain * 0.5 * att * rel * v;
      }
      marks.voiced.push([t + overlap, t + dur]);
      if (last) marks.tails.push([t + dur - 0.15, t + dur]);
      prevV = V;
      t += dur;
    }
    marks.words.push([ws, t]);
    t += pause[0] + (pause[1] - pause[0]) * rnd();
  }
  return { x, marks };
}

// 지속 잡음: 갈색(공조·차량 저역) + 흰색 + 60Hz 험
export function steadyNoise(seconds, { level = 0.03, hum = 0.02, seed = 11 } = {}) {
  const n = Math.round(seconds * SR);
  const x = new Float32Array(n);
  const rnd = prng(seed);
  let brown = 0;
  for (let i = 0; i < n; i++) {
    const w = rnd() * 2 - 1;
    brown = 0.995 * brown + 0.05 * w;
    x[i] = level * (0.7 * brown + 0.3 * w) + hum * Math.sin((2 * Math.PI * 60 * i) / SR) + hum * 0.3 * Math.sin((2 * Math.PI * 180 * i) / SR);
  }
  return x;
}

async function encodeWav(file, channels, codec = 'pcm_s24le') {
  const raw = `${file}.f32`;
  writeRawF32(raw, channels);
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'f32le', '-ar', String(SR), '-ac', String(channels.length), '-i', raw, '-c:a', codec, file]);
  fs.rmSync(raw, { force: true });
  if (r.code !== 0) throw new EngineError('FIXTURE_FAILED', r.stderr, 5);
  return file;
}

export async function makeFixtures(dir, seconds = 10) {
  fs.mkdirSync(dir, { recursive: true });
  const { x: clean, syllables } = speechLike(seconds);
  const noise = steadyNoise(seconds);
  const noisy = Float32Array.from(clean, (v, i) => v + noise[i]);
  const files = {
    clean: await encodeWav(path.join(dir, 'clean.wav'), [clean]),
    noise: await encodeWav(path.join(dir, 'noise.wav'), [noise]),
    noisy: await encodeWav(path.join(dir, 'noisy.wav'), [noisy]),
    silent: await encodeWav(path.join(dir, 'silent.wav'), [new Float32Array(seconds * SR)]),
    stereo: await encodeWav(path.join(dir, 'stereo.wav'), [noisy, Float32Array.from(noise)], 'pcm_s16le'),
  };
  // 짧은 영상(29.97fps, 프레임 번호 표시) + 잡음 섞인 음성 — 립싱크·스트림 복사 확인용
  files.video = path.join(dir, 'video.mov');
  const r = await run(requireTool('ffmpeg'), [
    '-v', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=30000/1001:duration=${seconds}`,
    '-i', files.noisy,
    '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg2video', '-q:v', '4', '-c:a', 'pcm_s24le', '-shortest', files.video,
  ]);
  if (r.code !== 0) throw new EngineError('FIXTURE_FAILED', r.stderr, 5);
  // 4:2:2 10비트 인터레이스(TFF) + BT.709 표기 영상 2초 — P2(AVC-Intra 4:2:2 10bit 1080i)와 같은 형식 경로 시험용
  files.video422 = path.join(dir, 'video422.mov');
  const r2 = await run(requireTool('ffmpeg'), [
    '-v', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001:duration=2',
    '-i', files.noisy,
    '-map', '0:v', '-map', '1:a', '-vf', 'setparams=field_mode=tff:color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
    '-pix_fmt', 'yuv422p10le', '-c:v', 'prores_ks', '-profile:v', '2', '-flags', '+ilme+ildct',
    '-c:a', 'pcm_s24le', '-shortest', files.video422,
  ]);
  if (r2.code !== 0) throw new EngineError('FIXTURE_FAILED', r2.stderr, 5);
  // 지원하지 않는 입력(T-14): 미디어가 아닌 바이트
  files.garbage = path.join(dir, 'not_media.mxf');
  fs.writeFileSync(files.garbage, Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37) % 251)));
  return { files, syllables, seconds, noiseOnly: [0.2, 1.3] };
}
