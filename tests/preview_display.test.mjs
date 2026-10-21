// 프레임 미리보기 표시 크기(D-056): 그림만 화면 크기로 줄이고, 처리·스코프·히스토그램·통계는 원본 해상도 그대로
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { displaySize, previewVideoFrame } from '../engine/video_render.mjs';

let ctx;
before(async () => { ctx = await makeContext(); });
after(() => { if (ctx) cleanupContext(ctx); });

const pngSize = (file) => { const b = fs.readFileSync(file); return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }; };

test('PD displaySize: 줄일 때만, 짝수, 비율 유지, 원본보다 크게 하지 않음', () => {
  assert.deepEqual(displaySize(3840, 2160, 1280), { width: 1280, height: 720, scaled: true });
  assert.deepEqual(displaySize(1920, 1080, 4000), { width: 1920, height: 1080, scaled: false });
  assert.deepEqual(displaySize(1920, 1080, null), { width: 1920, height: 1080, scaled: false });
  assert.deepEqual(displaySize(1080, 1920, 541), { width: 540, height: 960, scaled: true });
  const d = displaySize(1440, 1080, 777);
  assert.equal(d.width % 2, 0);
  assert.equal(d.height % 2, 0);
});

test('PD 줄인 미리보기: 그림 크기만 다르고 처리 통계·스코프·히스토그램은 원본 크기 미리보기와 같다', async () => {
  const src = ctx.files.video;
  const p = createProject('pd');
  await addSource(p, src);
  const wb = p.clips[0].filters.find((x) => x.id === 'white_balance');
  wb.enabled = true;
  wb.params.temperature = 25;
  const info = await inspect(src);
  const full = await previewVideoFrame(p, 5, { outDir: path.join(ctx.dir, 'full'), info });
  const half = Math.round(full.width / 2);
  const small = await previewVideoFrame(p, 5, { outDir: path.join(ctx.dir, 'small'), info, maxWidth: half });
  assert.equal(full.display.scaled, false);
  assert.deepEqual(pngSize(full.files.processed), { width: full.width, height: full.height });
  assert.equal(small.display.scaled, true);
  for (const k of ['orig', 'processed']) assert.deepEqual(pngSize(small.files[k]), { width: small.display.width, height: small.display.height }, k);
  assert.ok(small.display.width <= half);
  // 원본 해상도 값은 그대로
  assert.equal(small.width, full.width);
  assert.equal(small.height, full.height);
  assert.deepEqual(small.stats, full.stats);
  assert.deepEqual(small.histogram, full.histogram);
  assert.deepEqual(small.scopes, full.scopes);
  for (const k of ['processed_waveform', 'orig_vectorscope']) assert.ok(fs.readFileSync(small.files[k]).equals(fs.readFileSync(full.files[k])), k);
  assert.ok(Number.isFinite(small.timings_ms.process));
});
