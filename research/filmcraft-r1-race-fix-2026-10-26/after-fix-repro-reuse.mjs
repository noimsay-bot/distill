// AFTER FIX (D-093): same scenario as the 2026-10-25 reproducer, but the healthy expectation is rejection (MEDIA_MISMATCH).
// Independent review: change an owned input AFTER its deep validation, while
// the real reuse path starts hashing the output. The hook schedules timing only;
// no hash, stat, validation or renderer return value is mocked.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { addSource, createProject, validateProject } from '../../engine/project_store.mjs';
import { renderProject, reusableRender } from '../../engine/render.mjs';
import { sha256File } from '../../engine/hash.mjs';
import { requireTool, run } from '../../engine/tools.mjs';
import { auditRepository } from '../../engine/safety.mjs';
import { settleFiles } from '../../engine/checks.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(root, 'race-work-'));
const fixture = path.resolve(root, '../filmcraft-performance-2026-10-25/media/common-1080p.mp4');
const fixtureBefore = await sha256File(fixture);
const results = [];
function flip(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    const pos = Math.floor(fs.fstatSync(fd).size / 2), b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, pos); b[0] ^= 255; fs.writeSync(fd, b, 0, 1, pos);
  } finally { fs.closeSync(fd); }
}
try {
  for (const kind of ['primary', 'companion']) {
    const src = path.join(work, `${kind}.mp4`);
    fs.copyFileSync(fixture, src);
    const p = createProject(`review-${kind}`);
    let target = src;
    if (kind === 'companion') {
      target = path.join(work, 'companion.wav');
      const g = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.28', '-ac', '2', '-c:a', 'pcm_s16le', target]);
      assert.equal(g.code, 0, g.stderr);
      settleFiles([target]);
      await addSource(p, src, { audio: { path: target, sha256: await sha256File(target) } });
      const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
      f.enabled = true; f.params.highpass_hz = 80;
    } else await addSource(p, src);
    const out = path.join(work, `${kind}.mkv`), rp = out + '.report.json';
    await renderProject(p, out, { reportPath: rp });
    assert.ok((await reusableRender(p, out, rp))?.reused);
    const t0 = performance.now();
    assert.ok((await reusableRender(p, out, rp))?.reused);
    const reuseMs = Math.round(performance.now() - t0);
    const sizeBefore = fs.statSync(target).size, sourceBefore = await sha256File(target);
    const outBefore = await sha256File(out), reportBefore = fs.readFileSync(rp, 'utf8');
    const originalRead = fs.createReadStream;
    let hookFired = false, accepted = null, error = null;
    fs.createReadStream = function (file, ...args) {
      if (!hookFired && path.resolve(String(file)) === path.resolve(out)) {
        hookFired = true; flip(target);
      }
      return originalRead.call(this, file, ...args);
    };
    try { accepted = await reusableRender(p, out, rp); }
    catch (e) { error = { code: e.code, message: e.message }; }
    finally { fs.createReadStream = originalRead; }
    const deep = await validateProject(p, { deep: true });
    const row = {
      kind, hook: 'mutation when output hashing starts, after deep source validation',
      hook_fired: hookFired, same_size: fs.statSync(target).size === sizeBefore,
      source_hash_changed: await sha256File(target) !== sourceBefore,
      reuse_accepted: !!accepted?.reused, reuse_error: error, normal_reuse_check_ms: reuseMs, output_bytes: fs.statSync(out).size,
      independent_deep_validation: deep,
      output_unchanged: await sha256File(out) === outBefore,
      report_unchanged: fs.readFileSync(rp, 'utf8') === reportBefore,
    };
    results.push(row);
    assert.ok(hookFired && row.same_size && row.source_hash_changed);
    assert.equal(deep.ok, false);
    assert.equal(row.reuse_accepted, false);
    assert.equal(error?.code, 'MEDIA_MISMATCH');
    assert.ok(row.output_unchanged && row.report_unchanged);
  }
  assert.equal(await sha256File(fixture), fixtureBefore);
  const report = { results, fixture_unchanged: true, fixture_sha256: fixtureBefore,
    audit: auditRepository(), tools: { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') } };
  fs.writeFileSync(path.join(root, 'after-fix-repro-reuse.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  assert.equal(path.dirname(work), root);
  fs.rmSync(work, { recursive: true, force: true });
}
