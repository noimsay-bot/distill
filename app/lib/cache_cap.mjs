// 표시용 캐시 폴더 디스크 상한(D-114): 복구 원본 구간(restore-video), 편집 미리보기 구간(preview), 재생 중 보정 조각(restore-pv).
// 원본·프로젝트·렌더 결과가 아니라 다시 만들 수 있는 표시 전용 파일만 있는 폴더에만 쓴다.
// 맨 위 항목(원본마다 파일·폴더 하나)을 단위로, 마지막으로 쓴 때(안쪽 파일의 가장 늦은 수정 시각)가 오래된 것부터 지운다.
//  - 지금 쓰는 항목(keep)과 최근 1분 안에 바뀐 항목(만드는 중일 수 있음)은 지우지 않는다 — 그래서 상한을 잠깐 넘을 수 있다
//  - 지우기 실패(Windows에서 보내는 중인 파일 등)는 건너뛴다(다음에 다시)
import fs from 'node:fs';
import path from 'node:path';

const GB = 1024 ** 3;
export const CACHE_CAP_BYTES = Math.max(0.5, Number(process.env.NRS_CACHE_GB) || 8) * GB;
const RECENT_MS = 60000;
const THROTTLE_MS = 30000;
const lastRun = new Map();

function usage(p) {
  let bytes = 0, newest = 0;
  const walk = (q) => {
    let st;
    try { st = fs.statSync(q); } catch { return; }
    newest = Math.max(newest, st.mtimeMs);
    if (st.isDirectory()) { let names = []; try { names = fs.readdirSync(q); } catch {} for (const n of names) walk(path.join(q, n)); }
    else bytes += st.size;
  };
  walk(p);
  return { bytes, newest };
}

// 반환: { before, after, removed: [이름] }. now·recentMs는 시험용
export function capCache(root, maxBytes = CACHE_CAP_BYTES, keep = [], { now = Date.now(), recentMs = RECENT_MS } = {}) {
  let names = [];
  try { names = fs.readdirSync(root); } catch { return { before: 0, after: 0, removed: [] }; }
  const kept = new Set(keep.filter(Boolean).map((k) => path.resolve(k).toLowerCase()));
  const items = names.map((n) => { const p = path.join(root, n); return { n, p, ...usage(p) }; });
  const before = items.reduce((s, x) => s + x.bytes, 0);
  let total = before;
  const removed = [];
  for (const it of [...items].sort((a, b) => a.newest - b.newest)) {
    if (total <= maxBytes) break;
    if (kept.has(path.resolve(it.p).toLowerCase()) || now - it.newest < recentMs) continue;
    try { fs.rmSync(it.p, { recursive: true, force: true }); total -= it.bytes; removed.push(it.n); } catch {}
  }
  return { before, after: total, removed };
}

// 요청 처리 중에 부른다: 같은 폴더는 30초에 한 번, 응답을 막지 않게 다음 차례에
export function capCacheSoon(root, keep = [], maxBytes = CACHE_CAP_BYTES) {
  const t = Date.now();
  if (t - (lastRun.get(root) || 0) < THROTTLE_MS) return;
  lastRun.set(root, t);
  setImmediate(() => { try { capCache(root, maxBytes, keep); } catch {} });
}
