// 표시 캐시 디스크 상한(D-114): 오래 안 쓴 원본 항목부터 지우고, 지금 쓰는 항목·최근에 바뀐 항목은 남긴다
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { capCache } from '../app/lib/cache_cap.mjs';

function make(root, name, bytes, ageMs, now) {
  const p = path.join(root, name);
  fs.mkdirSync(p, { recursive: true });
  const f = path.join(p, 'seg_0.mp4');
  fs.writeFileSync(f, Buffer.alloc(bytes));
  const t = new Date(now - ageMs);
  fs.utimesSync(f, t, t);
  fs.utimesSync(p, t, t);
  return p;
}

test('CAP-1 상한 넘으면 오래된 항목부터 지움, 지금 것·최근 것은 남김', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-cap-'));
  try {
    const now = Date.now();
    make(root, 'old', 4000, 3600e3, now);
    make(root, 'mid', 4000, 1800e3, now);
    const cur = make(root, 'current', 4000, 7200e3, now); // 가장 오래됐지만 지금 보는 원본
    make(root, 'fresh', 4000, 5e3, now); // 만드는 중일 수 있음
    fs.writeFileSync(path.join(root, 'full_preview.mp4'), Buffer.alloc(4000));
    fs.utimesSync(path.join(root, 'full_preview.mp4'), new Date(now - 900e3), new Date(now - 900e3));
    const r = capCache(root, 9000, [cur], { now });
    assert.equal(r.before, 20000);
    assert.deepEqual(r.removed, ['old', 'mid', 'full_preview.mp4']);
    assert.equal(r.after, 8000);
    assert.ok(fs.existsSync(cur) && fs.existsSync(path.join(root, 'fresh')));
    // 상한 안이면 아무것도 안 지움
    assert.deepEqual(capCache(root, 9000, [], { now }).removed, []);
    // 없는 폴더는 조용히
    assert.deepEqual(capCache(path.join(root, 'none'), 1).removed, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
