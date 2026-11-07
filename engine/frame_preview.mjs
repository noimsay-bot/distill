// 지속 정지 프레임 미리보기 서비스(D-085) — 작업자 스레드 하나 안에서 산다(frame_worker.mjs).
// previewVideoFrame과 같은 체인 계산(previewSetup → processChainFrame)을 쓰고, 반복되는 부분만 재사용한다:
//  - 원본 디코드 프레임(+이웃·앞쪽 몇 장): 원본 식별(경로·크기·수정 시각·열 때 key/SHA-256) · 스트림 · 프레임 번호 · 픽셀 형식 · 해상도 · 색/필드 정보 · 캐시 버전
//  - 디코더 세션: 앞으로 조금 이동하면 같은 ffmpeg에서 이어 읽는다(CFR만)
//  - 원본 PNG(표시 크기별) · 원본 스코프 · 마스크 래스터/원본 마스크 히스토그램 · 인물 기준(기준 프레임 · 그 프레임의 마스크 모양 · 선택 값별)
//  - 보정 결과: 위 프레임 키 + 효과·마스크 전체(JSON 해시) + 원본 SHA-256 + 표시 크기 + 매트 — 하나라도 바뀌면 새로 계산
// 렌더(최종 출력)는 이 캐시를 쓰지 않는다. 스코프는 화면이 요청할 때만 계산한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { denoiseMotionNeighbors, isDenoiseV2 } from './denoise.mjs';
import { lumaHistogram, maskShapeAt, pixelFormat, planesOf, rasterizeMask } from './exposure.mjs';
import { createMotionPool } from './motion_pool.mjs';
import { ByteLru, DecoderSession, PngPipe, rawToPngBuffer } from './preview_cache.mjs';
import { computeScopes } from './scopes.mjs';
import { warpFrame } from './stabilize.mjs';
import { EngineError } from './tools.mjs';
import { chainPipeline, chainWarnings, comboSummary, decodeFrames, displaySize, matteImage, previewSetup, processChainFrame } from './video_render.mjs';

export const PREVIEW_CACHE_VERSION = 2;
const LOOKAHEAD = 2; // 새로 디코드할 때 앞쪽으로 더 읽어 두는 프레임 수(다음 프레임·노이즈 이웃)
const MAX_SKIP = 48; // 세션의 다음 위치보다 이만큼 안쪽 앞이면 이어 읽는다(넘으면 새로 찾기)
const SESSION_IDLE_MS = 15000;
const ANCHOR_BYTES = 32 * 1024; // 기준 하나의 대략 크기(색 모델·8×8 요약)

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 20);
const cancelled = () => new EngineError('CANCELLED', '미리보기를 취소했습니다.', 130);

// reuse=false(계측 전용, NRS_PREVIEW_REUSE=0): 캐시·디코더 이어 읽기·지속 PNG 변환을 모두 끈다 — 작업자로 옮긴 효과(응답성)와 재사용 효과(계산량)를 따로 재려고
// motionWorkers: 노이즈 v2 이웃 정합을 나눠 계산할 작업자 수(0 = 이 스레드에서 차례로, 예전과 같음)
export function createFramePreview({ budgetBytes = 512 * 1048576, reuse = true, motionWorkers = undefined } = {}) {
  const cache = new ByteLru(reuse ? budgetBytes : 0);
  const motionPool = motionWorkers === 0 ? null : createMotionPool(motionWorkers ? { size: motionWorkers } : {});
  const counters = { requests: 0, result_hits: 0, decode_spawns: 0, session_reuse: 0, frames_decoded: 0, frames_from_cache: 0, png_encodes: 0, png_spawns: 0, png_fallbacks: 0, bytes_copied: 0, scope_computes: 0, cancelled: 0, motion_computes: 0, motion_hits: 0, motion_parallel: 0 };
  let session = null, idleTimer = null, last = null;
  const pngPipes = new Map(); // 형식·크기·색 표기 → PngPipe(최대 4개)

  const closePipes = () => { for (const pp of pngPipes.values()) pp.close(); pngPipes.clear(); };
  const closeSession = () => { session?.close(); session = null; clearTimeout(idleTimer); };
  // 표시용 PNG 한 장: 지속 변환기에 넣는다(실패하면 한 번 쓰는 ffmpeg로 — 같은 인수·같은 바이트)
  function pngOf(buf, f, v, disp, signal) {
    if (!reuse) { counters.png_encodes++; counters.png_spawns++; return rawToPngBuffer(buf, f, v, disp, { signal }); }
    const key = `${f.pixFmt}|${f.width}x${f.height}|${v.color_primaries}|${v.color_transfer}|${v.color_space}|${v.color_range}|${disp.width}x${disp.height}`;
    let pp = pngPipes.get(key);
    if (!pp || pp.dead) {
      if (pngPipes.size >= 4) { const [k0, p0] = pngPipes.entries().next().value; p0.close(); pngPipes.delete(k0); }
      pp = new PngPipe(f, v, disp);
      pngPipes.set(key, pp);
      counters.png_spawns++;
    }
    counters.png_encodes++;
    return pp.encode(buf).catch((e) => { if (signal?.aborted) throw cancelled(); counters.png_fallbacks++; counters.png_spawns++; void e; return rawToPngBuffer(buf, f, v, disp, { signal }); });
  }
  // 원본 식별: 경로만으로 정하지 않는다 — 크기·수정 시각이 바뀌면 다른 원본(디코드·분석 캐시 무효)
  function identity(src) {
    const st = fs.statSync(src.path);
    return `${path.resolve(src.path)}|${st.size}|${Math.round(st.mtimeMs)}|${src.key || src.sha256 || ''}`;
  }
  const frameKeyOf = (ident, v) => (m) => `${ident}|s${v.index}|${v.pix_fmt}|${v.width}x${v.height}|${v.color_range}|${v.color_space}|${v.color_primaries}|${v.color_transfer}|${v.field_order}|${v.vfr ? 'vfr' : 'cfr'}|n${m}|pc${PREVIEW_CACHE_VERSION}`;

  // 원본 프레임 start..start+count−1 (끝을 넘으면 있는 만큼). 캐시에 없는 구간만 디코드한다
  async function getFrames({ src, v, f, ident, fk, total, signal }, start, count) {
    const out = new Array(count);
    let lo = -1, hi = -1;
    for (let i = 0; i < count; i++) {
      const b = cache.get(fk(start + i), 'frame');
      if (b) { out[i] = b; counters.frames_from_cache++; } else { if (lo < 0) lo = i; hi = i; }
    }
    if (lo >= 0) {
      const a = start + lo, b = start + hi;
      if (signal?.aborted) throw cancelled();
      if (v.vfr) {
        // VFR: 프레임 번호와 PTS 순서를 맞추는 기존 디코드(decodeFramesVfrSeek 포함) 그대로
        const { frames } = await decodeFrames(src.path, v, a, b - a + 1, { signal });
        counters.decode_spawns++;
        frames.forEach((buf, k) => { counters.frames_decoded++; cache.set(fk(a + k), buf, buf.length, 'frame'); if (a + k - start < count) out[a + k - start] = buf; });
      } else {
        const cont = reuse && session && !session.dead && session.ident === ident && session.next <= a && a - session.next <= MAX_SKIP;
        if (!cont) { closeSession(); session = new DecoderSession(src.path, v, f, a, { onSpawn: () => counters.decode_spawns++ }); session.ident = ident; } else counters.session_reuse++;
        const end = Math.min(total ? total - 1 : Infinity, b + (reuse ? LOOKAHEAD : 0));
        const onAbort = () => closeSession();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          while (session && session.next <= end) {
            const idx = session.next;
            const buf = await session.read();
            if (signal?.aborted) throw cancelled();
            if (!buf) break; // 영상 끝
            counters.frames_decoded++;
            counters.bytes_copied += buf.length;
            if (idx >= a) cache.set(fk(idx), buf, buf.length, 'frame'); // 건너뛴 앞 프레임은 넣지 않는다
            if (idx >= start && idx < start + count) out[idx - start] = buf;
          }
        } finally { signal?.removeEventListener('abort', onAbort); }
        if (session?.dead && session.reader.ended && !out[hi]) { const err = session.err; closeSession(); if (!out[lo]) throw new EngineError('DECODE_FAILED', `프레임 ${a}부터 읽지 못했습니다. ${err.slice(-200)}`, 5); }
      }
    }
    // 끝을 넘은 뒤쪽은 비운다(decodeFrames와 같게 있는 만큼만). 가운데가 비면 실패
    let n = count;
    while (n > 0 && !out[n - 1]) n--;
    for (let i = 0; i < n; i++) if (!out[i]) throw new EngineError('DECODE_FAILED', `프레임 ${start + i}을 읽지 못했습니다.`, 5);
    return out.slice(0, n);
  }

  function scheduleIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { closeSession(); closePipes(); }, SESSION_IDLE_MS);
    idleTimer.unref?.();
  }

  // 프레임 n 미리보기. 반환 images = PNG Buffer들(원본·처리·흔들림 비교용 원본·매트)
  async function render(project, n, { info, signal, matte = null, maxWidth = null } = {}) {
    counters.requests++;
    const before = { ...counters };
    const timings = {};
    let lap = performance.now();
    const mark = (name) => { const now = performance.now(); timings[name] = Math.round(now - lap); lap = now; };
    const clip = project.clips[0];
    const src = project.sources.find((s) => s.id === clip.source_id);
    const v = info.video[0];
    if (!v) throw new EngineError('NO_VIDEO', '원본에 영상 스트림이 없습니다.', 3);
    const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
    const ident = identity(src), fk = frameKeyOf(ident, v), total = clip.out_frame_exclusive ?? 0;
    const ctx = { src, v, f, ident, fk, total, signal };
    const disp = displaySize(f.width, f.height, maxWidth);
    // 보정 결과 키: 원본 프레임 + 효과·마스크 전체 + 원본 SHA-256(흔들림 분석 대조) + 표시 크기 + 매트
    const resKey = `${fk(n)}|res|${sha1(JSON.stringify([clip.filters, project.masks, clip.in_frame ?? null, total, src.sha256 || null]))}|${disp.width}x${disp.height}|${matte || ''}`;
    const hit = cache.get(resKey, 'result');
    if (hit) {
      counters.result_hits++;
      last = { resKey, fkn: fk(n), ctx, entry: hit, n };
      mark('result_cache');
      scheduleIdle();
      return { ...hit.meta, key: resKey, timings_ms: timings, cache: delta(before, true), images: hit.images };
    }
    const io = {
      frames: async (start, count) => ({ frames: await getFrames(ctx, start, count), f }),
      decode: async (m) => { const [buf] = await getFrames(ctx, m, 1); if (!buf) throw new EngineError('DECODE_FAILED', `프레임 ${m}을 읽지 못했습니다.`, 5); return { buf, f }; },
      memo: { key: fk, get: (k) => cache.get(k, 'anchor'), set: (k, a) => cache.set(k, a, a.fixedMask ? a.fixedMask.a.byteLength + a.base.B.byteLength + (a.times?.length || 0) * 8 + a.curve.length * 32 + 1024 : ANCHOR_BYTES, 'anchor') },
    };
    const { chain, frames, center, stats, active, orig } = await previewSetup(project, n, { info, signal, mark, io });
    // 노이즈 v2 블록 정합: 원본 프레임 두 장(현재·이웃)과 필드 처리로만 정해진다 — 슬라이더를 바꿔도 다시 찾지 않는다(D-111)
    const mkOf = (k) => `${fk(n)}|mv|${fk(n - center + k)}|${chain.il.interlaced ? 'i' : 'p'}`;
    const fresh = new Map(); // 이번 요청에서 작업자들이 미리 찾은 정합(새로 계산으로 센다 — 재사용이 아님)
    const motion = (k, find) => {
      const mk = mkOf(k);
      let m = fresh.get(mk);
      if (m) return m;
      m = cache.get(mk, 'motion');
      if (!m) { counters.motion_computes++; m = find(); cache.set(mk, m, m.mv.byteLength + m.sad.byteLength + 64, 'motion'); } else counters.motion_hits++;
      return m;
    };
    // 처음 보는 프레임: 이웃 정합(반경 2면 4개)을 작업자 여러 개로 동시에 찾는다(D-113 — 같은 함수·같은 입력이라 결과 같음)
    const dn = active && chain.steps.denoise;
    if (dn && motionPool && isDenoiseV2(dn.params)) {
      const ks = denoiseMotionNeighbors(frames, center, f, dn.params).filter((k) => !cache.get(mkOf(k), 'motion'));
      if (ks.length > 1) {
        const cy = planesOf(frames[center], f).y;
        const ms = await Promise.all(ks.map((k) => motionPool.run(cy, planesOf(frames[k], f).y, f.width, f.height, { evenY: chain.il.interlaced })));
        if (signal?.aborted) throw cancelled();
        ks.forEach((k, i) => { const m = ms[i], mk = mkOf(k); counters.motion_computes++; counters.motion_parallel++; fresh.set(mk, m); cache.set(mk, m, m.mv.byteLength + m.sad.byteLength + 64, 'motion'); });
        mark('motion');
      }
    }
    const out = active ? processChainFrame(chain, frames, center, n, stats, { motion }) : orig;
    const warnings = [...chain.warnings, ...(active ? chainWarnings(chain, stats) : [])];
    mark('process');
    if (signal?.aborted) throw cancelled();
    // 표시용 PNG: 원본 그림은 표시 크기별로 재사용, 처리 그림은 결과마다. 흔들림 보정이면 같은 기하 변환만 한 원본도(분할 비교, D-079)
    const origGeom = chain.steps.stabilize ? warpFrame(orig, f, chain.steps.stabilize.plan, n, { interlaced: chain.il.interlaced, tff: chain.il.top_field_first }) : null;
    const origPngKey = `${fk(n)}|png|${disp.width}x${disp.height}`;
    let origPng = cache.get(origPngKey, 'png');
    const png = (buf) => pngOf(buf, f, v, disp, signal);
    const [o, p, g] = await Promise.all([origPng ? null : png(orig), active ? png(out) : null, origGeom ? png(origGeom) : null]);
    if (o) { origPng = o; cache.set(origPngKey, o, o.length, 'png'); }
    mark('png');
    // 히스토그램(인물 노출 마스크 안, 없으면 화면 전체): 마스크 래스터와 원본 쪽은 재사용 — 마스크 모양·키프레임·feather/expand가 바뀌면 키가 바뀐다
    const ex = clip.filters.find((x) => x.id === 'masked_exposure');
    const em = project.masks.find((x) => x.id === ex.mask_id);
    let hm = null, hmKey = 'frame';
    if (em) {
      hmKey = sha1(JSON.stringify([em.type, maskShapeAt(em, n), ex.params.feather || 0, ex.params.expand || 0, f.width, f.height]));
      hm = cache.get(`raster|${hmKey}`, 'mask');
      if (!hm) { hm = rasterizeMask(em.type, maskShapeAt(em, n), f.width, f.height, { feather: ex.params.feather || 0, expand: ex.params.expand || 0 }); cache.set(`raster|${hmKey}`, hm, hm.a.byteLength + 64, 'mask'); }
    }
    if (chain.steps.exposure?.fixed) {
      hm = chain.steps.exposure.fixed.fixedMask;
      hmKey = sha1(JSON.stringify([em, ex.params, 'fixed']));
    }
    const ohKey = `${fk(n)}|hist|${hmKey}`;
    let oh = cache.get(ohKey, 'hist');
    if (!oh) { oh = lumaHistogram(orig, f, hm); cache.set(ohKey, oh, 1024, 'hist'); }
    const histogram = { orig: oh, processed: active ? lumaHistogram(out, f, hm) : oh, scope: hm ? 'mask' : 'frame' };
    const images = { orig: origPng, processed: active ? p : origPng };
    if (g) images.orig_geom = g;
    if (matte) images.matte = matteImage(project, clip, n, f, orig, matte, matte === 'face1' ? chain.steps.exposure?.fixed?.fixedMask : null);
    mark('histogram');
    const meta = {
      frame: n, total_frames: total, width: f.width, height: f.height,
      display: { width: disp.width, height: disp.height, scaled: disp.scaled },
      sample_aspect_ratio: v.sample_aspect_ratio, interlaced: chain.il.interlaced, applied: active,
      geometry: chain.steps.stabilize ? 'stabilized' : 'source',
      steps: chainPipeline(chain), skipped: chain.skipped,
      mask_bbox: hm && { x: hm.x0, y: hm.y0, w: hm.w, h: hm.h },
      histogram, stats: active ? stats : null, combo: active ? comboSummary(stats.combo) : null, exposure_stats: stats.exposure,
      matte, warnings,
    };
    // 처리 결과 원시 프레임은 스코프를 요청할 때 쓰려고 함께 보관(효과가 꺼져 있으면 원본 프레임 캐시를 쓴다)
    const entry = { meta, images, out: active ? out : null, scopes: null };
    const bytes = (active ? out.length : 0) + Object.values(images).reduce((s, b) => s + (b === origPng ? 0 : b.length), 0) + 4096;
    cache.set(resKey, entry, bytes, 'result');
    last = { resKey, fkn: fk(n), ctx, entry, n };
    scheduleIdle();
    return { ...meta, key: resKey, timings_ms: timings, cache: delta(before, false), images };
  }
  const delta = (b, resultHit) => ({ result_hit: resultHit, frames_decoded: counters.frames_decoded - b.frames_decoded, frames_from_cache: counters.frames_from_cache - b.frames_from_cache, decode_spawns: counters.decode_spawns - b.decode_spawns, session_reuse: counters.session_reuse - b.session_reuse, png_encodes: counters.png_encodes - b.png_encodes, png_spawns: counters.png_spawns - b.png_spawns, motion_computes: counters.motion_computes - b.motion_computes, motion_hits: counters.motion_hits - b.motion_hits, cache_mb: Math.round(cache.bytes / 104857.6) / 10 });

  // 마지막으로 만든 프레임의 스코프(원본 | 처리). 화면이 스코프 탭을 볼 때만 부른다. 원본 스코프는 효과와 무관하게 재사용
  // resultKey(render가 돌려준 결과 키 key): 그 사이 다른 프레임·파일을 만들었거나 초기화했으면 STALE — 다른 프레임의 스코프를 돌려주지 않는다
  async function scopes(which, { signal, resultKey = null } = {}) {
    if (resultKey != null && last?.resKey !== resultKey) throw new EngineError('STALE', '다른 프레임·파일로 바뀌어 이전 스코프 요청을 버렸습니다.', 2);
    if (!last) throw new EngineError('NO_FRAME', '프레임 미리보기를 먼저 만드세요.', 2);
    const { entry, ctx, fkn } = last;
    if (which === 'processed' && entry.out) {
      if (!entry.scopes) { counters.scope_computes++; entry.scopes = computeScopes(entry.out, ctx.f); }
      return entry.scopes;
    }
    const key = `${fkn}|scopes`;
    let sc = cache.get(key, 'scopes');
    if (!sc) {
      const [orig] = await getFrames({ ...ctx, signal }, last.n, 1);
      counters.scope_computes++;
      sc = computeScopes(orig, ctx.f);
      cache.set(key, sc, ['waveform', 'parade', 'vectorscope', 'histogram'].reduce((s, k) => s + sc[k].length, 0) + 1024, 'scopes');
    }
    return sc;
  }

  return {
    render, scopes,
    // 파일 전환·종료: 디코더(ffmpeg)를 닫는다. clearCache면 캐시도 비운다
    reset({ clearCache = false } = {}) { closeSession(); closePipes(); last = null; if (clearCache) cache.clear(); },
    close() { closeSession(); closePipes(); motionPool?.close(); },
    stats: () => ({ ...counters, cache: cache.stats(), session: session && !session.dead ? { next: session.next } : null }),
  };
}
