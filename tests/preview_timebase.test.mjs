// D-081 미리듣기 시간축 회귀 시험: 영상 0초 · 음성 0.3초 시작에서 전체 문맥 처리(음량 단계·실제 학습형 분리)를 켜면
// 원본 0.700초의 소리가 미리듣기 0.400초에 나오던 결함, 그리고 매트로스카 입력 -ss 찾기가 목표를 넘어가 부분 미리듣기 첫 표본이 어긋나던 결함.
// 시각 정의(engine/pcm.mjs): 미디어 시각 = 원본 PTS − 형식 시작 시각. 화면 재생 위치 = preview.start + 재생한 표본 / sr (app/public/restore.js와 같은 식).
// 정답: 원본 음성에 넣은 짧은 표지음의 미디어 시각(만들 때 정한 값). 처리 결과는 같은 미디어 시각의 렌더 출력 표본과 비교한다(버퍼끼리만 비교하지 않음 — 출력 PTS로 위치를 정함).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { audioTimeline, videoTimestamps } from '../engine/media_io.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { previewAudio } from '../engine/preview.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { findDeepFilter } from '../engine/separation.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-tb-'));
process.env.NRS_SEPARATION_CACHE ??= path.join(dir, 'sepcache');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const ff = () => requireTool('ffmpeg');
const log = (k, v) => console.log(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);

// 원본: 영상(ffv1, 25fps 또는 VFR) + 모노 음성. vStart·aStart = 각 스트림 첫 PTS(초). marks = 표지음 미디어 시각(형식 시작 기준)
async function source(name, { vStart = 0, aStart = 0.3, sr = 48000, vfr = false, seconds = 3, video = 3.4, ext = 'mkv' } = {}) {
  const n = Math.round(seconds * sr), x = new Float32Array(n);
  let s = 7;
  for (let i = 0; i < n; i++) { s = (s * 16807) % 2147483647; x[i] = 0.002 * (s / 2147483647 - 0.5); }
  const rel = [0.4, 1.45, seconds - 0.25]; // 음성 첫 표본 기준
  for (const t of rel) { const i0 = Math.round(t * sr); for (let i = i0; i < i0 + Math.round(0.03 * sr); i++) x[i] += 0.5 * Math.sin((2 * Math.PI * 2000 * (i - i0)) / sr); }
  const araw = path.join(dir, `${name}.f32`), vid = path.join(dir, `${name}_v.mkv`), out = path.join(dir, `${name}.${ext}`);
  fs.writeFileSync(araw, Buffer.from(x.buffer));
  const frames = Math.round(video * 25);
  const vf = `settb=1/1000,setpts='${Math.round(vStart * 1000)}+N*40${vfr ? '+if(gte(N,20),40,0)' : ''}'`;
  assert.equal((await run(ff(), ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=64x48:rate=25`, '-frames:v', String(frames), '-vf', vf, '-fps_mode', 'passthrough', '-c:v', 'ffv1', vid])).code, 0);
  const r = await run(ff(), ['-v', 'error', '-y', '-copyts', '-i', vid, '-f', 'f32le', '-ar', String(sr), '-ac', '1', '-i', araw, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'pcm_s16le', '-filter:a', `asetpts=PTS+${aStart.toFixed(6)}/TB`, '-avoid_negative_ts', 'disabled', out]);
  assert.equal(r.code, 0, r.stderr);
  fs.rmSync(araw); fs.rmSync(vid);
  // 정답 시각은 만든 파일의 실제 시간축에서(형식 시작 = 첫 영상 PTS가 lavfi 때문에 요청과 조금 다를 수 있다)
  const tl = await audioTimeline(out), aMedia = tl.start - tl.origin;
  return { file: out, marks: rel.map((t) => aMedia + t), sr, aMedia, origin: tl.origin };
}
const onset = (x, from = 0) => { for (let i = Math.max(0, from); i < x.length; i++) if (Math.abs(x[i]) > 0.1) return i; return -1; };
function project(src, params) {
  const p = createProject('tb');
  return addSource(p, src.file).then(() => {
    const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
    Object.assign(f, { enabled: true, params: { ...f.params, ...params } });
    return p;
  });
}
// 미리듣기 원음 버퍼에서 표지음이 화면 시각으로 어디에 놓이는가(정답과 표본 단위로 비교)
async function checkMarks(pv, src, tag) {
  const o = (await decodePcm(pv.files.orig)).channels[0];
  assert.equal(o.length, pv.samples);
  const sr = pv.sample_rate, got = [];
  for (const m of src.marks) {
    if (m < pv.start || m + 0.03 > pv.end) continue;
    const k = onset(o, Math.round((m - pv.start - 0.01) * sr));
    const ui = pv.start + k / sr; // restore.js: T.t = S.preview.start + position()
    got.push(Math.round(ui * 1e5) / 1e5);
    assert.ok(Math.abs(ui - m) <= 1.5 / sr, `${tag}: 표지음 ${m}초가 화면 ${ui.toFixed(5)}초에 들림`);
  }
  return got;
}
// 렌더 출력(원래 PTS 경로)에서 미디어 시각 t의 표본 → 미리듣기 처리 결과와 같은 시각끼리 비교
async function renderAudio(p, out) {
  const rep = await renderProject(p, out);
  const tl = await audioTimeline(out), x = (await decodePcm(out)).channels[0];
  return { rep, x, start: tl.start - tl.origin };
}
async function samePlace(pv, ro, tag) {
  const q = (await decodePcm(pv.files.processed)).channels[0], sr = pv.sample_rate;
  const off = Math.round((pv.start - ro.start) * sr);
  assert.ok(Math.abs(off - (pv.start - ro.start) * sr) < 1e-3, `${tag}: 미리듣기 시작이 출력 표본 격자 밖`);
  let md = 0;
  for (let k = 0; k < q.length; k++) md = Math.max(md, Math.abs(q[k] - ro.x[off + k]));
  assert.ok(md <= 2 ** -22, `${tag}: 같은 미디어 시각의 미리듣기·렌더 표본 차 ${md}`);
  return md;
}
const vfx = (p) => Object.assign(p.clips[0].filters.find((x) => x.id === 'white_balance'), { enabled: true, params: { algorithm: 'nrs-white-balance-3', temperature: -5, tint: 0, assume_color: 'bt709', regions: [] } });

test('D081 영상 0초·음성 0.3초: 전체 문맥(음량 단계)·부분 미리듣기의 표지음이 원래 시각에(0.700초), 시작·중간·끝, 렌더 출력과 같은 미디어 시각', async () => {
  const src = await source('late');
  const tl = await audioTimeline(src.file);
  assert.ok(Math.abs(tl.start - tl.origin - 0.3) < 1e-6, `음성 시작 ${tl.start}`);
  const res = {};
  for (const [kind, params] of [['full', { highpass_hz: 80, level: 40 }], ['partial', { highpass_hz: 80 }]]) {
    const p = await project(src, params);
    if (kind === 'full') vfx(p);
    const ro = kind === 'full' ? await renderAudio(p, path.join(dir, 'late_full.mkv')) : null;
    if (ro) assert.ok(Math.abs(ro.start - 0.3) <= 0.000501, `출력 음성 시작 ${ro.start}`);
    for (const [start, duration] of [[0, 1.2], [0.5, 1], [1.2, 1], [2.6, 0.8]]) {
      const pv = await previewAudio(p, { start, duration, outDir: path.join(dir, `pv_${kind}_${start}`) });
      assert.equal(pv.context.full_clip, kind === 'full');
      // 음성 앞(0~0.3초)은 버퍼에 없다 — 무음을 채우지 않고 시작을 음성 첫 표본으로
      assert.ok(Math.abs(pv.start - Math.max(start, 0.3)) <= 0.5 / src.sr, `${kind} ${start}: 버퍼 시작 ${pv.start}`);
      assert.equal(pv.warnings.some((w) => w.code === 'AUDIO_PARTLY_ABSENT'), start < 0.3 || start + duration > 3.3);
      const marks = await checkMarks(pv, src, `${kind} ${start}`);
      const md = ro ? await samePlace(pv, ro, `${kind} ${start}`) : null;
      res[`${kind}@${start}`] = { start: pv.start, end: Math.round(pv.end * 1e4) / 1e4, marks, max_diff_vs_render: md };
    }
  }
  log('음성 0.3초 시작', res);
  // 음성이 없는 구간만 요청하면 명시적으로 거부(조용히 다른 곳을 들려주지 않음)
  const p = await project(src, { highpass_hz: 80, level: 40 });
  await assert.rejects(previewAudio(p, { start: 0, duration: 0.25, outDir: path.join(dir, 'pv_none') }), { code: 'NO_AUDIO_IN_RANGE' });
});

test('D081 음성이 영상보다 이름(음성 0초·영상 0.3초) / 둘 다 0이 아닌 PTS + VFR + 44.1kHz(영상 1.5초·음성 1.8초): 표지음 시각·렌더 출력과 같은 시각', async () => {
  for (const [name, opt] of [['early', { vStart: 0.3, aStart: 0 }], ['vfr441', { vStart: 1.5, aStart: 1.8, sr: 44100, vfr: true }]]) {
    const src = await source(name, opt), expect = src.aMedia;
    assert.ok(Math.abs(expect - (opt.aStart - Math.min(opt.aStart, opt.vStart))) < 0.05, `${name}: 음성 미디어 시작 ${expect}`);
    const p = await project(src, { highpass_hz: 80, level: 40 });
    vfx(p);
    const ro = await renderAudio(p, path.join(dir, `${name}_out.mkv`));
    assert.ok(Math.abs(ro.start - expect) <= 0.000501, `${name}: 출력 음성 미디어 시작 ${ro.start}`);
    if (opt.vfr) {
      const pts = await videoTimestamps(ro.rep.output.path), spts = await videoTimestamps(src.file);
      assert.deepEqual(pts.map((t) => Math.round(t * 1000)), spts.map((t) => Math.round(t * 1000)));
    }
    const got = {};
    for (const start of [0, 1.2, 2.5]) {
      const pv = await previewAudio(p, { start, duration: 1, outDir: path.join(dir, `pv_${name}_${start}`) });
      assert.ok(Math.abs(pv.start - Math.max(start, expect)) <= 0.5 / src.sr);
      got[start] = { start: pv.start, marks: await checkMarks(pv, src, `${name} ${start}`), max_diff_vs_render: await samePlace(pv, ro, `${name} ${start}`) };
    }
    log(name, got);
  }
});

test('D081 클립 중간(인 1.0초·아웃 2.8초) 전체 문맥 미리듣기·음성만 WAV 렌더: 첫 표본 = 클립 시작, 표지음 시각, WAV 렌더와 같은 표본 / 매트로스카 찾기 오차 없음', async () => {
  const src = await source('mid');
  const p = await project(src, { highpass_hz: 80, level: 40 });
  Object.assign(p.clips[0], { in_frame: 25, out_frame_exclusive: 70 });
  const pv = await previewAudio(p, { start: 1.2, duration: 1, outDir: path.join(dir, 'pv_mid') });
  assert.equal(pv.context.full_clip, true);
  assert.ok(Math.abs(pv.context.buffer_start - 1.0) <= 0.5 / src.sr, `처리 버퍼 시작 ${pv.context.buffer_start}`);
  const marks = await checkMarks(pv, src, 'mid');
  const rep = await renderProject(p, path.join(dir, 'mid.wav'));
  assert.ok(Math.abs(rep.audio_time.media_start_seconds - 1.0) <= 0.5 / src.sr, JSON.stringify(rep.audio_time));
  const w = (await decodePcm(path.join(dir, 'mid.wav'))).channels[0];
  assert.equal(w.length, Math.round(1.8 * src.sr), 'WAV 표본 수 = 클립 길이');
  const md = await samePlace(pv, { x: w, start: rep.audio_time.media_start_seconds }, 'mid');
  log('클립 중간', { start: pv.start, buffer_start: pv.context.buffer_start, marks, wav_start: rep.audio_time.media_start_seconds, max_diff_vs_wav: md });
  // 음성이 늦게 시작하는 원본의 음성만 WAV 렌더: WAV는 시작 시각을 담지 못하므로 알린다
  const late = await source('late_wav');
  const pw = await project(late, { highpass_hz: 80 });
  const rw = await renderProject(pw, path.join(dir, 'late.wav'));
  assert.ok(Math.abs(rw.audio_time.media_start_seconds - 0.3) < 1e-6 && rw.warnings.some((x) => x.code === 'AUDIO_START_OFFSET'));
});

const DFN = findDeepFilter();
test('D081 실제 학습형 분리(DeepFilterNet3) 켬: 음성 0.3초 시작 원본의 시작·중간·끝 미리듣기 = 렌더 출력과 같은 미디어 시각, 표지음 원래 시각', { skip: DFN ? false : 'DeepFilterNet3 실행 파일 없음(app/bin/deep-filter.exe) — 실제 분리 시간축 시험 미실행(미완료)' }, async () => {
  const src = await source('late_sep');
  const p = await project(src, { algorithm: 'nrs-spectral-attenuation-2', strength: 0, wet: 100, separation: { engine: 'dfn3', mode: 'mask', strength: 80 } });
  vfx(p);
  const ro = await renderAudio(p, path.join(dir, 'late_sep_out.mkv'));
  assert.equal(ro.rep.separation.runs.length, 1);
  const got = {};
  for (const start of [0, 1.2, 2.6]) {
    const pv = await previewAudio(p, { start, duration: 0.8, outDir: path.join(dir, `pv_sep_${start}`) });
    assert.ok(pv.stats?.separation, '미리듣기에 분리 단계 없음');
    got[start] = { start: pv.start, marks: await checkMarks(pv, src, `sep ${start}`), max_diff_vs_render: await samePlace(pv, ro, `sep ${start}`) };
    // 처리 결과에서도 표지음(2kHz 짧은 음)이 원래 시각 근처에 남아 있는지 — 분리가 지워도 시험 실패가 아니라 기록만(동기 기준은 위 표본 비교)
    const q = (await decodePcm(pv.files.processed)).channels[0];
    got[start].processed_mark_onsets = src.marks.filter((m) => m >= pv.start && m + 0.03 <= pv.end).map((m) => { const k = onset(q, Math.round((m - pv.start - 0.01) * pv.sample_rate)); return k < 0 ? null : Math.round((pv.start + k / pv.sample_rate) * 1e4) / 1e4; });
  }
  log('분리 켬', { engine: ro.rep.separation.runs[0].engine, version: ro.rep.separation.runs[0].version, got });
});
