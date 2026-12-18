// D-081 다섯 효과 통합 품질 시험(정답을 아는 합성 자료 — tools/integ-synth.mjs). 실제 화질·음질 판정이 아니다.
// 실제 학습형 분리(DeepFilterNet3) + 노이즈 v2 + WB v3(인물 우선) + 노출 v3(+1.2EV 어두운 얼굴) + 흔들림 v3(heads_absent:false, 머리 보호 마스크 head1).
// 통과 기준은 제품 목표와 엔진의 기존 경고 문턱에서 정했다(결과를 보고 넓히지 않음). 이 파일은 일반 회귀(동기·시간축·미리보기=렌더 등)이고,
// 자음 보존·프레임별 품질·실제 출력 헤드룸 같은 필수 품질 기준은 npm run test:quality(tests/quality/)에서 판정한다(D-082). 실제 녹음 평가는 tools/integ-eval.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { decodePcm } from '../engine/pcm.mjs';
import { previewAudio } from '../engine/preview.mjs';
import { loadProject, saveProject } from '../engine/project_store.mjs';
import { findDeepFilter } from '../engine/separation.mjs';
import { previewChainFrame } from '../engine/video_render.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { evaluateSynth } from '../tools/integ-synth.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-d081-'));
process.env.NRS_SEPARATION_CACHE ??= path.join(dir, 'sepcache');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const log = (k, v) => console.log(`  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const skip = findDeepFilter() ? false : 'DeepFilterNet3 실행 파일 없음(app/bin/deep-filter.exe) — 실제 분리 통합 시험 미실행(미완료)';

let R = null;
before(async () => { if (!skip) R = await evaluateSynth(path.join(dir, 'cfr'), { W: 320, H: 180, N: 100, pictures: false, log: () => {}, keep: true }); });

test('D173 흔들림 v4 통합 — 머리끝·의도한 틸트 보존, 잔떨림 감소와 원본 유지', { skip }, async () => {
  const { report: r, outs } = await evaluateSynth(path.join(dir, 'v4'), {
    W: 320, H: 180, N: 100, stabV4: true, variants: 'headroom', pictures: false, log: () => {}, keep: true,
  });
  assert.equal(R.report.settings.stab.algorithm, 'nrs-stabilize-3');
  assert.ok(r.source.unchanged);
  assert.ok(r.analysis.fails <= 5);
  for (const k of ['all', 'all-dn', 'all_autoheads']) {
    const { plan } = outs[k], v = r.video[k];
    assert.equal(plan.algorithm, 'nrs-stabilize-4');
    assert.equal(r.renders[k].frames, 100);
    assert.ok(r.renders[k].ideal_plan_same);
    assert.equal(plan.headroom.rule, 'head_inside');
    assert.equal(plan.headroom.cut_units, 0, k);
    assert.ok(Number.isFinite(plan.headroom.min_top_px) && plan.headroom.min_top_px >= 0, k);
    assert.ok(v.headroom.pixel_measured_frames >= 30);
    assert.ok(Math.abs(v.intent.tilt_ratio_over_zoom - 1) <= 0.02, k);
    const { x, y } = v.shake_residual_px;
    assert.ok(x.output < x.source, k);
    if (k === 'all_autoheads') {
      // 검출이 끊긴 구간은 머리끝이 맨 위라고 가정하여 세로 보정을 제한한다.
      assert.equal(plan.headroom.unknown, 30);
      assert.ok(y.output <= y.source, k);
    } else assert.ok(y.output < y.source, k);
    log(k + ' v4 잔떨림(px)', { x, y });
  }
  assert.ok(r.video.denoise_detail_retention >= 0.85);
});

test('D081 통합(영상): 머리 위 경계·의도 동작(최종 렌더), 잔상·대비, 얼굴 디테일·잡음, 깜빡임, 피부색, 새 잘림 — 전체·단독·하나씩 끔', { skip }, () => {
  const { report: r } = R, v = r.video, all = v.all;
  log('렌더', Object.fromEntries(Object.entries(r.renders).map(([k, x]) => [k, { ms: x.ms, warnings: x.warnings, excluded: x.excluded?.auto, headroom: x.headroom && { limited: x.headroom.limited, violations: x.headroom.violations, worst: x.headroom.worst_margin_px } }])));
  log('영상 지표(평균)', Object.fromEntries(Object.entries(v).filter(([, x]) => x?.summary).map(([k, x]) => [k, { ...Object.fromEntries(Object.entries(x.summary).map(([a, b]) => [a, b?.mean])), flicker: x.flicker_std }])));
  log('최악 프레임(전체)', all.worst);
  log('헤드룸·의도 동작(전체)', { ...all.headroom, top_frames: all.headroom.top_frames.length, intent: all.intent, denoise_detail_retention: v.denoise_detail_retention });
  assert.ok(r.source.unchanged, '원본 SHA-256');
  assert.ok(r.analysis.fails <= 5, `흔들림 분석 실패 ${r.analysis.fails}/${r.analysis.units} — 흔들림·의도 동작 시험이 뜻이 없음`);
  for (const [k, x] of Object.entries(r.renders)) {
    assert.equal(x.frames, 100, `${k} 프레임 수`);
    if (x.headroom) { assert.equal(x.headroom.violations, 0, k); assert.ok(x.ideal_plan_same, `${k}: 깨끗한 원본과 흔들림 계획이 다름`); }
  }
  // 머리 위 경계: 최종 변환 식(계산 오차만) + 최종 렌더 픽셀(측정 정밀도 0.15px — tests/headroom_v3.test.mjs와 같음)
  for (const k of ['all', 'only_stab', 'all-dn', 'all-expo', 'all-wb']) {
    assert.ok(v[k].headroom.formula_worst_px >= -1e-6, `${k}: 식 ${v[k].headroom.formula_worst_px}`);
    assert.ok(v[k].headroom.pixel_measured_frames >= 30 && v[k].headroom.pixel_worst_margin_px >= -0.15, `${k}: 픽셀 ${JSON.stringify(v[k].headroom)}`);
  }
  // 의도 동작: 진짜 움직임 프레임(틸트 31~50·팬 61~75·줌 86~99)을 덮고(0.4초 창 판정의 시작 지연 2프레임 = 80ms까지), 틸트 동안 출력 머리 이동 = 원본 이동 × 확대
  const det = all.intent.detected, cover = (kind, [a, b]) => det.some(([s, e, k]) => k === kind && s <= a + 2 && e >= b - 2);
  for (const kind of ['tilt', 'pan', 'zoom']) assert.ok(cover(kind, r.spec.truth[kind]), `${kind} 판정 ${JSON.stringify(det)}`);
  assert.ok(Math.abs(all.intent.tilt_ratio_over_zoom - 1) <= 0.02, `틸트 보존 ${all.intent.tilt_ratio_over_zoom}`);
  // 잔상: 이전 자리 오차가 잡음 원본 기준선보다 0.3코드 넘게 커지지 않음(휘도·색), 저대비 휘도 물체 대비 ≥ 0.9
  for (const k of ['objL_trail', 'objC_trail']) assert.ok(Math.abs(all.summary[k].mean - v.source.summary[k].mean) <= 0.3, `${k} ${all.summary[k].mean} / 기준선 ${v.source.summary[k].mean}`);
  assert.ok(all.summary.objL_contrast.mean >= 0.9, `휘도 물체 대비 ${all.summary.objL_contrast.mean}`);
  // 얼굴: 노이즈가 디테일 ≥ 85% 남기고 밝힌 얼굴 잡음을 ≥ 15% 줄임, 깜빡임(얼굴 평균 오차 표준편차) ≤ 0.5코드
  assert.ok(v.denoise_detail_retention >= 0.85, `디테일 ${v.denoise_detail_retention}`);
  assert.ok(all.summary.face_noise.mean <= 0.85 * v['all-dn'].summary.face_noise.mean, `얼굴 잡음 ${all.summary.face_noise.mean} / 노이즈 끔 ${v['all-dn'].summary.face_noise.mean}`);
  assert.ok(v.only_expo.summary.face_noise.mean > v.source.summary.face_noise.mean, '밝히기로 잡음이 커지는 경우(시험 조건)');
  assert.ok(r.renders.only_expo.warnings.includes('NOISE_AMPLIFIED'), '밝히기 잡음 경고');
  assert.ok(all.flicker_std <= 0.5, `깜빡임 ${all.flicker_std}`);
  // 피부색(WB + 노출): 엔진 FACE_COLOR_SHIFT 문턱 — 색상 ≤ 8°, 채도 비 0.8~1.3. 새 잘림: COMBINED_NEW_CLIP 문턱(화면 0.5%·얼굴 1%)
  for (const k of ['all', 'all-dn', 'only_wb', 'only_expo']) {
    const s = v[k].summary;
    assert.ok(Math.abs(s.face_hue_vs_src.mean) <= 8 && Math.abs(v[k].worst.face_hue_vs_src.v) <= 8, `${k} 색상 ${s.face_hue_vs_src.mean}`);
    assert.ok(s.face_chroma_ratio_vs_src.min >= 0.8 && s.face_chroma_ratio_vs_src.max <= 1.3, `${k} 채도 비 ${JSON.stringify(s.face_chroma_ratio_vs_src)}`);
  }
  for (const [k, x] of Object.entries(r.renders)) if (x.combo) assert.ok(x.combo.new <= 0.5 && (x.combo.face?.new_clipped_pct ?? 0) <= 1, `${k} 새 잘림 ${JSON.stringify(x.combo)}`);
});

test('D081 통합(영상): 색만 다른 2표본 폭 저대비 막대(4코드 = 잡음 2σ)의 대비 ≥ 85%(노이즈 공간 색 필터 + 흔들림 재표본 후)', { skip }, () => {
  const v = R.report.video;
  log('색 막대 대비', Object.fromEntries(Object.entries(v).filter(([, x]) => x?.summary).map(([k, x]) => [k, x.summary.objC_contrast])));
  assert.ok(v.all.summary.objC_contrast.mean >= 0.85, `색 막대 대비 ${v.all.summary.objC_contrast.mean}`);
});

test('D081 통합(음성): 실제 분리 — 원본·분리만·분리+후처리·다섯 효과 — 동기(지연·표본 수·CH2), 쉼 잡음 감소, 유성음 잔여, 어미·작은 말 보존', { skip }, () => {
  const a = R.report.audio;
  log('음성 구간별(정답 기준)', a.classes);
  log('지연·표본 수', { lags: a.lags_samples, samples: a.samples, ch2_unchanged: a.ch2_unchanged, listened: a.listened });
  for (const [k, l] of Object.entries(a.lags_samples)) assert.ok(l.every((x) => Math.abs(x) <= 1), `${k} 지연 ${l}`);
  assert.ok(Object.values(a.samples).every((n) => n === a.samples.orig), '표본 수');
  assert.ok(a.ch2_unchanged, '처리하지 않은 CH2가 바뀜');
  const c = a.classes.all5;
  assert.ok(c.pauses.reduction_db >= 6, `쉼 잡음 감소 ${c.pauses.reduction_db}dB`);
  assert.ok(c.voiced.residual_db <= c.voiced.input_residual_db - 3, `유성음 잔여 ${c.voiced.residual_db} / 입력 ${c.voiced.input_residual_db}`);
  assert.ok(c.tails.gain_vs_voiced_db >= -3, `어미 ${c.tails.gain_vs_voiced_db}dB`);
  assert.ok(c.quiet.gain_vs_voiced_db >= -6, `작은 말 ${c.quiet.gain_vs_voiced_db}dB`);
});

// 합성 자음 기준(유성음 대비 −6dB 이내)은 todo였다 — 실패해도 명령이 성공해 합격처럼 보였다. D-082에서 필수 품질 시험으로 옮김:
// tests/quality/five_function.quality.mjs (npm run test:quality — 기준 미달이면 실패로 끝난다). 기준은 그대로.

test('D081 통합: 미리보기 = 렌더(영상 프레임·음성 표본), 저장·재열기 같은 설정', { skip }, async () => {
  const { outs, info, f } = R, p = outs.all.p;
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-i', outs.all.out, '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'], { binary: true });
  for (const n of [5, 45, 90]) assert.ok((await previewChainFrame(p, n, { info })).out.equals(r.stdout.subarray(n * f.frameSize, (n + 1) * f.frameSize)), `프레임 ${n}: 미리보기 ≠ 렌더`);
  const pv = await previewAudio(p, { start: 1, duration: 2, outDir: path.join(dir, 'pva') }), q = (await decodePcm(pv.files.processed)).channels[0], o = (await decodePcm(outs.all.out)).channels[0];
  const off = Math.round(pv.start * pv.sample_rate);
  let md = 0; for (let i = 0; i < q.length; i++) md = Math.max(md, Math.abs(q[i] - o[off + i]));
  assert.ok(md <= 2 ** -22, `미리듣기 ≠ 렌더 ${md}`);
  const pf = path.join(dir, 'p.json'); saveProject(p, pf);
  assert.deepEqual(loadProject(pf).clips[0].filters, JSON.parse(JSON.stringify(p.clips[0].filters)));
  assert.deepEqual(loadProject(pf).masks, JSON.parse(JSON.stringify(p.masks)));
});

test('D081 통합(VFR · 영상 1.5초·음성 1.8초 시작 · 44.1kHz): 프레임 PTS·음성 시각·헤드룸·의도 동작 그대로', { skip }, async () => {
  const r = await evaluateSynth(path.join(dir, 'vfr'), { W: 320, H: 180, N: 100, vfr: true, vStart: 1.5, aStart: 1.8, sr: 44100, variants: 'light', pictures: false, log: () => {} });
  log('VFR', Object.fromEntries(Object.entries(r.renders).map(([k, x]) => [k, { ts: x.timestamps, audio: x.audio && { start: x.audio.output_start_seconds, err: x.audio.start_error_seconds, samples: [x.audio.samples_source, x.audio.samples_output] } }])));
  for (const [k, x] of Object.entries(r.renders)) {
    assert.ok(x.timestamps.max_error_seconds <= 0.000501 && x.timestamps.frames === 100, `${k} PTS`);
    if (x.audio) assert.ok(x.audio.start_error_seconds <= x.audio.tolerance_seconds && x.audio.samples_output === x.audio.samples_source, `${k} 음성`);
  }
  assert.ok(r.video.all.headroom.formula_worst_px >= -1e-6 && r.video.all.headroom.pixel_worst_margin_px >= -0.15, JSON.stringify(r.video.all.headroom));
  assert.ok(r.source.unchanged);
});

// D-084: 실제 최종 출력 헤드룸은 장면의 인물 전부를 판정한다(수동 경로도). 같은 판정 호출(evaluateSynth의 outputHeadroom)로 실제 렌더 디코드 프레임의
// 메모리 사본에서 두 번째 사람만 머리 위 여유 + 3px 잘면 전체 실패여야 한다(예전에는 수동 경로가 첫 번째 사람만 판정해 합격으로 남았다)
test('D084 통합: 수동 경로 실제 출력 — 모든 인물 판정, 두 번째 사람만 잘린 메모리 사본은 전체 실패', { skip }, async () => {
  const v = R.report.video, ids = R.spec.people.map((p) => p.id);
  for (const k of Object.keys(v).filter((x) => v[x]?.headroom_output)) assert.ok(v[k].headroom_output.all_people && JSON.stringify(v[k].headroom_output.people) === JSON.stringify(ids), k);
  const o = R.outs.all, frames = await R.decode(o.out), W = R.f.width, H = R.f.height;
  const same = R.outputHeadroom(frames, o.plan), hit = [10, 11, 12].filter((n) => same.targets.p2.rows[n].status === 'ok');
  assert.ok(hit.length >= 2);
  // 흔들림 보정이 머리 위 여유를 남긴다(이 렌더 ≈6.5px) — 실제 손실이 되려면 그 여유 + 3px 넘게 올려야 한다
  const lift = (n) => Math.ceil(same.targets.p2.rows[n].measured - same.targets.p2.rows[n].src_top) + 3;
  for (const n of hit) { const p = frames[n].subarray(0, W * H), y0 = Uint8Array.from(p), d = lift(n); for (let y = 0; y < H; y++) for (let x = 0; x < Math.round(0.35 * W); x++) p[y * W + x] = y0[Math.min(H - 1, y + d) * W + x]; }
  const h = R.outputHeadroom(frames, o.plan);
  log('두 번째 사람만 여유+3px(수동 경로)', { lift: hit.map(lift), status: h.status, p2: h.targets.p2.loss });
  assert.equal(h.status, 'fail');
  assert.deepEqual(h.targets.p2.loss, hit);
});
