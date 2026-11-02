// avsync_pts.mjs의 양성/음성 대조(Codex 재검토 S1). 원 시험 파일은 읽기만 하고, 대조 파일은 out/avsync_controls/에 만든다(.gitignore).
// 각 대조에 기대 판정(pass/fail)을 정해 두고, 새 검사(avsync_pts)와 1판 검사(avsync_check)를 같이 돌려 어느 쪽이 무엇을 놓치는지 남긴다.
// 사용: node avsync_controls.mjs  → out/avsync_controls/report.json, 기대와 다른 판정이 하나라도 있으면 종료 코드 1
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { requireTool } from '../../../engine/tools.mjs';
import { sha256File } from '../../../engine/hash.mjs';
import { avsyncPts } from './avsync_pts.mjs';
import { avsync as avsyncV1 } from './avsync_check.mjs';

const SRC = path.resolve(import.meta.dirname, '..', 'media', 'avsync_720p_flash_beep.mov');
const OUT = path.join(import.meta.dirname, 'out', 'avsync_controls');
fs.mkdirSync(OUT, { recursive: true });

const ff = (args) => new Promise((resolve, reject) => {
  const p = spawn(requireTool('ffmpeg'), ['-v', 'error', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr.on('data', (d) => (err += d));
  p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(err.slice(-400)))));
});

// expect: 새 검사가 내야 할 판정. 영상은 모두 stream copy(같은 프레임), 음성만 바꾸거나 시각만 옮긴다.
const CONTROLS = [
  { name: 'orig_copy', expect: 'pass', what: '원본 그대로 다시 담기(stream copy)', out: 'orig_copy.mov', args: (o) => ['-i', SRC, '-map', '0', '-c', 'copy', o] },
  { name: 'audio_late_120ms', expect: 'fail', what: '음성만 +120ms 늦게 시작(Codex 대조와 같은 방법)', out: 'audio_late_120.mov', args: (o) => ['-i', SRC, '-itsoffset', '0.120', '-i', SRC, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', o] },
  { name: 'audio_early_120ms', expect: 'fail', what: '영상만 +120ms 늦게 시작(= 음성이 120ms 이름)', out: 'audio_early_120.mov', args: (o) => ['-itsoffset', '0.120', '-i', SRC, '-i', SRC, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', o] },
  { name: 'audio_late_1p5ms', expect: 'fail', what: '음성만 +1.5ms(허용치 1ms 바로 바깥)', out: 'audio_late_1p5.mov', args: (o) => ['-i', SRC, '-itsoffset', '0.0015', '-i', SRC, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', o] },
  { name: 'both_start_500ms', expect: 'pass', what: '두 스트림 모두 0.5초에서 시작(시작 PTS가 0이 아님, 상대 정렬 그대로)', out: 'both_start_500.mkv', args: (o) => ['-i', SRC, '-map', '0', '-c', 'copy', '-output_ts_offset', '0.5', o] },
  { name: 'aac_mp4_editlist', expect: 'pass', what: '음성 AAC 재인코드 MP4(priming을 편집 목록으로 가림)', out: 'aac_editlist.mp4', args: (o) => ['-i', SRC, '-map', '0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', o] },
  { name: 'aac_mp4_no_editlist', expect: 'fail', what: 'AAC MP4, 편집 목록 끔(priming 1024표본이 앞에 남음)', out: 'aac_no_editlist.mp4', args: (o) => ['-i', SRC, '-map', '0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-use_editlist', '0', o] },
  { name: 'audio_gap_200ms_mid', expect: 'fail', what: '5초 뒤 음성 PTS에 200ms 공백(표본 수는 그대로)', out: 'audio_gap_200.mkv', args: (o) => ['-i', SRC, '-map', '0', '-c:v', 'copy', '-af', "asetpts='if(gte(T,5),PTS+0.2/TB,PTS)'", '-c:a', 'pcm_s16le', o] },
  { name: 'missing_beep', expect: 'fail', what: '5.005초 삐 하나를 무음으로(사건 누락)', out: 'missing_beep.mov', args: (o) => ['-i', SRC, '-map', '0', '-c:v', 'copy', '-af', "volume=enable='between(t,4.9,5.2)':volume=0", '-c:a', 'pcm_s16le', o] },
  { name: 'drift_0p1pct', expect: 'fail', what: '음성 0.1% 빠르게(긴 구간 드리프트, 9초에 약 −9ms)', out: 'drift.mov', args: (o) => ['-i', SRC, '-map', '0', '-c:v', 'copy', '-af', 'asetrate=48048,aresample=48000', '-c:a', 'pcm_s16le', o] },
];

const before = await sha256File(SRC);
const rows = [];
for (const c of CONTROLS) {
  const o = path.join(OUT, c.out);
  await ff(c.args(o));
  const v2 = await avsyncPts(o);
  const v2ref = await avsyncPts(o, { ref: SRC });
  let v1;
  try { const r = await avsyncV1(o); v1 = { flashes: r.flashes, beeps: r.beeps, max_abs_ms: r.max_abs_ms, would_pass: r.flashes > 0 && r.flashes === r.beeps && r.offsets_ms.length === r.flashes && r.max_abs_ms <= 1 }; } catch (e) { v1 = { error: e.message.slice(0, 200), would_pass: false }; }
  const got = v2.pass ? 'pass' : 'fail', gotRef = v2ref.pass ? 'pass' : 'fail';
  rows.push({ name: c.name, what: c.what, expect: c.expect, v2: got, v2_vs_ref: gotRef, ok: got === c.expect && gotRef === c.expect, v1_would_pass: v1.would_pass, v1, v2_detail: { start_diff_ms: v2.start_diff_ms, flashes: v2.flashes, beeps: v2.beeps, median_ms: v2.median_ms, max_abs_ms: v2.max_abs_ms, drift_ms_per_min: v2.drift_ms_per_min, audio_gaps: v2.audio?.gaps, fail_reasons: v2.fail_reasons, max_abs_delta_vs_ref_ms: v2ref.max_abs_delta_vs_ref_ms } });
  console.log(`${c.name.padEnd(22)} 기대 ${c.expect} → 새 검사 ${got}/원본대비 ${gotRef} | 1판 ${v1.would_pass ? 'pass' : 'fail'} (${v1.max_abs_ms ?? v1.error}) | ${v2.fail_reasons.join('; ')}`);
}
const report = { src: SRC, src_sha256: before, src_unchanged: (await sha256File(SRC)) === before, tol_ms: 1, at: new Date().toISOString(), all_ok: rows.every((r) => r.ok), rows };
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
console.log(`전체 ${rows.filter((r) => r.ok).length}/${rows.length} 기대대로, 원본 불변 ${report.src_unchanged}`);
process.exitCode = report.all_ok && report.src_unchanged ? 0 : 1;
