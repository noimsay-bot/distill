// 2026-11-13 실제 P2 카드(E:) 영상 복구: 0001P4 화이트밸런스, 006422 노출(모자 그늘로 어두운 얼굴).
// 앱과 같은 API를 시험 서버(--port, 따로 LOCALAPPDATA)에 보낸다 — 화면에서 하는 순서 그대로(자동 제안 → 적용 → 프레임 미리보기 → 구간 렌더).
// 원본 카드는 읽기만. 결과물은 p2-test/20261113/<샷>/(git 제외): 프레임 원본·처리 PNG, 나란히 비교 PNG, 10초 구간 렌더 .mkv + 보고서.
// 사용: node research/p2-card-2026-11-13/video.mjs --port 4341 --shot 0001P4 --mode wb
//       node research/p2-card-2026-11-13/video.mjs --port 4341 --shot 006422 --mode expo [--face-frame N] [--x 0.5 --y 0.4]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireTool } from '../../engine/tools.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('port', 4341)), SHOT = arg('shot', '0001P4'), MODE = arg('mode', 'wb');
const OUT = path.resolve(HERE, '../../p2-test/20261113', SHOT);
fs.mkdirSync(OUT, { recursive: true });
const BASE = `http://127.0.0.1:${PORT}`;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const resFile = path.join(HERE, `result-${SHOT}-${MODE}.json`);
const results = {};
const keep = (k, v) => { results[k] = v; fs.writeFileSync(resFile, JSON.stringify(results, null, 2)); };
async function api(p, body) {
  const r = await fetch(BASE + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (r.status !== 200) throw new Error(`${p}: ${j.error} [${j.code}]`);
  return j;
}
const state = () => api('/api/restore/state?light=1');
const sleep = (n) => new Promise((x) => setTimeout(x, n));
async function until(fn, what, limit = 3600000) {
  const t = Date.now();
  for (;;) { const s = await state(); const v = fn(s); if (v) return v; if (Date.now() - t > limit) throw new Error(`기다림 초과: ${what}`); await sleep(500); }
}
const ms = (t) => Math.round(performance.now() - t);

let t = performance.now();
await api('/api/card', { dir: 'E:\\' });
const v = await api('/api/restore/new-shot', { name: SHOT });
await until((s) => !s.hashing || s.hashing.done, '원본 확인');
const frames = v.project.clips[0].out_frame_exclusive;
const vi = v.info.video[0];
keep('open', { ms: ms(t), frames, video: `${vi.codec} ${vi.width}x${vi.height} ${vi.pix_fmt} ${vi.field_order} ${vi.fps_num}/${vi.fps_den}` });
log('열기', JSON.stringify(results.open));

const mid = Math.round(Number(arg('face-frame', frames * 0.5)));
const shots = [Math.round(frames * 0.12), mid, Math.round(frames * 0.85)];

if (MODE === 'wb') {
  t = performance.now();
  const s = (await api('/api/restore/auto', { tool: 'wb', frame: mid })).suggestion;
  keep('auto', { ms: ms(t), params: s.params, measured: s.measured, warnings: s.warnings?.map((w) => `${w.code}: ${w.message}`), explain: s.explain });
  log('자동 WB', JSON.stringify(results.auto).slice(0, 600));
  let params = s.params;
  // 자동이 근거 없음으로 거부하면(조명 아래 무채색 후보 부족) 화면의 '기준 카드'와 같게: 흰 종이로 보이는 상자를 재서 그 제안을 적용
  const box = arg('box');
  if (!params && box) {
    const m = (await api('/api/restore/wb/measure', { frame: mid, box: box.split(',').map(Number), target: 'global' })).measurement;
    keep('card', { box, ok: m.ok, needed: m.needed, confidence: m.confidence, n_valid: m.n_valid, applied: m.applied, strength: m.proposal?.strength, predicted_clip_pct: m.predicted_clip_pct, warnings: m.warnings?.map((w) => `${w.code}: ${w.message}`) });
    log('기준 카드', JSON.stringify(results.card).slice(0, 600));
    if (m.ok) params = m.proposal;
  }
  if (!params) throw new Error('화이트밸런스 제안이 없습니다.');
  await api('/api/restore/filter', { id: 'white_balance', enabled: true, params });
} else {
  t = performance.now();
  const x = arg('x'), y = arg('y');
  await api('/api/restore/face/start', { frame: mid, ...(x != null && { x: Number(x), y: Number(y) }) });
  const job = await until((s) => s.faceJob?.finished && s.faceJob, '얼굴 찾기');
  if (!job.ok) throw new Error(`얼굴 찾기 실패: ${job.error?.message}`);
  const r = job.result;
  await api('/api/restore/mask', { id: 'face1', type: 'ellipse', keyframes: r.keyframes, lost_ranges: r.lost_ranges });
  await api('/api/restore/filter', { id: 'masked_exposure', params: { feather: r.feather_px, expand: r.expand_px } });
  keep('face', { ms: ms(t), keyframes: r.keyframes.length, confidence: r.confidence, feather: r.feather_px, expand: r.expand_px, lost: r.lost_ranges, warnings: r.warnings?.map((w) => w.message) });
  log('얼굴', JSON.stringify(results.face).slice(0, 400));
  t = performance.now();
  const s = (await api('/api/restore/auto', { tool: 'expo', frame: mid })).suggestion;
  keep('auto', { ms: ms(t), params: s.params, measured: s.measured, warnings: s.warnings?.map((w) => `${w.code}: ${w.message}`), explain: s.explain });
  log('자동 노출', JSON.stringify(results.auto).slice(0, 600));
  if (!s.params) throw new Error('노출 제안이 없습니다.');
  await api('/api/restore/filter', { id: 'masked_exposure', enabled: true, params: s.params });
}

// 프레임 미리보기(원본·처리) + 나란히 비교
const ff = requireTool('ffmpeg');
const pv = [];
for (const n of shots) {
  t = performance.now();
  const j = await api('/api/restore/frame', { frame: n, ...(MODE === 'expo' && n === mid && { matte: 'face1' }) });
  const files = {};
  for (const k of ['orig', 'processed', ...(MODE === 'expo' && n === mid ? ['matte'] : [])]) {
    const r = await fetch(`${BASE}/api/restore/image/${k}`);
    if (r.status !== 200) continue;
    const f = path.join(OUT, `f${n}_${k}.png`);
    fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
    files[k] = f;
  }
  if (files.orig && files.processed) {
    const sbs = path.join(OUT, `f${n}_compare.png`);
    spawnSync(ff, ['-v', 'error', '-y', '-i', files.orig, '-i', files.processed, '-filter_complex', '[0][1]scale2ref[a][b];[a][b]hstack', sbs]);
    files.compare = sbs;
  }
  pv.push({ frame: n, ms: ms(t), stats: j.frame?.stats ?? null, files: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, path.basename(f)])) });
}
keep('frames', pv);
log('프레임', JSON.stringify(pv.map((p) => [p.frame, p.ms])));

// 10초 구간 렌더(작업 구간만, D-107) — 큰 화면 확인용
const a = Math.max(0, mid - 150), b = Math.min(frames, mid + 150);
const output = path.join(OUT, `${SHOT}_${MODE}_${a}_${b}.mkv`);
fs.rmSync(output, { force: true });
t = performance.now();
await api('/api/restore/render', { output, range: { in: a, out: b }, overwrite: true });
const job = await until((s) => s.job?.finished && s.job, '렌더');
if (job.error) throw new Error(`렌더 실패: ${JSON.stringify(job.error)}`);
keep('render', { ms: ms(t), output: path.basename(output), range: [a, b], stage_ms: job.result?.timings_ms ?? job.report?.timings_ms ?? null });
log('렌더', JSON.stringify(results.render).slice(0, 400));
