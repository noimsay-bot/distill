// 통합 비교(D-079): 실제 클립 하나를 원본 / 효과별 단독 / 쌍 조합 / 전체 / 전체에서 하나씩 끔으로 같은 프레임을 처리해 그림·지표를 남기고,
// 다섯 효과 전체를 실제 렌더 경로로 렌더해 시간축·음성·원본 SHA-256·처리 시간·메모리를 기록한다. 로컬만, 원본은 읽기만.
//   node tools/integ-eval.mjs INPUT [--out 폴더] [--frames 60,150,300] [--assume-bt709] [--wb t,m] [--mask cx,cy,rx,ry] [--frames-only] [--render-only]
//   --mask: 얼굴 찾기 대신 수동 타원(키프레임 1개) — 검출이 잘 안 되는 클립에서 인물 노출 조합을 확인할 때
//   --sep: 실제 학습형 음성 분리(DeepFilterNet3, 연구용·기본 꺼짐 정책 그대로 — 이 평가에서만 켬) + 자동 제안(분리 시 억제 겹침 줄인 값)
//   --loo: 다섯 효과 전체에서 하나씩 끈 렌더 5개도(시간·동기·조합 비교)
// 값은 화면의 '자동 복구' 제안과 같은 함수로 정한다(얼굴 찾기 → 인물 노출·노이즈·WB(v3, 근거 없으면 끔)·흔들림(분석 + 머리 위치)·음성).
// 흔들림이 들어간 결과의 디테일은 같은 흔들림 변환만 한 원본과 비교한다(크롭 안 한 원본과 비교하지 않음).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { autoAudio, autoDenoise, autoExposure, autoWb } from '../engine/auto.mjs';
import { planesOf, rasterizeMask, maskShapeAt } from '../engine/exposure.mjs';
import { autoFaceMask, detectHeads, faceDetectorAvailable } from '../engine/face.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect, videoTimestamps } from '../engine/media_io.mjs';
import { addSource, createProject, saveProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { analyzeShake, suggestStab, warpFrame } from '../engine/stabilize.mjs';
import { requireTool } from '../engine/tools.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { measureLoudness } from '../engine/loudness.mjs';
import { chainWarnings, comboSummary, frameInterlace, previewChainFrame, rawToPng, videoChainSetup } from '../engine/video_render.mjs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes(k);
const input = path.resolve(argv[0]);
const out = path.resolve(opt('--out', input.replace(/\.[^.]+$/, '_integ')));
fs.mkdirSync(out, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const shaBefore = await sha256File(input);
const info = await inspect(input), v = info.video[0];
const pts = await videoTimestamps(input);
const total = pts.length;
const frames = opt('--frames', [Math.floor(total * 0.2), Math.floor(total * 0.5), Math.floor(total * 0.8)].join(',')).split(',').map(Number);
const ref = frames[1];
const timings = {};
const lap = async (k, fn) => { const t = performance.now(); const r = await fn(); timings[k] = Math.round(performance.now() - t); return r; };

// ---------------------------------------------------------------- 설정(화면의 자동 복구와 같은 함수)
const base = createProject('integ-eval');
const src = await addSource(base, input);
const fx = (p, id) => p.clips[0].filters.find((x) => x.id === id);
const settings = { notes: [] };
const maskArg = opt('--mask');
const face = maskArg ? (() => { const [cx, cy, rx, ry] = maskArg.split(',').map(Number); settings.notes.push(`수동 타원 마스크 ${maskArg}`); return { keyframes: [{ frame: 0, cx, cy, rx, ry, angle: 0 }], lost_ranges: [], confidence: null }; })()
  : await lap('face_track', () => autoFaceMask(input, v, { ref, totalFrames: total }).catch((e) => { settings.notes.push(`얼굴 찾기 실패: ${e.message}`); return null; }));
if (face) { base.masks.push({ id: 'face1', type: 'ellipse', keyframes: face.keyframes, lost_ranges: face.lost_ranges }); settings.face = { keyframes: face.keyframes.length, confidence: face.confidence, lost_ranges: face.lost_ranges }; }
const assume = has('--assume-bt709') ? { assume_transfer: 'bt709' } : {};
if (face) {
  const ex = await autoExposure(base, info, ref, { mask: base.masks[0], transferParams: assume });
  settings.exposure = ex.params; settings.exposure_explain = ex.explain;
}
const dnS = await autoDenoise(base, info, ref, { exposure: settings.exposure ? { enabled: true, params: settings.exposure } : null, mask: base.masks[0] || null });
settings.denoise = dnS.params; settings.denoise_explain = dnS.explain;
const wbArg = opt('--wb');
if (wbArg) { const [t, m] = wbArg.split(',').map(Number); settings.wb = { algorithm: 'nrs-white-balance-3', temperature: t, tint: m, regions: [], ...(has('--assume-bt709') && { assume_color: 'bt709' }) }; settings.notes.push(`WB는 직접 값(${t}, ${m})`); }
else {
  const w = await autoWb(base, info, ref, { algorithm: 'nrs-white-balance-3', ...(has('--assume-bt709') && { assume_color: 'bt709' }) });
  if (w.params) settings.wb = { algorithm: 'nrs-white-balance-3', regions: [], ...w.params, ...(has('--assume-bt709') && { assume_color: 'bt709' }) };
  settings.wb_explain = w.explain;
  if (!w.params) settings.notes.push('WB 자동 제안 없음(무채색 근거 부족) — WB 조합 비교는 하지 않음');
}
if (settings.wb && face) settings.wb.person = { enabled: true, temperature: (settings.wb.temperature ?? 0), tint: settings.wb.tint ?? 0, mix: 100, feather: 30, expand: 20, tracking: 'shared', ...(settings.wb.reference && { reference: settings.wb.reference, look: settings.wb.look, strength: settings.wb.strength }) };
const il = await frameInterlace(input);
const analysis = await lap('stab_analysis', () => analyzeShake(input, v, { interlaced: il.interlaced, tff: il.top_field_first, totalFrames: total }));
if (faceDetectorAvailable()) analysis.heads = await lap('stab_heads', () => detectHeads(input, v, { totalFrames: total }).catch(() => null));
analysis.source_sha256 = src.sha256;
const sg = suggestStab(analysis);
settings.stab = { algorithm: 'nrs-stabilize-3', mode: 'smooth', headroom_protect: true, auto_intent: true, exclude_ranges: [], ...sg.params, analysis };
const SEP = { engine: 'dfn3', mode: 'mask', strength: 80 };
if (info.audio.length) {
  const a = await autoAudio(src, has('--sep') ? { current: { separation: SEP } } : {});
  settings.audio = has('--sep') ? { ...a.params, separation: SEP } : a.params; settings.audio_explain = a.explain;
}

function variant(on) {
  const p = structuredClone(base);
  if (on.includes('dn')) Object.assign(fx(p, 'video_denoise'), { enabled: true, params: settings.denoise });
  if (on.includes('wb') && settings.wb) Object.assign(fx(p, 'white_balance'), { enabled: true, params: structuredClone(settings.wb) });
  if (on.includes('expo') && settings.exposure) Object.assign(fx(p, 'masked_exposure'), { enabled: true, mask_id: 'face1', params: { ...fx(p, 'masked_exposure').params, ...settings.exposure, ...assume } });
  if (on.includes('stab')) Object.assign(fx(p, 'stabilize'), { enabled: true, params: settings.stab });
  if (on.includes('audio') && settings.audio) Object.assign(fx(p, 'audio_restore'), { enabled: true, params: { ...fx(p, 'audio_restore').params, ...settings.audio } });
  return p;
}
const ALL = ['dn', 'wb', 'expo', 'stab'].filter((k) => k !== 'wb' || settings.wb).filter((k) => k !== 'expo' || settings.exposure);
const VARIANTS = { orig: [], ...Object.fromEntries(ALL.map((k) => [k, [k]])) };
for (const [a, b] of [['wb', 'expo'], ['dn', 'expo'], ['dn', 'wb'], ['dn', 'stab']]) if (ALL.includes(a) && ALL.includes(b)) VARIANTS[`${a}+${b}`] = [a, b];
VARIANTS.all = ALL;
for (const k of ALL) VARIANTS[`all-${k}`] = ALL.filter((x) => x !== k);

// ---------------------------------------------------------------- 같은 프레임 비교(미리보기 경로 = 렌더와 같은 처리)
const report = { input, frames, sha256_before: shaBefore, video: { width: v.width, height: v.height, pix_fmt: v.pix_fmt, vfr: v.vfr, frames: total, first_pts: pts[0], interlaced: il.interlaced }, audio: info.audio.map((a) => ({ codec: a.codec, sample_rate: a.sample_rate, channels: a.channels, start_time: a.start_time })), settings: { ...settings, stab: { ...settings.stab, analysis: undefined } }, variants: {}, timings };
// 실제 녹음 구간 나누기(원본 기준, 46ms 창): 쉼 = 잡음 바닥 + 3dB 아래, 말 = 바닥 + 12dB 위, 그중 4~8kHz가 0.1~1kHz보다 큰 창 = 마찰음 같은 구간.
// 구간마다 출력/원본 에너지 변화(dB): 전체 대역과 4~8kHz. 마찰음 같은 구간의 고역 변화가 쉼의 변화(잡음 제거)에 가까우면 자음이 잡음처럼 지워진 것
function bandChange(x, y, sr) {
  const N = 2048, hop = 1024, win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const spec = (a, s) => { const re = new Float64Array(N), im = new Float64Array(N); for (let i = 0; i < N; i++) re[i] = (a[s + i] || 0) * win[i]; fft(re, im); const p = new Float64Array(N / 2); for (let k = 0; k < N / 2; k++) p[k] = re[k] * re[k] + im[k] * im[k]; return p; };
  const band = (p, lo, hi) => { let t = 0; for (let k = Math.round((lo * N) / sr); k < Math.min(N / 2, Math.round((hi * N) / sr)); k++) t += p[k]; return t; };
  const fr = [];
  for (let s = 0; s + N <= x.length; s += hop) { const px = spec(x, s), py = spec(y, s); fr.push({ ex: band(px, 60, sr / 2), ey: band(py, 60, sr / 2), hx: band(px, 4000, 8000), hy: band(py, 4000, 8000), lx: band(px, 100, 1000) }); }
  const e = fr.map((f) => 10 * Math.log10(f.ex + 1e-20)).sort((a, b) => a - b), floor = e[Math.floor(e.length * 0.1)];
  const cls = { pause: [], voiced: [], fricative_like: [] };
  for (const f of fr) { const d = 10 * Math.log10(f.ex + 1e-20) - floor; if (d < 3) cls.pause.push(f); else if (d > 12) (f.hx > f.lx ? cls.fricative_like : cls.voiced).push(f); }
  const db = (a, b) => Math.round(100 * Math.log10((a + 1e-20) / (b + 1e-20))) / 10;
  return Object.fromEntries(Object.entries(cls).map(([k, fs2]) => [k, { frames: fs2.length, full_db: db(fs2.reduce((t, f) => t + f.ey, 0), fs2.reduce((t, f) => t + f.ex, 0)), hf_db: db(fs2.reduce((t, f) => t + f.hy, 0), fs2.reduce((t, f) => t + f.hx, 0)) }]));
}
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) { const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a); for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < len / 2; k++) { const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr; re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } } }
}
const lapE = (b, f, m) => { const y = planesOf(b, f).y; let s = 0, c = 0; for (let Y = m.y0 + 1; Y < m.y0 + m.h - 1; Y += 2) for (let X = m.x0 + 1; X < m.x0 + m.w - 1; X += 2) { const k = Y * f.width + X; s += Math.abs(4 * y[k] - y[k - 1] - y[k + 1] - y[k - f.width] - y[k + f.width]); c++; } return c ? s / c : 0; };
if (!has('--render-only')) {
  for (const n of frames) {
    const row = {};
    let ref0 = null, refGeom = null;
    for (const [name, on] of Object.entries(VARIANTS)) {
      const p = variant(on);
      const r = await previewChainFrame(p, n, { info });
      const f = r.chain.f;
      ref0 ??= r.orig;
      // 얼굴 상자(원본 좌표) — 흔들림 결과는 같은 변환을 한 원본과 같은 상자로 비교
      const fm = base.masks[0] && rasterizeMask('ellipse', maskShapeAt(base.masks[0], n), f.width, f.height, {});
      const geom = r.chain.steps.stabilize ? warpFrame(r.orig, f, r.chain.steps.stabilize.plan, n, { interlaced: r.chain.il.interlaced, tff: r.chain.il.top_field_first }) : r.orig;
      if (r.chain.steps.stabilize) refGeom = geom;
      const png = path.join(out, `f${n}_${name.replace(/\+/g, '_')}.png`);
      await rawToPng(r.out, f, v, png);
      const sum = r.active ? comboSummary(r.stats.combo) : null;
      row[name] = { png: path.basename(png), steps: r.active ? r.chain.steps && Object.keys(r.chain.steps).filter((k) => r.chain.steps[k]) : [], combo: sum, face_detail_ratio: fm?.w ? Math.round((1000 * lapE(r.out, f, fm)) / Math.max(1e-9, lapE(geom, f, fm))) / 1000 : null, warnings: r.active ? chainWarnings(r.chain, r.stats).map((w) => w.code) : [], skipped: r.chain.skipped };
    }
    if (refGeom) await rawToPng(refGeom, (await previewChainFrame(variant(['stab']), n, { info })).chain.f, v, path.join(out, `f${n}_orig_geom.png`));
    // 비교 그림: 원본 | 같은 흔들림 변환 원본 | 전체 | 전체에서 하나씩 끔
    const strip = ['orig', ...(refGeom ? ['orig_geom'] : []), 'all', ...ALL.map((k) => `all-${k}`)].map((k) => path.join(out, `f${n}_${k}.png`));
    try { execFileSync(requireTool('ffmpeg'), ['-v', 'error', '-y', ...strip.flatMap((x) => ['-i', x]), '-filter_complex', `${strip.map((_, i) => `[${i}:v]scale=640:-2[s${i}]`).join(';')};${strip.map((_, i) => `[s${i}]`).join('')}hstack=${strip.length}`, path.join(out, `f${n}_compare.png`)]); } catch (e) { report.notes = [...(report.notes || []), `비교 그림 실패 f${n}`]; }
    report.variants[n] = row;
    log('프레임', n, '변형', Object.keys(row).length);
  }
}

// ---------------------------------------------------------------- 다섯 효과 전체 렌더(실제 경로)
if (!has('--frames-only')) {
  const p = variant(['audio', ...ALL]);
  saveProject(p, path.join(out, 'all5.project.json'));
  let rss = 0;
  const tick = setInterval(() => { rss = Math.max(rss, process.memoryUsage().rss); }, 200);
  const t0 = performance.now();
  try {
    const rep = await renderProject(p, path.join(out, 'all5.mkv'), { overwrite: true, reportPath: path.join(out, 'all5.report.json'), ...(info.audio.length && { removedOutput: path.join(out, 'audio_removed_all5.wav') }) });
    const sp = (await videoChainSetup(p, p.clips[0], info, { strict: true, anchors: false })).steps.stabilize?.plan;
    report.render = { stab: sp && { zoom: sp.zoom, excluded: sp.excluded, headroom: { ...sp.headroom, limited_ranges: undefined } }, ms: Math.round(performance.now() - t0), node_rss_peak_mb: Math.round(rss / 1048576), frames: rep.frame_check?.output, timestamps: rep.frame_check?.timestamps, audio: rep.frame_check?.audio, combo: rep.video_combo, denoise: rep.video_stats?.denoise ?? null, separation: rep.separation ?? null, pipeline: rep.pipeline, warnings: rep.warnings.map((w) => `${w.code}: ${w.message}`), source_unchanged: rep.sources.every((s) => s.unchanged), timings_ms: rep.timings_ms };
    // 청취 비교용: 원본·복구 음성 WAV(복구는 출력과 같은 신호). 음량 맞춤 파일은 비교 청취 전용(출력에 쓰지 않음)
    if (info.audio.length) {
      const ff = requireTool('ffmpeg');
      execFileSync(ff, ['-v', 'error', '-y', '-i', input, '-map', '0:a:0', '-c:a', 'pcm_s24le', path.join(out, 'audio_orig.wav')]);
      execFileSync(ff, ['-v', 'error', '-y', '-i', path.join(out, 'all5.mkv'), '-map', '0:a:0', '-c:a', 'pcm_s24le', path.join(out, 'audio_restored.wav')]);
      const L = rep.loudness, d = L?.source?.integrated_lufs != null && L?.output?.integrated_lufs != null ? L.source.integrated_lufs - L.output.integrated_lufs : null;
      if (d != null) execFileSync(ff, ['-v', 'error', '-y', '-i', path.join(out, 'audio_restored.wav'), '-af', `volume=${d.toFixed(2)}dB`, '-c:a', 'pcm_f32le', path.join(out, 'audio_restored_listen_matched.wav')]);
      report.render.loudness = L;
      report.render.listen_match_db = d == null ? null : Math.round(d * 10) / 10;
    }
  } catch (e) {
    report.render = { error: `${e.code}: ${e.message}` };
  } finally { clearInterval(tick); }
}
// 하나씩 끈 렌더(실제 경로) — 시간·음성 시각·조합
if (has('--loo') && !has('--frames-only')) {
  report.leave_one_out = {};
  for (const k of ['audio', ...ALL]) {
    const p = variant(['audio', ...ALL].filter((x) => x !== k));
    const t0 = performance.now();
    try {
      const rep = await renderProject(p, path.join(out, `all_minus_${k}.mkv`), { overwrite: true });
      report.leave_one_out[k] = { ms: Math.round(performance.now() - t0), audio: rep.frame_check?.audio ?? null, timestamps: rep.frame_check?.timestamps, combo: rep.video_combo && { new: rep.video_combo.new_clipped_pct, face_new: rep.video_combo.face?.new_clipped_pct, worst: rep.video_combo.frames?.worst_new_clipped_pct }, separation: rep.separation?.runs?.map((r) => ({ channel: r.channel, cache: r.cache, ms: r.ms })) ?? null, warnings: rep.warnings.map((w) => w.code) };
    } catch (e) { report.leave_one_out[k] = { error: `${e.code}: ${e.message}` }; }
    log('하나 끔', k, JSON.stringify(report.leave_one_out[k]).slice(0, 200));
  }
  // 청취용: 분리만 / 분리 + 후처리(음성만 .wav — 출력과 같은 처리, 음량 맞춤 없음)
  if (settings.audio?.separation) {
    for (const [name, params] of [['audio_sep_only', { algorithm: settings.audio.algorithm, wet: 100, strength: 0, separation: settings.audio.separation }], ['audio_sep_post', settings.audio]]) {
      const p = structuredClone(base);
      Object.assign(fx(p, 'audio_restore'), { enabled: true, params: { ...fx(p, 'audio_restore').params, ...params } });
      try { await renderProject(p, path.join(out, `${name}.wav`), { overwrite: true }); } catch (e) { report.notes = [...(report.notes || []), `${name}: ${e.message}`]; }
    }
  }
}
// ---------------------------------------------------------------- 실제 녹음 음성 비교(D-081): 원본·분리만·분리+후처리·다섯 효과 전체
// 정답(깨끗한 말)이 없다 — 원본에서 구간을 나눠(쉼·유성음·고역 우세 = 마찰음 같은 구간) 출력/원본 에너지 변화를 잰다. 대리 지표일 뿐 음질 판정이 아니다.
// 같은 청취 음량 사본(원본 라우드니스에 맞춤)과 제거 성분을 listen/에 둔다. 사람이 듣지 않았으면 listened=false
if (info.audio.length && has('--sep') && !has('--frames-only')) {
  for (const [name, params] of [['audio_sep_only', { algorithm: settings.audio.algorithm, wet: 100, strength: 0, separation: settings.audio.separation }], ['audio_sep_post', settings.audio]]) {
    if (fs.existsSync(path.join(out, `${name}.wav`))) continue;
    const p = structuredClone(base);
    Object.assign(fx(p, 'audio_restore'), { enabled: true, params: { ...fx(p, 'audio_restore').params, ...params } });
    try { await renderProject(p, path.join(out, `${name}.wav`), { overwrite: true }); } catch (e) { report.notes = [...(report.notes || []), `${name}: ${e.message}`]; }
  }
  const ch = async (file) => (await decodePcm(file)).channels;
  const orig = await ch(input), sr = info.audio[0].sample_rate;
  const series = { sep_only: path.join(out, 'audio_sep_only.wav'), sep_post: path.join(out, 'audio_sep_post.wav'), all5: path.join(out, 'all5.mkv') };
  report.audio_real = { note: '정답 없음 — 원본 기준 구간별 에너지 변화(대리 지표)', listened: false, channels: {} };
  const ldir = path.join(out, 'listen');
  fs.mkdirSync(ldir, { recursive: true });
  const lo = measureLoudness(orig, sr).integrated_lufs;
  const writeListen = async (chs, name, gainDb) => {
    const raw = path.join(ldir, `${name}.f32`), il = new Float32Array(chs[0].length * chs.length);
    for (let i = 0; i < chs[0].length; i++) for (let c = 0; c < chs.length; c++) il[i * chs.length + c] = chs[c][i];
    fs.writeFileSync(raw, Buffer.from(il.buffer));
    execFileSync(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(sr), '-ac', String(chs.length), '-i', raw, '-af', `volume=${gainDb.toFixed(2)}dB`, '-c:a', 'pcm_f32le', path.join(ldir, `${name}.wav`)]);
    fs.rmSync(raw);
  };
  await writeListen(orig, 'orig', 0);
  for (const [k, file] of Object.entries(series)) {
    if (!fs.existsSync(file)) continue;
    const y = await ch(file), l = measureLoudness(y, sr).integrated_lufs, g = Number.isFinite(lo) && Number.isFinite(l) ? lo - l : 0;
    await writeListen(y, `${k}_matched`, g);
    await writeListen(orig.map((x, c) => Float32Array.from(x, (v, i) => v - y[c][i])), `removed_${k}`, 0);
    report.audio_real[k] = { lufs: Math.round(l * 10) / 10, listen_gain_db: Math.round(g * 10) / 10, samples_equal: y[0].length === orig[0].length, channels: orig.map((x, c) => bandChange(x, y[c], sr)) };
  }
  report.audio_real.orig_lufs = Math.round(lo * 10) / 10;
}
report.sha256_after = await sha256File(input);
report.source_unchanged = report.sha256_after === shaBefore;
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
log(JSON.stringify({ settings_notes: settings.notes, render: report.render && { ms: report.render.ms, rss: report.render.node_rss_peak_mb, frames: report.render.frames, audio: report.render.audio, error: report.render.error }, source_unchanged: report.source_unchanged }));
