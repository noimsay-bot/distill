// 화이트밸런스 비교(D-078): 같은 프레임을 원본 / 예전 자동(v2: 무채색 후보, 없으면 화면 평균) / v3 자동 제안 / v3 기준 카드(현장 색감 기본 30%) /
// v3 기준 카드(현장 색감 0 = 완전 중립)로 처리해 나란히 놓고, v3 카드 설정으로 클립 전체를 렌더해 원본 SHA-256·프레임 수·음성을 확인한다. 로컬만.
//   node tools/wb-eval.mjs INPUT [--frame 30] [--box x,y,w,h] [--out 폴더]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { autoWb } from '../engine/auto.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool } from '../engine/tools.mjs';
import { measureWbReference, previewVideoFrame } from '../engine/video_render.mjs';
import { blockTotal } from '../engine/whitebalance_v3.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const input = path.resolve(argv[0]), out = path.resolve(opt('--out', input.replace(/\.[^.]+$/, '_wb')));
const n = Number(opt('--frame', 30)), box = (opt('--box') || '0.75,0.2,0.08,0.07').split(',').map(Number);
fs.mkdirSync(out, { recursive: true });
const before = await sha256File(input), info = await inspect(input);
async function project(params, enabled = true) {
  const p = createProject('wb-eval');
  await addSource(p, input);
  const wb = p.clips[0].filters.find((x) => x.id === 'white_balance');
  Object.assign(wb, { enabled, params: { ...wb.params, ...params } });
  return p;
}
const base = await project({}, false);
const m = await measureWbReference(base, n, box, { info });
if (!m.ok) { console.log('기준 측정 실패:', m.reason); process.exit(2); }
const oldAuto = await autoWb(base, info, n, { algorithm: 'nrs-white-balance-2' });
const newAuto = await autoWb(base, info, n, { algorithm: 'nrs-white-balance-3' });
const variants = {
  '1_orig': null,
  '2_v2_auto_old': { algorithm: 'nrs-white-balance-2', ...oldAuto.params },
  '3_v3_auto': newAuto.params ? { algorithm: 'nrs-white-balance-3', ...newAuto.params } : null,
  '4_v3_card_look30': { algorithm: 'nrs-white-balance-3', ...m.proposal },
  '5_v3_card_neutral': { algorithm: 'nrs-white-balance-3', ...m.proposal, look: { temperature: 0, tint: 0 } },
};
const pngs = [];
for (const [k, prm] of Object.entries(variants)) {
  const p = prm ? await project(prm) : base;
  const r = await previewVideoFrame(p, n, { outDir: path.join(out, k), info, maxWidth: 640 });
  const f = path.join(out, `${k}.png`);
  fs.copyFileSync(prm ? r.files.processed : r.files.orig, f);
  pngs.push([k, f, prm ? blockTotal(prm) : null]);
  fs.rmSync(path.join(out, k), { recursive: true, force: true });
}
const ff = requireTool('ffmpeg');
execFileSync(ff, ['-v', 'error', '-y', ...pngs.flatMap(([, f]) => ['-i', f]), '-filter_complex', `${pngs.map((_, i) => `[${i}:v]`).join('')}hstack=${pngs.length}`, path.join(out, `frame${n}_compare.png`)]);
// v3 카드(현장 색감 기본) 클립 전체 렌더: 원본 SHA-256·프레임 수·음성
const rp = await project(variants['4_v3_card_look30']);
saveProject(rp, path.join(out, 'v3_card.project.json'));
const ro = path.join(out, 'v3_card.mkv');
const rep = await renderProject(rp, ro, { overwrite: true });
const after = await sha256File(input);
const report = { input, frame: n, box, sha256_before: before, sha256_after: after, unchanged: before === after, measurement: { ok: m.ok, confidence: m.confidence, n_valid: m.n_valid, n_total: m.n_total, spread: m.spread, frames_used: m.frames_used, needed: m.needed, warnings: m.warnings.map((w) => w.code), swatch: m.swatch }, proposal: m.proposal, old_auto: { params: oldAuto.params, method: oldAuto.measured.method, sample_pct: oldAuto.measured.sample_pct }, new_auto: { params: newAuto.params, measured: newAuto.measured, explain: newAuto.explain },
  applied: Object.fromEntries(pngs.map(([k, , t]) => [k, t])), render: { frames: rep.frame_check?.output, pipeline: rep.pipeline, audio: rep.output.audio?.length ?? 0, warnings: rep.warnings.map((w) => w.code) } };
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ measurement: report.measurement, old_auto: report.old_auto, new_auto: report.new_auto.params, applied: report.applied, render: report.render, unchanged: report.unchanged }, null, 1));
