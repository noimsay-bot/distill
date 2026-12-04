// 영상 프레임 처리 렌더 (M2 인물 노출, M3 노이즈·화이트밸런스) — 원본 픽셀 형식 그대로 디코드 → 프레임별 처리 → FFV1 무손실 인코드
// 프레임은 디코더가 낸 순서·개수 그대로 내보낸다(fps_mode passthrough: 복제·삭제 없음, T-07).
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DENOISE_ALGORITHM, denoiseFrame, isDenoiseActive, isDenoiseV2, newDenoiseStats } from './denoise.mjs';
import { EXPOSURE_ALGORITHM, TRANSFER_CURVES, exposureWarnings, gamutMatrices, faceCore, fitPersonModels, isExposureActive, isV3, lostFade, lumaHistogram, maskShapeAt, newExposureStats, pixelFormat, planesOf, processFrame, rasterizeMask, refineSkinMask, relightBase, resolveTransfer } from './exposure.mjs';
import { applyKey, suggestKey } from './colorkey.mjs';
import { exposureCurve, exposureDelta, exposureLevel, fixedExposureReference, isFixedExposure } from './exposure_stability.mjs';
import { validateExposureParams } from './exposure.mjs';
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
export function setparamsFilter(v, fieldMode) {
  const p = [`field_mode=${fieldMode}`];
  if (v.color_primaries) p.push(`color_primaries=${v.color_primaries}`);
  if (v.color_transfer) p.push(`color_trc=${v.color_transfer}`);
  if (v.color_space) p.push(`colorspace=${v.color_space}`);
  if (v.color_range) p.push(`range=${v.color_range}`);
  const sar = /^(\d+):(\d+)$/.exec(v.sample_aspect_ratio || '');
  const aspect = sar && Number(sar[1]) > 0 && Number(sar[2]) > 0 ? `,setsar=${sar[1]}/${sar[2]}` : '';
  return p.length ? ['-vf', `setparams=${p.join(':')}${aspect}`] : [];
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

export function colorArgs(v) {
  const a = [];
  if (v.color_primaries) a.push('-color_primaries', v.color_primaries);
  if (v.color_transfer) a.push('-color_trc', v.color_transfer);
  if (v.color_space) a.push('-colorspace', v.color_space);
  if (v.color_range) a.push('-color_range', v.color_range);
  return a;
}

// 화면에 보일 PNG의 색 꼬리표(D-132). ffmpeg는 PNG에 cICP·gAMA를 적고, 크롬은 BT.709 곡선이라고 적힌 그림만 다시 변환해 어둡게 보인다(같은 값의 재생
// 영상은 변환하지 않는다) — 멈춘 화면이 재생 화면보다 평균 약 8/255 어두워 보정하지 않은 곳도 전후가 달라 보였다. SDR은 sRGB 곡선이라고 적어
// 화소 값 그대로 보이게 한다. 화소 값은 바뀌지 않는다. HDR(PQ·HLG)은 그대로 둔다
const SDR_TRC = new Set(['bt709', 'smpte170m', 'bt470m', 'bt470bg', 'smpte240m', 'bt2020-10', 'bt2020-12', 'bt2020_10', 'bt2020_12']);
export const pngColorArgs = (v) => colorArgs(SDR_TRC.has(v.color_transfer) ? { ...v, color_transfer: 'iec61966-2-1' } : v);

// MXF 편집 단위는 seek 시각을 가장 가까운 프레임으로 반올림한다. 반 프레임 경계는
// NTSC 소수점 오차로 앞 프레임을 고를 수 있어 1/4 프레임 앞을 쓴다.
export const cfrSeekArgs = (v, n) => n > 0 ? ['-ss', (((n - 0.25) * v.fps_den) / v.fps_num).toFixed(6)] : [];
// 프레임 n의 원본 픽셀(원래 형식) 1장.
export async function decodeFrame(file, v, n, { signal } = {}) {
  if (v.vfr) {
    const { frames, f } = await decodeFrames(file, v, n, 1, { signal });
    if (!frames[0]) throw new EngineError('DECODE_FAILED', `프레임 ${n}을 읽지 못했습니다.`, 5);
    return { buf: frames[0], f };
  }
  const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
  const seek = cfrSeekArgs(v, n);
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
    const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${f.width}x${f.height}`, ...pngColorArgs(v), '-i', raw, ...scale, '-frames:v', '1', '-compression_level', '1', out]); // PNG는 어느 압축 단계든 무손실 — 4K에서 기본값보다 약 4배 빠르다(같은 픽셀 확인)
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
  const seek = !v.vfr ? cfrSeekArgs(v, start) : [];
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

// 흔들림 경로 계획 재사용(D-131): 계획은 분석·설정·머리 보호 마스크로만 정해진다. 예전에는 정지 프레임 하나를 볼 때마다 클립 전체 계획을 다시 계산했다
// (3분 2.4초, 35분 77초). 같은 입력이면 같은 계획을 돌려준다 — 받은 쪽은 읽기만 한다
const planCache = new Map();
export function stabPlan(a, params, headMask, W, H) {
  const { analysis, ...p } = params, { motion, ...rest } = a;
  const flat = new Float64Array(motion.length * 5);
  for (let i = 0; i < motion.length; i++) { const m = motion[i]; for (let d = 0; d < 5; d++) flat[i * 5 + d] = m[d]; }
  const key = crypto.createHash('sha1').update(JSON.stringify([rest, p, headMask || null, W, H, motion.length])).update(new Uint8Array(flat.buffer)).digest('hex');
  let plan = planCache.get(key);
  if (!plan) plan = isStabV2(params) ? planStabilizationV2(a, params, { manualTop: maskTopFn(headMask, W, H) }) : planStabilization(a, params);
  planCache.delete(key); planCache.set(key, plan);
  if (planCache.size > 4) planCache.delete(planCache.keys().next().value);
  return plan;
}
// 재생하면서 화면이 바로 그릴 흔들림 보정 값(D-131): 프레임마다 [이동 x, 이동 y, 회전, 로그 크기](원본 px·라디안) — 렌더·정지 프레임과 같은 계획.
// 인터레이스는 화면에 보이는 필드(첫 번째로 기록된 필드)의 값만. 다른 영상 효과는 넣지 않는다
export async function stabLivePlan(project, info) {
  const clip = { ...project.clips[0], filters: project.clips[0].filters.filter((x) => x.id === 'stabilize') };
  const { steps, v } = await videoChainSetup(project, clip, info, { strict: true, anchors: false });
  if (!steps.stabilize) throw new EngineError('NO_STAB', '흔들림 보정이 꺼져 있습니다.', 2);
  const { plan } = steps.stabilize, step = plan.units === 'field' ? 2 : 1, n = Math.ceil(plan.corr.length / step);
  const corr = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) corr.set(plan.corr[i * step], i * 4);
  return { corr, frames: n, zoom: plan.zoom, width: v.width, height: v.height };
}

// strict: 렌더(문제가 있으면 실패) / 미리보기(문제가 있는 단계는 건너뛰고 경고)
// anchors=false: 확인만 할 때(렌더 앞 미리 검사) 인물 마스크 기준 프레임 디코드를 건너뛴다
export async function videoChainSetup(project, clip, info, { strict, anchors: wantAnchors = true, signal }) {
  const v = info.video[0];
  if (!v) throw new EngineError('NO_VIDEO', '원본에 영상 스트림이 없습니다.', 3);
  const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
  const src = project.sources.find((s) => s.id === clip.source_id);
  const fx = (id) => clip.filters.find((x) => x.id === id);
  const warnings = [], skipped = [];
  // 미리보기(strict = false)는 처리할 수 없는 단계를 건너뛰고 어떤 효과가 빠졌는지 따로 돌려준다(D-079) — 일부가 빠진 화면을 전체 적용으로 보이지 않게
  const fail = (e, effect) => {
    if (strict) throw e;
    warnings.push({ code: e.code, message: e.message });
    if (effect && !skipped.some((x) => x.effect === effect && x.code === e.code)) skipped.push({ effect, code: e.code, message: e.message });
  };
  const findMask = (id, what, effect) => {
    const m = project.masks.find((x) => x.id === id);
    if (!m) fail(new EngineError('BAD_MASK', `${what}에 연결된 마스크가 없습니다. 마스크를 그리고 키프레임을 추가하세요.`, 2), effect);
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
          for (const r of s.plan.regions) { const m = findMask(r.mask_id, `화이트밸런스 영역(${r.mask_id})`, 'white_balance'); if (m) masks[r.mask_id] = m; }
          if (s.plan.person) { const fm = project.masks.find((x) => x.id === 'face1'); if (fm) masks.face1 = fm; else fail(new EngineError('WB_PERSON_NO_MASK', '인물 우선 모드: 얼굴 마스크가 없습니다. 인물 노출 탭의 "얼굴 찾기" 또는 플레이어의 "인물" 마스크로 대상 인물을 지정하세요.', 2), 'white_balance.person'); }
          items.push({ ...s, masks });
        } else if (s.kind === 'global') items.push(s);
        else {
          const m = findMask(s.mask_id, `화이트밸런스 영역(${s.mask_id})`, 'white_balance');
          if (m) items.push({ ...s, mask: m });
        }
      }
      if (items.length) steps.wb = { color, items };
    } catch (e) {
      fail(e, 'white_balance');
    }
  }
  const ex = fx('masked_exposure');
  if (isExposureActive(ex)) {
    const m = findMask(ex.mask_id, '인물 노출', 'masked_exposure');
    if (m) {
      try {
        steps.exposure = { params: ex.params, mask: m, transfer: resolveTransfer(v, ex.params), colorSpace: v.color_space || null };
      } catch (e) {
        fail(e, 'masked_exposure');
      }
      // 렌더(D-069): 인물 모양 마스크·채움광 기준을 0.5초마다 미리 정해 두고 프레임마다 앞뒤 두 기준을 시간 보간 —
      // 프레임마다(작업자마다) 따로 정하면 이웃 프레임끼리 값이 달라 큰 화면에서 깜빡였다(실제 0153K1). 미리보기(한 프레임)는 그 프레임에서 정한다
      const ep = steps.exposure?.params;
      if (strict && wantAnchors && ep && isFixedExposure(ep)) {
        steps.exposure.fixed = await prepareFixedExposure(src.path, v, f, m, ep, clip.out_frame_exclusive ?? 0, steps.exposure.transfer.transfer, { signal });
      } else if (strict && wantAnchors && ep && ((ep.skin_mask || 0) > 0 || ((ep.relight || 0) > 0 && ep.ev > 0))) {
        steps.exposure.anchors = await personAnchors(src.path, v, f, m, ep, clip.out_frame_exclusive ?? 0, steps.exposure.transfer.transfer);
      }
    }
  }
  // 화이트밸런스 인물 우선(공유 기준, D-079): 인물 노출이 같은 얼굴 마스크로 기준을 만들었으면 그 기준을 그대로, 아니면 같은 방식으로 따로 만든다.
  // 대상 위치(마스크 키프레임)·유실 구간(lost_ranges)·사람/배경 색 모델이 두 효과에서 같아 밝기 경계와 색 경계가 따로 흔들리지 않는다. 범위(feather·expand)·강도는 각자
  const wbPerson = steps.wb?.items.find((s) => s.kind === 'v3' && s.plan.person?.shared && s.masks.face1);
  if (wbPerson && strict && wantAnchors) {
    if (steps.exposure?.anchors && steps.exposure.mask.id === 'face1') { wbPerson.personAnchors = steps.exposure.anchors; wbPerson.anchorSource = 'masked_exposure'; }
    else { wbPerson.personAnchors = await personAnchors(src.path, v, f, wbPerson.masks.face1, wbPersonModelParams(wbPerson.plan.person), clip.out_frame_exclusive ?? 0, null); wbPerson.anchorSource = 'white_balance'; }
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
      const plan = stabPlan(a, stab.params, project.masks.find((x) => x.id === 'head1'), v.width, v.height);
      if (plan.headroom?.violations) fail(new EngineError('STAB_HEADROOM', `헤드룸 조건을 지킬 수 없는 단위 ${plan.headroom.violations}개가 있습니다(최대 크롭을 낮추세요).`, 2));
      // v2 계획(예전 프로젝트 재현)은 높이 0.2%까지 헤드룸 손실을 허용했다(D-081) — 실제로 줄어든 단위가 있으면 알리고 v3 전환을 권한다
      if (plan.algorithm === 'nrs-stabilize-2' && plan.headroom?.lost_units) warnings.push({ code: 'STAB_HEADROOM_V2_LOSS', message: `예전 흔들림 보정 v2 계획이라 ${plan.headroom.lost_units}개 단위에서 머리 위 여유가 원본보다 최대 ${(-plan.headroom.worst_margin_px).toFixed(2)}px 줄었습니다(v2는 높이 0.2%까지 허용). 흔들림 탭의 경로 계획을 v3로 바꾸면 머리 위를 더 자르지 않습니다(원본 화면 밖이 보이거나 금지한 축을 되살리지는 않고 보정·크롭을 줄임).` });
      steps.stabilize = { plan, params: { algorithm: stab.params.algorithm || STAB_ALGORITHM, mode: stab.params.mode, smoothing: stab.params.smoothing, max_crop: stab.params.max_crop, vertical: stab.params.vertical || 0 } };
    } catch (e) { fail(e, 'stabilize'); }
  }
  // 노이즈 × 카메라 움직임(D-079): 노이즈 감소의 시간축은 움직임 정렬 없이 같은 위치의 이웃 프레임을 섞는다(차이가 잡음 범위보다 큰 곳은 섞지 않음).
  // 흔들림 분석이 이 원본과 맞으면 그 움직임으로 이웃과 1px 넘게 어긋나는 프레임 수를 알려 준다 — 낮은 대비 경계가 조금 번질 수 있는 곳. 처리는 바꾸지 않는다
  const sa = stab?.params?.analysis;
  if (steps.denoise?.radius > 0 && sa && sa.source_sha256 === src.sha256 && sa.width === v.width && sa.units === 'frame' && Array.isArray(sa.motion)) {
    const R = steps.denoise.radius, mv = sa.motion.map((m) => (m[4] ? Infinity : Math.hypot(m[0], m[1]) + (Math.abs(m[2]) + Math.abs(m[3])) * v.width / 2));
    let moving = 0;
    for (let n = 0; n < mv.length; n++) { let d = 0; for (let k = 1; k <= R && n + k < mv.length; k++) d = Math.max(d, mv.slice(n + 1, n + k + 1).reduce((t, x) => t + x, 0)); if (d > 1) moving++; }
    if (moving) warnings.push({ code: 'DENOISE_CAMERA_MOTION', message: `카메라가 움직여 앞뒤 프레임과 1px 넘게 어긋나는 프레임이 ${moving}개(${Math.round((100 * moving) / mv.length)}%)입니다. 노이즈 감소는 움직임 정렬 없이 같은 자리의 이웃 프레임만 섞습니다(차이가 잡음 범위보다 큰 곳은 섞지 않음) — 낮은 대비의 경계·질감이 조금 번질 수 있으니 확인하고, 필요하면 앞뒤 프레임 수를 줄이세요.` });
  }
  if ((steps.wb?.color.assumed || steps.exposure?.transfer.assumed)) warnings.push({ code: 'COLOR_ASSUMED', message: '색 정보가 기록되지 않아 사용자가 고른 BT.709 기준으로 계산합니다.' });
  if (f.rangeAssumed && (steps.wb || steps.exposure)) warnings.push({ code: 'RANGE_ASSUMED', message: '색 범위 정보가 없어 방송 범위(16~235)로 계산합니다.' });
  return { v, f, steps, warnings, skipped, il, radius: steps.denoise?.radius || 0 };
}

export const newChainStats = (chain) => ({
  denoise: chain.steps.denoise ? newDenoiseStats() : null,
  wb: chain.steps.wb ? chain.steps.wb.items.map(() => newWbStats()) : null,
  exposure: chain.steps.exposure ? newExposureStats() : null,
  combo: chain.steps.wb || chain.steps.exposure ? newComboStats() : null,
});

// ---------------------------------------------------------------- 효과 조합 검사(D-079): 단계마다 안전해도 합치면 잘릴 수 있다
// 색 단계(노이즈·WB·노출)를 모두 거친 뒤, 흔들림 변환 전(원본과 같은 좌표)에 표본(4×4마다 1픽셀)의 R′G′B′를 원본과 비교한다.
// 원본부터 잘린 채널(≥ 99.5%)과 보정으로 새로 잘린 채널을 나누고, 새로 잘린 것은 WB 단계에서 생겼는지 노출 단계에서 생겼는지 나눈다.
// 얼굴(인물 노출 마스크 alpha ≥ 0.5)과 화면 전체를 따로 센다. 얼굴은 색 기운(Cb·Cr 평균 방향, 채도 = 크로마/Y′)과 선형 밝기 배율도 잰다.
// 측정만 한다 — 값을 바꾸거나 채도를 낮추지 않는다(경고·조절안만)
const COMBO_KEYS = ['px', 'src_clip', 'new_wb', 'new_final', 'crush_new', 'face_px', 'face_src_clip', 'face_new_wb', 'face_new_final', 'face_y0', 'face_y1', 'face_cb0', 'face_cr0', 'face_cb1', 'face_cr1', 'face_c0', 'face_c1'];
export const newComboStats = () => ({ ...Object.fromEntries(COMBO_KEYS.map((k) => [k, 0])), frames: [] });
function comboAccumulate(st, orig, afterWb, fin, f, kr, kb, face, curve, n) {
  const kg = 1 - kr - kb, po = planesOf(orig, f), pw = afterWb ? planesOf(afterWb, f) : null, pf = planesOf(fin, f);
  const rgb = (p, X, Y) => {
    const ci = Math.floor(Y / f.sy) * f.cw + Math.floor(X / f.sx);
    const y = (p.y[Y * f.width + X] - f.yBlack) / f.yScale, cb = (p.u[ci] - f.cZero) / f.cScale, cr = (p.v[ci] - f.cZero) / f.cScale;
    const R = y + 2 * (1 - kr) * cr, B = y + 2 * (1 - kb) * cb;
    return [R, (y - kr * R - kb * B) / kg, B, y, cb, cr];
  };
  const hi = (c) => c[0] >= 0.995 || c[1] >= 0.995 || c[2] >= 0.995;
  // 새 잘림은 채널마다(D-080): 원본에서 안 잘린 채널이 새로 잘렸는지. 다른 채널이 원본부터 잘렸다고 그 픽셀 전체를 빼지 않는다
  const fresh = (o, c) => (o[0] < 0.995 && c[0] >= 0.995) || (o[1] < 0.995 && c[1] >= 0.995) || (o[2] < 0.995 && c[2] >= 0.995);
  let fpx = 0, fnew = 0, ffpx = 0, ffnew = 0;
  for (let Y = 2; Y < f.height; Y += 4) for (let X = 2; X < f.width; X += 4) {
    const a = rgb(po, X, Y), z = rgb(pf, X, Y), w = pw ? rgb(pw, X, Y) : null;
    let fa = 0;
    if (face) { const i = X - face.x0, j = Y - face.y0; fa = i >= 0 && j >= 0 && i < face.w && j < face.h ? face.a[j * face.w + i] : 0; }
    const inFace = fa >= 0.5;
    st.px++; fpx++;
    if (inFace) { st.face_px++; ffpx++; }
    if (hi(a)) { st.src_clip++; if (inFace) st.face_src_clip++; }
    const nw = w ? fresh(a, w) : false, nf = fresh(a, z);
    if (nw) { st.new_wb++; if (inFace) st.face_new_wb++; }
    if (nf) { st.new_final++; fnew++; if (inFace) { st.face_new_final++; ffnew++; } }
    if (a[3] > 0.02 && z[3] <= 0.002) st.crush_new++;
    if (inFace) {
      st.face_y0 += curve.inv(Math.max(0, Math.min(1.1, a[3]))); st.face_y1 += curve.inv(Math.max(0, Math.min(1.1, z[3])));
      st.face_cb0 += a[4]; st.face_cr0 += a[5]; st.face_cb1 += z[4]; st.face_cr1 += z[5];
      // 채도 = 크로마 ÷ 밝기(Y′) — 밝히면 크로마 코드값도 같이 커지므로 크기만 비교하면 채도가 오른 것처럼 보인다
      st.face_c0 += Math.hypot(a[4], a[5]) / Math.max(0.05, a[3]); st.face_c1 += Math.hypot(z[4], z[5]) / Math.max(0.05, z[3]);
    }
  }
  // 프레임별(D-080): 클립 평균에 묻히는 짧은 과노출을 찾으려고 프레임마다 새 잘림 비율을 남긴다 [프레임, 화면 %, 얼굴 %(얼굴 없으면 -1)]
  st.frames.push([n, Math.round((1e4 * fnew) / Math.max(1, fpx)) / 100, ffpx ? Math.round((1e4 * ffnew) / ffpx) / 100 : -1]);
}
// 합친 통계 → 보고서용 요약(%) 
export function comboSummary(st) {
  if (!st || !st.px) return null;
  const pct = (a, b) => (b ? Math.round((1e4 * a) / b) / 100 : 0);
  const face = st.face_px ? {
    px_sampled: st.face_px, src_clipped_pct: pct(st.face_src_clip, st.face_px), new_clipped_pct: pct(st.face_new_final, st.face_px), new_clipped_after_wb_pct: pct(st.face_new_wb, st.face_px),
    linear_gain: st.face_y0 > 0 ? Math.round((100 * st.face_y1) / st.face_y0) / 100 : null,
    chroma_ratio: st.face_c0 > 0 ? Math.round((100 * st.face_c1) / st.face_c0) / 100 : null,
    hue_shift_deg: Math.round(10 * hueDiff(Math.atan2(st.face_cr0, st.face_cb0), Math.atan2(st.face_cr1, st.face_cb1))) / 10,
  } : null;
  // 프레임별 최대·문제 구간(화면 새 잘림 > 1% 또는 얼굴 > 2%)
  const fr = [...(st.frames || [])].sort((p, q) => p[0] - q[0]);
  const worst = fr.reduce((m, x) => (x[1] > m[1] ? x : m), [null, 0, -1]), worstFace = fr.reduce((m, x) => (x[2] > m[2] ? x : m), [null, 0, -1]);
  const ranges = [];
  for (const [n, a, b] of fr) if (a > 1 || b > 2) { const l = ranges.at(-1); if (l && n - l[1] <= 1) l[1] = n; else ranges.push([n, n]); }
  const frames = fr.length ? { count: fr.length, worst_frame: worst[0], worst_new_clipped_pct: worst[1], worst_face_frame: worstFace[2] >= 0 ? worstFace[0] : null, worst_face_new_clipped_pct: worstFace[2] >= 0 ? worstFace[2] : null, problem_ranges: ranges.slice(0, 50) } : null;
  return { px_sampled: st.px, src_clipped_pct: pct(st.src_clip, st.px), new_clipped_pct: pct(st.new_final, st.px), new_clipped_after_wb_pct: pct(st.new_wb, st.px), new_crushed_pct: pct(st.crush_new, st.px), face, frames };
}
const hueDiff = (a, b) => { let d = ((b - a) * 180) / Math.PI; while (d > 180) d -= 360; while (d < -180) d += 360; return d; };
function comboWarnings(chain, st) {
  const s = comboSummary(st), w = [];
  if (!s) return w;
  const steps = chain.steps;
  const part = (all, wb) => (steps.wb && steps.exposure ? ` — WB 단계에서 ${wb}%, 노출 단계에서 ${Math.max(0, Math.round((all - wb) * 100) / 100)}%` : '');
  const newFrame = s.new_clipped_pct, newFace = s.face?.new_clipped_pct ?? 0;
  const fr = s.frames, peaks = fr?.problem_ranges?.length ? ` 프레임별로는 ${fr.problem_ranges.slice(0, 5).map(([a, b]) => (a === b ? `${a}` : `${a}~${b}`)).join(', ')}${fr.problem_ranges.length > 5 ? ' 등' : ''}에서 화면 1%·얼굴 2%를 넘습니다(최대 화면 ${fr.worst_new_clipped_pct}% @${fr.worst_frame}${fr.worst_face_frame != null ? `, 얼굴 ${fr.worst_face_new_clipped_pct}% @${fr.worst_face_frame}` : ''}).` : '';
  if (newFrame <= 0.5 && newFace <= 1 && peaks) w.push({ code: 'COMBINED_NEW_CLIP_FRAMES', message: `클립 평균으로는 새 잘림이 작지만 짧은 구간에 몰려 있습니다.${peaks} 그 구간을 확인하세요 — 노출(EV)·하이라이트 보호·WB 강도로 조절할 수 있습니다(자동으로 바꾸지 않음).` });
  if (newFrame > 0.5 || newFace > 1) {
    const tips = [steps.exposure && '얼굴 밝기(EV)를 낮추거나 하이라이트 보호를 올리기', steps.wb && 'WB 강도를 낮추거나 현장 색감을 더 남기기'].filter(Boolean).join(' · ');
    w.push({ code: 'COMBINED_NEW_CLIP', message: `효과를 합친 결과에서 새로 잘린 색 채널: 화면 ${newFrame}%${part(newFrame, s.new_clipped_after_wb_pct)}${s.face ? `, 얼굴 ${newFace}%${part(newFace, s.face.new_clipped_after_wb_pct)}` : ''}(원본부터 잘린 ${s.src_clipped_pct}%는 따로).${peaks} 잘린 곳은 되돌릴 수 없습니다. 조절안: ${tips}. 자동으로 바꾸지 않았습니다.` });
  }
  if (s.face && s.face.chroma_ratio != null && (s.face.chroma_ratio < 0.8 || s.face.chroma_ratio > 1.3 || Math.abs(s.face.hue_shift_deg) > 8))
    w.push({ code: 'FACE_COLOR_SHIFT', message: `얼굴 채도(밝기 대비)가 원본보다 ${s.face.chroma_ratio < 1 ? '옅어졌습니다(창백해 보일 수 있음)' : '진해졌습니다'}: 채도 비 ${s.face.chroma_ratio}, 색상 방향 ${s.face.hue_shift_deg}°. 노출 채도·WB 인물 값을 확인하세요(일괄 채도 조정은 하지 않음).` });
  if (s.face?.linear_gain >= 1.6) {
    const g = s.face.linear_gain;
    w.push({ code: 'NOISE_AMPLIFIED', message: steps.denoise
      ? `얼굴 밝기가 선형광 기준 약 ×${g}로 올라 노이즈 감소 뒤 남은 잡음도 함께 커집니다. 강도를 밝기만큼 올리기보다 얼굴·머리카락 질감을 보며 조절하세요.`
      : `얼굴 밝기가 선형광 기준 약 ×${g}로 올라 원본 잡음도 함께 커집니다. 노이즈 탭에서 확인하세요(노이즈 감소는 자동으로 켜지 않음).` });
  }
  return w;
}

// 화이트밸런스 인물 기준을 따로 만들 때의 선택 규칙(노출 v3 인물 모양 마스크 100%와 같게, 범위는 WB 인물 값)
export const wbPersonModelParams = (person) => ({ algorithm: 'nrs-masked-exposure-3', feather: person.feather, expand: person.expand, skin_mask: 100 });
// 기준 프레임(약 0.5초마다, 최대 400개)을 한 번 디코드하며 사람·배경 색 모델과 채움광 기준 밑밝기를 정한다(프레임 버퍼는 바로 버림).
// 기준은 원본 프레임에서 잰다(노이즈·화이트밸런스 앞) — 그 둘을 함께 켜면 색이 조금 달라질 수 있다(기록)
const anchorStep = (v, total) => Math.max(Math.round((v.fps_num && v.fps_den ? v.fps_num / v.fps_den : 29.97) * 0.5), Math.ceil((total || 1) / 400));

export async function prepareFixedExposure(file, v, f, mask, p, total, transfer, { signal, decode = (n) => decodeFrame(file, v, n, { signal }), memo = null } = {}) {
  if (signal?.aborted) throw new EngineError('CANCELLED', '노출 안정화 분석을 취소했습니다.', 130);
  validateExposureParams(p);
  const ref = p.reference_frame || 0;
  if (!Number.isInteger(total) || total < 1 || ref >= total || (p.region_frame ?? ref) >= total) throw new EngineError('BAD_PARAM', '고정 영역의 기준 프레임이 클립 범위를 벗어났습니다.', 2);
  const key = memo && `${memo.key(ref)}|fixed-exposure-1|${JSON.stringify([mask, p, total, transfer])}`;
  const hit = key && memo.get(key);
  if (hit) return hit;
  let buf;
  try { ({ buf } = await decode(ref)); }
  catch (e) { if (signal?.aborted) throw new EngineError('CANCELLED', '노출 안정화 분석을 취소했습니다.', 130); throw e; }
  const reference = fixedExposureReference(buf, f, mask, p, transfer);
  const step = anchorStep(v, total), end = total - 1, samples = [];
  let times = null;
  try { if (v.vfr) times = await videoTimestamps(file, { signal }); }
  catch (e) { if (signal?.aborted) throw new EngineError('CANCELLED', '노출 안정화 분석을 취소했습니다.', 130); throw e; }
  if (signal?.aborted) throw new EngineError('CANCELLED', '노출 안정화 분석을 취소했습니다.', 130);
  const timeAt = (n) => times ? times[n] - times[0] : n * v.fps_den / v.fps_num;
  const targets = Array.from({ length: Math.ceil(total / step) }, (_, i) => i * step);
  if (targets.at(-1) !== end) targets.push(end);
  const ff = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', file, '-map', `0:${v.index}`, '-vf', `select=not(mod(n\\,${step}))+eq(n\\,${end})`, '-frames:v', String(targets.length), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '', spawnError = null;
  ff.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  ff.on('error', (e) => { spawnError = e; });
  const closed = new Promise((r) => ff.once('close', r));
  const abort = () => ff.kill();
  signal?.addEventListener('abort', abort, { once: true });
  let raw = Buffer.allocUnsafe(f.frameSize), off = 0;
  try {
    if (signal?.aborted) abort();
    for await (const chunk of ff.stdout) for (let i = 0; i < chunk.length;) {
      const count = Math.min(chunk.length - i, raw.length - off);
      chunk.copy(raw, off, i, i + count); off += count; i += count;
      if (off === raw.length) {
        const n = targets[samples.length];
        samples.push({ n, t: timeAt(n), level: exposureLevel(raw, f, reference.fixedMask, transfer) });
        off = 0;
      }
    }
    const code = await closed;
    if (signal?.aborted) throw new EngineError('CANCELLED', '노출 안정화 분석을 취소했습니다.', 130);
    if (spawnError) throw spawnError;
    if (code !== 0 || samples.length !== targets.length || off) throw new EngineError('DECODE_FAILED', `고정 영역의 밝기 변화를 읽지 못했습니다. ${err.slice(-200)}`, 5);
  } catch (e) { abort(); await closed; throw e; }
  finally { signal?.removeEventListener('abort', abort); }
  const result = { ...reference, curve: exposureCurve(samples, reference.level, { ...p, reference_time: timeAt(ref) }), times };
  if (key) memo.set(key, result);
  return result;
}
// 기준 프레임 하나(원본)에서 사람·배경 모델과 채움광 기준 밑밝기. v3는 얼굴 중심 사전·명암 보존 반경을 렌더와 같게
// transfer = null이면 밑밝기(bref)는 재지 않는다(화이트밸런스 인물 기준 — 색 모델만)
function anchorOf(buf, n, f, mask, p, transfer) {
  const raster = applyKey(rasterizeMask(mask.type, maskShapeAt(mask, n), f.width, f.height, { feather: p.feather || 0, expand: p.expand || 0 }), buf, f, p.key);
  const models = (p.skin_mask || 0) > 0 ? fitPersonModels(raster, buf, f, { skinOnly: isV3(p) }) : null;
  const core = isV3(p) ? faceCore(mask.type, maskShapeAt(mask, n), f.width, f.height) : null;
  const refined = models ? refineSkinMask(raster, buf, f, p.skin_mask, [{ w: 1, models }], { core }) : raster;
  return { n, models, bref: transfer ? relightBase(buf, f, refined, transfer, isV3(p) ? p.shading || 0 : null).bref : null, ...(isV3(p) && { thumb: frameThumb(buf, f) }) };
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
// decode(m) = 원본 프레임 m(기본: 새 ffmpeg). memo = { key(m) → 원본 프레임 식별 문자열, get, set } — 같은 원본 프레임·같은 마스크 모양·같은 선택 값이면 기준을 다시 만들지 않는다(D-085 미리보기 캐시)
export async function anchorsAround(file, v, f, mask, p, total, transfer, n, { signal, decode = (m) => decodeFrame(file, v, m, { signal }), memo = null } = {}) {
  const step = anchorStep(v, total), i = Math.floor(n / step), list = [];
  for (const k of [i, i + 1]) {
    const m = k * step;
    if (k > i && total && m >= total) break;
    // 기준 하나가 기대는 값: 그 원본 프레임, 그 프레임의 마스크 모양, 선택 규칙(범위·키·피부·알고리즘·명암 보존), 밑밝기 곡선
    const mk = memo && `${memo.key(m)}|anchor|${JSON.stringify([mask.type, maskShapeAt(mask, m), p.feather || 0, p.expand || 0, p.key ?? null, p.skin_mask || 0, p.algorithm || null, p.shading || 0, transfer])}`;
    const hit = mk && memo.get(mk);
    if (hit) { list[k] = hit; continue; }
    let buf;
    try { ({ buf } = await decode(m)); } catch (e) { if (k > i) break; throw e; } // 다음 기준 프레임이 끝 너머면 앞 기준만

    list[k] = anchorOf(buf, m, f, mask, p, transfer);
    if (mk) memo.set(mk, list[k]);
  }
  return { step, list };
}
async function personAnchors(file, v, f, mask, p, total, transfer) {
  const step = anchorStep(v, total);
  const anchors = [];
  await new Promise((resolve, reject) => {
    const ff = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', file, '-map', `0:${v.index}`, '-vf', `select=not(mod(n\\,${step}))`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = null, off = 0, k = 0, err = '';
    ff.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    // 청크를 프레임 버퍼에 바로 한 번씩 복사(예전: 청크마다 Buffer.concat — 큰 프레임에서 복사량이 제곱으로 늘었다, D-088)
    ff.stdout.on('data', (d) => {
      for (let o = 0; o < d.length;) {
        buf ??= Buffer.allocUnsafe(f.frameSize);
        const n = Math.min(d.length - o, f.frameSize - off);
        d.copy(buf, off, o, o + n);
        off += n; o += n;
        if (off === f.frameSize) {
          anchors.push(anchorOf(buf, k++ * step, f, mask, p, transfer));
          buf = null; off = 0;
        }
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
// memo.motion: 노이즈 v2 블록 정합 재사용(미리보기만 — denoiseFrame 참고)
export function processChainFrame(chain, frames, center, n, stats, memo = null) {
  const { f, steps } = chain;
  let buf = frames[center], afterWb = null, faceMask = null, wbFace = null;
  if (steps.denoise) buf = denoiseFrame(frames, center, f, steps.denoise.params, { interlaced: chain.il.interlaced, motion: memo?.motion || null }, stats.denoise);
  if (steps.wb) {
    steps.wb.items.forEach((s, i) => {
      if (s.kind === 'v3') {
        // 한 번에: 전역 + 영역·인물 잔여, 키·인물 판정은 원본 프레임에서
        const out = Buffer.from(buf);
        const personParts = s.personAnchors ? anchorAt(s.personAnchors, n, frameThumb(frames[center], f))?.parts : null;
        const parts = wbV3Parts(s.plan.person && !s.masks.face1 ? { ...s.plan, person: null } : s.plan, { orig: frames[center], f, n, masks: s.masks, personParts });
        wbFace = parts.find((x) => x.kind === 'person')?.raster || null; // 인물 우선만 켜도 얼굴 통계(D-080)
        applyWbV3(planesOf(buf, f), planesOf(out, f), f, steps.wb.color, { global: s.plan.global, parts }, stats.wb[i]);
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
  if (steps.wb) afterWb = buf;
  // v3: 얼굴 추적 유실 구간은 노출을 서서히 끈다(lostFade)
  const fade = steps.exposure && !isFixedExposure(steps.exposure.params) && isV3(steps.exposure.params) ? lostFade(steps.exposure.mask, n) : 1;
  if (steps.exposure && fade < 1 && stats.exposure) stats.exposure.lost_frames = (stats.exposure.lost_frames || 0) + 1;
  if (steps.exposure && fade > 0) {
    let p = fade < 1 ? { ...steps.exposure.params, mix: (steps.exposure.params.mix ?? 100) * fade } : steps.exposure.params;
    const mk = steps.exposure.mask, fixed = steps.exposure.fixed;
    if (isFixedExposure(p) && !fixed) throw new EngineError('EXPOSURE_NOT_READY', '고정 노출 기준이 준비되지 않았습니다.', 5);
    if (fixed) p = { ...p, ev: (p.ev || 0) + exposureDelta(fixed.curve, n, fixed.times ? fixed.times[n] - fixed.times[0] : null) };
    const an = steps.exposure.anchors ? anchorAt(steps.exposure.anchors, n, isV3(steps.exposure.params) ? frameThumb(frames[center], f) : null) : null;
    // v3(D-076): 마스크 선택·밑밝기는 원본 프레임(노이즈·WB 앞)에서 — 기준 프레임 학습과 같은 기준. 노출은 처리된 buf에. v2는 예전대로 buf에서
    const look = isV3(p) ? frames[center] : buf;
    const core = !fixed && isV3(p) ? cachedCore(chain, mk, n) : null;
    const m = fixed ? fixed.fixedMask : refineSkinMask(applyKey(cachedMask(chain, mk, n, p.feather || 0, p.expand || 0), look, f, p.key), look, f, p.skin_mask || 0, an?.parts?.length ? an.parts : null, { core });
    faceMask = m;
    buf = processFrame(buf, f, m, p, stats.exposure, { transfer: steps.exposure.transfer.transfer, colorSpace: steps.exposure.colorSpace, bref: an?.bref ?? undefined, analysis: look, ...(fixed && { relightBase: fixed.base }) });
  }
  if (stats.combo) {
    const cs = steps.wb?.color, [kr, kb] = cs ? [cs.kr, cs.kb] : gamutMatrices(steps.exposure?.colorSpace)[0];
    comboAccumulate(stats.combo, frames[center], steps.exposure ? afterWb : null, buf, f, kr, kb, faceMask || wbFace, TRANSFER_CURVES[cs?.curve || steps.exposure?.transfer.transfer] || TRANSFER_CURVES.bt709, n);
  }
  if (steps.stabilize) buf = warpFrame(buf, f, steps.stabilize.plan, n, { interlaced: chain.il.interlaced, tff: chain.il.top_field_first });
  return buf;
}

export function chainWarnings(chain, stats) {
  const w = [];
  if (stats.wb) chain.steps.wb.items.forEach((s, i) => w.push(...wbWarnings(stats.wb[i], s.kind === 'v3' ? '화이트밸런스' : s.kind === 'global' ? '전역 화이트밸런스' : `화이트밸런스 영역 ${s.mask_id}`)));
  if (stats.exposure) w.push(...exposureWarnings(stats.exposure));
  w.push(...comboWarnings(chain, stats.combo));
  if (stats.denoise?.neighbors_cut) w.push({ code: 'DENOISE_SCENE_CUT', message: `장면 전환으로 판단한 이웃 프레임 ${stats.denoise.neighbors_cut}건은 섞지 않았습니다.` });
  return w;
}

export function chainPipeline(chain) {
  const s = chain.steps, out = [];
  if (s.denoise) {
    const p = s.denoise.params;
    out.push(`${isDenoiseV2(p) ? p.algorithm : DENOISE_ALGORITHM} luma=${p.strength} chroma=${p.chroma} spatial=${p.spatial || 0} temporal_radius=${p.temporal_radius} mix=${p.mix ?? 100}%${chain.il.interlaced ? ' (필드 단위 공간 이웃)' : ''}`);
  }
  if (s.wb) for (const it of s.wb.items) if (it.kind === 'v3') { const P = it.plan, f1 = (t) => `t=${Math.round(t.temperature * 10) / 10} m=${Math.round(t.tint * 10) / 10}`; out.push(`${s.wb.color.algorithm} global(${f1(P.global)})${P.regions.map((r) => ` region=${r.mask_id}(total ${f1(r.total)} mix=${r.mix}%)`).join('')}${P.person ? (it.masks.face1 ? ` person(total ${f1(P.person.total)} mix=${P.person.mix}%${P.person.shared ? ` tracking=shared:${it.anchorSource || 'frame'}` : ''})` : ' person(얼굴 마스크 없음 — 건너뜀)') : ''} matrix=${s.wb.color.matrix}${s.wb.color.assumed ? '(사용자 지정)' : ''} transfer=${s.wb.color.curve}`); } else out.push(`${s.wb.color.algorithm} ${it.kind === 'global' ? 'global' : `region=${it.mask_id}(${it.mask.type}, 키프레임 ${it.mask.keyframes.length}) feather=${it.feather}px expand=${it.expand}px mix=${it.mix}%`} temperature=${it.temperature} tint=${it.tint} matrix=${s.wb.color.matrix}${s.wb.color.assumed ? '(사용자 지정)' : ''}${s.wb.color.curve ? ` transfer=${s.wb.color.curve}` : ''}`);
  if (s.exposure) {
    if (s.exposure.fixed) out.push(`exposure-stability-1 region=fixed reference_frame=${s.exposure.params.reference_frame || 0} adaptation=${s.exposure.params.adaptation_sec ?? 1.5}s max_rate=0.5EV/s`);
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
// 미리보기 한 프레임의 처리(그림·스코프 없이): 렌더와 같은 체인 + 이 프레임 앞뒤 기준 프레임만. 시험에서 렌더 결과와 바이트 비교에 쓴다(D-079)
export async function previewChainFrame(project, n, { info, signal } = {}) {
  const r = await previewSetup(project, n, { info, signal });
  const out = r.active ? processChainFrame(r.chain, r.frames, r.center, n, r.stats) : r.orig;
  return { ...r, out };
}
// io(D-085, 선택): 원본 프레임을 캐시에서 받는 미리보기 서비스용 — { frames(start, count) → {frames}, decode(m) → {buf}, memo(기준 캐시) }.
// 없으면 예전처럼 매번 새 ffmpeg로 디코드한다. 체인·처리 계산은 어느 쪽이든 같다.
export async function previewSetup(project, n, { info, signal, mark = () => {}, io = null }) {
  const clip = project.clips[0];
  const src = project.sources.find((s) => s.id === clip.source_id);
  const total = clip.out_frame_exclusive ?? 0;
  if (!Number.isInteger(n) || n < 0 || (total && n >= total)) throw new EngineError('BAD_PARAM', `프레임 번호는 0~${total - 1} 사이여야 합니다.`, 2);
  const chain = await videoChainSetup(project, clip, info, { strict: false });
  const aOpt = io ? { signal, decode: io.decode, memo: io.memo } : { signal };
  const ep = chain.steps.exposure?.params;
  if (ep && isFixedExposure(ep)) chain.steps.exposure.fixed = await prepareFixedExposure(src.path, chain.v, chain.f, chain.steps.exposure.mask, ep, total, chain.steps.exposure.transfer.transfer, aOpt);
  else if (ep && isV3(ep) && ((ep.skin_mask || 0) > 0 || ((ep.relight || 0) > 0 && ep.ev > 0)))
    chain.steps.exposure.anchors = await anchorsAround(src.path, chain.v, chain.f, chain.steps.exposure.mask, ep, total, chain.steps.exposure.transfer.transfer, n, aOpt);
  const wbPerson = chain.steps.wb?.items.find((s) => s.kind === 'v3' && s.plan.person?.shared && s.masks.face1);
  if (wbPerson) {
    if (chain.steps.exposure?.anchors && chain.steps.exposure.mask.id === 'face1') { wbPerson.personAnchors = chain.steps.exposure.anchors; wbPerson.anchorSource = 'masked_exposure'; }
    else { wbPerson.personAnchors = await anchorsAround(src.path, chain.v, chain.f, wbPerson.masks.face1, wbPersonModelParams(wbPerson.plan.person), total, null, n, aOpt); wbPerson.anchorSource = 'white_balance'; }
  }
  mark('setup');
  const { f, v } = chain;
  const r = chain.radius;
  const start = Math.max(0, n - r);
  const { frames } = io ? await io.frames(start, n - start + r + 1) : await decodeFrames(src.path, v, start, n - start + r + 1, { signal });
  mark('decode');
  const center = n - start;
  if (!frames[center]) throw new EngineError('DECODE_FAILED', `프레임 ${n}을 읽지 못했습니다.`, 5);
  const stats = newChainStats(chain);
  const active = !!(chain.steps.denoise || chain.steps.wb || chain.steps.exposure || chain.steps.stabilize);
  return { chain, frames, center, stats, active, orig: frames[center], total };
}

export async function previewVideoFrame(project, n, { outDir, info, signal, matte = null, maxWidth = null }) {
  const clip = project.clips[0];
  const timings = {};
  let lap = performance.now();
  const mark = (name) => { const now = performance.now(); timings[name] = Math.round(now - lap); lap = now; };
  const { chain, frames, center, stats, active, orig, total } = await previewSetup(project, n, { info, signal, mark });
  const { f, v } = chain;
  const out = active ? processChainFrame(chain, frames, center, n, stats) : orig;
  const warnings = [...chain.warnings, ...(active ? chainWarnings(chain, stats) : [])];
  mark('process');
  fs.mkdirSync(outDir, { recursive: true });
  const files = { orig: path.join(outDir, 'orig.png'), processed: path.join(outDir, 'processed.png') };
  const disp = displaySize(f.width, f.height, maxWidth);
  // 그림 만들기(ffmpeg, 다른 프로세스)는 기다리지 않고 시작해 두고 그동안 스코프·히스토그램을 계산한다
  // 흔들림 보정이 켜져 있으면 분할 비교용으로 원본에 같은 기하 변환(크롭·확대·이동·회전)만 한 그림도 만든다(D-079) — 원본과 처리 화면의 위치가 달라 같은 자리를 비교할 수 없으므로
  const origGeom = chain.steps.stabilize ? warpFrame(orig, f, chain.steps.stabilize.plan, n, { interlaced: chain.il.interlaced, tff: chain.il.top_field_first }) : null;
  if (origGeom) files.orig_geom = path.join(outDir, 'orig_geom.png');
  const pngs = Promise.all([rawToPng(orig, f, v, files.orig, disp), active && rawToPng(out, f, v, files.processed, disp), origGeom && rawToPng(origGeom, f, v, files.orig_geom, disp)]);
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
    fs.writeFileSync(files.matte, matteImage(project, clip, n, f, orig, matte, matte === 'face1' ? chain.steps.exposure?.fixed?.fixedMask : null));
  }
  // 히스토그램: 인물 노출 마스크가 있으면 그 안, 없으면 화면 전체
  const ex = clip.filters.find((x) => x.id === 'masked_exposure');
  const em = project.masks.find((x) => x.id === ex.mask_id);
  const hm = chain.steps.exposure?.fixed?.fixedMask || (em ? rasterizeMask(em.type, maskShapeAt(em, n), f.width, f.height, { feather: ex.params.feather || 0, expand: ex.params.expand || 0 }) : null);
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
    geometry: chain.steps.stabilize ? 'stabilized' : 'source', // 처리 그림의 좌표: 'stabilized'면 원본과 다름(마스크·카드는 원본 좌표 — 소스 모니터에서)
    steps: chainPipeline(chain),
    skipped: chain.skipped,
    mask_bbox: hm && { x: hm.x0, y: hm.y0, w: hm.w, h: hm.h },
    histogram,
    stats: active ? stats : null,
    combo: active ? comboSummary(stats.combo) : null,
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
export function matteImage(project, clip, n, f, buf, id, fixedMask = null) {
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
  const m = fixedMask || refineSkinMask(applyKey(rasterizeMask(mask.type, maskShapeAt(mask, n), f.width, f.height, opt), buf, f, key), buf, f, skin, null, { core });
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
  for (const k of ['denoise', 'exposure', 'combo']) if (into[k] && s[k]) for (const [kk, vv] of Object.entries(s[k])) { if (Array.isArray(vv)) into[k][kk].push(...vv); else into[k][kk] += vv; }
  if (into.wb && s.wb) into.wb.forEach((w, i) => { for (const [kk, vv] of Object.entries(s.wb[i])) w[kk] += vv; });
}
export function createPool(chain, size) {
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

// 영상 효과 렌더의 시간축(D-079): 원본 프레임 PTS를 그대로 쓸지(VFR·시작 PTS ≠ 0·원본 음성 복사) 정하고, 지원하지 않는 입력은 여기서 거부한다.
// 렌더 앞(오래 걸리는 음성 처리 전)과 렌더 안에서 같은 함수를 쓴다. audio = 처리된 음성을 함께 넣는지
export async function videoTimeline(src, v, clip, { audio = false, audioStart = 0, signal } = {}) {
  const sourcePts = await videoTimestamps(src.path, { signal });
  const irregular = !!v.vfr || sourcePts.some((p, i) => Math.abs(p - sourcePts[0] - i * v.fps_den / v.fps_num) > 0.0011);
  // 처리된 음성은 원본 음성 첫 샘플 시각에 둔다 — 음성이 0이 아닌 시각에 시작해도 원래 시각 경로
  const offset = Math.abs(sourcePts[0]) > 0.0011 || (audio && Math.abs(audioStart) > 0.0011);
  // 원본 음성 복사 경로는 avg/r_frame_rate가 같아도 VFR일 수 있어 항상 실제 PTS를 보존한다. 처리된 음성은 CFR·0 시작이면 예전 경로(바이트 같음)
  // 부분 구간(D-107): 클립 in/out 프레임만 처리하고 출력은 0초에서 시작(고정 간격 시간축). 음성은 같은 구간을 표본 단위로 잘라 넣는다(render.mjs)
  const inF = clip.in_frame ?? 0, outF = clip.out_frame_exclusive ?? sourcePts.length;
  if (inF !== 0 || outF !== sourcePts.length) {
    if (!(Number.isInteger(inF) && Number.isInteger(outF) && inF >= 0 && outF > inF && outF <= sourcePts.length))
      throw new EngineError('BAD_RANGE', `클립 구간(${inF}~${outF})이 원본 프레임 범위(0~${sourcePts.length})를 벗어났습니다.`, 2);
    if (irregular || offset)
      throw new EngineError('TIMESTAMP_UNSUPPORTED', 'VFR 또는 시작 시각이 0이 아닌 영상은 원본 전체 프레임 구간만 보정할 수 있습니다(부분 구간은 고정 프레임 간격·0초 시작 원본만).', 3);
    return { pts: null, irregular, offset, first: sourcePts[0], partial: { in: inF, out: outF, sourcePts } };
  }
  const pts = !audio || irregular || offset ? sourcePts : null;
  if (pts && (clip.in_frame !== 0 || (v.nb_frames && clip.out_frame_exclusive !== pts.length)))
    throw new EngineError('TIMESTAMP_UNSUPPORTED', 'VFR 또는 시작 시각이 0이 아닌 영상은 원본 전체 프레임 구간만 보정할 수 있습니다.', 3);
  if (pts && pts.some((p, i) => i && Math.round(p * 1000) <= Math.round(pts[i - 1] * 1000)))
    throw new EngineError('TIMESTAMP_UNSUPPORTED', '1ms 출력 시간축에서 구분할 수 없는 프레임 PTS는 지원하지 않습니다.', 3);
  return { pts, irregular, offset, first: sourcePts[0] };
}

const PARTIAL_SEEK_LEAD_SEC = 3; // 부분 구간 디코드: 찾아갈 위치를 구간보다 이만큼 앞에(긴 GOP 키프레임 간격 여유)

// 렌더(전체 또는 클립 in/out 부분 구간, D-107). audio: { raw, sampleRate, channels, start, codec?, label? } (처리된 음성, start = 원본 음성 첫 샘플의 표시 시각 초) 또는 null(원본 음성 복사)
export async function renderVideoChain({ src, info, project, clip, tmp, audio, signal, onProgress }) {
  const chain = await videoChainSetup(project, clip, info, { strict: true, signal });
  const { v, f, radius: R } = chain;
  const ffmpeg = requireTool('ffmpeg');
  const { pts, partial } = await videoTimeline(src, v, clip, { audio: !!audio, audioStart: audio?.start || 0, signal });
  // 부분 구간(D-107): 원본 프레임 [lo, hi) = 구간 앞뒤로 노이즈 시간축 이웃 R개까지 디코드하고 [in, out)만 처리·출력한다 —
  // 각 프레임이 보는 이웃이 전체 렌더와 같아 같은 프레임은 전체 렌더와 같은 결과. 디코드 번호 d = 원본 프레임 lo + d
  const lo = partial ? Math.max(0, partial.in - R) : 0;
  const hi = partial ? Math.min(partial.sourcePts.length, partial.out + R) : Infinity;
  const first = partial ? partial.in - lo : 0, end = partial ? partial.out - lo : Infinity;
  const totalFrames = partial ? partial.out - partial.in : clip.out_frame_exclusive || v.nb_frames || 0;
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
    audioMap = ['-map', `${next++}:a`, '-c:a', audio.codec || 'pcm_s24le'];
    // 원래 시각 그대로 쓰는 경로(-copyts)에서는 처리된 음성을 원본 음성 첫 샘플 시각에 둔다(D-079). 샘플은 자르거나 늘이지 않고 시각만 옮긴다
    // (-copyts에서는 원시 입력의 -itsoffset이 반영되지 않아 실측 — asetpts로)
    if (pts) audioMap.push('-filter:a', `asetpts=PTS+${(audio.start || 0).toFixed(6)}/TB`);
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
  encArgs.push('-map', '0:v', ...audioMap, '-map_metadata', String(srcIdx), ...filters, '-c:v', 'ffv1', '-level', '3', '-g', '1', '-slicecrc', '1', ...colorArgs(v), '-fps_mode', 'passthrough');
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
    // 부분 구간: 앞 키프레임으로 빠르게 찾아가고(-noaccurate_seek) 원래 표시 시각으로 [lo, hi) 프레임만 고른다(프레임 반 개 여유)
    let decIn = ['-i', src.path, '-map', `0:${v.index}`];
    if (partial) {
      const sp = partial.sourcePts, half = (0.5 * v.fps_den) / v.fps_num, ss = Math.max(0, sp[lo] - PARTIAL_SEEK_LEAD_SEC);
      decIn = ['-copyts', '-noaccurate_seek', ...(ss > 0 ? ['-ss', ss.toFixed(6)] : []), ...decIn, '-vf', `select='between(t,${(sp[lo] - half).toFixed(6)},${(sp[hi - 1] + half).toFixed(6)})'`, '-frames:v', String(hi - lo)];
    }
    dec = spawn(ffmpeg, ['-v', 'error', '-nostdin', ...decIn, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
  let decoded = 0, dispatched = first, written = first, eof = false;
  const maxInflight = Math.max(2, pool.size * 2);
  const dispatch = (t) => {
    const last = eof ? decoded - 1 : Infinity;
    const a = Math.max(0, t - R), b = Math.min(last, t + R);
    const frames = [];
    for (let k = a; k <= b; k++) frames.push(win.get(k));
    const r = pool.run(lo + t, frames, t - a);
    // 작업자가 죽으면 기다리던 프레임이 한꺼번에 실패한다 — 첫 실패만 writeNext가 받아 보고하고, 나머지는 처리되지 않은 거부로 남기지 않는다
    r.catch(() => {});
    results.set(t, r);
    // t+1 이후 작업은 t−R 프레임을 쓰지 않는다
    win.delete(t - R);
  };
  // 단계별 대기 시간(D-088): 디코더 출력을 기다린 시간 · 처리 작업자를 기다린 시간 · 인코더(파이프 가득 참)를 기다린 시간 · 프레임 조립 복사량.
  // timings_ms.encode 하나에 섞여 있던 것을 나눠 어디가 막히는지 본다(값은 겹치지 않는 메인 스레드 대기 시간)
  const tm = { decode_wait_ms: 0, worker_wait_ms: 0, encoder_wait_ms: 0, assemble_ms: 0, assembled_bytes: 0 };
  const writeNext = async () => {
    let t = performance.now();
    const r = await results.get(written);
    tm.worker_wait_ms += performance.now() - t;
    results.delete(written);
    mergeChainStats(stats, r.stats);
    t = performance.now();
    if (!enc.stdin.write(r.out)) await new Promise((res) => enc.stdin.once('drain', res));
    tm.encoder_wait_ms += performance.now() - t;
    written++;
    if (totalFrames) onProgress?.(Math.min(0.99, (written - first) / totalFrames));
  };
  const pump = async () => {
    // 프레임 t를 처리하려면 t+R까지 디코드되어 있어야 한다(끝에서는 있는 만큼)
    while (dispatched < Math.min(decoded, end) && (eof || dispatched + R < decoded)) {
      while (dispatched - written >= maxInflight) await writeNext();
      dispatch(dispatched++);
    }
  };
  // 디코더 출력 청크(파이프 단위, 보통 64KB)를 지금 채우는 프레임의 공유 메모리에 바로 복사한다 — 바이트마다 한 번.
  // 예전에는 청크마다 Buffer.concat으로 모아 프레임 하나에 (프레임 크기 / 청크 크기)²에 비례하는 복사가 일었다(4K 10bit 4:2:2 33MB 프레임이면 수 GB)
  let cur = null, curView = null, curOff = 0;
  try {
    let t = performance.now();
    for await (const chunk of dec.stdout) {
      tm.decode_wait_ms += performance.now() - t;
      const t0 = performance.now();
      for (let o = 0; o < chunk.length;) {
        if (!cur) { cur = new SharedArrayBuffer(f.frameSize); curView = new Uint8Array(cur); curOff = 0; }
        const n = Math.min(chunk.length - o, f.frameSize - curOff);
        curView.set(chunk.subarray(o, o + n), curOff);
        curOff += n; o += n; tm.assembled_bytes += n;
        if (curOff === f.frameSize) {
          win.set(decoded++, cur);
          cur = null;
          tm.assemble_ms += performance.now() - t0;
          await pump();
        }
      }
      t = performance.now();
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
  const emitted = written - first;
  enc.stdin.end();
  const [dc, ec] = await Promise.all([decClosed, encClosed]);
  fs.rmSync(filterFile, { force: true });
  signal?.removeEventListener('abort', kill);
  const aborted = !!signal?.aborted;
  const warnings = [...chain.warnings, ...chainWarnings(chain, stats)];
  if (cur && curOff) warnings.push({ code: 'PARTIAL_FRAME', message: '디코더 출력 끝에 불완전한 프레임 데이터가 있어 버렸습니다.' });
  // 부분 구간: 앞뒤 이웃까지 정확히 디코드했어야 전체 렌더와 같은 결과 — 모자라면 실패
  const decodeShort = partial && !aborted && decoded !== hi - lo;
  if (decodeShort) decErr += `\n부분 구간 디코드 프레임 수(${decoded})가 기대값(${hi - lo})과 다릅니다.`;
  const pipeline = [`decode:${v.codec}→rawvideo ${f.pixFmt} (원본 형식 유지)`, ...(partial ? [`range:source frames ${partial.in}~${partial.out - 1} (디코드 ${lo}~${hi - 1}, 시간축 이웃 ${R}) → 출력 0초부터`] : []), ...chainPipeline(chain), `encode:ffv1 lossless ${f.pixFmt} field_mode=${field}`, audio ? audio.label || 'audio:processed' : 'audio:stream-copy'];
  const code = dc === 0 && ec === 0 && !decodeShort ? 0 : 1;
  if (pts) pipeline.push(`timestamps:source-frame-PTS → MKV 1ms (검증 허용오차 0.501ms), ${audio ? `audio:processed at source audio start ${(audio.start || 0).toFixed(6)}s` : 'audio:original-PTS'}`);
  return { code, aborted, stderr: `${decErr}\n${encErr}`, frames: emitted, stats, warnings, pipeline, threads: pool.size, sourcePts: pts, timings: { decode_wait_ms: Math.round(tm.decode_wait_ms), worker_wait_ms: Math.round(tm.worker_wait_ms), encoder_wait_ms: Math.round(tm.encoder_wait_ms), assemble_ms: Math.round(tm.assemble_ms), assembled_mb: Math.round(tm.assembled_bytes / 104857.6) / 10, frame_mb: Math.round(f.frameSize / 104857.6) / 10 } };
}
