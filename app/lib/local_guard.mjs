// 이 컴퓨터의 앱 화면에서 온 요청만 받는다(D-150).
// 서버는 127.0.0.1에서만 듣지만, 사용자가 브라우저로 연 다른 웹사이트도 127.0.0.1로 요청을 보낼 수 있다:
//  - 다른 사이트의 POST(text/plain 같은 '단순 요청'은 브라우저가 미리 묻지 않고 바로 보낸다) → 출력 시작·설정 바꾸기·종료 같은 명령
//  - DNS 재바인딩(공격자 도메인을 127.0.0.1로 돌림) → 폴더 목록·설정 같은 응답을 읽음
// 막는 법: Host가 로컬 이름이 아니면 거부(재바인딩), Origin·Sec-Fetch-Site가 다른 출처면 거부(위조 요청).
// 화면 파일(/, /restore, /static/)을 주소창·바로 가기로 여는 것, 앱 화면(같은 출처), node 시험·curl(Origin 없음)은 그대로 통과한다.
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const norm = (s) => String(s ?? '').trim().toLowerCase();
function hostName(host) {
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(norm(host));
  return m ? m[1] : null;
}
const isPage = (method, path) => method === 'GET' && (path === '/' || path === '/restore' || path.startsWith('/static/'));

// 거부할 이유(한국어), 받아도 되면 null
export function rejectReason(headers = {}, method = 'GET', path = '/') {
  if (!LOCAL_HOSTS.has(hostName(headers.host))) return '이 컴퓨터 주소(127.0.0.1·localhost)로 연 화면에서만 쓸 수 있습니다.';
  if (isPage(method, path)) return null;
  if (headers.origin !== undefined) {
    let o = null;
    try { o = new URL(headers.origin); } catch { /* 'null' 등 */ }
    if (!o || norm(o.host) !== norm(headers.host)) return '다른 웹사이트에서 온 요청은 받지 않습니다.';
  }
  const site = norm(headers['sec-fetch-site']);
  if (site && site !== 'same-origin' && site !== 'none') return '다른 웹사이트에서 온 요청은 받지 않습니다.';
  return null;
}
