import fs from 'node:fs';

// 폴더가 없으면 만든다(D-167). Windows의 Node는 드라이브 맨 위(D:\)에 recursive mkdir을 하면
// 드라이브가 있어도 EPERM을 던진다 — 저장 위치를 D:\로 고르면 출력이 'EPERM: operation not permitted, mkdir 'D:\''로 실패했다.
// 이미 있는 폴더면 만들지 않고 넘어간다. 없는 드라이브(카드를 뺌)는 예전대로 오류.
export function ensureDir(dir) {
  try { if (fs.statSync(dir).isDirectory()) return; } catch { /* 없으면 아래에서 만든다 */ }
  fs.mkdirSync(dir, { recursive: true });
}
