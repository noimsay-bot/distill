// D-093 정상 재사용 성능: 합성 1080p MPEG-2(약 60초, 높은 비트레이트) 시험 소유 파일로 렌더 1회 → 재사용 확인 5회.
// 구간별(상태 지문·출력 해시·원본 해시) 시간도 따로 잰다. 결과 perf-reuse.json. 작업 폴더는 끝나면 지운다.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { settleFiles } from '../../engine/checks.mjs';
import { sha256File } from '../../engine/hash.mjs';
import { addSource, createProject } from '../../engine/project_store.mjs';
import { renderProject, reusableRender } from '../../engine/render.mjs';
import { requireTool, run } from '../../engine/tools.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(root, 'perf-work-'));
const ms = (t) => Math.round(performance.now() - t);
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
try {
  const src = path.join(work, 'src.mov');
  const g = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30000/1001:duration=60',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=60', '-c:v', 'mpeg2video', '-b:v', '40M', '-minrate', '40M', '-maxrate', '40M', '-bufsize', '20M',
    '-c:a', 'pcm_s24le', '-shortest', src], { timeoutMs: 600000 });
  assert.equal(g.code, 0, g.stderr);
  settleFiles([src]);
  const p = createProject('perf');
  await addSource(p, src);
  const out = path.join(work, 'out.mov'), rp = path.join(work, 'out.restoration_report.json');
  let t = performance.now();
  await renderProject(p, out, { reportPath: rp });
  const renderMs = ms(t);
  const reuse = [];
  for (let i = 0; i < 5; i++) {
    t = performance.now();
    assert.ok((await reusableRender(p, out, rp))?.reused);
    reuse.push(ms(t));
  }
  // 구간별
  t = performance.now();
  for (let i = 0; i < 100; i++) await fs.promises.stat(src, { bigint: true });
  const statUs = Math.round((performance.now() - t) * 10);
  t = performance.now(); await sha256File(out); const outHashMs = ms(t);
  t = performance.now(); await sha256File(src); const srcHashMs = ms(t);
  const result = {
    source_bytes: fs.statSync(src).size, output_bytes: fs.statSync(out).size, effects: 'all OFF (default)',
    render_ms: renderMs, reuse_check_ms: reuse, reuse_check_median_ms: median(reuse),
    breakdown: { stat_bigint_one_file_us: statUs, output_sha256_ms: outHashMs, source_sha256_ms: srcHashMs },
    note: 'reuse = stat x2 + output SHA-256 + source SHA-256 (+ tone-match refs, none here). Same OS cache state (warm) for all reuse runs.',
  };
  fs.writeFileSync(path.join(root, 'perf-reuse.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally {
  assert.equal(path.dirname(work), root);
  fs.rmSync(work, { recursive: true, force: true });
}
