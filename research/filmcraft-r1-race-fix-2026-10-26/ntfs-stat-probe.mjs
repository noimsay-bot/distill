// 이 PC(NTFS)에서 D-093 파일 상태 지문(장치·파일 번호·크기·mtime·ctime·생성 시각, 나노초)이 무엇을 잡는지 확인한다.
// 시험 소유 임시 폴더만 사용. 결과는 ntfs-stat-probe.log
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const w = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-stat-probe-'));
const key = (f) => { const s = fs.statSync(f, { bigint: true }); return { ino: s.ino, size: s.size, m: s.mtimeNs, c: s.ctimeNs, b: s.birthtimeNs }; };
const same = (a, b) => JSON.stringify(a, (_, v) => typeof v === 'bigint' ? String(v) : v) === JSON.stringify(b, (_, v) => typeof v === 'bigint' ? String(v) : v);
const rows = [];
try {
  for (const delay of [0, 100]) {
    const f = path.join(w, `p${delay}.bin`);
    fs.writeFileSync(f, Buffer.alloc(1 << 20, 7));
    await sleep(delay);
    const a = key(f);
    const fd = fs.openSync(f, 'r+'); fs.writeSync(fd, Buffer.from([1]), 0, 1, 500);
    const openWrite = !same(a, key(f)); fs.closeSync(fd);
    const afterClose = key(f);
    fs.utimesSync(f, new Date(Number(a.m / 1000000n)), new Date(Number(a.m / 1000000n)));
    const u = key(f);
    fs.readFileSync(f);
    const readOnly = same(u, key(f));
    fs.copyFileSync(f, `${f}.new`); fs.renameSync(`${f}.new`, f);
    const r = key(f);
    rows.push({ delay_after_previous_write_ms: delay, same_size_write_with_handle_open_detected: openWrite, detected_after_close: !same(a, afterClose),
      mtime_restored_by_utimes_but_ctime_differs: u.c !== a.c, read_only_leaves_state_unchanged: readOnly, same_content_replacement_changes_file_id: r.ino !== u.ino });
  }
  console.log(JSON.stringify({ node: process.version, platform: process.platform, rows }, null, 2));
} finally { fs.rmSync(w, { recursive: true, force: true }); }
