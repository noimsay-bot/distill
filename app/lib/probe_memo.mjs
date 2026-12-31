// ffprobe 결과 기억(D-129). 파일을 불러올 때(library.mjs) 이미 ffprobe(-show_format -show_streams)를 돌린다.
// 표시 프록시(browser_proxy.mjs · proxy_segments.mjs)는 첫 재생 때 같은 파일을 다시 ffprobe로 2~3번 읽었는데,
// Shotcut ffmpeg/ffprobe는 시작만 약 1초라(DLL 159개) 첫 화면이 그만큼 늦었다. 경로·크기·수정 시각이 같을 때만 그 결과를 다시 쓴다.
import fs from 'node:fs';
import path from 'node:path';

const MAX = 4000;
const memo = new Map(); // 절대 경로 → { stamp, json }
const stampOf = (file) => { try { const st = fs.statSync(file, { bigint: true }); return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('|'); } catch { return null; } };

export function rememberProbe(file, json) {
  if (!file || !json) return;
  const stamp = stampOf(file);
  if (!stamp) return;
  const k = path.resolve(file);
  memo.delete(k);
  memo.set(k, { stamp, json });
  if (memo.size > MAX) memo.delete(memo.keys().next().value); // 가장 오래된 것부터
}

// 기억한 ffprobe JSON(파일이 그새 바뀌었으면 null)
export function recallProbe(file) {
  const k = path.resolve(file), m = memo.get(k);
  if (!m) return null;
  if (m.stamp !== stampOf(file)) { memo.delete(k); return null; }
  return m.json;
}
