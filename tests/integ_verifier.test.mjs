// D-082 통합 품질 검증기 자체 시험: 시험용 출력 사본에 일부러 짧은 잔상·국소 디테일 손실·헤드룸 손실을 넣으면 검사가 실패하고,
// 정상 잡음만 있으면 통과하는지. 손상은 이 시험의 메모리 속 사본에만 넣는다(제품 처리·원본에는 넣지 않는다).
// 전체 평균은 정상인데 일부 프레임만 나쁜 경우를 일부러 만든다.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { frameGate, headroomOutput, renderSynthFrame, synthSpec, videoMetrics } from '../tools/integ-synth.mjs';

const log = (k, v) => console.log(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const W = 320, H = 180, N = 60;
const spec = synthSpec({ W, H, N }), f = pixelFormat('yuv420p', W, H, 'tv');
const ideal = Array.from({ length: N }, (_, n) => renderSynthFrame(spec, n, f, { noise: [0, 0] }));
const out = Array.from({ length: N }, (_, n) => renderSynthFrame(spec, n, f, { noise: [1.5, 1], seed: 11 })); // 노이즈 감소 뒤처럼 잡음이 작은 출력
const base = Array.from({ length: N }, (_, n) => renderSynthFrame(spec, n, f, { noise: [3, 2], seed: 23 })); // 노이즈를 끈 같은 조합(잡음 그대로)
const metrics = (frames) => videoMetrics(spec, f, frames, ideal, base, null).per_frame;
const baseSeries = metrics(base);
const copy = (frames) => frames.map((b) => Buffer.from(b));
const inWorld = (n, fn) => (x, y) => { const [X, Y] = spec.toWorld(x + 0.5, y + 0.5, n); return fn(X, Y); };

test('D082 검증기: 정상 잡음 출력은 프레임별 판정·실제 출력 헤드룸 모두 통과(불필요한 실패 없음)', () => {
  const g = frameGate(metrics(out), baseSeries);
  log('정상', Object.fromEntries(Object.entries(g).map(([k, v]) => [k, `${v.status} 유효${v.valid}/${v.frames} 문제${v.bad} 연속${v.longest_run}`])));
  for (const [k, v] of Object.entries(g)) assert.equal(v.status, 'pass', `${k}: ${JSON.stringify(v)}`);
  const h = headroomOutput(spec, f, out, null, { srcFrames: ideal });
  log('정상 헤드룸', { status: h.status, ok: h.ok, measurable: h.measurable, worst: h.worst_margin_px, low: h.reasons });
  assert.equal(h.status, 'pass');
});

test('D082 검증기: 3프레임 휘도 잔상·2프레임 색 잔상·3프레임 얼굴 번짐을 넣으면 실패(전체 평균은 정상 범위)', () => {
  const bad = copy(out);
  for (const n of [30, 31, 32]) { // 휘도 잔상: 이전 막대 자리에 +6코드
    const p = planesOf(bad[n], f), prev = [spec.lumaBar(n - 1), spec.lumaBar(n - 2)];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inWorld(n, (X, Y) => prev.some((b) => X >= b.x0 && X < b.x0 + b.w && Y >= b.y0 && Y < b.y0 + b.h) && !(X >= spec.lumaBar(n).x0 - 2 && X < spec.lumaBar(n).x0 + spec.lumaBar(n).w + 2))(x, y)) p.y[y * W + x] += 6;
  }
  for (const n of [45, 46]) { // 색 잔상: 이전 색 막대 자리에 U +3
    const p = planesOf(bad[n], f), prev = [spec.chromaBar(n - 1), spec.chromaBar(n - 2)];
    for (let y = 0; y < f.ch; y++) for (let x = 0; x < f.cw; x++) if (inWorld(n, (X, Y) => prev.some((b) => X >= b.x0 && X < b.x0 + b.w && Y >= b.y0 && Y < b.y0 + b.h) && !(X >= spec.chromaBar(n).x0 - 2 && X < spec.chromaBar(n).x0 + spec.chromaBar(n).w + 2))(2 * x, 2 * y)) p.u[y * f.cw + x] += 3;
  }
  for (const n of [20, 21, 22]) { // 얼굴 국소 번짐: 5×5 평균(머리카락이 덮인 이마 위쪽은 빼고 — 머리카락 지표와 따로 보려고)
    const p = planesOf(bad[n], f), src = Uint8Array.from(p.y), F = spec.face;
    for (let y = 2; y < H - 2; y++) for (let x = 2; x < W - 2; x++) if (inWorld(n, (X, Y) => Y > F.cy - 0.5 * F.ry && ((X - F.cx) / F.rx) ** 2 + ((Y - F.cy) / F.ry) ** 2 <= 1)(x, y)) { let s = 0; for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) s += src[(y + j) * W + x + i]; p.y[y * W + x] = Math.round(s / 25); }
  }
  const series = metrics(bad), g = frameGate(series, baseSeries);
  const mean = (k) => { const v = series.map((r) => r[k]).filter(Number.isFinite); return v.reduce((a, b) => a + b, 0) / v.length; };
  log('손상', { objL: g.objL_trail_abs, objC: g.objC_trail_abs, face: g.face_detail, means: { face_detail: mean('face_detail'), objL_trail: mean('objL_trail') } });
  assert.equal(g.objL_trail_abs.status, 'fail');
  assert.deepEqual(g.objL_trail_abs.ranges, [[30, 32]]);
  assert.equal(g.objC_trail_abs.status, 'fail');
  assert.equal(g.face_detail.status, 'fail');
  assert.ok(g.face_detail.ranges.some(([a, b]) => a <= 20 && b >= 22));
  // 평균만 보면 통과했을 값: 얼굴 디테일 평균 ≥ 0.85(예전 통합 시험 기준), 잔상 부호 평균 |·| ≤ 0.3
  assert.ok(mean('face_detail') >= 0.85, `평균 ${mean('face_detail')}`);
  assert.ok(Math.abs(mean('objL_trail')) <= 0.3 + Math.abs(baseSeries.map((r) => r.objL_trail).filter(Number.isFinite).reduce((a, b) => a + b, 0) / N), '부호 평균이 잡아냄(시험 조건 확인)');
  // 손상 없는 다른 지표는 그대로 통과
  for (const k of ['hair_detail', 'text_detail', 'wall_detail', 'objL_contrast']) assert.equal(g[k].status, 'pass', k);
});

test('D082 검증기: 3프레임 위로 3px 잘린 실제 출력은 헤드룸 실패, 무효 표본만 있으면 미측정(합격 아님)', () => {
  const bad = copy(out);
  for (const n of [10, 11, 12]) { const p = planesOf(bad[n], f), y0 = Uint8Array.from(p.y); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) p.y[y * W + x] = y0[Math.min(H - 1, y + 3) * W + x]; }
  const h = headroomOutput(spec, f, bad, null, { srcFrames: ideal });
  log('헤드룸 손상', { status: h.status, loss: h.loss, worst: h.worst_margin_px });
  assert.equal(h.status, 'fail');
  assert.deepEqual(h.loss, [10, 11, 12]);
  // 경계가 보이지 않는 출력(전부 같은 값) → 측정 실패를 성공으로 세지 않는다
  const flat = out.map(() => { const b = Buffer.alloc(f.frameSize, 128); return b; });
  assert.equal(headroomOutput(spec, f, flat, null, { srcFrames: ideal }).status, 'unmeasured');
  // 유효 표본이 없는 지표 → 미측정
  const g = frameGate(metrics(out).map((r) => ({ ...r, objC_trail_abs: NaN })), baseSeries);
  assert.equal(g.objC_trail_abs.status, 'unmeasured');
});

// ---------------------------------------------------------------- D-083: 검토에서 재현된 검증기 누락 세 가지(수정 전 코드에서는 모두 pass였다 — docs/TEST_REPORT.md)
const shiftUp = (b, d, x0 = 0, x1 = W) => { const p = planesOf(b, f), y0 = Uint8Array.from(p.y); for (let y = 0; y < H; y++) for (let x = x0; x < x1; x++) p.y[y * W + x] = y0[Math.min(H - 1, y + d) * W + x]; };
const brief = (h) => ({ status: h.status, loss: h.loss, unmeasured: h.unmeasured, targets: Object.fromEntries(Object.entries(h.targets).map(([k, t]) => [k, { status: t.status, loss: t.loss, unmeasured: t.unmeasured.length, by_method: t.by_method, worst: t.worst_margin_px, max_loss: t.max_loss_px, agree: t.method_agreement_px }])) });

test('D083 헤드룸: 두 번째 인물만 잘려도 실패(왼쪽 35% 8px 위, 10~12) — 인물별 결과', () => {
  const bad = copy(out);
  for (const n of [10, 11, 12]) shiftUp(bad[n], 8, 0, Math.round(0.35 * W));
  const h = headroomOutput(spec, f, bad, null, { srcFrames: ideal });
  log('두 번째 인물', brief(h));
  assert.equal(h.status, 'fail');
  assert.deepEqual(h.targets.p2.loss, [10, 11, 12]);
  assert.equal(h.targets.p1.status, 'pass');
  for (const n of [10, 11, 12]) assert.ok(Math.abs(h.targets.p2.rows[n].loss_px - 8) <= 0.5, JSON.stringify(h.targets.p2.rows[n]));
});

test('D083 헤드룸: 원본 머리 경계가 화면 위 2px 안(0.46·1.09·1.76px)인 프레임도 잰다 — 5px·1px 추가 잘림 실패, 정상은 측정 성공', () => {
  for (const [d, minLoss] of [[5, 4], [1, 0.4]]) {
    const bad = copy(out);
    for (const n of [50, 51, 52]) shiftUp(bad[n], d);
    const h = headroomOutput(spec, f, bad, null, { srcFrames: ideal });
    const rows = [50, 51, 52].map((n) => h.targets.p1.rows[n]);
    log(`상단 근접 +${d}px`, rows.map((r) => ({ n: r.n, src_top: r.src_top, method: r.method, status: r.status, loss_px: r.loss_px, tol: r.tolerance_px })));
    assert.equal(h.status, 'fail');
    assert.ok(rows.every((r) => r.status === 'loss' && r.method === 'inner_edges' && r.loss_px >= minLoss && r.loss_px <= d + 0.8), JSON.stringify(rows));
  }
  const h = headroomOutput(spec, f, out, null, { srcFrames: ideal });
  assert.ok([50, 51, 52].every((n) => h.targets.p1.rows[n].status === 'ok' && h.targets.p1.rows[n].src_top < 2));
  // 두 방법이 다 되는 프레임에서 서로 맞는지(두 번째 방법 검증)
  log('두 방법 차이(정상)', { p1: h.targets.p1.method_agreement_px, p2: h.targets.p2.method_agreement_px });
  assert.ok(h.targets.p1.method_agreement_px.max_abs <= 0.8 && h.targets.p2.method_agreement_px.max_abs <= 0.8);
});

test('D083 헤드룸: 경계를 잴 수 없으면 그 인물·프레임은 미측정이고 전체도 합격이 아님, 원본 프레임 없이는 두 번째 방법을 쓰지 않음', () => {
  const bad = copy(out);
  // 머리 위·안쪽 경계를 모두 지움(50~52 머리 영역을 고른 회색으로) — 손상이 아니라 '측정할 수 없음'
  for (const n of [50, 51, 52]) { const p = planesOf(bad[n], f); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inWorld(n, (X, Y) => Math.abs(X - spec.face.cx) < 1.3 * spec.face.rx && Y < spec.face.cy + spec.face.ry)(x, y)) p.y[y * W + x] = 120; }
  const h = headroomOutput(spec, f, bad, null, { srcFrames: ideal });
  log('지운 머리', brief(h));
  assert.equal(h.status, 'unmeasured');
  assert.deepEqual(h.targets.p1.unmeasured, [50, 51, 52]);
  const h2 = headroomOutput(spec, f, out, null);
  assert.equal(h2.status, 'unmeasured', '원본 프레임 없음 → 상단 근접 프레임 미측정');
  assert.ok(Object.keys(h2.targets.p1.reasons).every((r) => r.includes('no_source_frames')));
});

test('D083 헤드룸: 두 번째 인물이 일어서 첫 번째보다 위로(높이 교차) · 원본부터 잘림 — 정상 통과, 잘린 머리에서 추가 손실 실패', () => {
  const sx = synthSpec({ W, H, N, crossing: true });
  const idx = Array.from({ length: N }, (_, n) => renderSynthFrame(sx, n, f, { noise: [0, 0] }));
  const ox = Array.from({ length: N }, (_, n) => renderSynthFrame(sx, n, f, { noise: [1, 0.7], seed: 31 }));
  const top = (id, n) => { const F = sx.people.find((p) => p.id === id).at(n); return sx.toFrame(F.cx, F.cy - 1.3 * F.ry, n)[1]; };
  const cross = Array.from({ length: N }, (_, n) => n).filter((n) => top('p2', n) < top('p1', n));
  const cut = Array.from({ length: N }, (_, n) => n).filter((n) => top('p2', n) < 0);
  log('교차', { p2_higher_from: cross[0], p2_cut_in_source: [cut[0], cut.at(-1)], n: cut.length });
  assert.ok(cross.length > 20 && cut.length > 10, '장면 조건');
  // 잡음 없는 출력: 모든 인물·프레임 측정·통과
  assert.equal(headroomOutput(sx, f, idx, null, { srcFrames: idx }).status, 'pass');
  // 잡음 σ1 출력: 손실 오판 없음. D-083에서는 두 사람 모두 안쪽 경계가 하나씩만 잡히는 프레임(입 경계가 약하고 두 번째 사람 머리카락 경계가 화면 밖)이 미측정 2+2였다.
  // D-084: 첫 번째 사람 눈 아래 경계를 더해 배율을 잴 수 있어 모든 인물·프레임 측정·통과(변환식 배율로 채우지 않음)
  const h = headroomOutput(sx, f, ox, null, { srcFrames: idx });
  log('교차 정상(σ1)', { ...brief(h), reasons: h.reasons });
  assert.deepEqual(h.loss, []);
  assert.equal(h.status, 'pass');
  assert.ok(Object.values(h.targets).every((t) => t.unmeasured.length === 0));
  const bad = copy(ox), hit = cut.slice(2, 5);
  for (const n of hit) shiftUp(bad[n], 3, 0, Math.round(0.35 * W));
  const hb = headroomOutput(sx, f, bad, null, { srcFrames: idx });
  log('잘린 두 번째 인물 +3px', hit.map((n) => hb.targets.p2.rows[n]));
  assert.deepEqual(hb.targets.p2.loss, hit);
  assert.deepEqual(hb.targets.p1.loss, []);
});

test('D083 헤드룸: 회전·확대·이동이 섞인 최종 변환(실제 warpFrame) — 머리를 지킨 변환은 통과, 3px 더 올리면 실패', async () => {
  const { warpFrame } = await import('../engine/stabilize.mjs');
  const { headroomDeficit } = await import('../engine/stabilize_v2.mjs');
  const heads = (n) => spec.people.map((P) => { const F = P.at(n), [x, y] = spec.toFrame(F.cx, F.cy - 1.3 * F.ry, n); return { top: y, xs: [x - 1.1 * F.rx - W / 2, x + 1.1 * F.rx - W / 2] }; });
  const zoom = 1.04, corr = Array.from({ length: N }, (_, n) => {
    const c = [1.5 * Math.sin(n / 7), 0, 0.006 * Math.sin(n / 9), 0.004 * Math.cos(n / 11)];
    // 두 머리 모두 손실이 없게(변환식으로 0.3px 여유) 세로 이동을 고른다 — 시험 변환을 만들 때만 식을 쓰고, 판정은 출력 픽셀로
    search: for (let m = 0; m <= 20; m += 0.05) for (const dy of [m, -m]) { c[1] = dy; if (heads(n).every((h) => headroomDeficit(c, zoom, h, W, H, 0) <= -0.3)) break search; }
    return c;
  });
  const plan = { corr, zoom };
  const warped = out.map((b, n) => warpFrame(b, f, plan, n));
  const h = headroomOutput(spec, f, warped, plan, { srcFrames: ideal });
  log('회전·확대', brief(h));
  assert.equal(h.status, 'pass');
  const bad = warped.map((b) => Buffer.from(b));
  for (const n of [24, 25]) shiftUp(bad[n], 3);
  const hb = headroomOutput(spec, f, bad, plan, { srcFrames: ideal });
  assert.deepEqual(hb.loss, [24, 25]);
});

// ---------------------------------------------------------------- 잔상: 부호 상쇄 없는 지표
const trailPx = (n, sel, chroma = false) => { const prev = [sel(n - 1), sel(n - 2)], cur = sel(n), k = spec.k, px = [], w = chroma ? f.cw : W, h = chroma ? f.ch : H; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [X, Y] = spec.toWorld((chroma ? 2 * x : x) + 0.5, (chroma ? 2 * y : y) + 0.5, n); if (prev.some((q) => X >= q.x0 && X < q.x0 + q.w && Y >= q.y0 && Y < q.y0 + q.h) && !(X >= cur.x0 - 2 * k && X < cur.x0 + cur.w + 2 * k && Y >= cur.y0 - 2 * k && Y < cur.y0 + cur.h + 2 * k)) px.push(y * w + x); } return px; };

test('D083 잔상: 같은 프레임 안 +12/−12코드(픽셀 수 맞춤)는 |평균|으로는 안 보이지만 절대 오차 평균·RMS가 잡는다', () => {
  const bad = copy(out);
  for (const n of [30, 31, 32]) { const p = planesOf(bad[n], f); trailPx(n, spec.lumaBar).forEach((i, j) => { p.y[i] += j % 2 ? -12 : 12; }); }
  const s = metrics(bad), g = frameGate(s, baseSeries);
  log('±12', { rms: s.slice(30, 33).map((r) => r.objL_trail_rms.toFixed(2)), base_rms: baseSeries.slice(30, 33).map((r) => r.objL_trail_rms.toFixed(2)), abs: s.slice(30, 33).map((r) => r.objL_trail_abs.toFixed(3)), mae: g.objL_trail_mae.status, rmsGate: g.objL_trail_rms.status, absGate: g.objL_trail_abs.status, thr: g.objL_trail_rms.threshold });
  assert.equal(g.objL_trail_abs.status, 'pass', '부호 평균은 상쇄된다(재현 조건)');
  for (const k of ['objL_trail_mae', 'objL_trail_rms']) { assert.equal(g[k].status, 'fail', k); assert.deepEqual(g[k].ranges, [[30, 32]]); assert.equal(g[k].longest_run, 3); }
  assert.ok(g.objL_trail_rms.worst5.some(([n, v]) => n >= 30 && n <= 32 && v > 10));
});

test('D083 잔상: 짧은 국소 휘도 잔상(잔상 자리 절반에만 ±8, 2프레임)과 Cr만의 색 잔상(±6 혼합·+3 고른 것)이 실패', () => {
  const bad = copy(out);
  for (const n of [40, 41]) { const p = planesOf(bad[n], f), px = trailPx(n, spec.lumaBar); px.slice(0, px.length >> 1).forEach((i, j) => { p.y[i] += j % 2 ? -8 : 8; }); }
  for (const n of [45, 46]) { const p = planesOf(bad[n], f); trailPx(n, spec.chromaBar, true).forEach((i, j) => { p.v[i] += j % 2 ? -6 : 6; }); }
  for (const n of [50, 51]) { const p = planesOf(bad[n], f); trailPx(n, spec.chromaBar, true).forEach((i) => { p.v[i] += 3; }); }
  const g = frameGate(metrics(bad), baseSeries);
  log('국소·색', Object.fromEntries(['objL_trail_mae', 'objL_trail_rms', 'objC_trail_mae', 'objC_trail_rms', 'objC_trail_abs', 'objC_trail_abs_v'].map((k) => [k, { status: g[k].status, ranges: g[k].ranges, thr: g[k].threshold }])));
  assert.ok(['objL_trail_mae', 'objL_trail_rms'].every((k) => g[k].status === 'fail' && g[k].ranges.some(([a, b]) => a <= 40 && b >= 41)));
  assert.ok(['objC_trail_mae', 'objC_trail_rms'].every((k) => g[k].status === 'fail' && g[k].ranges.some(([a, b]) => a <= 45 && b >= 46)));
  assert.equal(g.objC_trail_abs_v.status, 'fail');
  assert.ok(g.objC_trail_abs_v.ranges.some(([a, b]) => a <= 50 && b >= 51));
  assert.equal(g.objC_trail_abs.status, 'pass', 'Cb만 보면 Cr 잔상을 놓친다(시험 조건)');
});

test('D083 잔상: 정상 잡음 여러 실현(σ1.5·σ3)은 통과 — 기준선 최댓값 + 0.5코드', () => {
  for (const [noise, seed] of [[[1.5, 1], 41], [[1.5, 1], 42], [[3, 2], 43], [[3, 2], 44]]) {
    const g = frameGate(metrics(Array.from({ length: N }, (_, n) => renderSynthFrame(spec, n, f, { noise, seed }))), baseSeries);
    const ks = Object.keys(g).filter((k) => /trail/.test(k));
    assert.deepEqual(ks.filter((k) => g[k].status !== 'pass').map((k) => [k, g[k].ranges]), [], `${noise}/${seed}`);
  }
});

// ---------------------------------------------------------------- 디테일·유효성: 출력·기준·비교 지표가 모두 유효한 표본만, 프레임 번호로 짝
const rule = { face_detail: { kind: 'detail' } };
const ser = (fn) => Array.from({ length: 100 }, (_, n) => ({ n, face_detail: fn(n) }));

test('D083 디테일: 기준이 NaN(99/100)이면 미측정 — 출력만 유효해도 비교 표본으로 세지 않음(검토 재현)', () => {
  const g = frameGate(ser((n) => (n ? 0 : 1)), ser((n) => (n ? NaN : 1)), rule).face_detail;
  log('기준 NaN', { status: g.status, valid: g.valid, unmeasured: g.unmeasured, reasons: g.unmeasured_reasons, ranges: g.unmeasured_ranges, longest: g.longest_unmeasured });
  assert.equal(g.status, 'unmeasured');
  assert.equal(g.valid, 1);
  assert.deepEqual(g.unmeasured_reasons, { base_invalid: 99 });
  assert.deepEqual(g.unmeasured_ranges, [[1, 99]]);
});

test('D083 디테일: 일부 누락·전부 누락·0 분모·Infinity·평탄 영역·실제 소실·프레임 번호/시각 불일치', () => {
  // 일부 누락(30%): 나머지로 판정, 미측정 구간 기록
  let g = frameGate(ser(() => 1), ser((n) => (n >= 40 && n < 70 ? NaN : 1)), rule).face_detail;
  assert.deepEqual([g.status, g.valid, g.unmeasured_ranges, g.longest_unmeasured], ['pass', 70, [[40, 69]], 30]);
  // 전부 누락
  g = frameGate(ser(() => 1), ser(() => NaN), rule).face_detail;
  assert.deepEqual([g.status, g.valid], ['unmeasured', 0]);
  // 기준 디테일 0(0 분모) — 비가 뜻 없음
  g = frameGate(ser(() => 0), ser(() => 0), rule).face_detail;
  assert.deepEqual([g.status, g.unmeasured_reasons], ['unmeasured', { zero_baseline: 100 }]);
  // 출력 Infinity
  g = frameGate(ser((n) => (n < 60 ? Infinity : 1)), ser(() => 1), rule).face_detail;
  assert.deepEqual([g.status, g.unmeasured_reasons], ['unmeasured', { output_invalid: 60 }]);
  // 평탄 영역(이상적 결과에 디테일 없음 → 출력 이득 NaN): 디테일 소실이 아니라 미측정 사유 flat_reference
  g = frameGate(ser((n) => (n < 10 ? NaN : 1)).map((r) => ({ ...r, face_detail_ref: r.n < 10 ? 0.1 : 8 })), ser(() => 1), rule).face_detail;
  assert.deepEqual([g.status, g.bad, g.unmeasured_reasons], ['pass', 0, { flat_reference: 10 }]);
  // 실제 디테일 소실(출력 0, 기준 1) 3프레임 → 실패
  g = frameGate(ser((n) => (n >= 20 && n < 23 ? 0 : 1)), ser(() => 1), rule).face_detail;
  assert.deepEqual([g.status, g.ranges], ['fail', [[20, 22]]]);
  // 배열 자리는 같지만 프레임 번호가 다른 기준(한 프레임 밀림) — 번호로 짝지어 비교, 없는 번호는 base_missing
  const shifted = ser(() => 1).map((r) => ({ ...r, n: r.n + 1 }));
  g = frameGate(ser((n) => (n === 0 ? 0 : 1)), shifted, rule).face_detail;
  assert.deepEqual([g.valid, g.unmeasured_reasons, g.bad], [99, { base_missing: 1 }, 0]);
  // 시각 불일치(같은 번호, 다른 시각) → time_mismatch
  g = frameGate(ser(() => 1).map((r) => ({ ...r, t: r.n * 0.04 })), ser(() => 1).map((r) => ({ ...r, t: r.n * 0.04 + (r.n >= 50 ? 0.04 : 0) })), rule).face_detail;
  assert.deepEqual([g.valid, g.unmeasured_reasons], [50, { time_mismatch: 50 }]);
});

test('D083 디테일: videoMetrics는 출력·이상적 결과 시각이 다른 프레임을 비교하지 않고(misaligned), 프레임 수가 다르면 오류', () => {
  const t = Array.from({ length: N }, (_, n) => n / spec.fps), ti = t.map((v, n) => (n >= 10 && n < 13 ? v + 0.04 : v));
  const s = videoMetrics(spec, f, out, ideal, base, null, { pts: { out: t, ideal: ti } }).per_frame;
  assert.deepEqual(s.filter((r) => r.misaligned).map((r) => r.n), [10, 11, 12]);
  const g = frameGate(s, baseSeries);
  assert.equal(g.face_detail.unmeasured_reasons.misaligned, 3);
  assert.throws(() => videoMetrics(spec, f, out.slice(1), ideal, base, null), /프레임 수/);
});

// ---------------------------------------------------------------- D-084: 모든 인물 판정
test('D084 헤드룸: 판정 대상 = 장면 인물 전부(기본) — 일부만 재면 손실이 없어도 partial(합격 아님), 예전 protectedIds는 무시', () => {
  const bad = copy(out);
  for (const n of [10, 11, 12]) shiftUp(bad[n], 8, 0, Math.round(0.35 * W));
  const all = headroomOutput(spec, f, bad, null, { srcFrames: ideal }), legacy = headroomOutput(spec, f, bad, null, { srcFrames: ideal, protectedIds: ['p1'] });
  log('모든 인물', { status: all.status, all_people: all.all_people, people: all.people, loss: all.loss });
  assert.deepEqual([all.status, all.all_people, all.people, all.loss], ['fail', true, ['p1', 'p2'], [10, 11, 12]]);
  assert.deepEqual([legacy.status, legacy.loss], ['fail', [10, 11, 12]], '수동 경로처럼 첫 번째 사람만 지정해도 두 번째 사람 손실로 실패');
  const sub = headroomOutput(spec, f, out, null, { srcFrames: ideal, targets: ['p2'] });
  assert.deepEqual([sub.status, sub.all_people], ['partial', false]);
});

test('D084 헤드룸: 원본 화면 밖으로 완전히 나간 인물은 not_in_source(판정 제외 사유 기록), 화면 안에서 못 잰 인물은 미측정', () => {
  const s3 = { ...spec, people: [...spec.people, { id: 'p3', at: () => ({ cx: -0.5 * W, cy: 0.5 * H, rx: 15, ry: 20 }), features: (F) => [[F.cy - 0.55 * F.ry, 1, 0.6], [F.cy + F.ry, 1, 0.12]] }] };
  const h = headroomOutput(s3, f, out, null, { srcFrames: ideal });
  log('화면 밖 인물', { status: h.status, p3: { status: h.targets.p3.status, not_in_source: h.targets.p3.not_in_source, reason: h.targets.p3.rows[0].reason }, not_in_source: h.not_in_source });
  assert.equal(h.targets.p3.status, 'not_in_source');
  assert.equal(h.targets.p3.not_in_source, N);
  assert.equal(h.targets.p3.rows[0].reason, 'person_outside_frame_in_source');
  assert.equal(h.status, 'pass', '보이는 두 사람은 모두 잼');
  // 같은 인물이 화면 안에 있는데 경계를 지우면 not_in_source가 아니라 미측정
  const bad = copy(out);
  for (const n of [5, 6]) { const p = planesOf(bad[n], f); for (let y = 0; y < H; y++) for (let x = 0; x < Math.round(0.35 * W); x++) p.y[y * W + x] = 120; }
  const hb = headroomOutput(spec, f, bad, null, { srcFrames: ideal });
  assert.deepEqual([hb.status, hb.targets.p2.unmeasured, hb.targets.p2.not_in_source], ['unmeasured', [5, 6], 0]);
});

test('D084 헤드룸: 확대·이동으로 두 번째 사람 머리 가운데가 화면 왼쪽 밖(머리카락 윗부분만 보임) — 화면 안 열로 옮겨 원본 대응 열과 비교, 정상 통과·여유 + 3px 잘림 실패', async () => {
  const { warpFrame } = await import('../engine/stabilize.mjs');
  const { headroomDeficit } = await import('../engine/stabilize_v2.mjs');
  const heads = (n) => spec.people.map((P) => { const F = P.at(n), [x, y] = spec.toFrame(F.cx, F.cy - 1.3 * F.ry, n); return { top: y, xs: [x - 1.1 * F.rx - W / 2, x + 1.1 * F.rx - W / 2] }; });
  const zoom = 1.1, corr = Array.from({ length: N }, (_, n) => {
    const c = [55 + 0.5 * Math.sin(n / 5), 0, 0.003 * Math.sin(n / 9), 0];
    search: for (let m = 0; m <= 30; m += 0.05) for (const dy of [m, -m]) { c[1] = dy; if (heads(n).every((h) => headroomDeficit(c, zoom, h, W, H, 0) <= -0.3)) break search; }
    return c;
  });
  const plan = { corr, zoom }, warped = out.map((b, n) => warpFrame(b, f, plan, n));
  const h = headroomOutput(spec, f, warped, plan, { srcFrames: ideal });
  const sh = h.targets.p2.rows.filter((r) => r.method_detail === 'boundary_shifted');
  log('왼쪽 밖 두 번째 사람', { status: h.status, p2: { status: h.targets.p2.status, shifted: sh.length, unmeasured: h.targets.p2.unmeasured_ranges, worst: h.targets.p2.worst_margin_px }, p1: h.targets.p1.status, shift_px: sh.slice(0, 3).map((r) => r.column_shift_px) });
  assert.ok(sh.length >= 30, '옮긴 창이 실제로 쓰임');
  assert.deepEqual(h.loss, []);
  assert.equal(h.status, 'pass');
  const bad = warped.map((b) => Buffer.from(b)), hit = sh.slice(5, 8).map((r) => r.n);
  // 이 변환은 머리 위 여유가 약 6px 남음 — 여유 + 3px만큼 올려야 실제 손실
  const lift = (n) => Math.ceil(h.targets.p2.rows[n].measured - h.targets.p2.rows[n].ref_top) + 3;
  for (const n of hit) shiftUp(bad[n], lift(n), 0, 40);
  const hb = headroomOutput(spec, f, bad, plan, { srcFrames: ideal });
  log('왼쪽 밖 여유+3px', hit.map((n) => ({ n, lift: lift(n), status: hb.targets.p2.rows[n].status, loss: hb.targets.p2.rows[n].loss_px })));
  assert.deepEqual(hb.targets.p2.loss, hit);
});
