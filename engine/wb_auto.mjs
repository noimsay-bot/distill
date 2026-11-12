// 화이트밸런스 자동 추정(2026-11-11 목표 4) — 심하게 노랗거나 파란 영상에서도 '중립까지 필요한 보정'을 잰다. 통계만 쓴다(생성 없음, 픽셀 처리는 v3 그대로).
//
// 예전 자동(D-078)은 "지금 화면에서 채도가 거의 없는 픽셀"만 무채색 후보로 봤다. 색이 심하게 치우친 영상에서는 흰 벽·회색 바닥도
// 채도가 높게 찍혀 후보가 0이 되고 '근거 없음'으로 끝났다 — 가장 복구가 필요한 영상에서 값이 나오지 않았다.
//
// 방법
//  A) 채도 낮은 후보(예전과 같은 조건)가 충분하면 그대로 쓴다 — 색 치우침이 작은 영상(신뢰도 높음).
//  B) 없으면: 대표 프레임 표본의 색 비 (log2 R/G, log2 B/G) 분포에서 봉우리(같은 색 기운을 가진 넓은 면)를 찾는다.
//     무채색 면(흰 벽·회색 바닥·셔츠)은 반사율이 달라도 조명 색 한 점에 모인다. 봉우리마다
//        점수 = 차지하는 비율 × 화면에 퍼진 정도 × 조명색 궤적(따뜻함 ↔ 차가움 축)에 가까운 정도
//     로 고른다. 진한 유색 면(노란 벽·초록 잔디)은 궤적에서 멀어 점수가 낮다.
//     인물 피부(얼굴 마스크가 있거나 얼굴을 찾았을 때)와 같은 색 기운의 봉우리는 무채색 후보에서 뺀다 — 얼굴을 회색으로 만들지 않게.
//  검증: 밝은 픽셀의 색 기운(상위 10%)과 맞는지, 보정 뒤 피부가 붉은 쪽(R > G > B)으로 남는지 → 신뢰도.
//  한계: 화면 전체가 한 가지 유색 물체뿐이면(무채색 면이 없음) 그 색을 조명으로 볼 수 있다 — 신뢰도 '낮음'으로 약하게 적용하고 알린다.
import { planesOf } from './exposure.mjs';
import { neutralFromRgb, toLinear } from './whitebalance.mjs';

const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;
const median = (a) => { const s = Float64Array.from(a).sort(); return s.length ? s[s.length >> 1] : 0; };
// 조명색 궤적(상대 로그 이득): 따뜻한 조명은 R↑B↓, 차가운 조명은 반대. 기울기는 흑체 2800~9000K를 BT.709 RGB로 본 근사(log2 B/G ≈ −1.4 × log2 R/G)
const LOCUS_SLOPE = -1.4;
const locusDist = (lr, lb) => Math.abs(lb - LOCUS_SLOPE * lr) / Math.hypot(1, LOCUS_SLOPE);

// 표본: 잘리지 않고(R′G′B′ < 0.98) 너무 어둡지 않은(Y′ ≥ 0.10) 픽셀의 색 비·밝기·화면 칸(4×4)·현재 채도
export function wbSamples(bufs, f, color, { maxSamples = 240000 } = {}) {
  const { kr, kb } = color, kg = 1 - kr - kb;
  const step = Math.max(2, Math.ceil(Math.sqrt((bufs.length * f.width * f.height) / maxSamples)));
  const lr = [], lb = [], Y = [], cell = [], chroma = [];
  let total = 0;
  for (const buf of bufs) {
    const p = planesOf(buf, f);
    for (let y = 0; y < f.height; y += step) for (let x = 0; x < f.width; x += step) {
      total++;
      const yy = (p.y[y * f.width + x] - f.yBlack) / f.yScale, ci = Math.floor(y / f.sy) * f.cw + Math.floor(x / f.sx);
      const cb = (p.u[ci] - f.cZero) / f.cScale, cr = (p.v[ci] - f.cZero) / f.cScale;
      if (!(yy >= 0.1 && yy <= 0.95)) continue;
      const Rp = yy + 2 * (1 - kr) * cr, Bp = yy + 2 * (1 - kb) * cb, Gp = (yy - kr * Rp - kb * Bp) / kg;
      if (Rp >= 0.98 || Gp >= 0.98 || Bp >= 0.98) continue;
      const R = toLinear(Rp, color), G = toLinear(Gp, color), B = toLinear(Bp, color);
      if (!(R > 1e-5 && G > 1e-5 && B > 1e-5)) continue;
      lr.push(Math.log2(R / G)); lb.push(Math.log2(B / G)); Y.push(yy); chroma.push(Math.hypot(cb, cr));
      cell.push(Math.min(3, Math.floor((4 * y) / f.height)) * 4 + Math.min(3, Math.floor((4 * x) / f.width)));
    }
  }
  return { lr, lb, Y, cell, chroma, total };
}

// skin: { lr, lb } 인물 피부의 색 비(있을 때만) — 무채색 후보에서 빼고, 보정 뒤 붉은 쪽으로 남는지 확인
// 반환 { ok, needed, method, confidence: 'high'|'medium'|'low', measured, warnings } — ok=false면 값 없음
export function estimateIlluminant(S, { skin = null } = {}) {
  const n = S.lr.length, warnings = [];
  const none = (why, extra = {}) => ({ ok: false, needed: null, method: 'none', confidence: null, measured: { samples: n, ...extra }, warnings: [{ code: 'WB_NO_EVIDENCE', message: why }] });
  if (n < 500) return none('밝기가 적당한 픽셀이 너무 적어(너무 어둡거나 하얗게 잘림) 색 치우침을 잴 수 없습니다.');
  // A) 지금 화면에서 채도가 거의 없는 후보
  const A = { lr: [], lb: [], cells: new Set() };
  // 피부와 같은 색 기운은 뺀다 — 파란 조명 아래서는 피부가 회색처럼 찍혀 '무채색 후보'로 잡힌다
  for (let i = 0; i < n; i++) if (S.chroma[i] < 0.04 && S.Y[i] > 0.25 && S.Y[i] < 0.85 && !(skin && Math.hypot(S.lr[i] - skin.lr, S.lb[i] - skin.lb) < 0.2)) { A.lr.push(S.lr[i]); A.lb.push(S.lb[i]); A.cells.add(S.cell[i]); }
  const pctA = (100 * A.lr.length) / S.total;
  const finish = (er, eb, method, confidence, extra) => {
    const needed = neutralFromRgb({ r: 2 ** er, g: 1, b: 2 ** eb });
    if (needed.clamped) warnings.push({ code: 'OUT_OF_RANGE', message: '필요한 보정이 조절 범위를 넘습니다. 유색 조명·물체일 수 있습니다.' });
    let conf = confidence;
    // 피부 확인: 보정 뒤 피부는 어떤 피부 톤이든 R > G > B여야 한다
    if (skin) {
      const sr = skin.lr - er, sb = skin.lb - eb;
      if (!(sr > 0.03 && sb < -0.03)) { conf = 'low'; warnings.push({ code: 'WB_SKIN_MISMATCH', message: '이 보정을 걸면 인물 피부가 붉은 쪽으로 남지 않습니다(회색·푸른빛이 될 수 있음). 추정이 틀렸을 수 있어 약하게만 적용했습니다 — 기준 카드로 직접 재는 편이 안전합니다.' }); }
    }
    return { ok: true, needed: { temperature: needed.temperature, tint: needed.tint }, clamped: needed.clamped, method, confidence: conf, measured: { samples: n, neutral_candidates_pct: r1(pctA), ...extra }, warnings };
  };
  if (pctA >= 3 && A.cells.size >= 4) return finish(median(A.lr), median(A.lb), 'neutral-candidates', 'high', { cells: A.cells.size });
  // B) 색 비 분포의 봉우리
  const X0 = -2.5, Y0 = -3.5, BIN = 0.1, NX = 50, NY = 70;
  const hist = new Float64Array(NX * NY);
  const bin = (i) => { const x = Math.floor((S.lr[i] - X0) / BIN), y = Math.floor((S.lb[i] - Y0) / BIN); return x >= 0 && y >= 0 && x < NX && y < NY ? y * NX + x : -1; };
  for (let i = 0; i < n; i++) { const b = bin(i); if (b >= 0) hist[b]++; }
  const sm = new Float64Array(NX * NY);
  for (let y = 1; y < NY - 1; y++) for (let x = 1; x < NX - 1; x++) { let s = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += hist[(y + dy) * NX + x + dx]; sm[y * NX + x] = s; }
  const peaks = [];
  for (let y = 1; y < NY - 1; y++) for (let x = 1; x < NX - 1; x++) {
    const v = sm[y * NX + x];
    if (v < 0.03 * n) continue;
    let top = true;
    for (let dy = -1; dy <= 1 && top; dy++) for (let dx = -1; dx <= 1; dx++) if ((dy || dx) && sm[(y + dy) * NX + x + dx] > v) { top = false; break; }
    if (top) peaks.push({ cx: X0 + (x + 0.5) * BIN, cy: Y0 + (y + 0.5) * BIN });
  }
  // 밝은 픽셀(상위 10%)의 색 기운 — 봉우리와 따로 잰 대조용
  const ys = Float64Array.from(S.Y).sort(), y90 = ys[Math.floor(0.9 * (n - 1))];
  const bl = [], bb = [];
  for (let i = 0; i < n; i++) if (S.Y[i] >= y90) { bl.push(S.lr[i]); bb.push(S.lb[i]); }
  const bright = { lr: median(bl), lb: median(bb) };
  const cands = [];
  for (const pk of peaks) {
    // 봉우리 둘레(반경 0.2)의 표본으로 중심을 다시 잡는다(두 번)
    let cx = pk.cx, cy = pk.cy, m = null;
    for (let it = 0; it < 2; it++) {
      const a = [], b = [], cells = new Set();
      for (let i = 0; i < n; i++) if (Math.hypot(S.lr[i] - cx, S.lb[i] - cy) < 0.2) { a.push(S.lr[i]); b.push(S.lb[i]); cells.add(S.cell[i]); }
      if (!a.length) break;
      cx = median(a); cy = median(b); m = { count: a.length, cells: cells.size };
    }
    if (!m || cands.some((c) => Math.hypot(c.lr - cx, c.lb - cy) < 0.15)) continue;
    const frac = m.count / n, d = locusDist(cx, cy);
    const isSkin = !!skin && Math.hypot(skin.lr - cx, skin.lb - cy) < 0.2;
    cands.push({ lr: cx, lb: cy, frac, cells: m.cells, locus_dist: d, skin: isSkin, score: isSkin ? 0 : frac * Math.min(1, m.cells / 8) * Math.exp(-((d / 0.45) ** 2)) });
  }
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0], info = { peaks: cands.slice(0, 4).map((c) => ({ lr: r2(c.lr), lb: r2(c.lb), pct: r1(100 * c.frac), cells: c.cells, locus_dist: r2(c.locus_dist), skin: c.skin, score: r2(c.score) })), bright: { lr: r2(bright.lr), lb: r2(bright.lb) } };
  if (!best || best.score <= 0 || best.cells < 3) return none('같은 색 기운을 가진 넓은 면(흰 벽·회색 바닥 같은 기준)을 찾지 못했습니다. 실제 흰색·회색 물체에 기준 카드를 놓고 측정하세요.', info);
  const second = cands[1]?.score || 0;
  const agree = Math.hypot(best.lr - bright.lr, best.lb - bright.lb) < 0.3;
  const confidence = best.frac >= 0.1 && best.score >= 2 * second && agree ? 'medium' : 'low';
  if (confidence === 'low') warnings.push({ code: 'LOW_CONFIDENCE', message: '무채색으로 볼 면이 뚜렷하지 않습니다(후보가 여럿이거나 좁음). 약하게만 적용했습니다 — 결과를 보고 강도를 조절하거나 기준 카드로 재세요.' });
  return finish(best.lr, best.lb, 'color-cluster', confidence, { ...info, cells: best.cells, cluster_pct: r1(100 * best.frac) });
}

// 추정 → 적용 제안(전역 블록). "사람 눈에 이상하지 않게": 완전 중립이 아니라 현장 색 기운을 조금 남긴다.
//   치우침이 작으면(크기 ≤ 15) 30% 남김(D-078과 같음), 심하면(≥ 45) 15%만 남김 — 심한 치우침은 대부분 조명 분위기가 아니라 잘못 맞춘 화이트.
//   강도: 신뢰도 높음 100 · 보통 85 · 낮음 60(피부 확인 실패도 낮음)
export function wbProposal(est, frame) {
  const { temperature: t, tint: m } = est.needed, mag = Math.hypot(t, m);
  const keep = r2(0.3 - 0.15 * Math.max(0, Math.min(1, (mag - 15) / 30)));
  const strength = est.confidence === 'high' ? 100 : est.confidence === 'medium' ? 85 : 60;
  return { params: { reference: { frame, box: null, needed: { temperature: t, tint: m }, confidence: 'auto', n_valid: est.measured.samples }, look: { temperature: r1(-keep * t), tint: r1(-keep * m) }, strength }, keep, magnitude: r1(mag) };
}
