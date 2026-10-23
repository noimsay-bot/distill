// D-081 흔들림 v3 헤드룸 허용치 제거 회귀 시험.
// 결함: headroomDeficit이 0.002 × 화면 높이를 빼고 판정해 1080p에서 머리 위 경계가 출력 y = −2.16px(4K −4.32px)로 잘려도 위반 0이었다.
// v3: 허용치는 계산 오차(HEADROOM_EPS = 1e-6px)만, 가장자리 유효성도 같은 연속 좌표(출력 화면 모서리가 원본 화면 안).
// v2(예전 프로젝트)는 예전 결과를 그대로 재현한다 — 그 손실이 지금도 있는지 기록하고 v3와 비교한다.
// 확인은 변환 식(headroomPair)과 실제 워프·재표본 결과의 픽셀 경계(warpFrame) 둘 다.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pixelFormat, planesOf } from '../engine/exposure.mjs';
import { warpFrame } from '../engine/stabilize.mjs';
import { headroomPair, planStabilizationV2 } from '../engine/stabilize_v2.mjs';

const HEADROOM_EPS = 1e-6; // engine/stabilize_v2.mjs와 같은 값(계산 오차만)

const log = (k, v) => console.log(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const FPS = 30, N = 300;
// 걷기 떨림(가로·세로·회전·크기) + 의도한 틸트 60~119 · 팬 150~199 · 줌 220~259
function motion(W, H) {
  const k = H / 1080, m = [[0, 0, 0, 0, 1]];
  for (let n = 1; n < N; n++) {
    const tilt = n >= 60 && n < 120 ? 7 * k : 0, pan = n >= 150 && n < 200 ? 12 * k : 0, zoom = n >= 220 && n < 260 ? 0.004 : 0;
    m.push([pan + 3 * k * Math.sin(n * 0.9), tilt + 8 * k * Math.cos(n * 0.6), 0.0025 * Math.sin(n * 0.5), zoom + 0.002 * Math.sin(n * 0.7), 0]);
  }
  return { version: 2, units: 'frame', interlaced: false, width: W, height: H, fps_num: FPS, fps_den: 1, motion: m };
}
const autoHeads = (fn) => ({ detector: 'test', step: 5, samples: Array.from({ length: N / 5 }, (_, k) => ({ n: k * 5, boxes: fn(k * 5) })) });
// 머리 경우: manualTop(사용자가 그린 머리 보호 영역) 또는 analysis.heads(자동 검출 상자 [왼쪽, 위, 폭, 높이] 0~1)
const CASES = {
  touch: { manual: () => ({ top: 0, xs: [-240, 240] }) }, // 머리가 맨 위에 닿음
  roomy: { manual: (n) => ({ top: 420 + 10 * Math.sin(n * 0.3), xs: [-240, 240] }) }, // 여유가 있어 회전·크기 보정이 남는 경우(최종 변환에 회전·확대가 섞임)
  tiny: { manual: () => ({ top: 3, xs: [-240, 240] }) }, // 여유 3px
  moving: { manual: (n) => ({ top: Math.max(0, 150 + 150 * Math.sin(n * 0.05)), xs: [-300 + n, 100 + n] }) }, // 머리 위치가 바뀜(맨 위까지)
  two: { heads: () => [[0.15, 0.2, 0.1, 0.18], [0.62, 0.16, 0.12, 0.2]] }, // 두 사람(자동 검출)
  cut: { manual: () => ({ top: -40, xs: [-240, 240] }) }, // 원본부터 머리가 잘림
  lost: { heads: (n) => (n >= 100 && n < 200 ? [] : [[0.42, 0.22, 0.14, 0.24]]) }, // 100~199 검출 유실(확인 불가 = 맨 위로)
};
function plan(W, H, name, algorithm, extra = {}) {
  const c = CASES[name], a = motion(W, H);
  if (c.heads) a.heads = autoHeads(c.heads);
  return planStabilizationV2(a, { algorithm, max_crop: 10, vertical: 80, exclude_ranges: [[270, 290]], ...extra }, { manualTop: c.manual ? (fr) => { const h = c.manual(fr); return { ...h, top: (h.top * H) / 1080, xs: h.xs.map((x) => (x * W) / 1920) }; } : null });
}
// 최종 변환 식으로 확인: 헤드룸 여유(px) 최악, 출력 화면 모서리가 원본 화면 안(v3 가장자리 기준)
function check(pl, W, H) {
  let worst = Infinity, at = -1, edge = 0;
  pl.corr.forEach((c, i) => {
    const hp = headroomPair(c, pl.zoom, pl.heads[i], W, H);
    if (hp && (hp.out - hp.orig) * H < worst) { worst = (hp.out - hp.orig) * H; at = i; }
    const s = Math.exp(c[3]) / pl.zoom, cr = Math.cos(c[2]) * s, sr = Math.sin(c[2]) * s;
    for (const [x, y] of [[-W / 2, -H / 2], [W / 2, -H / 2], [-W / 2, H / 2], [W / 2, H / 2]]) edge = Math.max(edge, Math.abs(cr * x - sr * y + c[0]) - W / 2, Math.abs(sr * x + cr * y + c[1]) - H / 2);
  });
  return { worst, at, edge };
}
// 실제 워프 결과의 픽셀 경계: 원본 = 위 하늘(40) · t0 아래 머리(200, t0가 걸친 줄은 면적 비율), 0번 줄은 머리카락 끝 표시(250)
// → 출력 열(머리 양 끝 x가 가는 곳)에서 120을 넘는 위치(부화소 보간)와 식이 말하는 위치·원본 위치 비교
function pixelBoundary(pl, i, W, H) {
  const f = pixelFormat('yuv420p', W, H, 'tv'), b = Buffer.alloc(f.frameSize), p = planesOf(b, f), h = pl.heads[i], t0 = Math.max(0, h.top);
  for (let y = 0; y < H; y++) { const cov = Math.max(0, Math.min(1, y + 1 - t0)), v = y === 0 && t0 === 0 ? 250 : Math.round(40 + 160 * cov); p.y.fill(v, y * W, (y + 1) * W); }
  p.u.fill(128); p.v.fill(128);
  const one = { zoom: pl.zoom, corr: [pl.corr[i]] }, o = planesOf(warpFrame(b, f, one, 0), f).y;
  const c = pl.corr[i], s = Math.exp(c[3]) / pl.zoom, A = Math.cos(c[2]) * s, B = Math.sin(c[2]) * s, det = A * A + B * B;
  return h.xs.map((x) => {
    const Xs = Math.max(-W / 2, Math.min(W / 2, x)) + W / 2, px = Xs - c[0] - W / 2, py = t0 - c[1] - H / 2;
    const xo = (A * px + B * py) / det + W / 2, yo = (-B * px + A * py) / det + H / 2;
    const q = Math.max(1, Math.min(W - 2, Math.round(xo - 0.5)));
    if (t0 === 0) return { t0, predicted: yo, top_row: o[q] }; // 맨 위 머리카락 줄이 출력 첫 줄에 남았는가
    if (yo < 1.5) return { t0, predicted: yo, top_row: o[q] }; // 경계가 출력 맨 위 근처·위(잘림)면 교차 위치를 잴 수 없다 — 첫 줄 값만 기록
    let r = 0; while (r < H && o[r * W + q] < 120) r++;
    const yc = r === 0 ? 0 : r - 0.5 + (120 - o[(r - 1) * W + q]) / (o[r * W + q] - o[(r - 1) * W + q]);
    return { t0, predicted: yo, measured: yc };
  });
}

test('D081 헤드룸 v3: 맨 위에 닿음·여유 3px·움직이는 머리·두 사람·원본부터 잘림·검출 유실 × 틸트·팬·줌·수동 제외, 1080p·4K — 최종 변환 손실 0(계산 오차만), 가장자리 안, 의도 동작 그대로', () => {
  const rows = [];
  for (const [W, H] of [[1920, 1080], [3840, 2160]]) for (const name of Object.keys(CASES)) {
    const pl = plan(W, H, name, 'nrs-stabilize-3'), r = check(pl, W, H);
    const tilt = pl.excluded.auto.find((x) => x[2] === 'tilt'), pan = pl.excluded.auto.find((x) => x[2] === 'pan'), zoom = pl.excluded.auto.find((x) => x[2] === 'zoom');
    const span = (a, b, d) => { const v = pl.corr.slice(a, b + 1).map((c) => c[d]); return Math.max(...v) - Math.min(...v); };
    const row = { res: `${W}x${H}`, name, zoom: pl.zoom, worst_px: r.worst, at: r.at, edge_px: r.edge, violations: pl.headroom.violations, unknown: pl.headroom.unknown, original_cut: pl.headroom.original_cut, reported: pl.headroom.worst_margin_px, tilt: tilt?.slice(0, 2), pan: pan?.slice(0, 2), zoom_range: zoom?.slice(0, 2) };
    rows.push(row);
    assert.equal(pl.headroom.violations, 0, `${row.res} ${name}: 지킬 수 없는 단위`);
    assert.ok(r.worst >= -HEADROOM_EPS, `${row.res} ${name}: 헤드룸 손실 ${r.worst}px (단위 ${r.at})`);
    assert.ok(r.edge <= 1e-6, `${row.res} ${name}: 원본 화면 밖 ${r.edge}px`);
    assert.equal(pl.headroom.lost_units, 0);
    // 의도 동작: 틸트 구간 세로 보정 상수(고정 크롭)·회전 0, 팬 구간 가로·회전 0, 줌 구간 크기 보정 0, 수동 제외는 가로·회전·크기 0·세로 상수. 줌은 클립 하나(펌핑 없음)
    assert.ok(tilt && pan && zoom, `${name}: 의도 동작 검출 ${JSON.stringify(pl.excluded.auto)}`);
    assert.ok(span(tilt[0], tilt[1], 1) < 1e-6 && pl.corr.slice(tilt[0], tilt[1] + 1).every((c) => c[2] === 0), `${name}: 틸트 구간 세로 보정 변화 ${span(tilt[0], tilt[1], 1)}`);
    assert.ok(pl.corr.slice(pan[0], pan[1] + 1).every((c) => c[0] === 0 && c[2] === 0), `${name}: 팬 구간`);
    assert.ok(pl.corr.slice(zoom[0], zoom[1] + 1).every((c) => c[3] === 0), `${name}: 줌 구간`);
    assert.ok(pl.corr.slice(270, 291).every((c) => c[0] === 0 && c[2] === 0 && c[3] === 0) && span(270, 290, 1) < 1e-6, `${name}: 수동 제외`);
    assert.equal(typeof pl.zoom, 'number');
    // 검출 유실: 2초 안 양쪽 검출로 잇지 못한 단위는 확인 불가 = 머리가 맨 위에 있다고 본다(사람 없음으로 보지 않음)
    if (name === 'lost') assert.ok(pl.headroom.unknown > 0 && pl.heads.every((h) => h.src !== 'absent' && h.top != null) && pl.heads.filter((h) => h.src === 'unknown').every((h) => h.top === 0), '검출 유실을 인물 없음으로 취급');
    if (name === 'cut') assert.ok(pl.headroom.original_cut === N);
  }
  log('v3 최종 변환', rows.map((r) => ({ ...r, worst_px: Math.round(r.worst_px * 1e6) / 1e6, edge_px: Math.round(r.edge_px * 1e6) / 1e6 })));
});

test('D081 헤드룸 픽셀 경계(실제 워프·재표본): v3는 머리 위 경계가 원본 위치보다 위로 가지 않음(1080p·4K, 회전·확대), v2(예전 프로젝트 재현)는 2.16px·4.32px 잘림을 그대로 기록', () => {
  const rows = [];
  for (const [W, H] of [[1920, 1080], [3840, 2160]]) for (const name of ['tiny', 'moving', 'touch', 'roomy']) for (const alg of ['nrs-stabilize-3', 'nrs-stabilize-2']) {
    const pl = plan(W, H, name, alg), r = check(pl, W, H);
    // 가장 나쁜 단위 + 회전·크기 보정이 가장 큰 단위
    const rot = pl.corr.reduce((b, c, i) => (Math.abs(c[2]) + Math.abs(c[3]) > Math.abs(pl.corr[b][2]) + Math.abs(pl.corr[b][3]) ? i : b), 0);
    // v3: 여유가 있으면 회전·크기 보정이 남는다(v2는 머리 정보가 있으면 늘 0 — 재현용 그대로)
    if (name === 'roomy' && alg === 'nrs-stabilize-3') assert.ok(Math.abs(pl.corr[rot][2]) > 1e-3 && Math.abs(pl.corr[rot][3]) > 1e-3, `회전·크기 보정이 남은 단위가 없음 ${pl.corr[rot]}`);
    for (const i of [...new Set([r.at, rot])]) {
      const px = pixelBoundary(pl, i, W, H);
      rows.push({ res: `${W}x${H}`, name, alg, unit: i, rot: pl.corr[i][2], scale: pl.corr[i][3], px });
      for (const e of px) {
        if (e.measured == null) {
          if (alg === 'nrs-stabilize-3') assert.ok(e.predicted >= e.t0 - 1e-6, `${name} ${W}: 식 ${e.predicted} < 원본 ${e.t0}`);
          // 머리가 맨 위: 출력 첫 줄이 원본 0번 줄(250)을 담아야 — 잘리면 아래 줄(200)만 보인다
          if (alg === 'nrs-stabilize-3' && e.t0 === 0) assert.ok(e.top_row >= 240, `${name} ${W}: 맨 위 줄이 잘림(출력 첫 줄 ${e.top_row})`);
          continue;
        }
        assert.ok(Math.abs(e.measured - e.predicted) <= 0.15, `${name} ${alg}: 워프 결과 경계 ${e.measured}가 식 ${e.predicted}와 다름`);
        if (alg === 'nrs-stabilize-3') assert.ok(e.measured >= e.t0 - 0.15 && e.predicted >= e.t0 - 1e-6, `${name} ${W}: 출력 경계 ${e.measured} < 원본 ${e.t0}`);
      }
    }
    if (alg === 'nrs-stabilize-2') assert.ok(Math.abs(r.worst + 0.002 * H) < 1e-3, `v2 재현: ${r.worst}`); // 예전 결과(손실)를 바꾸지 않음
  }
  log('픽셀 경계', rows.map((r) => ({ ...r, px: r.px.map((e) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k, Math.round(v * 1000) / 1000]))) })));
});
