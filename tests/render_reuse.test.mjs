// 변경 없는 복구 결과 재사용(D-089, engine/render.mjs reusableRender): 같은 원본·같은 설정·같은 출력 SHA-256이면 다시 렌더하지 않고,
// 효과·마스크·원본·출력 파일 중 하나라도 바뀌면 재사용하지 않는다(예전처럼 렌더).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject, reusableRender } from '../engine/render.mjs';

let ctx;
before(async () => { ctx = await makeContext(); });
after(() => { if (ctx) cleanupContext(ctx); });

test('REUSE 같은 설정이면 보고서 재사용, 바뀌면 null', async () => {
  const p = createProject('reuse');
  await addSource(p, ctx.files.video);
  const wb = p.clips[0].filters.find((x) => x.id === 'white_balance');
  wb.enabled = true;
  wb.params = { ...wb.params, temperature: 20, assume_color: 'bt709' };
  const out = path.join(ctx.dir, 'reuse.mkv'), rp = path.join(ctx.dir, 'reuse.restoration_report.json');
  assert.equal(await reusableRender(p, out, rp), null, '출력이 없으면 null');
  const report = await renderProject(p, out, { reportPath: rp });
  const again = await reusableRender(p, out, rp);
  assert.ok(again?.reused, '같은 설정이면 재사용');
  assert.equal(again.output.sha256, report.output.sha256);
  // 제거 성분까지 바라면 재사용하지 않음
  assert.equal(await reusableRender(p, out, rp, { removedOutput: path.join(ctx.dir, 'x.removed.wav') }), null);
  // 효과 값이 바뀌면 재사용하지 않음
  const q = structuredClone(p);
  q.clips[0].filters.find((x) => x.id === 'white_balance').params.temperature = 21;
  assert.equal(await reusableRender(q, out, rp), null);
  // 마스크가 바뀌면(영상 효과가 있을 때) 재사용하지 않음
  const m = structuredClone(p);
  m.masks.push({ id: 'wb1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 }] });
  assert.equal(await reusableRender(m, out, rp), null);
  // 원본 SHA-256이 다르면(다른 원본) 재사용하지 않음
  const s = structuredClone(p);
  s.sources[0].sha256 = '0'.repeat(64);
  assert.equal(await reusableRender(s, out, rp), null);
  // 출력 파일이 그 뒤 바뀌면(1바이트) 재사용하지 않음
  const fd = fs.openSync(out, 'r+');
  fs.writeSync(fd, Buffer.from([0x55]), 0, 1, fs.statSync(out).size - 1);
  fs.closeSync(fd);
  assert.equal(await reusableRender(p, out, rp), null);
});
