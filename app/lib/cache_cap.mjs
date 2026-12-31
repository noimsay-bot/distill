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
const cleaning = new Map();

// 디스크 순회와 삭제를 기다리는 동안 서버가 재생·탐색 요청을 계속 받는다.
export async function capCacheAsync(root, maxBytes = CACHE_CAP_BYTES, keep = [], { now = Date.now(), recentMs = RECENT_MS } = {}) {
  const kept = () => new Set((typeof keep === 'function' ? keep() : keep).filter(Boolean).map((k) => path.resolve(k).toLowerCase()));
  async function scan(p) {
    const st = await fs.promises.lstat(p);
    if (st.isSymbolicLink()) return { bytes: 0, newest: now, link: true };
    let bytes = st.isFile() ? st.size : 0, newest = st.mtimeMs;
    if (st.isDirectory()) for (const n of await fs.promises.readdir(p)) {
      const r = await scan(path.join(p, n)); bytes += r.bytes; newest = Math.max(newest, r.newest);
    }
    return { bytes, newest };
  }
  let names;
  try { names = await fs.promises.readdir(root); } catch { return { before: 0, after: 0, removed: [] }; }
  const items = [];
  for (const n of names) {
    const p = path.join(root, n);
    try { items.push({ n, p, ...await scan(p) }); } catch { /* 만드는 중·빠진 항목은 다음 정리에서 */ }
  }
  const before = items.reduce((s, x) => s + x.bytes, 0), removed = [];
  let total = before;
  for (const it of items.sort((a, b) => a.newest - b.newest)) {
    if (total <= maxBytes) break;
    if (kept().has(path.resolve(it.p).toLowerCase()) || it.link || now - it.newest < recentMs) continue;
    try {
      // 순회 도중 다시 쓰기 시작한 항목도 보존한다.
      const fresh = await scan(it.p);
      if (kept().has(path.resolve(it.p).toLowerCase()) || fresh.link || fresh.newest !== it.newest || fresh.bytes !== it.bytes) continue;
      await fs.promises.rm(it.p, { recursive: true, force: true });
      total -= it.bytes; removed.push(it.n);
    } catch { /* Windows에서 사용 중인 파일은 다음 정리에서 */ }
  }
  return { before, after: total, removed };
}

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
  const active = cleaning.get(root);
  if (active) { keep.forEach((k) => active.keep.add(k)); return active.promise; }
  const t = Date.now();
  if (t - (lastRun.get(root) || 0) < THROTTLE_MS) return;
  lastRun.set(root, t);
  const job = { keep: new Set(keep) };
  job.promise = capCacheAsync(root, maxBytes, () => [...job.keep]).catch(() => null).finally(() => cleaning.delete(root));
  cleaning.set(root, job);
  return job.promise;
}
