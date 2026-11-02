// 공급자 시간축 계약 시험(Codex 재검토 S4). 별도 sidecar 프로세스를 띄워 실제 프로토콜로 확인한다.
// - avsync_controls.mjs가 만든 대조 파일(음성 +120ms·영상 +120ms·양쪽 0.5초 시작·중간 공백)과 원 시험 파일
// - 기대: 프레임 수 = 실제 영상 프레임 수(300), 미디어 표본 s의 음성 = 원본 음성 표본(s − offset), 첫 삐가 첫 번쩍임과 같은 미디어 시각,
//   음성 PTS 공백 원본은 열 때 UNSUPPORTED_AUDIO_TIMELINE으로 거부.
// 사용: node avsync_controls.mjs 뒤 node sidecar_contract_check.mjs  → out/avsync_controls/sidecar_contract.json
import fs from 'node:fs';
import path from 'node:path';
import { Conn, startSidecar } from './client.mjs';

const C = path.join(import.meta.dirname, 'out', 'avsync_controls');
const SRC = path.resolve(import.meta.dirname, '..', 'media', 'avsync_720p_flash_beep.mov');
const CASES = [
  { file: SRC, name: 'orig', expect: { frames: 300, beep_ms: 0 } },
  { file: path.join(C, 'audio_late_120.mov'), name: 'audio_late_120ms', expect: { frames: 300, beep_ms: 120 } },
  { file: path.join(C, 'audio_early_120.mov'), name: 'audio_early_120ms', expect: { frames: 300, beep_ms: -120 } },
  { file: path.join(C, 'both_start_500.mkv'), name: 'both_start_500ms', expect: { frames: 300, beep_ms: 0 } },
  { file: path.join(C, 'aac_editlist.mp4'), name: 'aac_mp4_editlist', expect: { frames: 300, beep_ms: 0 } },
  { file: path.join(C, 'audio_gap_200.mkv'), name: 'audio_gap_200ms_mid', expect: { reject: 'UNSUPPORTED_AUDIO_TIMELINE' } },
];

const sc = await startSidecar({ NRS_THREADS: '2' });
const conn = await new Conn(sc.port, sc.token).connect();
const rows = [];
try {
  for (const c of CASES) {
    const { head } = await conn.req({ op: 'open', path: c.file, mode: 'orig' });
    if (!head.ok) { rows.push({ name: c.name, ok: c.expect.reject === head.code, got: { reject: head.code, error: head.error }, expect: c.expect }); continue; }
    const info = head.info, rate = info.audio[0].sample_rate;
    // 첫 번쩍임은 영상 프레임 0(미디어 0ms). 미디어 −0.2~+0.4초 음성을 받아 첫 큰 표본의 미디어 시각을 찾는다
    const from = Math.round(-0.2 * rate), n = Math.round(0.6 * rate);
    const { head: ah, body } = await conn.req({ op: 'audio', handle: head.handle, stream: 0, start: from, frames: n, rate });
    let first = -1;
    if (ah.ok) for (let i = 0; i < n; i++) if (Math.abs(body.readFloatLE(i * 4)) >= 1000 / 32768) { first = i; break; }
    const beepMs = first < 0 ? null : +(((from + first) / rate) * 1000).toFixed(3);
    const got = { frames: info.frames, beep_ms: beepMs, contract: info.contract, start_timecode_frames: info.start_timecode_frames ?? null };
    rows.push({ name: c.name, ok: !c.expect.reject && got.frames === c.expect.frames && beepMs != null && Math.abs(beepMs - c.expect.beep_ms) <= 0.1, got, expect: c.expect });
    await conn.req({ op: 'close', handle: head.handle });
  }
} finally {
  conn.close(); sc.stop();
  await new Promise((r) => (sc.p.exitCode != null ? r() : sc.p.once('exit', r)));
}
for (const r of rows) console.log(`${r.name.padEnd(20)} ${r.ok ? '통과' : '실패'} ${JSON.stringify({ ...r.got, contract: undefined })}`);
const out = { at: new Date().toISOString(), all_ok: rows.every((r) => r.ok), rows };
fs.writeFileSync(path.join(C, 'sidecar_contract.json'), JSON.stringify(out, null, 1));
process.exitCode = out.all_ok ? 0 : 1;
