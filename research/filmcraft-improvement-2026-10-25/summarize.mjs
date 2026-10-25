// 전후 측정 요약: bench-preview-*.json(보정 정지 프레임)과 import-runs/*.json(불러오기 5회)을 표로 모은다 → SUMMARY.json · 표준 출력
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const median = (a) => { const s = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const out = { preview: {}, import: {} };
const read = (f) => JSON.parse(fs.readFileSync(path.join(HERE, f), 'utf8'));

// 보정 정지 프레임
for (const f of fs.readdirSync(HERE).filter((x) => /^bench-preview-(before|after|worker-only)-.*\.json$/.test(x))) {
  const r = read(f), [, label, media] = f.match(/^bench-preview-(before|after|worker-only)-(.*)\.json$/);
  for (const s of r.scenarios || []) {
    const row = ((out.preview[media] ??= {})[s.name] ??= {});
    row[label] = { median_ms: s.wall_median_ms, status_p95_ms: s.status_latency_ms.p95, status_max_ms: s.status_latency_ms.max, status_errors: s.status_latency_ms.errors || 0, eld_max_ms: s.server.eld_ms.max, peak_rss_mb: s.server.peak_rss_mb, png_sha: s.images.processed.slice(0, 12), applied: s.applied, skipped: s.skipped };
  }
}
for (const m of Object.values(out.preview)) for (const row of Object.values(m)) if (row.before && row.after) row.pixels_same = row.before.png_sha === row.after.png_sha;

// 불러오기 5회 중앙값
const dir = path.join(HERE, 'import-runs');
if (fs.existsSync(dir)) {
  const runs = {};
  for (const f of fs.readdirSync(dir)) {
    const [, label, media] = f.match(/^(before|after)-(.*)-\d+\.json$/) || [];
    if (!label) continue;
    const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (r.error) continue;
    ((runs[media] ??= {})[label] ??= []).push(r);
  }
  for (const [media, byLabel] of Object.entries(runs)) {
    for (const [label, list] of Object.entries(byLabel)) {
      const keys = Object.keys(list[0].t_ms);
      out.import[media] ??= {};
      out.import[media][label] = { n: list.length, ...Object.fromEntries(keys.map((k) => [k, median(list.map((x) => x.t_ms[k]))])), status_p95_ms: median(list.map((x) => x.status_latency_ms.p95)), status_max_ms: median(list.map((x) => x.status_latency_ms.max)), eld_max_ms: median(list.map((x) => x.server.eld_ms.max)), stream: list[0].original_stream_kind };
    }
  }
}
fs.writeFileSync(path.join(HERE, 'SUMMARY.json'), JSON.stringify(out, null, 2));
for (const [media, rows] of Object.entries(out.preview)) {
  console.log(`\n## 보정 프레임 · ${media}`);
  for (const [name, r] of Object.entries(rows)) console.log(name.padEnd(18), ['before', 'worker-only', 'after'].filter((l) => r[l]).map((l) => `${l} ${r[l].median_ms}ms (상태 p95 ${r[l].status_p95_ms} · eld ${r[l].eld_max_ms})`).join(' | '), r.pixels_same === undefined ? '' : r.pixels_same ? '픽셀 같음' : '픽셀 다름!');
}
for (const [media, rows] of Object.entries(out.import)) {
  console.log(`\n## 불러오기 · ${media}`);
  for (const [label, r] of Object.entries(rows)) console.log(label.padEnd(7), JSON.stringify(r));
}
