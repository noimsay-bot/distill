// 편집 화면 작업(타임라인·In/Out·마커·트랙·내보내기 목록)의 저장본(D-165).
// 예전에는 브라우저 저장소에만 있었는데, 그것은 접속 번호(포트)마다 따로라 번호가 바뀌면 다른 작업이 나왔다.
// 파일 하나: { version, at, work } — at = 마지막으로 바뀐 시각(ms), work = null이면 '저장 안 하고 종료'(다음 실행은 빈 화면)
import fs from 'node:fs';
import path from 'node:path';

export const WORK_KEYS = ['nrs.seq', 'nrs.seqio', 'nrs.seqmarks', 'nrs.tracks', 'nrs.exqueue', 'nrs.seqpos'];
const pickWork = (work) => Object.fromEntries(WORK_KEYS.filter((k) => work?.[k] !== undefined).map((k) => [k, work[k]]));

export function createWorkStore(file) {
  let cur = null; // 저장본이 없으면 null(옛 버전에서 올라온 첫 실행 — 화면이 가진 것을 그대로 쓴다)
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j?.version === 1 && Number.isFinite(j.at)) cur = { at: j.at, work: j.work ? pickWork(j.work) : null };
  } catch { /* 없거나 깨졌으면 없는 것으로 */ }
  const write = (next) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.part${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...next }));
    fs.renameSync(tmp, file); // 저장 도중 꺼져도 이전 저장본이 남는다
    cur = next;
  };
  return {
    get: () => cur,
    // 늦게 도착한 옛 내용이 새 내용을 덮지 않는다
    save({ at, work } = {}) {
      if (!Number.isFinite(at) || !work || typeof work !== 'object') throw new Error('저장할 작업이 올바르지 않습니다.');
      if (cur && at < cur.at) return false;
      write({ at, work: pickWork(work) });
      return true;
    },
    clear() { write({ at: Math.max(Date.now(), (cur?.at || 0) + 1), work: null }); },
    // 화면이 맨 먼저 읽는 스크립트
    script: () => `window.NRS_WORK0 = ${JSON.stringify(cur).replace(/</g, '\\u003c')};\n`,
  };
}
