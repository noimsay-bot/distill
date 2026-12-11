// 빈 '불러오기' 폴더 트리: 드라이브·바로 가기와 폴더 한 단계씩(펼칠 때마다)만 읽는다.
// 폴더 이름과 그 폴더 바로 안의 영상 파일 개수만 돌려준다(파일 내용은 읽지 않음). 서버는 127.0.0.1에서만 듣는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findP2Contents } from './library.mjs';

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mxf', '.mts', '.m2ts', '.avi', '.mkv', '.m4v', '.3gp', '.insv', '.360']);
// 시스템 폴더·숨김 폴더는 보이지 않는다
const HIDDEN = new Set(['$recycle.bin', 'system volume information', '$windows.~bt', '$windows.~ws', 'recovery', 'config.msi', 'msocache', 'perflogs']);
const hidden = (name) => name.startsWith('.') || name.startsWith('$') || HIDDEN.has(name.toLowerCase());

// 폴더 하나의 요약: P2 카드(CONTENTS) 여부, 바로 안의 영상 수, 하위 폴더가 있는지
function describe(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return { readable: false, error: e.code }; }
  const sub = entries.filter((e) => e.isDirectory() && !hidden(e.name));
  const videos = entries.filter((e) => e.isFile() && VIDEO_EXT.has(path.extname(e.name).toLowerCase())).length;
  let p2 = false;
  try { p2 = !!findP2Contents(dir); } catch {}
  return { readable: true, hasChildren: sub.length > 0, videos, p2 };
}

// 드라이브(C:~Z:)와 바로 가기(바탕화면·사용자 폴더·최근 불러온 소스)
export function listRoots({ recent = [], letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ' } = {}) {
  const drives = [];
  for (const d of letters) {
    const root = `${d}:\\`;
    try { if (!fs.existsSync(root)) continue; } catch { continue; }
    drives.push({ name: `${d}:`, path: root, ...describe(root) });
  }
  const home = os.homedir();
  const places = [
    { name: '바탕 화면', path: path.join(home, 'Desktop') },
    { name: '사용자 폴더', path: home },
    ...recent.filter(Boolean).map((p) => ({ name: path.basename(p) || p, path: path.resolve(p), recent: true })),
  ].filter((p, i, a) => fs.existsSync(p.path) && a.findIndex((x) => x.path.toLowerCase() === p.path.toLowerCase()) === i)
    .map((p) => ({ ...p, ...describe(p.path) }));
  return { drives, places };
}

// 연결된 드라이브 글자만(D-149): 화면이 2초마다 불러 리더기·USB를 꽂고 뺀 것을 알아챈다. 폴더 내용은 읽지 않는다(드라이브마다 루트 존재 확인 한 번)
export function driveLetters(letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ', exists = fs.existsSync) {
  return [...letters].filter((d) => { try { return exists(`${d}:\\`); } catch { return false; } });
}

// 폴더 한 단계: 하위 폴더 목록(이름순)과 이 폴더 요약
export function listDir(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw Object.assign(new Error('폴더는 전체 경로로 지정하세요.'), { code: 'BAD_PARAM' });
  const d = path.resolve(dir);
  let entries;
  try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) {
    throw Object.assign(new Error(e.code === 'ENOENT' ? `폴더가 없습니다: ${d}` : `폴더를 읽을 수 없습니다: ${d} (${e.code})`), { code: e.code === 'ENOENT' ? 'NOT_FOUND' : 'UNREADABLE' });
  }
  const folders = entries.filter((e) => e.isDirectory() && !hidden(e.name))
    .map((e) => ({ name: e.name, path: path.join(d, e.name), ...describe(path.join(d, e.name)) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
  const parent = path.dirname(d);
  return { path: d, parent: parent === d ? null : parent, ...describe(d), folders };
}
