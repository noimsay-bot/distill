// 독립된 앱 창(D-152): 브라우저 탭이 아니라 주소창·탭 없는 창으로 화면을 연다.
// Windows 10·11에 기본으로 있는 Edge(없으면 Chrome)의 앱 모드(--app)를 쓴다 — 새로 받을 것이 없다.
// 이 앱 전용 프로필 폴더(<데이터 폴더>/window)를 따로 써서 사용자의 Edge(즐겨찾기·로그인·확장)와 섞이지 않는다.
//
// 창이 닫혔는지는 브라우저 프로세스가 아니라 화면의 연결로 안다: 화면이 /api/window(SSE)를 열어 두고,
// 연결이 모두 끊긴 채 잠깐(새로 고침 여유) 지나면 창이 닫힌 것. Edge는 이미 떠 있는 같은 프로필 창에 넘기거나
// 스스로 다시 띄우면서 처음 프로세스가 바로 끝나기도 해서, 프로세스 종료로는 믿을 수 없다.
import fs from 'node:fs';
import path from 'node:path';

export function browserCandidates(env = process.env) {
  const pf = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
  return [
    env.NRS_BROWSER,
    ...pf.map((d) => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
    ...pf.map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')),
  ].filter(Boolean);
}

export function findBrowser(env = process.env, exists = fs.existsSync) {
  return browserCandidates(env).find((p) => { try { return exists(p); } catch { return false; } }) || null;
}

// 앱 창 인수. 처음 실행 안내·기본 브라우저 묻기·동기화·번역 제안을 끈다
export function appWindowArgs(url, profileDir) {
  return [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--edge-skip-compat-layer-relaunch',
    '--disable-features=Translate,msEdgeTranslate,msUndersideButton,msEdgeSidebarV2',
    '--start-maximized',
  ];
}

// 창(화면 연결) 지키기: 연결이 0이 된 뒤 graceMs 동안 다시 붙지 않으면 onClosed. 한 번이라도 붙은 뒤에만 센다
export function createWindowWatch({ graceMs = 5000, onClosed, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let open = 0, seen = false, timer = null;
  return {
    get open() { return open; },
    attach() {
      open += 1; seen = true;
      if (timer) { clearTimer(timer); timer = null; }
      let done = false;
      return () => {
        if (done) return;
        done = true;
        open -= 1;
        if (open === 0 && seen && !timer) timer = setTimer(() => { timer = null; if (open === 0) onClosed?.(); }, graceMs);
      };
    },
  };
}
