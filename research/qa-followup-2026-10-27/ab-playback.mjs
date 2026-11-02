// 실제 P2 원본 재생 A/B 측정(진단 전용 — 원본은 읽기만, 새 픽셀 생성 없음). 프로젝트는 저장본 백업(restore-session.backup.json)의 사본.
// stab: 0155D5 — 원본 표시(복구 재생과 같은 chainPreviewDisplayFilter, 1280폭) · 예전 표시(두 필드를 섞어 축소) · 보정(엔진 무손실 체인 출력 → 같은 표시 필터,
//       1280폭과 640폭)의 프레임별 선명도(평균 |기울기|)·가로 이중 윤곽(가로 기울기 자기상관의 2차 봉우리)과 기록된 카메라 움직임(필드 단위 분석)의 상관.
// expo: 0153K1 — 원본 vs 이미 렌더한 최종 출력(real-stable-corrected.mkv)에서 화면 고정 타원 안 밝기, 실제 적용 이득(EV)·변화율, 바뀐 픽셀 영역의 위치·면적 불변.
// 사용: node ab-playback.mjs stab | expo
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chainPreviewDisplayFilter, renderChainPreview } from '../../engine/chain_preview.mjs';
import { sha256File } from '../../engine/hash.mjs';
import { inspect } from '../../engine/media_io.mjs';
import { requireTool } from '../../engine/tools.mjs';
import { displaySize, frameInterlace } from '../../engine/video_render.mjs';

const HERE = import.meta.dirname;
const which = process.argv[2] || 'stab';
const session = JSON.parse(fs.readFileSync(path.join(HERE, 'restore-session.backup.json'), 'utf8'));
const ffmpeg = requireTool('ffmpeg');

// ffmpeg 출력 rawvideo를 프레임 단위로 받는다
function frames(args, size, onFrame) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', ...args, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = Buffer.alloc(size), off = 0, n = 0, err = '';
    p.stderr.on('data', (d) => (err += d));
    p.stdout.on('data', (c) => { for (let i = 0; i < c.length;) { const k = Math.min(c.length - i, size - off); c.copy(buf, off, i, i + k); off += k; i += k; if (off === size) { onFrame(buf, n++); off = 0; } } });
    p.on('close', (code) => (code ? reject(new Error(err)) : resolve(n)));
  });
}

// 8bit 회색 표시 프레임: 가운데 60% 영역
function stats(g, W, H) {
  const x0 = Math.round(W * 0.2), x1 = Math.round(W * 0.8), y0 = Math.round(H * 0.2), y1 = Math.round(H * 0.8);
  let s = 0, m = 0;
  const maxLag = Math.round(W / 32), R = new Float64Array(maxLag + 1);
  for (let y = y0; y < y1; y++) {
    const row = new Float32Array(x1 - x0 - 1);
    for (let x = x0; x < x1 - 1; x++) { const gx = g[y * W + x + 1] - g[y * W + x], gy = g[(y + 1) * W + x] - g[y * W + x]; s += Math.abs(gx) + Math.abs(gy); m++; row[x - x0] = gx; }
    for (let l = 0; l <= maxLag; l++) { let a = 0; for (let i = 0; i + l < row.length; i++) a += row[i] * row[i + l]; R[l] += a; }
  }
  // 2차 봉우리: 지연 3 이상에서 국소 최댓값 중 가장 큰 정규화 자기상관(같은 윤곽이 d px 떨어져 한 번 더 있으면 지연 d에 봉우리)
  let peak = 0, lag = 0;
  for (let l = 3; l < maxLag; l++) { const r = R[l] / R[0]; if (R[l] > R[l - 1] && R[l] >= R[l + 1] && r > peak) { peak = r; lag = l; } }
  return { sharp: s / m, ghost: peak, ghost_lag: lag };
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
function corr(a, b) { const ma = mean(a), mb = mean(b); let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < a.length; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; } return sab / Math.sqrt(saa * sbb); }
const r3 = (x) => Math.round(x * 1000) / 1000;

if (which === 'stab') {
  const item = session.items.find((it) => /0155D5/.test(it.project.sources[0].path));
  const project = structuredClone(item.project), src = project.sources[0];
  const before = await sha256File(src.path);
  const info = await inspect(src.path), v = info.video[0], il = await frameInterlace(src.path);
  const lossless = path.join(HERE, 'ab-0155D5-chain.mkv');
  const t0 = performance.now();
  if (!fs.existsSync(lossless)) await renderChainPreview(project, { start: 0, count: project.clips[0].out_frame_exclusive, output: lossless, lossless: true, info });
  const chainMs = Math.round(performance.now() - t0);
  const sizes = { w1280: displaySize(v.width, v.height, 1280), w640: displaySize(v.width, v.height, 640) };
  const gray = (size) => `${chainPreviewDisplayFilter(v, il, size)},format=gray`;
  const oldGray = (size) => `scale=${size.width}:${size.height}:flags=area,format=gray`; // D-097 이전: 필드 구분 없이 두 필드를 함께 축소
  const run = async (file, vf, size) => { const out = []; await frames(['-i', file, '-map', '0:v:0', '-vf', vf, '-fps_mode', 'passthrough', '-pix_fmt', 'gray'], size.width * size.height, (b) => out.push(stats(b, size.width, size.height))); return out; };
  const S = {
    orig_1280: await run(src.path, gray(sizes.w1280), sizes.w1280),
    old_orig_1280: await run(src.path, oldGray(sizes.w1280), sizes.w1280),
    corr_1280: await run(lossless, gray(sizes.w1280), sizes.w1280),
    corr_640: await run(lossless, gray(sizes.w640), sizes.w640),
    orig_640: await run(src.path, gray(sizes.w640), sizes.w640),
  };
  // 기록된 움직임: 필드 단위 분석 motion[k] = [dx, dy, …] (1440폭 화소). 프레임 n = 필드 2n, 2n+1
  const motion = project.clips[0].filters.find((f) => f.id === 'stabilize').params.analysis.motion;
  const speed = S.orig_1280.map((_, n) => { const a = motion[2 * n] || [0, 0], b = motion[2 * n + 1] || [0, 0]; return (Math.hypot(a[0], a[1]) + Math.hypot(b[0], b[1])) / 2; });
  const N = Math.min(...Object.values(S).map((x) => x.length));
  const col = (k, f) => S[k].slice(0, N).map((x) => x[f]);
  const ratio = (a, b) => col(a, 'sharp').map((x, i) => x / col(b, 'sharp')[i]);
  const ghostExcess = col('corr_1280', 'ghost').map((x, i) => x - col('orig_1280', 'ghost')[i]);
  const result = {
    source: src.path, frames: N, chain_lossless_ms: chainMs, display: sizes, field_order: v.field_order, sar: v.sample_aspect_ratio,
    stab_params: Object.fromEntries(Object.entries(project.clips[0].filters.find((f) => f.id === 'stabilize').params).filter(([k]) => k !== 'analysis')),
    sharp_mean: Object.fromEntries(Object.keys(S).map((k) => [k, r3(mean(col(k, 'sharp')))])),
    sharp_ratio: { corr1280_vs_orig1280: { mean: r3(mean(ratio('corr_1280', 'orig_1280'))), p5: r3(pct(ratio('corr_1280', 'orig_1280'), 0.05)) }, corr640_vs_orig1280_as_shown: { mean: r3(mean(col('corr_640', 'sharp')) / mean(col('orig_1280', 'sharp'))) }, orig640_vs_orig1280: r3(mean(col('orig_640', 'sharp')) / mean(col('orig_1280', 'sharp'))) },
    ghost_mean: Object.fromEntries(Object.keys(S).map((k) => [k, r3(mean(col(k, 'ghost')))])),
    ghost_p95: Object.fromEntries(Object.keys(S).map((k) => [k, r3(pct(col(k, 'ghost'), 0.95))])),
    ghost_corr_minus_orig: { mean: r3(mean(ghostExcess)), p95: r3(pct(ghostExcess, 0.95)), frames_over_0_1: ghostExcess.filter((x) => x > 0.1).length },
    // 기록된 모션 블러 판별: 원본 선명도가 카메라 속도와 함께 떨어지면 촬영 당시 기록된 것
    recorded_motion: { speed_px_per_field_mean: r3(mean(speed.slice(0, N))), speed_p95: r3(pct(speed.slice(0, N), 0.95)), corr_speed_vs_orig_sharp: r3(corr(speed.slice(0, N), col('orig_1280', 'sharp'))), corr_speed_vs_corr_sharp: r3(corr(speed.slice(0, N), col('corr_1280', 'sharp'))), corr_speed_vs_old_display_ghost: r3(corr(speed.slice(0, N), col('old_orig_1280', 'ghost'))), corr_speed_vs_new_display_ghost: r3(corr(speed.slice(0, N), col('orig_1280', 'ghost'))) },
    worst_ghost_frames: ghostExcess.map((x, n) => ({ n, excess: r3(x), orig: r3(col('orig_1280', 'ghost')[n]), corr: r3(col('corr_1280', 'ghost')[n]), lag: col('corr_1280', 'ghost_lag')[n], speed: r3(speed[n]) })).sort((a, b) => b.excess - a.excess).slice(0, 8),
    source_sha_before: before, source_sha_unchanged: (await sha256File(src.path)) === before,
  };
  fs.writeFileSync(path.join(HERE, 'ab-0155D5.json'), JSON.stringify(result, null, 1));
  console.log(JSON.stringify(result, null, 1));
}

if (which === 'expo') {
  const item = session.items.find((it) => /0153K1/.test(it.project.sources[0].path));
  const project = item.project, src = project.sources[0], out = path.join(HERE, '..', 'ui-exposure-stability-2026-10-27', 'real-stable-corrected.mkv');
  const before = await sha256File(src.path);
  const info = await inspect(src.path), v = info.video[0], oi = (await inspect(out)).video[0];
  const W = v.width, H = v.height, fsz = W * H * 3; // yuv420p10le = W*H*1.5 표본 × 2바이트
  const k = project.masks[0].keyframes[0], ex = project.clips[0].filters.find((f) => f.id === 'masked_exposure').params;
  const inCore = (x, y) => ((x / W - k.cx) / (k.rx * 0.7)) ** 2 + ((y / H - k.cy) / (k.ry * 0.7)) ** 2 <= 1; // 타원 안쪽 70%(경계 페더 제외)
  const lin = (c) => { const e = c / 1023; return e < 0.081 ? e / 4.5 : ((e + 0.099) / 1.099) ** (1 / 0.45); }; // full range 10bit, BT.709 역변환
  const read = async (file) => { const res = []; await frames(['-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-pix_fmt', 'yuv420p10le'], fsz, (b) => res.push(Buffer.from(b.subarray(0, W * H * 2)))); return res; };
  const A = await read(src.path), B = await read(out);
  const rows = [];
  for (let n = 0; n < Math.min(A.length, B.length); n++) {
    const a = new Uint16Array(A[n].buffer, A[n].byteOffset, W * H), b = new Uint16Array(B[n].buffer, B[n].byteOffset, W * H);
    const va = [], vb = [];
    let cx = 0, cy = 0, cnt = 0, outside = 0;
    for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
      const i = y * W + x, d = Math.abs(b[i] - a[i]);
      if (d > 4) { cx += x; cy += y; cnt++; if (((x / W - k.cx) / k.rx) ** 2 + ((y / H - k.cy) / k.ry) ** 2 > (1 + ex.expand / 100) ** 2 * 1.6) outside++; }
      if (inCore(x, y)) { va.push(a[i]); vb.push(b[i]); }
    }
    va.sort((p, q) => p - q); vb.sort((p, q) => p - q);
    const la = lin(va[va.length >> 1]), lb = lin(vb[vb.length >> 1]);
    rows.push({ n, t: (n * v.fps_den) / v.fps_num, src_lin: la, gain_ev: Math.log2(lb / la), changed_px: cnt * 4, cx: cnt ? cx / cnt : null, cy: cnt ? cy / cnt : null, changed_far_outside: outside * 4 });
  }
  const rate = rows.slice(1).map((r, i) => Math.abs(r.gain_ev - rows[i].gain_ev) / (r.t - rows[i].t));
  // 1초 창 변화율(측정 잡음에 덜 민감) — 0.5EV/초 제한과 비교
  const fps = v.fps_num / v.fps_den, w = Math.round(fps), rate1s = rows.slice(w).map((r, i) => Math.abs(r.gain_ev - rows[i].gain_ev) / (r.t - rows[i].t));
  const srcEv = rows.map((r) => Math.log2(r.src_lin / rows[0].src_lin));
  const outEv = rows.map((r) => Math.log2((r.src_lin * 2 ** r.gain_ev) / (rows[0].src_lin * 2 ** rows[0].gain_ev)));
  const jitter = (e) => mean(e.slice(1).map((x, i) => Math.abs(x - e[i])));
  const cxs = rows.map((r) => r.cx).filter((x) => x != null), cys = rows.map((r) => r.cy).filter((x) => x != null), areas = rows.map((r) => r.changed_px);
  const sd = (a) => Math.sqrt(mean(a.map((x) => (x - mean(a)) ** 2)));
  const result = {
    source: src.path, output: out, frames: rows.length, output_video: { pix_fmt: oi.pix_fmt, color_range: oi.color_range, field_order: oi.field_order, sar: oi.sample_aspect_ratio, nb_frames: oi.nb_frames },
    exposure_params: ex,
    region_brightness_source_ev: { min: r3(Math.min(...srcEv)), max: r3(Math.max(...srcEv)), range: r3(Math.max(...srcEv) - Math.min(...srcEv)) },
    applied_gain_ev: { first: r3(rows[0].gain_ev), min: r3(Math.min(...rows.map((r) => r.gain_ev))), max: r3(Math.max(...rows.map((r) => r.gain_ev))) },
    gain_rate_ev_per_s: { frame_to_frame_p95: r3(pct(rate, 0.95)), frame_to_frame_max: r3(Math.max(...rate)), over_1s_max: r3(Math.max(...rate1s)) },
    flicker_frame_to_frame_ev: { source: r3(jitter(srcEv)), output: r3(jitter(outEv)) },
    changed_region: { centroid_x_sd_px: r3(sd(cxs)), centroid_y_sd_px: r3(sd(cys)), area_px_min: Math.min(...areas), area_px_max: Math.max(...areas), area_cv: r3(sd(areas) / mean(areas)), far_outside_px_max: Math.max(...rows.map((r) => r.changed_far_outside)) },
    samples: rows.filter((_, i) => i % 30 === 0 || i === rows.length - 1).map((r) => ({ n: r.n, src_ev: r3(Math.log2(r.src_lin / rows[0].src_lin)), gain_ev: r3(r.gain_ev), cx: r.cx && Math.round(r.cx), cy: r.cy && Math.round(r.cy), area: r.changed_px })),
    source_sha_before: before, source_sha_unchanged: (await sha256File(src.path)) === before,
  };
  fs.writeFileSync(path.join(HERE, 'ab-0153K1.json'), JSON.stringify(result, null, 1));
  console.log(JSON.stringify(result, null, 1));
}
