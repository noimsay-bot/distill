// 지속 미리보기 서비스(D-085, engine/frame_preview.mjs · frame_client.mjs):
//  - 결과가 기존 previewVideoFrame과 같다(원본·처리 PNG 바이트, 히스토그램·통계·경고·단계, 스코프 PNG) — 캐시·디코더 세션을 거쳐도
//  - 반복 프레임·이웃·효과 변경·마스크 변경·원본 변경에서 무엇을 재사용하고 무엇을 새로 하는지
//  - 메모리 상한, 작업자 취소·대체·오류 복구
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { createFramePreviewClient } from '../engine/frame_client.mjs';
import { createFramePreview } from '../engine/frame_preview.mjs';
import { inspect } from '../engine/media_io.mjs';
import { PngPipe, rawToPngBuffer } from '../engine/preview_cache.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { decodeFrames, previewVideoFrame } from '../engine/video_render.mjs';

let ctx;
before(async () => { ctx = await makeContext(); });
after(() => { if (ctx) cleanupContext(ctx); });

async function proj(file, mutate) {
  const p = createProject('fp');
  await addSource(p, file);
  mutate?.(p);
  return p;
}
const fx = (p, id) => p.clips[0].filters.find((x) => x.id === id);
const mask = (cx = 0.5) => ({ id: 'face1', type: 'ellipse', keyframes: [{ frame: 0, cx, cy: 0.5, rx: 0.2, ry: 0.3, angle: 0 }, { frame: 40, cx: cx + 0.05, cy: 0.5, rx: 0.2, ry: 0.3, angle: 10 }] });
const CONFIGS = {
  wb: (p) => { const w = fx(p, 'white_balance'); w.enabled = true; w.params = { ...w.params, temperature: 25, tint: -5, assume_color: 'bt709' }; },
  expo_v3_skin: (p) => { p.masks.push(mask()); const e = fx(p, 'masked_exposure'); e.enabled = true; e.mask_id = 'face1'; e.params = { ...e.params, ev: 1, feather: 12, skin_mask: 60, assume_transfer: 'bt709' }; },
  dn_r1_wb: (p) => { CONFIGS.wb(p); const d = fx(p, 'video_denoise'); d.enabled = true; d.params = { ...d.params, strength: 40, chroma: 30, temporal_radius: 1 }; },
};
let dirN = 0;
const ref = (p, n, info, opts = {}) => previewVideoFrame(p, n, { outDir: path.join(ctx.dir, `ref${dirN++}`), info, ...opts });
function sameAsRef(got, want, label) {
  assert.ok(got.images.orig.equals(fs.readFileSync(want.files.orig)), `${label}: 원본 PNG`);
  assert.ok(got.images.processed.equals(fs.readFileSync(want.files.processed)), `${label}: 처리 PNG`);
  for (const k of ['frame', 'applied', 'geometry', 'interlaced', 'width', 'height']) assert.deepEqual(got[k], want[k], `${label}: ${k}`);
  assert.deepEqual(got.display, want.display, `${label}: display`);
  assert.deepEqual(got.steps, want.steps, `${label}: steps`);
  assert.deepEqual(got.skipped, want.skipped, `${label}: skipped`);
  assert.deepEqual(got.histogram, want.histogram, `${label}: histogram`);
  assert.deepEqual(got.stats, want.stats, `${label}: stats`);
  assert.deepEqual(got.warnings, want.warnings, `${label}: warnings`);
}

test('FP-1 PNG 파이프 변환 = 기존 임시 파일 변환(같은 바이트)', async () => {
  const info = await inspect(ctx.files.video422), v = info.video[0];
  const p = await proj(ctx.files.video422);
  const want = await ref(p, 3, info, { maxWidth: 200 });
  const { frames, f } = await decodeFrames(ctx.files.video422, v, 3, 1);
  const got = await rawToPngBuffer(frames[0], f, v, { width: want.display.width, height: want.display.height });
  assert.ok(got.equals(fs.readFileSync(want.files.orig)));
  // 지속 변환기(같은 ffmpeg에 이어서 넣기)도 같은 바이트 — 8bit 4:2:0 MPEG-2 · 10bit 4:2:2 인터레이스 ProRes, 줄임/원래 크기
  for (const file of ['video', 'video422']) {
    const inf = await inspect(ctx.files[file]), vv = inf.video[0];
    const { frames: fr, f: ff } = await decodeFrames(ctx.files[file], vv, 2, 3);
    for (const size of [null, { width: 160, height: 90 }]) {
      const pp = new PngPipe(ff, vv, size);
      try { for (const b of fr) assert.ok((await pp.encode(b)).equals(await rawToPngBuffer(b, ff, vv, size)), `${file} ${size ? '줄임' : '원래 크기'}`); } finally { pp.close(); }
    }
  }
});

test('FP-2 결과 동일: 효과 조합 × 프레임 이동(앞·이웃·뒤·멀리) — 캐시·디코더 세션을 거쳐도 기존 미리보기와 같은 바이트', async () => {
  for (const file of ['video', 'video422']) {
    const info = await inspect(ctx.files[file]);
    for (const [name, mut] of Object.entries(CONFIGS)) {
      const svc = createFramePreview({ budgetBytes: 256 * 1048576 });
      const p = await proj(ctx.files[file], mut);
      for (const n of [5, 6, 7, 3, 7, 30]) {
        if (n >= p.clips[0].out_frame_exclusive) continue;
        const got = await svc.render(p, n, { info, maxWidth: 240 });
        sameAsRef(got, await ref(p, n, info, { maxWidth: 240 }), `${file}/${name}/프레임 ${n}`);
        assert.equal(got.applied, true);
        assert.deepEqual(got.skipped, []);
      }
      svc.reset();
    }
  }
});

test('FP-3 재사용 구분: 같은 프레임 = 결과 재사용, 효과만 바뀜 = 디코드 재사용·결과 새로, 이웃 = 세션 이어 읽기, 마스크 바뀜 = 기준·히스토그램 새로', async () => {
  const info = await inspect(ctx.files.video);
  const p = await proj(ctx.files.video, CONFIGS.expo_v3_skin);
  const svc = createFramePreview({ budgetBytes: 256 * 1048576 });
  const a = await svc.render(p, 10, { info });
  assert.equal(a.cache.result_hit, false);
  assert.ok(a.cache.decode_spawns >= 1);
  // 같은 프레임·같은 설정: 디코드·PNG 없이 결과 재사용(같은 그림)
  const b = await svc.render(p, 10, { info });
  assert.equal(b.cache.result_hit, true);
  assert.equal(b.cache.decode_spawns + b.cache.frames_decoded + b.cache.png_encodes, 0);
  assert.ok(b.images.processed.equals(a.images.processed));
  // 효과 값만 바꿈: 원본 프레임·기준은 재사용(디코드 0), 처리 그림은 새로(원본 그림은 재사용 → PNG 1회)
  fx(p, 'masked_exposure').params.ev = 1.5;
  const c = await svc.render(p, 10, { info });
  assert.equal(c.cache.result_hit, false);
  assert.equal(c.cache.frames_decoded, 0);
  assert.equal(c.cache.png_encodes, 1);
  assert.equal(c.cache.png_spawns, 0, '같은 형식·크기의 PNG 변환기를 다시 씀');
  assert.ok(!c.images.processed.equals(a.images.processed), '이전 보정 결과를 돌려주면 안 됨');
  sameAsRef(c, await ref(p, 10, info), '효과 변경 후');
  // 마스크 이동: 그 프레임 기준·히스토그램은 새로 계산되어 결과가 바뀐다(디코드는 재사용)
  p.masks = [mask(0.4)];
  const d = await svc.render(p, 10, { info });
  assert.equal(d.cache.frames_decoded, 0);
  assert.notDeepEqual(d.histogram.orig, c.histogram.orig);
  sameAsRef(d, await ref(p, 10, info), '마스크 변경 후');
  // 다음 프레임: 앞서 읽어 둔(또는 같은 ffmpeg에서 이어 읽은) 프레임 — 새 ffmpeg 시작 없음
  const e = await svc.render(p, 11, { info });
  assert.equal(e.cache.decode_spawns, 0);
  sameAsRef(e, await ref(p, 11, info), '이웃 프레임');
  // 뒤로 가면(캐시에 없는 프레임) 새로 찾는다 — 0·15번은 기준 프레임으로, 10~13번은 앞서 읽어 캐시에 있음
  const g = await svc.render(p, 5, { info });
  assert.ok(g.cache.decode_spawns >= 1);
  sameAsRef(g, await ref(p, 5, info), '뒤로 이동');
  const st = svc.stats();
  assert.ok(st.cache.kinds.frame.hits > 0 && st.cache.kinds.anchor.hits > 0 && st.result_hits === 1);
  svc.reset();
});

test('FP-4 원본이 바뀌면(크기·수정 시각) 같은 경로여도 캐시를 쓰지 않는다', async () => {
  const file = path.join(ctx.dir, 'changing.mov');
  fs.copyFileSync(ctx.files.video, file);
  const info = await inspect(file);
  const p = await proj(file, CONFIGS.wb);
  const svc = createFramePreview({ budgetBytes: 256 * 1048576 });
  const a = await svc.render(p, 4, { info });
  assert.equal((await svc.render(p, 4, { info })).cache.result_hit, true);
  // 내용은 같고 수정 시각만 바뀐 경우도 다른 원본으로 본다(경로만으로 식별하지 않음)
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(file, t, t);
  const b = await svc.render(p, 4, { info });
  assert.equal(b.cache.result_hit, false);
  assert.ok(b.cache.decode_spawns >= 1 && b.cache.frames_from_cache === 0);
  assert.ok(b.images.processed.equals(a.images.processed));
  svc.reset();
});

test('FP-5 메모리 상한: 작은 상한에서도 결과는 같고, 캐시 바이트는 상한을 넘지 않으며 밀어낸 항목을 센다', async () => {
  const info = await inspect(ctx.files.video422);
  const p = await proj(ctx.files.video422, CONFIGS.dn_r1_wb);
  const frameBytes = 320 * 180 * 2 * 2;
  const budget = frameBytes * 4;
  const svc = createFramePreview({ budgetBytes: budget });
  for (const n of [2, 3, 4, 5, 6, 7, 8, 20, 21]) {
    const got = await svc.render(p, n, { info, maxWidth: 160 });
    sameAsRef(got, await ref(p, n, info, { maxWidth: 160 }), `작은 상한 프레임 ${n}`);
    assert.ok(svc.stats().cache.bytes <= budget);
  }
  const st = svc.stats();
  assert.ok(st.cache.evictions > 0);
  assert.ok(st.cache.peak_bytes <= budget);
  svc.reset();
});

test('FP-6 스코프는 요청할 때만: 원본 스코프는 효과가 바뀌어도 재사용, 바이트는 기존 미리보기와 같다', async () => {
  const info = await inspect(ctx.files.video);
  const p = await proj(ctx.files.video, CONFIGS.wb);
  const svc = createFramePreview({ budgetBytes: 256 * 1048576 });
  await svc.render(p, 6, { info });
  assert.equal(svc.stats().scope_computes, 0, '프레임만 요청하면 스코프를 계산하지 않음');
  const want = await ref(p, 6, info);
  const so = await svc.scopes('orig'), sp = await svc.scopes('processed');
  for (const k of ['waveform', 'parade', 'vectorscope', 'histogram']) {
    assert.ok(so[k].equals(fs.readFileSync(want.files[`orig_${k}`])), `orig ${k}`);
    assert.ok(sp[k].equals(fs.readFileSync(want.files[`processed_${k}`])), `processed ${k}`);
  }
  assert.deepEqual(so.summary, want.scopes.orig);
  assert.deepEqual(sp.summary, want.scopes.processed);
  fx(p, 'white_balance').params.temperature = 40;
  await svc.render(p, 6, { info });
  const before = svc.stats().scope_computes;
  await svc.scopes('orig');
  assert.equal(svc.stats().scope_computes, before, '원본 스코프 재사용');
  await svc.scopes('processed');
  assert.equal(svc.stats().scope_computes, before + 1, '처리 스코프는 새 결과로');
  svc.reset();
});

test('FP-7 작업자: 결과 동일, 기다리던 요청은 새 요청에 밀림(SUPERSEDED), 취소, 작업자 오류 뒤 다시 시작', async () => {
  const info = await inspect(ctx.files.video);
  const p = await proj(ctx.files.video, CONFIGS.wb);
  const cl = createFramePreviewClient({ budgetBytes: 128 * 1048576, test: true });
  try {
    const r = await cl.frame(p, 8, { info, maxWidth: 200 });
    sameAsRef({ ...r, images: { orig: Buffer.from(r.images.orig), processed: Buffer.from(r.images.processed) } }, await ref(p, 8, info, { maxWidth: 200 }), '작업자');
    // 첫 요청은 바로 보내지고, 둘째는 기다리다 셋째에 밀린다
    const a = cl.frame(p, 1, { info }), b = cl.frame(p, 2, { info }), c = cl.frame(p, 3, { info });
    await assert.rejects(b, (e) => e.code === 'SUPERSEDED');
    assert.equal((await a).frame, 1);
    assert.equal((await c).frame, 3);
    // 취소: 기다리던 요청은 즉시 CANCELLED, 진행 중인 요청은 취소되거나(빠르면) 끝난다
    const d = cl.frame(p, 12, { info }), e2 = cl.frame(p, 13, { info });
    cl.cancel();
    await assert.rejects(e2, (e) => e.code === 'CANCELLED');
    await d.then((x) => assert.equal(x.frame, 12), (e) => assert.equal(e.code, 'CANCELLED'));
    // 작업자 오류: 기다리던 요청은 실패로, 다음 요청은 새 작업자로 정상
    const f = cl.frame(p, 14, { info });
    cl._crash();
    await f.then(() => {}, (e) => assert.ok(['PREVIEW_WORKER_FAILED'].includes(e.code), e.code));
    const g = await cl.frame(p, 15, { info });
    assert.equal(g.frame, 15);
    const st = await cl.stats();
    assert.ok(st.client.superseded >= 1 && st.client.worker_failures >= 1);
  } finally { await cl.close(); }
});
