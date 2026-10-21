// 렌더 시작 전 준비(D-055): 원본 SHA-256 비교를 처리와 같이 돌려도, 내용이 바뀐 원본(크기 같음)으로 만든 결과는 내보내지 않는다
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject, renderProjectIsolated } from '../engine/render.mjs';

let ctx;
before(async () => { ctx = await makeContext(); });
after(() => { if (ctx) cleanupContext(ctx); });

async function audioProject(file) {
  const p = createProject('prep');
  await addSource(p, file);
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  f.enabled = true;
  f.params.strength = 40;
  return p;
}

test('RP 크기가 같고 내용만 바뀐 원본: 처리 뒤 확인에서 거부, 출력·제거 성분·임시 파일을 남기지 않는다', async () => {
  const dir = path.join(ctx.dir, 'rp1');
  fs.mkdirSync(dir);
  const copy = path.join(dir, 'src.wav');
  fs.copyFileSync(ctx.files.noisy, copy);
  const p = await audioProject(copy);
  // 같은 크기로 한 바이트만 바꾼다(크기 확인으로는 모름 — SHA-256 비교로만 알 수 있다)
  const fd = fs.openSync(copy, 'r+');
  const b = Buffer.alloc(1);
  fs.readSync(fd, b, 0, 1, 5000);
  b[0] ^= 0xff;
  fs.writeSync(fd, b, 0, 1, 5000);
  fs.closeSync(fd);
  const out = path.join(dir, 'out.wav'), removed = path.join(dir, 'out.removed.wav');
  await assert.rejects(renderProject(p, out, { removedOutput: removed }), (e) => e.code === 'MEDIA_MISMATCH' && e.exitCode === 4);
  assert.equal(fs.existsSync(out), false, '확인되지 않은 원본으로 만든 출력이 남음');
  assert.equal(fs.existsSync(removed), false, '제거 성분 파일이 남음');
  assert.deepEqual(fs.readdirSync(dir), ['src.wav'], '임시 파일이 남음');
});

test('RP 작업자 렌더: 보고서에 단계별 시간, 원본 확인(사전·사후) 그대로, 메인 스레드의 미디어 정보 재사용', async (t) => {
  const src = ctx.files.video;
  const sha = await sha256File(src);
  const p = await audioProject(src);
  const out = path.join(ctx.dir, 'rp2.mov');
  const t0 = performance.now();
  let first = null;
  const r = await renderProjectIsolated(p, out, { onProgress: (x) => { if (first == null && x > 0) first = performance.now() - t0; } });
  for (const k of ['validate_quick', 'inspect', 'audio_decode', 'audio_process', 'encode', 'verify_output', 'source_hash_before', 'wait_source_hash', 'hash_after']) assert.ok(Number.isFinite(r.timings_ms[k]), `timings_ms.${k}`);
  assert.equal(r.sources[0].sha256_before, sha);
  assert.equal(r.sources[0].sha256_after, sha);
  assert.equal(r.output.sha256, await sha256File(out));
  // addSource가 이미 읽은 미디어 정보를 작업자에 넘기므로 작업자는 ffprobe를 다시 돌리지 않는다(수 ms)
  assert.ok(r.timings_ms.inspect < 100, `inspect ${r.timings_ms.inspect}ms`);
  t.diagnostic(JSON.stringify({ first_progress_ms: Math.round(first), timings: r.timings_ms }));
});
