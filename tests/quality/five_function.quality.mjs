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
// 실제 최종 출력 헤드룸(D-083): 인물별, 판정 대상 = 제품이 지키기로 한 머리(수동 경로 head1 = 첫 번째 사람, 자동 검출 경로 = 두 사람). 손실 0이고 미측정 0이어야 합격.
const headroomCheck = (rep, keys) => {
  const v = rep.report.video, bad = [];
  for (const k of keys) {
    const h = v[k].headroom, o = v[k].headroom_output;
    log(`헤드룸 ${k}`, { formula_worst_px: h.formula_worst_px, violations: h.formula_violations, output: { status: o.status, protected: o.protected, ok: o.ok, loss: o.loss, unmeasured: o.unmeasured, worst_margin_px: o.worst_margin_px, reasons: o.reasons }, targets: Object.fromEntries(Object.entries(o.targets).map(([id, t]) => [id, { protected: t.protected, status: t.status, ok: t.ok, loss: t.loss, max_loss_px: t.max_loss_px, unmeasured: t.unmeasured_ranges, by_method: t.by_method, worst: t.worst_margin_px, agree: t.method_agreement_px, not_in_source: t.not_in_source }])) });
    if (!(h.formula_worst_px >= -1e-6 && h.formula_violations === 0)) bad.push(`${k} 변환식 ${h.formula_worst_px}`);
    if (o.status !== 'pass') bad.push(`${k} 실제 출력 픽셀 ${o.status} ${JSON.stringify({ loss: o.loss, unmeasured: o.unmeasured, reasons: o.reasons })}`);
  }
  return bad;
};
test('품질: 다섯 기능 — 실제 최종 출력 헤드룸(인물별: 머리 위 닿음·작은 여백·원본부터 잘림·움직임·두 사람·검출 유실, 변환식·픽셀 따로)', { skip }, () => {
  const bad = headroomCheck(R, ['all', 'all-audio', 'all-dn', 'all-wb', 'all-expo', 'only_stab', 'all_autoheads']);
  const a = R.report.renders.all_autoheads.headroom;
  log('자동 검출 경로', { auto: a.auto, unknown: a.unknown, limited: a.limited });
  assert.ok(a.unknown > 0 && a.auto > 0, '두 사람 검출 + 유실 구간이 실제로 쓰임');
  assert.deepEqual(bad, [], bad.join(' / '));
});
test('품질: 다인물 높이 교차 — 두 번째 사람이 가장 위·원본부터 잘림, 실제 최종 출력 헤드룸(인물별)', { skip }, () => {
  const bad = headroomCheck(X, ['all', 'all-dn', 'all_autoheads']);
  const p2 = X.report.video.all.headroom_output.targets.p2;
  log('수동 경로의 두 번째 사람(head1 밖 — 판정 대상 아님, 참고)', { status: p2.status, loss: p2.loss, max_loss_px: p2.max_loss_px, unmeasured: p2.unmeasured_ranges });
  assert.deepEqual(bad, [], bad.join(' / '));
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
