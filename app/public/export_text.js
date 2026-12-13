// 내보내기 화면이 쓰는 글(순수 함수): 예상 남은 시간 · 파일 이름(D-160)
// 예상 남은 시간 글(D-160). 서버가 잰 값(ms)을 읽기 쉬운 단위로 올림한다. null = 아직 잴 만큼 처리하지 않음
window.etaText = (ms) => {
  if (ms == null) return '남은 시간 계산 중';
  const s = ms / 1000;
  if (s < 3) return '곧 끝남';
  const up = (v, step) => Math.ceil(v / step) * step;
  if (s <= 55) return `약 ${up(s, 5)}초 남음`;
  if (s <= 590) { const t = up(s, 10); return `약 ${Math.floor(t / 60)}분${t % 60 ? ` ${t % 60}초` : ''} 남음`; }
  const m = Math.ceil(s / 60);
  return m < 60 ? `약 ${m}분 남음` : `약 ${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ''} 남음`;
};

// 파일 이름(확장자 빼고). 순서(D-151): 문구 · 날짜 · 내용 — 실제 인제스트된 정제본 이름([정제본_영상취재] 20261021 한강공원 추위 sk_정철원)과 같게
// 내용 뒤에 _취재기자 영상취재 (빈 이름은 빠짐, 둘 다 비면 _도 붙이지 않음). 풀취재(D-160)면 이름 대신 _JTBC
window.exportBaseName = ({ phrase = '', date = '', content = '', reporter = '', camera = '', pool = false }) => {
  const join = (a) => a.map((x) => x.trim()).filter(Boolean).join(' ');
  const credit = pool ? 'JTBC' : join([reporter, camera]);
  return (join([phrase, date, content]) + (credit ? `_${credit}` : '')).replace(/[\\/:*?"<>|]/g, '').trim() || '출력';
};
