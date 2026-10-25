// 지속 미리듣기 작업자(D-087): 같은 원본·같은 설정은 디코드·처리를 다시 하지 않고, 결과는 매번 새로 처리한 것과 표본까지 같다.
// 설정·원본이 바뀌면 다시 처리, 문맥이 필요한 효과(음량 단계)는 클립 전체 결과를 재사용해 구간만 다르게 자른다. 처리 함수는 입력 PCM을 바꾸지 않는다.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { processAudio } from '../engine/audio.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { createAudioPreviewClient, previewAudio } from '../engine/preview.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';

let ctx, cl;
before(async () => { ctx = await makeContext(); cl = createAudioPreviewClient({ budgetBytes: 256 * 1048576 }); });
after(async () => { await cl?.close(); if (ctx) cleanupContext(ctx); });

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
async function proj(file, params) {
  const p = createProject('ap');
  await addSource(p, file);
  const a = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  a.enabled = true;
  a.params = { ...a.params, ...params };
  return p;
}
let n = 0;
// 작업자 결과(캐시 경유)와 작업자 없이 매번 새로 처리한 결과의 WAV 바이트·측정값이 같은지
async function same(p, opts, label) {
  const dir = path.join(ctx.dir, `w${n++}`), ref = path.join(ctx.dir, `r${n++}`);
  const got = await cl.preview(p, { ...opts, outDir: dir });
  const want = await previewAudio(p, { ...opts, outDir: ref });
  for (const k of ['orig', 'processed', 'removed']) assert.equal(sha(got.files[k]), sha(want.files[k]), `${label}: ${k}.wav`);
  for (const k of ['start', 'end', 'samples', 'pipeline', 'loudness', 'context', 'listen_match_db']) assert.deepEqual(got[k], want[k], `${label}: ${k}`);
  return got;
}

test('AP-1 같은 설정 반복 = 디코드·처리 재사용, 설정 변경 = PCM 재사용 후 다시 처리 — 결과는 매번 새로 처리한 것과 같은 바이트', async () => {
  const p = await proj(ctx.files.noisy, { strength: 60 });
  const a = await same(p, { start: 1, duration: 3 }, '처음');
  assert.ok(a.cache.decodes >= 1 && a.cache.processed === 1);
  const b = await same(p, { start: 1, duration: 3 }, '반복');
  assert.equal(b.cache.decodes, 0);
  assert.equal(b.cache.processed, 0);
  p.clips[0].filters.find((x) => x.id === 'audio_restore').params.strength = 30;
  const c = await same(p, { start: 1, duration: 3 }, '강도 변경');
  assert.equal(c.cache.decodes, 0, '원본 PCM은 그대로 재사용');
  assert.equal(c.cache.processed, 1, '설정이 바뀌면 다시 처리(이전 결과를 쓰지 않음)');
});

test('AP-2 문맥이 필요한 효과(음량 단계): 클립 전체 처리 결과를 재사용하고 구간만 다르게 자른다', async () => {
  const p = await proj(ctx.files.noisy, { strength: 40, level: 60 });
  const a = await same(p, { start: 0.5, duration: 2 }, '구간 1');
  assert.equal(a.context.full_clip, true);
  const b = await same(p, { start: 5, duration: 3 }, '구간 2');
  assert.equal(b.cache.decodes + b.cache.processed, 0, '같은 클립 전체 결과');
  assert.notEqual(a.start, b.start);
});

test('AP-3 원본이 바뀌면(수정 시각) 같은 경로여도 다시 디코드', async () => {
  const f = path.join(ctx.dir, 'changing.wav');
  fs.copyFileSync(ctx.files.noisy, f);
  const p = await proj(f, { strength: 50 });
  await same(p, { start: 0, duration: 2 }, '처음');
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(f, t, t);
  const b = await same(p, { start: 0, duration: 2 }, '수정 시각 바뀜');
  assert.ok(b.cache.decodes >= 1 && b.cache.processed === 1);
});

test('AP-4 처리 함수는 입력 PCM을 바꾸지 않는다(캐시한 원본 표본을 여러 요청이 함께 써도 안전)', async () => {
  const pcm = await decodePcm(ctx.files.stereo, {});
  const copy = pcm.channels.map((c) => Float32Array.from(c));
  for (const params of [{ strength: 70 }, { strength: 40, level: 50, compress: 30 }, { strength: 30, highpass_hz: 120, eq: [{ freq: 3000, gain_db: 2, q: 1 }] }]) {
    processAudio(pcm.channels, pcm.sampleRate, { algorithm: 'nrs-spectral-attenuation-2', wet: 100, ...params }, { clipStartSec: 0 });
    pcm.channels.forEach((c, i) => assert.ok(Buffer.from(c.buffer).equals(Buffer.from(copy[i].buffer)), `CH${i + 1} 입력이 바뀜: ${JSON.stringify(params)}`));
  }
});

test('AP-5 기다리던 요청은 새 요청에 밀리고(SUPERSEDED), 취소하면 CANCELLED', async () => {
  const p = await proj(ctx.files.noisy, { strength: 20 });
  const a = cl.preview(p, { start: 0, duration: 2, outDir: path.join(ctx.dir, 's1') });
  const b = cl.preview(p, { start: 2, duration: 2, outDir: path.join(ctx.dir, 's2') });
  const c = cl.preview(p, { start: 4, duration: 2, outDir: path.join(ctx.dir, 's3') });
  await assert.rejects(b, (e) => e.code === 'SUPERSEDED');
  assert.ok((await a).samples > 0);
  assert.ok((await c).samples > 0);
  const d = cl.preview(p, { start: 6, duration: 2, outDir: path.join(ctx.dir, 's4') }), e2 = cl.preview(p, { start: 7, duration: 2, outDir: path.join(ctx.dir, 's5') });
  cl.cancel();
  await assert.rejects(e2, (e) => e.code === 'CANCELLED');
  await d.then(() => {}, (e) => assert.equal(e.code, 'CANCELLED'));
  assert.ok((await cl.preview(p, { start: 1, duration: 1, outDir: path.join(ctx.dir, 's6') })).samples > 0, '취소 뒤 다시 정상');
});
