// 필수 품질 기준(D-082) — 일반 회귀(npm test)와 따로: `npm run test:quality`(tools/quality-gate.mjs).
// 실제 학습형 분리 엔진(DeepFilterNet3, 연구용·기본 꺼짐)과 네 영상 효과를 켠 결과가 사용자 목표 기준을 지키는지 본다. todo·건너뜀 없이
// 기준을 못 지키면 실패한다. 엔진이 없으면 이 파일의 시험은 건너뛰고, 실행기는 '미실행'(합격 아님)으로 0이 아닌 코드로 끝낸다.
// 합성 자료(정답을 아는 신호) — 실제 녹음·촬영 품질 판정은 아니다(그건 tools/integ-eval.mjs + 사람 청취·시청).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { processAudio } from '../../engine/audio.mjs';
import { SR, steadyNoise } from '../../engine/fixtures.mjs';
import { dfnSeparate, findDeepFilter } from '../../engine/separation.mjs';
import { classMetrics, pauseLevel, resampleTo, speechMaterial } from '../../tools/consonant-diag.mjs';
import { SYNTH_SETTINGS, evaluateSynth } from '../../tools/integ-synth.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-quality-'));
process.env.NRS_SEPARATION_CACHE ??= path.join(dir, 'sepcache');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const log = (k, v) => console.log(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const skip = findDeepFilter() ? false : 'DeepFilterNet3 실행 파일 없음 — 품질 기준 미실행(미검증)';

// 음성 기준(사용자 목표 — 자음·어미·작은 말 보존 + 실제 잡음 감소). 말 성분 투영 이득을 유성음 대비로(전체 음량 변화와 자음의 상대 손상을 구분)
const GATES = { fricatives: -6, bursts: -6, aspirations: -6, tails: -3, quiet: -6 };
async function chain(material, sr) {
  const m = speechMaterial(material, 20), nz = steadyNoise(20, { level: 0.02, hum: 0.004 }); // 20초 — 자음 표본 수를 늘림(8초는 v3 파열음 1개뿐)
  const s = await resampleTo(m.s, sr), x = await resampleTo(Float32Array.from(m.s, (v, i) => v + nz[i]), sr);
  const np = m.pauses.find(([a, b]) => b - a >= 0.25);
  // 다섯 기능 전체와 같은 음성 설정(tools/integ-synth.mjs SYNTH_SETTINGS — 렌더·미리듣기와 같은 processAudio)
  const params = { ...SYNTH_SETTINGS.audio, channels: undefined, noise_profile: np && { start_sec: np[0], end_sec: np[1] } };
  const sep = await dfnSeparate(x, sr);
  const y = processAudio([x], sr, params, { separations: [sep] }).channels[0];
  return { m: classMetrics(y, s, m.marks, sr), pause_reduction_db: pauseLevel(y, x, m.pauses, sr) };
}
for (const [material, sr, why] of [['v2', SR, '대역 잡음 자음(기존 통합 시험 자료)'], ['v3', SR, '성도 공명·모음 전이 자음'], ['v3', 44100, '성도 공명 자음 + 44.1kHz 원본(엔진 앞뒤 리샘플)']]) {
  test(`품질: 음성 보존 — ${material}@${sr} ${why}: 자음·어미·작은 말 유성음 대비 기준 안, 쉼 잡음 ≥ 6dB 감소`, { skip }, async () => {
    const r = await chain(material, sr);
    log(`${material}@${sr}`, { ...Object.fromEntries(Object.entries(r.m).map(([k, v]) => [k, { proj_db: v.proj_db, vs_voiced: v.proj_vs_voiced_db, n: v.n }])), pause_reduction_db: r.pause_reduction_db });
    const fails = Object.entries(GATES).filter(([k, g]) => r.m[k] && !(r.m[k].proj_vs_voiced_db >= g)).map(([k, g]) => `${k} ${r.m[k].proj_vs_voiced_db}dB < ${g}dB`);
    assert.ok(r.pause_reduction_db >= 6, `쉼 잡음 감소 ${r.pause_reduction_db}dB`);
    assert.deepEqual(fails, [], `기준 미달: ${fails.join(', ')}`);
  });
}

// 영상 + 전체: 실제 최종 출력의 헤드룸(식·픽셀), 프레임별 잔상·대비·디테일(평균에 묻히지 않게)
let R = null, X = null;
before(async () => {
  if (skip) return;
  R = await evaluateSynth(path.join(dir, 'synth'), { W: 320, H: 180, N: 100, pictures: false, log: () => {}, keep: true });
  // 다인물 높이 교차(D-083): 두 번째 사람이 일어서 첫 번째보다 위로, 틸트 뒤에는 원본부터 화면 위로 잘림 — 헤드룸만(전체·노이즈 끔·자동 검출)
  X = await evaluateSynth(path.join(dir, 'cross'), { W: 320, H: 180, N: 100, crossing: true, variants: 'headroom', metrics: false, pictures: false, log: () => {}, keep: true });
});
// 실제 최종 출력 헤드룸: 인물별, 판정 대상 = 장면의 인물 전부(D-084 — 수동 경로도 두 번째 사람 포함). 한 명이라도 손실이면 실패, 화면 안에서 못 잰 인물·프레임이 있으면 미측정.
// 흔들림을 켠 모든 제품 조합(기준선용 base_* 렌더 제외)을 본다.
const headroomCheck = (rep) => {
  const v = rep.report.video, bad = [], ids = rep.spec.people.map((p) => p.id);
  const keys = Object.keys(v).filter((k) => v[k]?.headroom_output && !k.startsWith('base_'));
  for (const k of keys) {
    const h = v[k].headroom, o = v[k].headroom_output;
    log(`헤드룸 ${k}`, { formula_worst_px: h.formula_worst_px, violations: h.formula_violations, output: { status: o.status, all_people: o.all_people, ok: o.ok, loss: o.loss, unmeasured: o.unmeasured, not_in_source: o.not_in_source, worst_margin_px: o.worst_margin_px, reasons: o.reasons }, targets: Object.fromEntries(Object.entries(o.targets).map(([id, t]) => [id, { status: t.status, ok: t.ok, loss: t.loss, max_loss_px: t.max_loss_px, unmeasured: t.unmeasured_ranges, not_in_source: t.not_in_source_ranges, by_method: t.by_method, worst: t.worst_margin_px, agree: t.method_agreement_px }])) });
    assert.ok(o.all_people && JSON.stringify(o.people) === JSON.stringify(ids), `${k}: 장면 인물 전부를 재지 않음 ${JSON.stringify(o.people)}`);
    if (!(h.formula_worst_px >= -1e-6 && h.formula_violations === 0)) bad.push(`${k} 변환식 ${h.formula_worst_px}`);
    if (o.status !== 'pass') bad.push(`${k} 실제 출력 픽셀 ${o.status} ${JSON.stringify({ loss: o.loss, unmeasured: o.unmeasured, reasons: o.reasons })}`);
    // 검증기 오탐 점검: 변환식 그대로 warp한 깨끗한 원본에서는 손실이 없어야(있으면 측정 결함 — 실제 출력 손실 판정을 믿을 수 없음)
    const gc = v[k].headroom_geometry_check;
    if (!gc || gc.loss.length) bad.push(`${k} 검증기 오탐 점검 ${gc ? JSON.stringify(gc.loss) : '없음'}`);
  }
  return { bad, keys };
};
test('품질: 다섯 기능 — 실제 최종 출력 헤드룸(모든 인물: 머리 위 닿음·작은 여백·원본부터 잘림·움직임·검출 유실, 변환식·픽셀 따로)', { skip }, () => {
  const { bad, keys } = headroomCheck(R);
  assert.ok(['all', 'all-audio', 'all-dn', 'all-wb', 'all-expo', 'only_stab', 'all_autoheads'].every((k) => keys.includes(k)), JSON.stringify(keys));
  const a = R.report.renders.all_autoheads.headroom;
  log('자동 검출 경로', { auto: a.auto, unknown: a.unknown, limited: a.limited });
  assert.ok(a.unknown > 0 && a.auto > 0, '두 사람 검출 + 유실 구간이 실제로 쓰임');
  assert.deepEqual(bad, [], bad.join(' / '));
});
test('품질: 다인물 높이 교차 — 두 번째 사람이 가장 위·원본부터 잘림, 실제 최종 출력 헤드룸(모든 인물)', { skip }, () => {
  const { bad } = headroomCheck(X);
  assert.deepEqual(bad, [], bad.join(' / '));
});
// 같은 판정 경로(evaluateSynth의 outputHeadroom)로 실제 렌더 디코드 프레임의 메모리 사본에 두 번째 사람만 손상 → 실패해야(수동 경로 'all')
test('품질: 판정 경로 확인 — 수동 경로 실제 출력에서 두 번째 사람만 잘린 사본은 전체 실패', { skip }, async () => {
  const o = R.outs.all, frames = await R.decode(o.out), f = R.f, W = f.width, H = f.height, x1 = Math.round(0.35 * W);
  const same = R.outputHeadroom(frames, o.plan);
  assert.equal(JSON.stringify(same.loss), JSON.stringify(R.report.video.all.headroom_output.loss), '보고서와 같은 호출');
  const hit = [10, 11, 12].filter((n) => same.targets.p2.rows[n].status === 'ok');
  assert.ok(hit.length >= 2, '손상 넣을 프레임에서 두 번째 사람이 정상 측정');
  // 흔들림 보정이 머리 위 여유를 남긴다(이 렌더 ≈6.5px) — 실제 손실이 되려면 그 여유 + 3px 넘게 올려야 한다
  const lift = (n) => Math.ceil(same.targets.p2.rows[n].measured - same.targets.p2.rows[n].src_top) + 3;
  for (const n of hit) { const p = frames[n].subarray(0, W * H), y0 = Uint8Array.from(p), d = lift(n); for (let y = 0; y < H; y++) for (let x = 0; x < x1; x++) p[y * W + x] = y0[Math.min(H - 1, y + d) * W + x]; }
  const h = R.outputHeadroom(frames, o.plan);
  log('두 번째 사람만 여유+3px', { lift: hit.map(lift), status: h.status, loss: h.loss, p1: h.targets.p1.loss, p2: h.targets.p2.loss });
  assert.equal(h.status, 'fail');
  assert.deepEqual(h.targets.p2.loss, hit);
  assert.deepEqual(h.targets.p1.loss, same.targets.p1.loss);
});
test('품질: 다섯 기능 — 프레임별 잔상(휘도·색차, 상쇄 없는 지표)·대비·디테일, 전체·단독·하나씩 끔·자동 검출 각각의 기준선과', { skip }, () => {
  const v = R.report.video, bad = [];
  for (const [name, { baseline, gates, why }] of Object.entries(v.frame_gates_by_variant)) {
    if (!gates) { bad.push(`${name}: 기준선 ${baseline} 없음(${why})`); continue; }
    log(`프레임별 ${name} (기준선 ${baseline})`, Object.fromEntries(Object.entries(gates).map(([k, x]) => [k, { status: x.status, valid: `${x.valid}/${x.frames}`, range: x.valid_range, bad: x.bad, run: x.longest_run, ranges: x.ranges, worst5: x.worst5, thr: x.threshold, unmeasured: x.unmeasured_ranges, why: x.unmeasured_reasons }])));
    for (const [k, x] of Object.entries(gates)) if (x.status !== 'pass') bad.push(`${name}.${k}=${x.status}${x.ranges.length ? ` ${JSON.stringify(x.ranges)}` : ''}`);
  }
  assert.ok(Object.keys(v.frame_gates_by_variant).length >= 7, '노이즈를 켠 조합 전부');
  assert.deepEqual(bad, [], bad.join(', '));
});
test('품질: 다섯 기능 — 의도 동작(틸트·팬·줌) 보정 안 함, 수동 제외 구간', { skip }, () => {
  const v = R.report.video;
  // 의도 동작은 보정하지 않았다(틸트 이동 보존, 팬·줌 구간 그 성분 0), 수동 제외 12~18은 가로·회전·크기 0·세로 상수(헤드룸 오프셋만)
  assert.ok(Math.abs(v.all.intent.tilt_ratio_over_zoom - 1) <= 0.02, `틸트 ${v.all.intent.tilt_ratio_over_zoom}`);
  const pl = R.outs.all.plan, det = pl.excluded.auto, seg = (kind) => det.find((x) => x[2] === kind);
  for (const [kind, dims] of [['pan', [0, 2]], ['zoom', [3]], ['tilt', [2]]]) { const s = seg(kind); assert.ok(s, `${kind} 판정 없음`); assert.ok(pl.corr.slice(s[0], s[1] + 1).every((c) => dims.every((d) => c[d] === 0)), `${kind} 구간 보정`); }
  const man = pl.corr.slice(12, 19), dy = man.map((c) => c[1]);
  assert.ok(man.every((c) => c[0] === 0 && c[2] === 0 && c[3] === 0) && Math.max(...dy) - Math.min(...dy) < 1e-6, `수동 제외 ${JSON.stringify(man)}`);
});
