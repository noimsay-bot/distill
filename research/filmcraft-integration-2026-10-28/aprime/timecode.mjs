// A′ 공급자 계약(Codex 재검토 S4): 원본 타임코드 문자열을 FilmCraft가 받는 첫 프레임 번호로 바꾼다.
// SMPTE 타임코드 → 첫 프레임 번호(FilmCraft MediaInfo.start_timecode와 같은 뜻: 실제 프레임 개수).
// 프레임 칸 앞 구분자가 ';'면 drop-frame(29.97/59.94: 10의 배수가 아닌 분마다 앞 2·4개 번호를 건너뜀).
// 형식이 맞지 않거나 존재하지 않는 DF 번호(예: 00:01:00;00)는 null — 추정하지 않는다.
export function timecodeFrames(tc, fpsNum, fpsDen) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})([:;])(\d{2,3})$/.exec(String(tc ?? '').trim());
  if (!m || !(fpsNum > 0 && fpsDen > 0)) return null;
  const [h, mi, s, f] = [m[1], m[2], m[3], m[5]].map(Number), df = m[4] === ';';
  const nominal = Math.round(fpsNum / fpsDen);
  if (mi > 59 || s > 59 || f >= nominal) return null;
  if (!df) return ((h * 60 + mi) * 60 + s) * nominal + f;
  if (fpsDen !== 1001 || nominal % 30) return null; // DF는 30000/1001·60000/1001에만
  const drop = (nominal / 30) * 2, minutes = h * 60 + mi;
  if (s === 0 && mi % 10 !== 0 && f < drop) return null;
  return ((h * 60 + mi) * 60 + s) * nominal + f - drop * (minutes - Math.floor(minutes / 10));
}
