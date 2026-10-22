// 영상 프레임 처리 렌더 (M2 인물 노출, M3 노이즈·화이트밸런스) — 원본 픽셀 형식 그대로 디코드 → 프레임별 처리 → FFV1 무손실 인코드
// 프레임은 디코더가 낸 순서·개수 그대로 내보낸다(fps_mode passthrough: 복제·삭제 없음, T-07).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DENOISE_ALGORITHM, denoiseFrame, isDenoiseActive, newDenoiseStats } from './denoise.mjs';
import { EXPOSURE_ALGORITHM, TRANSFER_CURVES, exposureWarnings, faceCore, fitPersonModels, isExposureActive, isV3, lostFade, lumaHistogram, maskShapeAt, newExposureStats, pixelFormat, planesOf, processFrame, rasterizeMask, refineSkinMask, relightBase, resolveTransfer } from './exposure.mjs';
import { applyKey, suggestKey } from './colorkey.mjs';
import { encodePng } from './png.mjs';
import { computeScopes } from './scopes.mjs';
import { videoTimestamps } from './media_io.mjs';
import { STAB_ALGORITHM, STAB_ANALYSIS_VERSION, isStabActive, planStabilization, validateStabParams, warpFrame } from './stabilize.mjs';
import { isStabV2, maskTopFn, planStabilizationV2 } from './stabilize_v2.mjs';
import { EngineError, requireTool, run } from './tools.mjs';
import { applyWbV3, blockTotal, defaultLook, measureReference, swatch, wbV3Parts } from './whitebalance_v3.mjs';
import { applyWbStep, isWbActive, neutralFromRgb, newWbStats, resolveColor, sampleLinearRgb, wbGains, wbSteps, wbWarnings } from './whitebalance.mjs';


// 색·필드 정보는 setparams로 프레임에 기록해야 FFV1/MKV에 남는다(-color_trc 등 출력 옵션은 FFV1에서 빠짐 — 실측 D-009)
// fieldMode: 원본 첫 프레임 플래그에서 정한 tff/bff/prog (스트림 field_order 표기는 컨테이너마다 달라 쓰지 않는다)
function setparamsFilter(v, fieldMode) {
  const p = [`field_mode=${fieldMode}`];
  if (v.color_primaries) p.push(`color_primaries=${v.color_primaries}`);
  if (v.color_transfer) p.push(`color_trc=${v.color_transfer}`);
  if (v.color_space) p.push(`colorspace=${v.color_space}`);
  if (v.color_range) p.push(`range=${v.color_range}`);
  return p.length ? ['-vf', `setparams=${p.join(':')}`] : [];
}

// 첫 프레임의 인터레이스 플래그 (스트림 field_order 표기는 컨테이너마다 달라 프레임 값으로 비교)
// 프레임 미리보기마다 불리므로 파일(경로·크기·수정시각)별로 한 번만 검사한다(ffprobe 약 0.2초)
const interlaceCache = new Map();
export async function frameInterlace(file) {
  const st = fs.statSync(file);
  const key = `${path.resolve(file)}|${st.size}|${st.mtimeMs}`;
  if (!interlaceCache.has(key)) interlaceCache.set(key, probeInterlace(file).catch((e) => { interlaceCache.delete(key); throw e; }));
  return { ...(await interlaceCache.get(key)) };
}
async function probeInterlace(file) {
  const r = await run(requireTool('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#1', '-show_entries', 'frame=interlaced_frame,top_field_first', '-of', 'json', file]);
  const fr = JSON.parse(r.stdout || '{}').frames?.[0] || {};
  return { interlaced: fr.interlaced_frame === 1, top_field_first: fr.top_field_first === 1 };
}

function colorArgs(v) {
  const a = [];
  if (v.color_primaries) a.push('-color_primaries', v.color_primaries);
  if (v.color_transfer) a.push('-color_trc', v.color_transfer);
  if (v.color_space) a.push('-colorspace', v.color_space);
  if (v.color_range) a.push('-color_range', v.color_range);
  return a;
}

// 프레임 n의 원본 픽셀(원래 형식) 1장. -ss를 반 프레임 앞에 두어 타임스탬프 반올림으로 다음 프레임이 잡히지 않게 한다.
export async function decodeFrame(file, v, n, { signal } = {}) {
  if (v.vfr) {
    const { frames, f } = await decodeFrames(file, v, n, 1, { signal });
    if (!frames[0]) throw new EngineError('DECODE_FAILED', `프레임 ${n}을 읽지 못했습니다.`, 5);
    return { buf: frames[0], f };
  }
  const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
  const t = n > 0 ? ((n - 0.5) * v.fps_den) / v.fps_num : 0;
  const seek = n > 0 ? ['-ss', t.toFixed(6)] : [];
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', ...seek, '-i', file, '-map', `0:${v.index}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { binary: true, signal });
  if (r.code !== 0 || r.stdout.length !== f.frameSize) throw new EngineError('DECODE_FAILED', `프레임 ${n}을 읽지 못했습니다. ${r.stderr.slice(-200)}`, 5);
  return { buf: r.stdout, f };
}

// 화면 표시용 PNG (표시 전용 변환 — 렌더 결과에는 쓰지 않음)
// size: { width, height } — 표시용으로 줄인 PNG(D-056). 처리·스코프는 원본 해상도 그대로이고 그림 파일만 화면 크기로 줄인다(면적 평균)
export async function rawToPng(buf, f, v, out, size = null) {
  const raw = `${out}.${process.pid}.raw`;
  fs.writeFileSync(raw, buf);
  try {
    const scale = size && (size.width !== f.width || size.height !== f.height) ? ['-vf', `scale=${size.width}:${size.height}:flags=area`] : [];
    const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${f.width}x${f.height}`, ...colorArgs(v), '-i', raw, ...scale, '-frames:v', '1', '-compression_level', '1', out]); // PNG는 어느 압축 단계든 무손실 — 4K에서 기본값보다 약 4배 빠르다(같은 픽셀 확인)
    if (r.code !== 0) throw new EngineError('PREVIEW_FAILED', `미리보기 이미지 생성 실패: ${r.stderr.slice(-200)}`, 5);
  } finally {
    fs.rmSync(raw, { force: true });
  }
}

// 프레임 start부터 count장(원래 형식). 영상 끝을 넘으면 있는 만큼만 돌려준다.
export async function decodeFrames(file, v, start, count, { signal } = {}) {
  const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
  if (v.vfr) {
    const fast = await decodeFramesVfrSeek(file, v, f, start, count, { signal });
    if (fast) return fast;
  }
  const seek = !v.vfr && start > 0 ? ['-ss', (((start - 0.5) * v.fps_den) / v.fps_num).toFixed(6)] : [];
  const select = v.vfr ? ['-vf', `select=gte(n\\,${start})`] : [];
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', ...seek, '-i', file, '-map', `0:${v.index}`, ...select, '-frames:v', String(count), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { binary: true, signal });
  if (r.code !== 0) throw new EngineError('DECODE_FAILED', `프레임 ${start}부터 읽지 못했습니다. ${r.stderr.slice(-200)}`, 5);
  const frames = [];
  for (let o = 0; o + f.frameSize <= r.stdout.length; o += f.frameSize) frames.push(Buffer.from(r.stdout.subarray(o, o + f.frameSize)));
  return { frames, f };
}

// VFR: 프레임 번호로 고르면(select=n) 파일 처음부터 그 프레임까지 모두 디코드한다(4K 긴 클립 끝 프레임은 수십 초).
// 대신 원래 시각을 유지한 채(-copyts) 조금 앞 키프레임으로 건너뛰고, 그 프레임의 실제 PTS로 고른다.
// 받은 프레임의 PTS를 showinfo로 확인해 기대한 프레임들과 다르면 null → 기존 방식으로 디코드한다.
export async function decodeFramesVfrSeek(file, v, f, start, count, { signal } = {}) {
  const pts = await videoTimestamps(file, { signal });
  if (start < 0 || start >= pts.length) return null;
  const want = pts.slice(start, start + count);
  const half = start > 0 ? (pts[start] - pts[start - 1]) / 2 : 0.0005;
  const ss = Math.max(0, pts[start] - 0.25);
  const r = await run(requireTool('ffmpeg'), ['-v', 'info', '-nostdin', '-copyts', '-noaccurate_seek', '-ss', ss.toFixed(6), '-i', file, '-map', `0:${v.index}`, '-vf', `select='gte(t,${(pts[start] - half).toFixed(6)})',showinfo`, '-frames:v', String(count), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { binary: true, signal });
  if (r.code !== 0) return null;
  const got = [...String(r.stderr).matchAll(/pts_time:\s*(-?[\d.]+)/g)].map((m) => Number(m[1])).slice(0, want.length);
  const frames = [];
  for (let o = 0; o + f.frameSize <= r.stdout.length; o += f.frameSize) frames.push(Buffer.from(r.stdout.subarray(o, o + f.frameSize)));
  if (frames.length !== want.length || got.length !== want.length || got.some((t, i) => Math.abs(t - want[i]) > Math.min(half, 0.0005) + 1e-6)) return null;
  return { frames, f };
}

// ---------------------------------------------------------------- 영상 효과 체인: 노이즈 → 화이트밸런스(전역 → 영역) → 인물 노출
// 노이즈를 먼저 줄인다: 노출을 올린 뒤에 줄이면 증폭된 잡음을 다루게 된다(docs/DECISIONS D-010).
export function isVideoChainActive(clip) {
  const fx = (id) => clip.filters.find((x) => x.id === id);
  return isDenoiseActive(fx('video_denoise')) || isWbActive(fx('white_balance')) || isExposureActive(fx('masked_exposure')) || isStabActive(fx('stabilize'));
}

// strict: 렌더(문제가 있으면 실패) / 미리보기(문제가 있는 단계는 건너뛰고 경고)
// anchors=false: 확인만 할 때(렌더 앞 미리 검사) 인물 마스크 기준 프레임 디코드를 건너뛴다
export async function videoChainSetup(project, clip, info, { strict, anchors: wantAnchors = true }) {
  const v = info.video[0];
  if (!v) throw new EngineError('NO_VIDEO', '원본에 영상 스트림이 없습니다.', 3);
  const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
  const src = project.sources.find((s) => s.id === clip.source_id);
  const fx = (id) => clip.filters.find((x) => x.id === id);
  const warnings = [];
  const fail = (e) => {
    if (strict) throw e;
    warnings.push({ code: e.code, message: e.message });
  };
  const findMask = (id, what) => {
    const m = project.masks.find((x) => x.id === id);
    if (!m) fail(new EngineError('BAD_MASK', `${what}에 연결된 마스크가 없습니다. 마스크를 그리고 키프레임을 추가하세요.`, 2));
    return m;
  };
  const steps = { denoise: null, wb: null, exposure: null, stabilize: null };
  const dn = fx('video_denoise');
  if (isDenoiseActive(dn)) steps.denoise = { params: dn.params, radius: dn.params.temporal_radius || 0 };
  const wb = fx('white_balance');
  const ws = wbSteps(wb);
  if (ws.length) {
    try {
      const color = resolveColor(v, wb.params);
      const items = [];
      for (const s of ws) {
        if (s.kind === 'v3') {
          // v3(D-078): 영역 마스크 + 인물 우선이면 얼굴 마스크(face1)
          const masks = {};
          for (const r of s.plan.regions) { const m = findMask(r.mask_id, `화이트밸런스 영역(${r.mask_id})`); if (m) masks[r.mask_id] = m; }
          if (s.plan.person) { const fm = project.masks.find((x) => x.id === 'face1'); if (fm) masks.face1 = fm; else fail(new EngineError('WB_PERSON_NO_MASK', '인물 우선 모드: 얼굴 마스크가 없습니다. 인물 노출 탭의 "얼굴 찾기" 또는 플레이어의 "인물" 마스크로 대상 인물을 지정하세요.', 2)); }
          items.push({ ...s, masks });
        } else if (s.kind === 'global') items.push(s);
        else {
          const m = findMask(s.mask_id, `화이트밸런스 영역(${s.mask_id})`);
          if (m) items.push({ ...s, mask: m });
        }
      }
      if (items.length) steps.wb = { color, items };
    } catch (e) {
      fail(e);
    }
  }
  const ex = fx('masked_exposure');
  if (isExposureActive(ex)) {
    const m = findMask(ex.mask_id, '인물 노출');
    if (m) {
      try {
        steps.exposure = { params: ex.params, mask: m, transfer: resolveTransfer(v, ex.params), colorSpace: v.color_space || null };
      } catch (e) {
        fail(e);
      }
      // 렌더(D-069): 인물 모양 마스크·채움광 기준을 0.5초마다 미리 정해 두고 프레임마다 앞뒤 두 기준을 시간 보간 —
      // 프레임마다(작업자마다) 따로 정하면 이웃 프레임끼리 값이 달라 큰 화면에서 깜빡였다(실제 0153K1). 미리보기(한 프레임)는 그 프레임에서 정한다
      const ep = steps.exposure?.params;
      if (strict && wantAnchors && ep && ((ep.skin_mask || 0) > 0 || ((ep.relight || 0) > 0 && ep.ev > 0))) {
        steps.exposure.anchors = await personAnchors(src.path, v, f, m, ep, clip.out_frame_exclusive ?? 0, steps.exposure.transfer.transfer);
      }
    }
  }
  const il = await frameInterlace(src.path);
  const stab = fx('stabilize');
  if (isStabActive(stab)) {
    try {
      validateStabParams(stab.params);
      if (v.rotation) throw new EngineError('STAB_UNSUPPORTED', '회전 메타데이터가 있는 영상은 흔들림 보정을 지원하지 않습니다.', 3);
      const a = stab.params.analysis;
      const expected = il.interlaced ? 'field' : 'frame';
      if (!a || a.version !== STAB_ANALYSIS_VERSION || a.source_sha256 !== src.sha256 || a.width !== v.width || a.height !== v.height ||
          a.units !== expected || a.interlaced !== il.interlaced || a.fps_num !== v.fps_num || a.fps_den !== v.fps_den ||
          !a.motion.length || a.motion.some((m) => !Array.isArray(m) || m.length !== 5 || m.some((x) => !Number.isFinite(x))))
        throw new EngineError('STAB_ANALYSIS_STALE', '원본과 일치하는 흔들림 분석이 없습니다. 다시 분석하세요.', 2);
      // 인터레이스 4:2:0(D-059): 크로마 줄도 필드별로 번갈아 있으므로 필드마다 같은 필드 줄만 쓴다(warpFrame). 두 필드의 크로마 줄 수가 같아야 한다(높이 4의 배수)
      if (il.interlaced && f.sy !== 1 && f.ch % 2 !== 0) throw new EngineError('STAB_PIXEL_FORMAT', '인터레이스 4:2:0 영상은 높이가 4의 배수일 때만 흔들림 보정을 지원합니다.', 3);
      // v2(D-077): 보정 제외·헤드룸 보호(head1 = 사용자가 그린 머리 보호 영역)
      const plan = isStabV2(stab.params) ? planStabilizationV2(a, stab.params, { manualTop: maskTopFn(project.masks.find((x) => x.id === 'head1'), v.width, v.height) }) : planStabilization(a, stab.params);
      if (plan.headroom?.violations) fail(new EngineError('STAB_HEADROOM', `헤드룸 조건을 지킬 수 없는 단위 ${plan.headroom.violations}개가 있습니다(최대 크롭을 낮추세요).`, 2));
      steps.stabilize = { plan, params: { algorithm: stab.params.algorithm || STAB_ALGORITHM, mode: stab.params.mode, smoothing: stab.params.smoothing, max_crop: stab.params.max_crop, vertical: stab.params.vertical || 0 } };
    } catch (e) { fail(e); }
  }
  if ((steps.wb?.color.assumed || steps.exposure?.transfer.assumed)) warnings.push({ code: 'COLOR_ASSUMED', message: '색 정보가 기록되지 않아 사용자가 고른 BT.709 기준으로 계산합니다.' });
  if (f.rangeAssumed && (steps.wb || steps.exposure)) warnings.push({ code: 'RANGE_ASSUMED', message: '색 범위 정보가 없어 방송 범위(16~235)로 계산합니다.' });
  return { v, f, steps, warnings, il, radius: steps.denoise?.radius || 0 };
}

export const newChainStats = (chain) => ({
  denoise: chain.steps.denoise ? newDenoiseStats() : null,
  wb: chain.steps.wb ? chain.steps.wb.items.map(() => newWbStats()) : null,
  exposure: chain.steps.exposure ? newExposureStats() : null,
});

// 기준 프레임(약 0.5초마다, 최대 400개)을 한 번 디코드하며 사람·배경 색 모델과 채움광 기준 밑밝기를 정한다(프레임 버퍼는 바로 버림).
// 기준은 원본 프레임에서 잰다(노이즈·화이트밸런스 앞) — 그 둘을 함께 켜면 색이 조금 달라질 수 있다(기록)
const anchorStep = (v, total) => Math.max(Math.round((v.fps_num && v.fps_den ? v.fps_num / v.fps_den : 29.97) * 0.5), Math.ceil((total || 1) / 400));
// 기준 프레임 하나(원본)에서 사람·배경 모델과 채움광 기준 밑밝기. v3는 얼굴 중심 사전·명암 보존 반경을 렌더와 같게
function anchorOf(buf, n, f, mask, p, transfer) {
  const raster = applyKey(rasterizeMask(mask.type, maskShapeAt(mask, n), f.width, f.height, { feather: p.feather || 0, expand: p.expand || 0 }), buf, f, p.key);
  const models = (p.skin_mask || 0) > 0 ? fitPersonModels(raster, buf, f, { skinOnly: isV3(p) }) : null;
  const core = isV3(p) ? faceCore(mask.type, maskShapeAt(mask, n), f.width, f.height) : null;
  const refined = models ? refineSkinMask(raster, buf, f, p.skin_mask, [{ w: 1, models }], { core }) : raster;
  return { n, models, bref: relightBase(buf, f, refined, transfer, isV3(p) ? p.shading || 0 : null).bref, ...(isV3(p) && { thumb: frameThumb(buf, f) }) };
}
// 장면 비교용 8×8 밝기 요약(v3): 기준 두 개가 서로 다른 장면이면(평균 차 > 8%) 섞지 않고 지금 프레임과 닮은 쪽 하나만 쓴다
export function frameThumb(buf, f) {
  const y = planesOf(buf, f).y, t = new Float32Array(64), c = new Float32Array(64);
  for (let Y = 0; Y < f.height; Y += 4) for (let X = 0; X < f.width; X += 4) { const k = Math.min(7, Math.floor((Y * 8) / f.height)) * 8 + Math.min(7, Math.floor((X * 8) / f.width)); t[k] += (y[Y * f.width + X] - f.yBlack) / f.yScale; c[k]++; }
  for (let k = 0; k < 64; k++) t[k] /= c[k] || 1;
  return t;
}
const thumbDist = (a, b) => { let s = 0; for (let k = 0; k < 64; k++) s += Math.abs(a[k] - b[k]); return s / 64; };
// 미리보기(v3): 렌더와 같은 기준 — 이 프레임 앞뒤의 기준 프레임 두 장만 디코드해 같은 값을 만든다
export async function anchorsAround(file, v, f, mask, p, total, transfer, n, { signal } = {}) {
  const step = anchorStep(v, total), i = Math.floor(n / step), list = [];
  for (const k of [i, i + 1]) {
    const m = k * step;
    if (k > i && total && m >= total) break;
    const { buf } = await decodeFrame(file, v, m, { signal });
    list[k] = anchorOf(buf, m, f, mask, p, transfer);
  }
  return { step, list };
}
async function personAnchors(file, v, f, mask, p, total, transfer) {
  const step = anchorStep(v, total);
  const anchors = [];
  await new Promise((resolve, reject) => {
    const ff = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', file, '-map', `0:${v.index}`, '-vf', `select=not(mod(n\\,${step}))`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let pend = [], have = 0, k = 0, err = '';
    ff.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    ff.stdout.on('data', (d) => {
      pend.push(d); have += d.length;
      while (have >= f.frameSize) {
        const all = Buffer.concat(pend), buf = Buffer.from(all.subarray(0, f.frameSize));
        pend = [all.subarray(f.frameSize)]; have -= f.frameSize;
        const n = k++ * step;
        anchors.push(anchorOf(buf, n, f, mask, p, transfer));
      }
    });
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new EngineError('DECODE_FAILED', `인물 마스크 기준 프레임을 읽지 못했습니다: ${err.slice(-200)}`, 5))));
  });
  return { step, list: anchors };
}
// 프레임 n의 앞뒤 기준과 가중치. 모델이 없는 기준은 건너뛴다
function anchorAt(anchors, n, thumb = null) {
  const L = anchors.list;
  if (!L.length) return null;
  const i = Math.min(L.length - 1, Math.max(0, Math.floor(n / anchors.step)));
  const a = L[i], b = L[Math.min(L.length - 1, i + 1)] || a;
  if (!a) return null;
  let t = b.n > a.n ? Math.max(0, Math.min(1, (n - a.n) / (b.n - a.n))) : 0;
  if (thumb && a.thumb && b.thumb && a !== b && thumbDist(a.thumb, b.thumb) > 0.08) t = thumbDist(thumb, b.thumb) < thumbDist(thumb, a.thumb) ? 1 : 0; // 장면 전환: 섞지 않음
  const parts = [[a, 1 - t], [b, t]].filter(([x, w]) => w > 0 && x.models).map(([x, w]) => ({ w, models: x.models }));
  const br = [[a, 1 - t], [b, t]].filter(([x, w]) => w > 0 && x.bref != null);
  const bw = br.reduce((s, [, w]) => s + w, 0);
  const bref = bw > 0 ? Math.exp(br.reduce((s, [x, w]) => s + w * Math.log(x.bref), 0) / bw) : null; // 밝기 비율로(로그) 보간
  return { parts, bref };
}

// 마스크 래스터 캐시: 키프레임 1개이거나 구간이 정지해 모양이 같으면 다시 계산하지 않는다(프레임당 수십 ms 절약)
function cachedMask(chain, mask, n, feather, expand) {
  const shape = maskShapeAt(mask, n);
  const key = JSON.stringify([mask.type, mask.type === 'ellipse' ? [shape.cx, shape.cy, shape.rx, shape.ry, shape.angle] : shape.points, feather, expand]);
  chain.maskCache ??= new Map();
  const hit = chain.maskCache.get(mask.id);
  if (hit?.key === key) return hit.m;
  const m = rasterizeMask(mask.type, shape, chain.f.width, chain.f.height, { feather, expand });
  chain.maskCache.set(mask.id, { key, m });
  return m;
}

function cachedCore(chain, mask, n) {
  const shape = maskShapeAt(mask, n);
  const key = JSON.stringify([mask.type, mask.type === 'ellipse' ? [shape.cx, shape.cy, shape.rx, shape.ry, shape.angle] : shape.points]);
  chain.coreCache ??= new Map();
  const hit = chain.coreCache.get(mask.id);
  if (hit?.key === key) return hit.m;
  const m = faceCore(mask.type, shape, chain.f.width, chain.f.height);
  chain.coreCache.set(mask.id, { key, m });
  return m;
}

// frames: 이웃 포함 원본 프레임들, center: 처리할 프레임 위치, n: 원본 프레임 번호
export function processChainFrame(chain, frames, center, n, stats) {
  const { f, steps } = chain;
  let buf = frames[center];
  if (steps.denoise) buf = denoiseFrame(frames, center, f, steps.denoise.params, { interlaced: chain.il.interlaced }, stats.denoise);
  if (steps.wb) {
    steps.wb.items.forEach((s, i) => {
      if (s.kind === 'v3') {
        // 한 번에: 전역 + 영역·인물 잔여, 키·인물 판정은 원본 프레임에서
        const out = Buffer.from(buf);
        applyWbV3(planesOf(buf, f), planesOf(out, f), f, steps.wb.color, { global: s.plan.global, parts: wbV3Parts(s.plan.person && !s.masks.face1 ? { ...s.plan, person: null } : s.plan, { orig: frames[center], f, n, masks: s.masks }) }, stats.wb[i]);
        buf = out;
        return;
      }
      // 색상 범위 키는 이 단계의 입력 프레임에서 잡는다(기하 마스크 × 키)
      const m = s.kind === 'region' ? applyKey(cachedMask(chain, s.mask, n, s.feather, s.expand), buf, f, s.key) : null;
      const out = Buffer.from(buf);
      applyWbStep(planesOf(buf, f), planesOf(out, f), f, steps.wb.color, s, m, stats.wb[i]);
      buf = out;
    });
  }
  // v3: 얼굴 추적 유실 구간은 노출을 서서히 끈다(lostFade)
  const fade = steps.exposure && isV3(steps.exposure.params) ? lostFade(steps.exposure.mask, n) : 1;
  if (steps.exposure && fade < 1 && stats.exposure) stats.exposure.lost_frames = (stats.exposure.lost_frames || 0) + 1;
  if (steps.exposure && fade > 0) {
    const p = fade < 1 ? { ...steps.exposure.params, mix: (steps.exposure.params.mix ?? 100) * fade } : steps.exposure.params, mk = steps.exposure.mask;
    const an = steps.exposure.anchors ? anchorAt(steps.exposure.anchors, n, isV3(steps.exposure.params) ? frameThumb(frames[center], f) : null) : null;
    // v3(D-076): 마스크 선택·밑밝기는 원본 프레임(노이즈·WB 앞)에서 — 기준 프레임 학습과 같은 기준. 노출은 처리된 buf에. v2는 예전대로 buf에서
    const look = isV3(p) ? frames[center] : buf;
    const core = isV3(p) ? cachedCore(chain, mk, n) : null;
    const m = refineSkinMask(applyKey(cachedMask(chain, mk, n, p.feather || 0, p.expand || 0), look, f, p.key), look, f, p.skin_mask || 0, an?.parts?.length ? an.parts : null, { core });
    buf = processFrame(buf, f, m, p, stats.exposure, { transfer: steps.exposure.transfer.transfer, colorSpace: steps.exposure.colorSpace, bref: an?.bref ?? undefined, analysis: look });
  }
  if (steps.stabilize) buf = warpFrame(buf, f, steps.stabilize.plan, n, { interlaced: chain.il.interlaced, tff: chain.il.top_field_first });
  return buf;
}

export function chainWarnings(chain, stats) {
  const w = [];
  if (stats.wb) chain.steps.wb.items.forEach((s, i) => w.push(...wbWarnings(stats.wb[i], s.kind === 'v3' ? '화이트밸런스' : s.kind === 'global' ? '전역 화이트밸런스' : `화이트밸런스 영역 ${s.mask_id}`)));
  if (stats.exposure) w.push(...exposureWarnings(stats.exposure));
  if (stats.denoise?.neighbors_cut) w.push({ code: 'DENOISE_SCENE_CUT', message: `장면 전환으로 판단한 이웃 프레임 ${stats.denoise.neighbors_cut}건은 섞지 않았습니다.` });
  return w;
}

export function chainPipeline(chain) {
  const s = chain.steps, out = [];
  if (s.denoise) {
    const p = s.denoise.params;
    out.push(`${DENOISE_ALGORITHM} luma=${p.strength} chroma=${p.chroma} spatial=${p.spatial || 0} temporal_radius=${p.temporal_radius} mix=${p.mix ?? 100}%${chain.il.interlaced ? ' (필드 단위 공간 이웃)' : ''}`);
  }
  if (s.wb) for (const it of s.wb.items) if (it.kind === 'v3') { const P = it.plan, f1 = (t) => `t=${Math.round(t.temperature * 10) / 10} m=${Math.round(t.tint * 10) / 10}`; out.push(`${s.wb.color.algorithm} global(${f1(P.global)})${P.regions.map((r) => ` region=${r.mask_id}(total ${f1(r.total)} mix=${r.mix}%)`).join('')}${P.person ? ` person(total ${f1(P.person.total)} mix=${P.person.mix}%)` : ''} matrix=${s.wb.color.matrix}${s.wb.color.assumed ? '(사용자 지정)' : ''} transfer=${s.wb.color.curve}`); } else out.push(`${s.wb.color.algorithm} ${it.kind === 'global' ? 'global' : `region=${it.mask_id}(${it.mask.type}, 키프레임 ${it.mask.keyframes.length}) feather=${it.feather}px expand=${it.expand}px mix=${it.mix}%`} temperature=${it.temperature} tint=${it.tint} matrix=${s.wb.color.matrix}${s.wb.color.assumed ? '(사용자 지정)' : ''}${s.wb.color.curve ? ` transfer=${s.wb.color.curve}` : ''}`);
  if (s.exposure) {
    const p = s.exposure.params, m = s.exposure.mask, t = s.exposure.transfer;
    out.push(`${isV3(p) ? p.algorithm : EXPOSURE_ALGORITHM} ev=${p.ev} shadows=${p.shadows} midtones=${p.midtones} contrast=${p.contrast} saturation=${p.saturation} feather=${p.feather}px expand=${p.expand || 0}px${p.relight ? ` relight=${p.relight}%` : ''}${p.skin_mask ? ` skin_mask=${p.skin_mask}%` : ''}${isV3(p) ? ` shading=${p.shading || 0}% highlight=${p.highlight || 0}%` : ''} mix=${p.mix ?? 100}% mask=${m.id}(${m.type}, 키프레임 ${m.keyframes.length}${m.lost_ranges?.length ? `, 추적 유실 ${m.lost_ranges.length}구간` : ''}) transfer=${t.transfer}${t.assumed ? '(사용자 지정)' : ''}`);
  }
  if (s.stabilize) { const pl = s.stabilize.plan, hr = pl.headroom, x = pl.excluded; out.push(`${s.stabilize.params.algorithm} mode=${s.stabilize.params.mode} smoothing=${s.stabilize.params.smoothing}s${s.stabilize.params.vertical ? ` vertical=${s.stabilize.params.vertical}` : ''} crop=${pl.crop_pct}% units=${pl.units}${x ? ` excluded(manual ${x.manual.length}·auto ${x.auto.length}·fail ${x.long_fail.length})` : ''}${hr ? ` headroom=${hr.protect ? `on(auto ${hr.auto}·manual ${hr.manual}·unknown ${hr.unknown}·limited ${hr.limited})` : 'off'}` : ''}`); }
  return out;
}

// 미리보기: 프레임 1장의 원본/처리 PNG + 히스토그램 + 경고. 처리할 수 없는 단계는 건너뛰고 이유를 경고로 돌려준다.
// matte: 'face1' | 'wb1' | 'wb2' — 그 마스크의 최종 선택 영역(기하 마스크 × 색상 키)을 흑백으로 보여 준다(원본 프레임 기준)
// 표시용 그림 크기: 폭이 maxWidth보다 크면 비율대로 줄인다(짝수, 원본보다 크게 하지 않음). maxWidth가 없으면 원본 크기
export function displaySize(width, height, maxWidth) {
  const mw = Math.floor(Number(maxWidth));
  if (!Number.isFinite(mw) || mw <= 0 || mw >= width) return { width, height, scaled: false };
  const w = Math.max(2, mw - (mw % 2));
  const h = Math.max(2, Math.round((height * w) / width / 2) * 2);
  return { width: w, height: h, scaled: true };
}

// maxWidth(D-056): 원본·처리 그림 PNG를 이 폭으로 줄여 만든다(화면 크기). 처리·스코프·히스토그램·통계는 원본 해상도 그대로
export async function previewVideoFrame(project, n, { outDir, info, signal, matte = null, maxWidth = null }) {
  const clip = project.clips[0];
  const src = project.sources.find((s) => s.id === clip.source_id);
  const total = clip.out_frame_exclusive ?? 0;
  if (!Number.isInteger(n) || n < 0 || (total && n >= total)) throw new EngineError('BAD_PARAM', `프레임 번호는 0~${total - 1} 사이여야 합니다.`, 2);
  const timings = {};
  let lap = performance.now();
  const mark = (name) => { const now = performance.now(); timings[name] = Math.round(now - lap); lap = now; };
  const chain = await videoChainSetup(project, clip, info, { strict: false });
  const ep = chain.steps.exposure?.params;
  if (ep && isV3(ep) && ((ep.skin_mask || 0) > 0 || ((ep.relight || 0) > 0 && ep.ev > 0)))
    chain.steps.exposure.anchors = await anchorsAround(src.path, chain.v, chain.f, chain.steps.exposure.mask, ep, total, chain.steps.exposure.transfer.transfer, n, { signal });
  mark('setup');
  const { f, v } = chain;
  const r = chain.radius;
  const start = Math.max(0, n - r);
  const { frames } = await decodeFrames(src.path, v, start, n - start + r + 1, { signal });
  mark('decode');
  const center = n - start;
  if (!frames[center]) throw new EngineError('DECODE_FAILED', `프레임 ${n}을 읽지 못했습니다.`, 5);
  const stats = newChainStats(chain);
  const active = !!(chain.steps.denoise || chain.steps.wb || chain.steps.exposure || chain.steps.stabilize);
  const orig = frames[center];
  const out = active ? processChainFrame(chain, frames, center, n, stats) : orig;
  const warnings = [...chain.warnings, ...(active ? chainWarnings(chain, stats) : [])];
  mark('process');
  fs.mkdirSync(outDir, { recursive: true });
  const files = { orig: path.join(outDir, 'orig.png'), processed: path.join(outDir, 'processed.png') };
  const disp = displaySize(f.width, f.height, maxWidth);
  // 그림 만들기(ffmpeg, 다른 프로세스)는 기다리지 않고 시작해 두고 그동안 스코프·히스토그램을 계산한다
  const pngs = Promise.all([rawToPng(orig, f, v, files.orig, disp), active && rawToPng(out, f, v, files.processed, disp)]);
  pngs.catch(() => {});
  // Lumetri 스코프(원본·처리, 원본 Y'CbCr에서 직접)
  const scopes = {};
  let origScopes = null;
  for (const [k, b] of [['orig', orig], ['processed', out]]) {
    // 효과가 없으면 처리 = 원본이므로 한 번만 계산(4K에서 메인 스레드 약 0.1초)
    const sc = k === 'processed' && !active ? origScopes : computeScopes(b, f);
    origScopes ??= sc;
    scopes[k] = sc.summary;
    for (const kind of ['waveform', 'parade', 'vectorscope', 'histogram']) {
      files[`${k}_${kind}`] = path.join(outDir, `${k}_${kind}.png`);
      fs.writeFileSync(files[`${k}_${kind}`], sc[kind]);
    }
  }
  mark('scopes');
  await pngs;
  if (!active) fs.copyFileSync(files.orig, files.processed);
  mark('png_wait');
  if (matte) {
    files.matte = path.join(outDir, 'matte.png');
    fs.writeFileSync(files.matte, matteImage(project, clip, n, f, orig, matte));
  }
  // 히스토그램: 인물 노출 마스크가 있으면 그 안, 없으면 화면 전체
  const ex = clip.filters.find((x) => x.id === 'masked_exposure');
  const em = project.masks.find((x) => x.id === ex.mask_id);
  const hm = em ? rasterizeMask(em.type, maskShapeAt(em, n), f.width, f.height, { feather: ex.params.feather || 0, expand: ex.params.expand || 0 }) : null;
  const histogram = { orig: lumaHistogram(orig, f, hm), processed: lumaHistogram(out, f, hm), scope: hm ? 'mask' : 'frame' };
  mark('histogram');
  return {
    frame: n,
    total_frames: total,
    width: f.width,
    height: f.height,
    display: { width: disp.width, height: disp.height, scaled: disp.scaled },
    sample_aspect_ratio: v.sample_aspect_ratio,
    interlaced: chain.il.interlaced,
    applied: active,
    steps: chainPipeline(chain),
    mask_bbox: hm && { x: hm.x0, y: hm.y0, w: hm.w, h: hm.h },
    histogram,
    stats: active ? stats : null,
    // 이전 화면 호환: 인물 노출 통계
    exposure_stats: stats.exposure,
    scopes,
    matte,
    warnings,
    files,
    timings_ms: timings,
  };
}

// 마스크 하나의 최종 선택 영역(alpha)을 흑백 PNG로 (최대 폭 960)
function matteImage(project, clip, n, f, buf, id) {
  const mask = project.masks.find((m) => m.id === id);
  if (!mask) throw new EngineError('BAD_MASK', `마스크 ${id}가 없습니다.`, 2);
  let opt, key, skin = 0;
  if (id === 'face1') {
    const p = clip.filters.find((x) => x.id === 'masked_exposure').params;
    opt = { feather: p.feather || 0, expand: p.expand || 0 };
    key = p.key;
    skin = p.skin_mask || 0; // 인물 모양 마스크(D-063)도 그대로 보인다
  } else {
    const r = (clip.filters.find((x) => x.id === 'white_balance').params.regions || []).find((x) => x.mask_id === id) || {};
    opt = { feather: r.feather || 0, expand: r.expand || 0 };
    key = r.key;
  }
  const ep = id === 'face1' ? clip.filters.find((x) => x.id === 'masked_exposure').params : null;
  const core = ep && isV3(ep) ? faceCore(mask.type, maskShapeAt(mask, n), f.width, f.height) : null;
  const m = refineSkinMask(applyKey(rasterizeMask(mask.type, maskShapeAt(mask, n), f.width, f.height, opt), buf, f, key), buf, f, skin, null, { core });
  const s = Math.max(1, Math.ceil(f.width / 960));
  const w = Math.ceil(f.width / s), h = Math.ceil(f.height / s);
  const img = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const X = x * s - m.x0, Y = y * s - m.y0;
    const a = X >= 0 && Y >= 0 && X < m.w && Y < m.h ? m.a[Y * m.w + X] : 0;
    const o = (y * w + x) * 4;
    img[o] = img[o + 1] = img[o + 2] = Math.round(a * 255);
    img[o + 3] = 255;
  }
  return encodePng(w, h, img);
}

// 색상 범위 키 제안: 원본 프레임에서 고른 지점(x,y 0~1)의 색으로 키 값을 만든다(적용은 화면에서)
export async function suggestColorKey(project, n, x, y, { info, signal }) {
  const clip = project.clips[0];
  const src = project.sources.find((s) => s.id === clip.source_id);
  const v = info.video[0];
  if (!v) throw new EngineError('NO_VIDEO', '원본에 영상 스트림이 없습니다.', 3);
  const { buf, f } = await decodeFrame(src.path, v, n, { signal });
  const px = Math.round(Math.min(1, Math.max(0, x)) * (f.width - 1)), py = Math.round(Math.min(1, Math.max(0, y)) * (f.height - 1));
  return { ...suggestKey(buf, f, px, py), frame: n, x: px, y: py };
}

// 기준 영역 측정(D-078, 화이트밸런스 v3 '기준 카드'): 상자(box, 프레임 정규화) 아래 원본 프레임 픽셀만 측정한다(화면의 카드 테두리·견본은 픽셀이 아님).
// 앞뒤 2프레임은 같은 장면으로 확인될 때만 더한다. 프로젝트 값은 바꾸지 않는다 — 제안(reference·look·strength)과 견본·신뢰도만 돌려준다.
// target: 'global' | 'wb1' | 'wb2' | 'person'. 영역·인물 값도 원본 대비 전체 보정이라 전역이 무엇이든 그대로 쓰면 된다(엔진이 잔여만 적용)
export async function measureWbReference(project, n, box, { info, signal, target = 'global' } = {}) {
  const clip = project.clips[0], src = project.sources.find((s) => s.id === clip.source_id), v = info.video[0];
  if (!v) throw new EngineError('NO_VIDEO', '원본에 영상이 없습니다.', 3);
  const wb = clip.filters.find((q) => q.id === 'white_balance');
  const color = resolveColor(v, { ...wb.params, algorithm: 'nrs-white-balance-3' });
  const start = Math.max(0, n - 2);
  const { frames, f } = await decodeFrames(src.path, v, start, n - start + 3, { signal });
  const center = n - start;
  if (!frames[center]) throw new EngineError('DECODE_FAILED', `프레임 ${n}을 읽지 못했습니다.`, 5);
  const m = measureReference(frames[center], f, color, box, { neighbors: frames.filter((_, i) => i !== center).map((buf) => ({ buf })) });
  const res = { ...m, frame: n, target, matrix: color.matrix, transfer: color.curve, assumed: color.assumed };
  if (!m.ok) return res;
  const look = defaultLook(m.needed);
  const proposal = { reference: { frame: n, box, needed: m.needed, confidence: m.confidence, n_valid: m.n_valid }, look, strength: 100 };
  const total = blockTotal(proposal);
  // 실제 출력 결과로 강도 제한: 이 프레임에서 새로 잘리는 채널이 0.5%를 넘지 않는 가장 큰 강도(100부터 10씩)
  const p = planesOf(frames[center], f), { kr, kb } = color, kg = 1 - kr - kb, curve = TRANSFER_CURVES[color.curve];
  const px = [];
  for (let y = 0; y < f.height; y += 4) for (let x = 0; x < f.width; x += 4) {
    const Y = (p.y[y * f.width + x] - f.yBlack) / f.yScale, ci = Math.floor(y / f.sy) * f.cw + Math.floor(x / f.sx);
    const cb = (p.u[ci] - f.cZero) / f.cScale, cr = (p.v[ci] - f.cZero) / f.cScale, Rp = Y + 2 * (1 - kr) * cr, Bp = Y + 2 * (1 - kb) * cb;
    px.push([Rp, (Y - kr * Rp - kb * Bp) / kg, Bp]);
  }
  const clipFrac = (s) => {
    const t = blockTotal({ ...proposal, strength: s }), g = wbGainsFor(t, color);
    let k = 0, nn = 0;
    for (const [R, G, B] of px) { if (R >= 0.995 || G >= 0.995 || B >= 0.995) continue; nn++; if ([R, G, B].some((V, i) => V > 0 && curve.oetf([g.r, g.g, g.b][i] * curve.inv(V)) >= 0.995)) k++; }
    return nn ? k / nn : 0;
  };
  let strength = 100;
  while (strength > 10 && clipFrac(strength) > 0.005) strength -= 10;
  const warnings = [...m.warnings];
  if (strength < 100) warnings.push({ code: 'WB_STRENGTH_LIMITED', message: `100%로 맞추면 이 프레임에서 색 채널이 0.5% 넘게 잘려 강도를 ${strength}%로 제안합니다.` });
  proposal.strength = strength;
  const applied = blockTotal(proposal);
  return { ...res, proposal, applied, swatch: { measured: swatch(m.linear, 0, 0, color), neutral: swatch(m.linear, m.needed.temperature, m.needed.tint, color), proposed: swatch(m.linear, applied.temperature, applied.tint, color) }, predicted_clip_pct: Math.round(clipFrac(strength) * 1000) / 10, warnings, total_full: total };
}
const wbGainsFor = (t, color) => wbGains(t.temperature, t.tint, color).linear;

// 회색(중립) 지점 → 화이트밸런스 값 제안. 원본 프레임(처리 전)에서 (x,y) 주변 7×7 평균. x, y는 0~1 정규화.
export async function suggestNeutral(project, n, x, y, { info, signal }) {
  const clip = project.clips[0];
  const src = project.sources.find((s) => s.id === clip.source_id);
  const v = info.video[0];
  if (!v) throw new EngineError('NO_VIDEO', '원본에 영상 스트림이 없습니다.', 3);
  const wb = clip.filters.find((q) => q.id === 'white_balance');
  const color = resolveColor(v, wb.params);
  const { buf, f } = await decodeFrame(src.path, v, n, { signal });
  const px = Math.round(Math.min(1, Math.max(0, x)) * (f.width - 1)), py = Math.round(Math.min(1, Math.max(0, y)) * (f.height - 1));
  const lin = sampleLinearRgb(planesOf(buf, f), f, color, px, py, 3);
  const s = neutralFromRgb(lin);
  const warnings = [];
  if (lin.clipped) warnings.push({ code: 'NEUTRAL_CLIPPED', message: '고른 지점에 채널이 잘린 픽셀이 있어 정확하지 않을 수 있습니다. 밝지 않은 회색 지점을 고르세요.' });
  if (s.clamped) warnings.push({ code: 'NEUTRAL_OUT_OF_RANGE', message: '필요한 보정이 조절 범위(±100)를 넘어 최대값으로 제한했습니다.' });
  return { ...s, frame: n, x: px, y: py, linear_rgb: lin, warnings };
}

// ---------------------------------------------------------------- 작업자 스레드 풀
// NRS_THREADS로 지정 가능(1 = 스레드 없이 이 스레드에서 처리)
export function workerCount() {
  const env = Number(process.env.NRS_THREADS);
  if (env >= 1) return Math.min(16, Math.floor(env));
  return Math.max(1, Math.min(8, os.availableParallelism() - 2));
}
export function mergeChainStats(into, s) {
  if (!s) return;
  for (const k of ['denoise', 'exposure']) if (into[k] && s[k]) for (const [kk, vv] of Object.entries(s[k])) into[k][kk] += vv;
  if (into.wb && s.wb) into.wb.forEach((w, i) => { for (const [kk, vv] of Object.entries(s.wb[i])) w[kk] += vv; });
}
function createPool(chain, size) {
  const spec = { f: chain.f, steps: chain.steps, il: chain.il };
  // 시험 전용 고장 주입(NRS_TEST_FAULT): 작업자 실패 뒤 정리 경로를 확인한다. 평소에는 비어 있어 아무 일도 하지 않는다.
  const fault = process.env.NRS_TEST_FAULT;
  if (fault === 'worker-clone') spec.fault = () => {}; // 복제할 수 없는 값 → new Worker가 DataCloneError
  if (fault === 'worker-crash') spec.fault = 'crash'; // 작업자 스레드가 첫 프레임에서 잡히지 않는 예외로 죽는다
  if (size <= 1) {
    // 스레드 없이 처리(결과 형식은 같게)
    const local = { ...spec };
    return {
      size: 1,
      run: async (n, frames, center) => {
        const st = newChainStats(local);
        const out = processChainFrame(local, frames.map((sab) => Buffer.from(sab)), center, n, st);
        return { out: Buffer.from(out), stats: st };
      },
      close: async () => {},
    };
  }
  // 중간에 만들기가 실패하면(예: workerData 복제 불가) 이미 만든 작업자를 끝내고 오류를 넘긴다
  const workers = [];
  try {
    for (let i = 0; i < size; i++) workers.push(new Worker(new URL('./video_worker.mjs', import.meta.url), { workerData: { chain: spec }, execArgv: [] }));
  } catch (e) {
    workers.forEach((w) => w.terminate());
    throw e;
  }
  const waiting = new Map();
  let seq = 0, rr = 0, dead = null, closing = false;
  const fail = (e) => {
    dead ??= e;
    for (const p of waiting.values()) p.reject(e);
    waiting.clear();
  };
  for (const w of workers) {
    w.on('message', (m) => {
      const p = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.ok) p.resolve({ out: Buffer.from(m.out), stats: m.stats });
      else p.reject(new EngineError(m.error.code || 'WORKER_FAILED', m.error.message, 5));
    });
    w.on('error', (e) => fail(new EngineError(e.code || 'WORKER_FAILED', `영상 처리 작업자 오류: ${e.message}`, 5)));
    // 오류 이벤트 없이 끝난 작업자도 기다리던 프레임을 실패로 끝낸다(영원히 기다리지 않게)
    w.on('exit', (code) => { if (!closing) fail(new EngineError('WORKER_FAILED', `영상 처리 작업자가 예기치 않게 끝났습니다(코드 ${code}).`, 5)); });
  }
  return {
    size,
    run: (n, frames, center) =>
      new Promise((resolve, reject) => {
        if (dead) return reject(dead);
        const id = seq++;
        waiting.set(id, { resolve, reject });
        try {
          workers[rr++ % size].postMessage({ id, n, center, frames });
        } catch (e) {
          waiting.delete(id);
          reject(e);
        }
      }),
    close: () => {
      closing = true;
      return Promise.all(workers.map((w) => w.terminate()));
    },
  };
}

// 전체 렌더. audio: { raw, sampleRate, channels } (처리된 음성) 또는 null(원본 음성 복사)
export async function renderVideoChain({ src, info, project, clip, tmp, audio, signal, onProgress }) {
  const chain = await videoChainSetup(project, clip, info, { strict: true });
  const { v, f, radius: R } = chain;
  const ffmpeg = requireTool('ffmpeg');
  const totalFrames = clip.out_frame_exclusive || v.nb_frames || 0;
  const sourcePts = await videoTimestamps(src.path, { signal });
  const irregular = v.vfr || sourcePts.some((p, i) => Math.abs(p - sourcePts[0] - i * v.fps_den / v.fps_num) > 0.0011);
  if (audio && (irregular || Math.abs(sourcePts[0]) > 0.0011)) throw new EngineError('TIMESTAMP_UNSUPPORTED', 'VFR 또는 시작 PTS가 0이 아닌 영상 보정은 현재 원본 음성 복사만 지원합니다. 음성 효과를 끄세요.', 3);
  // avg/r_frame_rate가 같아도 VFR일 수 있으므로 원본 음성 복사 경로는 항상 실제 PTS를 보존한다.
  const pts = audio ? null : sourcePts;
  if (pts && (clip.in_frame !== 0 || (v.nb_frames && clip.out_frame_exclusive !== pts.length)))
    throw new EngineError('TIMESTAMP_UNSUPPORTED', 'VFR 영상은 원본 전체 프레임 구간만 보정할 수 있습니다.', 3);
  if (pts && pts.some((p, i) => i && Math.round(p * 1000) <= Math.round(pts[i - 1] * 1000)))
    throw new EngineError('TIMESTAMP_UNSUPPORTED', '1ms 출력 시간축에서 구분할 수 없는 프레임 PTS는 지원하지 않습니다.', 3);
  // 균형 트리는 긴 클립에서도 식 깊이 O(log N). 파일로 전달하여 Windows 명령 길이 제한을 피한다.
  const timestampExpr = (lo, hi) => {
    if (hi - lo === 1) return String(Math.round(pts[lo] * 1e6));
    const mid = Math.floor((lo + hi) / 2);
    return `if(lt(N,${mid}),${timestampExpr(lo, mid)},${timestampExpr(mid, hi)})`;
  };
  const filterFile = `${tmp}.pts.filter`;

  const encArgs = ['-v', 'error', '-nostdin', '-y', ...(pts ? ['-copyts'] : []), '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${f.width}x${f.height}`, '-framerate', `${v.fps_num}/${v.fps_den}`, ...colorArgs(v), '-i', 'pipe:0'];
  let next = 1;
  let audioMap;
  if (audio) {
    encArgs.push('-f', 'f32le', '-ar', String(audio.sampleRate), '-ac', String(audio.channels), '-i', audio.raw);
    audioMap = ['-map', `${next++}:a`, '-c:a', 'pcm_s24le'];
  }
  encArgs.push('-i', src.path);
  const srcIdx = next;
  // 음성이 다른 파일인 원본(P2)은 그 파일의 음성을 복사한다
  if (!audio && src.audio) { encArgs.push('-i', src.audio.path); audioMap = ['-map', `${srcIdx + 1}:a?`, '-c:a', 'copy']; }
  else if (!audio) audioMap = ['-map', `${srcIdx}:a?`, '-c:a', 'copy'];
  const field = chain.il.interlaced ? (chain.il.top_field_first ? 'tff' : 'bff') : 'prog';
  let filters = setparamsFilter(v, field);
  if (pts) {
    fs.writeFileSync(filterFile, `${filters[1]},settb=1/1000000,setpts='${timestampExpr(0, pts.length)}'`);
    filters = ['-/filter:v', filterFile, '-enc_time_base', '1:1000000', '-avoid_negative_ts', 'disabled'];
  }
  encArgs.push('-map', '0:v', ...audioMap, '-map_metadata', String(srcIdx), ...filters, '-c:v', 'ffv1', '-level', '3', '-g', '1', '-slicecrc', '1', '-fps_mode', 'passthrough');
  if (info.timecode) encArgs.push('-timecode', info.timecode);
  encArgs.push(tmp);
  // 프레임 단위 병렬 처리: 작업자 스레드 여러 개가 서로 다른 프레임을 처리하고, 결과는 프레임 순서대로 인코더에 쓴다.
  // 원본 프레임은 SharedArrayBuffer에 두어 시간축 이웃으로 여러 작업에 넘겨도 복사하지 않는다.
  // 작업자 풀은 ffmpeg를 띄우기 전에 만든다 — 풀 만들기가 실패해도(D-051) 디코더·인코더가 파이프에 묶인 채 남지 않게.
  let pool;
  try {
    pool = createPool(chain, workerCount());
  } catch (e) {
    fs.rmSync(filterFile, { force: true });
    throw e;
  }
  let dec, enc;
  try {
    dec = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', src.path, '-map', `0:${v.index}`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    enc = spawn(ffmpeg, encArgs, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (e) {
    dec?.kill();
    await pool.close();
    fs.rmSync(filterFile, { force: true });
    throw e;
  }
  let decErr = '', encErr = '';
  dec.stderr.on('data', (d) => (decErr = (decErr + d).slice(-8000)));
  enc.stderr.on('data', (d) => (encErr = (encErr + d).slice(-8000)));
  const encClosed = new Promise((r) => enc.on('close', (code) => r(code)));
  const decClosed = new Promise((r) => dec.on('close', (code) => r(code)));
  const kill = () => {
    dec.kill();
    enc.kill();
  };
  signal?.addEventListener('abort', kill, { once: true });
  enc.stdin.on('error', () => {}); // 인코더가 먼저 끝나면(오류) 아래에서 코드로 보고

  const stats = newChainStats(chain);
  const win = new Map(); // 프레임 번호 → 원본(공유 메모리), 시간축 이웃 반경 R만큼만 유지
  const results = new Map(); // 프레임 번호 → 처리 결과 Promise
  let decoded = 0, dispatched = 0, written = 0, eof = false;
  const maxInflight = Math.max(2, pool.size * 2);
  const dispatch = (t) => {
    const last = eof ? decoded - 1 : Infinity;
    const lo = Math.max(0, t - R), hi = Math.min(last, t + R);
    const frames = [];
    for (let k = lo; k <= hi; k++) frames.push(win.get(k));
    const r = pool.run(t, frames, t - lo);
    // 작업자가 죽으면 기다리던 프레임이 한꺼번에 실패한다 — 첫 실패만 writeNext가 받아 보고하고, 나머지는 처리되지 않은 거부로 남기지 않는다
    r.catch(() => {});
    results.set(t, r);
    // t+1 이후 작업은 t−R 프레임을 쓰지 않는다
    win.delete(t - R);
  };
  const writeNext = async () => {
    const r = await results.get(written);
    results.delete(written);
    mergeChainStats(stats, r.stats);
    if (!enc.stdin.write(r.out)) await new Promise((res) => enc.stdin.once('drain', res));
    written++;
    if (totalFrames) onProgress?.(Math.min(0.99, written / totalFrames));
  };
  const pump = async () => {
    // 프레임 t를 처리하려면 t+R까지 디코드되어 있어야 한다(끝에서는 있는 만큼)
    while (dispatched < decoded && (eof || dispatched + R < decoded)) {
      while (dispatched - written >= maxInflight) await writeNext();
      dispatch(dispatched++);
    }
  };
  let pending = Buffer.alloc(0);
  try {
    for await (const chunk of dec.stdout) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= f.frameSize) {
        const sab = new SharedArrayBuffer(f.frameSize);
        new Uint8Array(sab).set(pending.subarray(0, f.frameSize));
        win.set(decoded++, sab);
        pending = pending.subarray(f.frameSize);
        await pump();
      }
    }
    eof = true;
    if (!signal?.aborted) {
      await pump();
      while (written < dispatched) await writeNext();
    }
  } catch (e) {
    kill();
    if (!signal?.aborted) {
      // ffmpeg가 실제로 끝날 때까지 기다린다 — 그래야 호출자가 임시 파일을 지울 수 있고(Windows 파일 잠금) 자식 프로세스가 남지 않는다
      await Promise.all([pool.close(), decClosed, encClosed]);
      signal?.removeEventListener('abort', kill);
      fs.rmSync(filterFile, { force: true });
      throw e;
    }
  }
  await pool.close();
  const emitted = written;
  enc.stdin.end();
  const [dc, ec] = await Promise.all([decClosed, encClosed]);
  fs.rmSync(filterFile, { force: true });
  signal?.removeEventListener('abort', kill);
  const aborted = !!signal?.aborted;
  const warnings = [...chain.warnings, ...chainWarnings(chain, stats)];
  if (pending.length) warnings.push({ code: 'PARTIAL_FRAME', message: '디코더 출력 끝에 불완전한 프레임 데이터가 있어 버렸습니다.' });
  const pipeline = [`decode:${v.codec}→rawvideo ${f.pixFmt} (원본 형식 유지)`, ...chainPipeline(chain), `encode:ffv1 lossless ${f.pixFmt} field_mode=${field}`, audio ? 'audio:processed' : 'audio:stream-copy'];
  const code = dc === 0 && ec === 0 ? 0 : 1;
  if (pts) pipeline.push('timestamps:source-frame-PTS → MKV 1ms (검증 허용오차 0.501ms), audio:original-PTS');
  return { code, aborted, stderr: `${decErr}\n${encErr}`, frames: emitted, stats, warnings, pipeline, threads: pool.size, sourcePts: pts };
}
