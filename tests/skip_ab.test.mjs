// 아무 데나 옮겨도 바로 보정 전후를 비교(D-131): 빠른 시간축·정확한 찾기·계산 순서만 바꾼 FFT·트루 피크·처리 중 취소·잡음 샘플 건너뛰기·원본 확인의 양보
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { hashGate, sha256WithProgress } from '../app/lib/restore_source.mjs';
import { abortHook, makeFft } from '../engine/audio.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { interSamplePeaks, measureLoudness } from '../engine/loudness.mjs';
import { audioTimeline, audioTimelineFast, inspectSource } from '../engine/media_io.mjs';
import { buildOverview } from '../engine/overview.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { createAudioPreviewClient, previewAudio } from '../engine/preview.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { requireTool, run } from '../engine/tools.mjs';

let ctx, long;
before(async () => {
  ctx = await makeContext();
  // 말소리처럼 주기가 있는 소리 + 잡음 70초
  long = path.join(ctx.dir, 'long.wav');
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', "aevalsrc='0.2*sin(2*PI*150*t)*lt(mod(t,1),0.6)+0.02*(random(0)-0.5)':s=48000:d=70", '-c:a', 'pcm_s16le', long]);
  assert.equal(r.code, 0, r.stderr);
});
after(() => { if (ctx) cleanupContext(ctx); });

async function proj(file, params) {
  const p = createProject('sk');
  await addSource(p, file);
  const a = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  a.enabled = true;
  a.params = { ...a.params, ...params };
  return p;
}
const wav = (f) => { const b = fs.readFileSync(f); return new Float32Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length)); };

test('SK-1 빠른 음성 시간축: 전체 검사 전에 첫 시각·길이로 답하고 그 값으로 자른 표본은 전체 검사로 자른 것과 같다', async () => {
  for (const f of [ctx.files.noisy, ctx.files.video]) {
    const fast = await audioTimelineFast(f, { big: 0 }); // 큰 파일로 본다: 전체 검사는 나중에
    const full = await audioTimeline(f);
    if (!fast.pending) continue; // 길이를 알 수 없는 형식은 전체 검사를 기다린다
    assert.ok(Math.abs(fast.start - full.start) < 1e-6, `${f} 시작`);
    assert.ok(Math.abs(fast.end - full.end) <= 1024 / full.sample_rate + 1e-6, `${f} 끝 ${fast.end} ${full.end}`);
    const a = await decodePcm(f, { start: 2.3, end: 4.1, timeline: fast }), b = await decodePcm(f, { start: 2.3, end: 4.1 });
    assert.equal(a.startSec, b.startSec);
    a.channels.forEach((c, i) => assert.ok(Buffer.from(c.buffer, c.byteOffset, c.byteLength).equals(Buffer.from(b.channels[i].buffer, b.channels[i].byteOffset, b.channels[i].byteLength)), `${f} CH${i + 1}`));
    assert.equal((await audioTimelineFast(f)).pending, undefined, '전체 검사가 있으면 그 값');
  }
});

test('SK-2 뒤쪽 구간을 찾아 푼 표본 = 처음부터 푼 것을 자른 표본', async () => {
  for (const f of [ctx.files.noisy, ctx.files.video]) {
    const all = await decodePcm(f, {}), cut = await decodePcm(f, { start: 5.25, end: 6.5 });
    const tl = await audioTimeline(f), o = Math.round((cut.startSec - (all.startSec ?? tl.start - tl.origin)) * all.sampleRate);
    cut.channels.forEach((c, k) => { for (let i = 0; i < c.length; i++) if (c[i] !== all.channels[k][o + i]) assert.fail(`${f} CH${k + 1} ${i}: ${c[i]} ≠ ${all.channels[k][o + i]}`); });
  }
});

test('SK-3 두 단계씩 지나는 FFT = 한 단계씩 하는 FFT(비트까지), 트루 피크 = 모든 표본을 보간한 최댓값', () => {
  const plain = (re, im, inverse) => {
    const n = re.length, lv = Math.log2(n);
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < lv; b++) r |= ((i >> b) & 1) << (lv - 1 - b); if (r > i) { [re[i], re[r]] = [re[r], re[i]]; [im[i], im[r]] = [im[r], im[i]]; } }
    for (let size = 2; size <= n; size <<= 1) for (let i = 0; i < n; i += size) for (let j = 0; j < size / 2; j++) {
      const k = j * (n / size), wr = Math.cos((2 * Math.PI * k) / n), s = Math.sin((2 * Math.PI * k) / n), wi = inverse ? s : -s, p = i + j, q = p + size / 2;
      const tr = re[q] * wr - im[q] * wi, ti = re[q] * wi + im[q] * wr;
      re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  };
  let seed = 7; const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647) - 0.5;
  for (const n of [2, 4, 8, 256, 512, 2048, 8192]) for (const inv of [false, true]) {
    const re = Float64Array.from({ length: n }, rnd), im = Float64Array.from({ length: n }, rnd), r2 = re.slice(), i2 = im.slice();
    plain(re, im, inv); makeFft(n)(r2, i2, inv);
    for (let i = 0; i < n; i++) assert.ok(re[i] === r2[i] && im[i] === i2[i], `N=${n} inv=${inv} ${i}`);
  }
  for (const n of [1, 63, 64, 65, 5000, 48000]) {
    const x = Float32Array.from({ length: n }, (_, i) => rnd() * (0.1 + Math.abs(Math.sin(i / 3000)))), peak = Math.max(...interSamplePeaks(x));
    const got = measureLoudness([x], 48000).true_peak_dbtp;
    assert.ok(Math.abs(got - 20 * Math.log10(peak)) <= 0.051, `n=${n} ${got}`);
  }
});

test('SK-4 처리 중 취소: 작업자를 끝내지 않고 바로 멈추며, 다음 요청은 풀어 둔 원본을 다시 쓴다', async () => {
  const cl = createAudioPreviewClient();
  try {
    // 게이트는 켜지 않는다: 게이트를 켜면 미리듣기가 클립 전체를 처리해 캐시하므로(D-139) 창 처리 중 취소를 시험하지 못한다. 튀는 소리 낮추기도 같은 말소리 판단(voicingTrack)을 쓴다
    const p = await proj(long, { strength: 40, declick: 50, channels: [0] });
    await cl.preview(p, { start: 60, duration: 1, outDir: path.join(ctx.dir, 'k0') });
    const before = (await cl.stats()).client.worker_restarts;
    const opts = { start: 1, duration: 55 };
    const first = cl.preview(p, { ...opts, outDir: path.join(ctx.dir, 'k1') });
    await new Promise((r) => setTimeout(r, 900)); // 디코드는 끝나고 처리 중일 때
    const t = performance.now();
    cl.cancel();
    const r = await first.then(() => 'done', (e) => e.code);
    console.log('  SK-4 첫 요청 결과', r);
    if (r !== 'done') { assert.equal(r, 'CANCELLED'); assert.ok(performance.now() - t < 1400, `${performance.now() - t}ms`); }
    const again = await cl.preview(p, { start: 3, duration: 2, outDir: path.join(ctx.dir, 'k2') });
    assert.ok(again.samples > 0);
    assert.equal((await cl.stats()).client.worker_restarts, before, '작업자는 그대로');
  } finally { await cl.close(); }
  assert.equal(abortHook.check, null, '렌더(주 스레드)에는 걸리지 않는다');
});

test('SK-5 이어 듣기: 창의 끝 = 다음 창의 시작, 이음새에서 한 번에 처리한 것과 크게 다르지 않다. 먼 잡음 샘플은 짧게 잡으면 그 부분만 붙인다', async () => {
  const p = await proj(long, { strength: 40, channels: [0], noise_profile: { start_sec: 0.65, end_sec: 0.95 } });
  const go = (start, duration, k, spanMax) => previewAudio(p, { start, duration, outDir: path.join(ctx.dir, k), ...(spanMax && { spanMax }) });
  const a = await go(50, 5, 'a', 30), b = await go(a.end, 6, 'b', 30), w = await go(50, 11, 'w', 30);
  assert.equal(a.end, b.start);
  assert.ok(a.warnings.some((x) => x.code === 'PREVIEW_NOISE_SPLICED'));
  assert.ok(a.context.end - a.context.start < 10);
  assert.ok(!(await go(50, 5, 'c')).warnings.some((x) => x.code === 'PREVIEW_NOISE_SPLICED'), '기본값(120초)은 이어서 처리');
  const oa = wav(a.files.orig), ob = wav(b.files.orig), ow = wav(w.files.orig), pa = wav(a.files.processed), pb = wav(b.files.processed), pw = wav(w.files.processed);
  const n = oa.length;
  for (let i = 0; i < 2000; i++) assert.ok(oa[n - 1 - i] === ow[n - 1 - i] && ob[i] === ow[n + i], '원음은 이어 붙인 것과 같다');
  let d = 0, s = 0;
  for (let i = 0; i < 960; i++) { d += (pa[n - 1 - i] - pw[n - 1 - i]) ** 2 + (pb[i] - pw[n + i]) ** 2; s += pw[n - 1 - i] ** 2 + pw[n + i] ** 2; }
  assert.ok(10 * Math.log10(d / s) < -20, `이음새 차이 ${10 * Math.log10(d / s)}dB`);
});

test('SK-6 원본 확인은 사용자 요청 동안 쉬고, 급하면(렌더·저장) 쉬지 않는다 — 해시는 같다', async () => {
  const f = path.join(ctx.dir, 'big.bin');
  fs.writeFileSync(f, Buffer.alloc(40 * 1048576, 7));
  const want = await sha256File(f);
  let frac = 0;
  const release = hashGate.hold();
  const job = sha256WithProgress(f, (x) => { frac = x; });
  await new Promise((r) => setTimeout(r, 600));
  assert.ok(frac < 0.9, `쉬는 동안 ${frac}`);
  const t = performance.now();
  assert.equal(await hashGate.urgent(job), want);
  assert.ok(performance.now() - t < 3000);
  release(); release();
  assert.equal(hashGate.blocked(), true, '요청이 끝난 직후 잠깐은 더 쉰다');
  await hashGate.turn();
  assert.equal(hashGate.blocked(), false);
  assert.equal(await sha256WithProgress(f), want);
});

test('SK-7 큰 파일의 타임라인 파형: 나눠 뽑아도 한 번에 뽑은 것과 같다', async () => {
  const src = (await proj(long, {})).sources[0], info = await inspectSource(src);
  const a = await buildOverview(src, info, path.join(ctx.dir, 'o1'), { big: 0, chunkSec: 7 }), b = await buildOverview(src, info, path.join(ctx.dir, 'o2'));
  const x = a.peaks.flat(), y = b.peaks.flat();
  assert.equal(x.length, y.length);
  // 4kHz로 줄이는 필터가 조각 경계에서 다시 시작해 경계의 몇 표본만 다를 수 있다(표시 전용)
  let bad = 0;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i] - y[i]) > 0.02) bad++;
  assert.ok(bad <= 20, `${bad}/${x.length}`);
});
