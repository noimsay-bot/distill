// 파일·폴더 선택창(D-166). DISTILL 창(WebView2) 안에서는 창 프로그램이 직접 Windows 선택창을 띄운다 —
// 예전처럼 서버가 PowerShell로 띄우면 백신(V3: MDP.Powershell.M2514)이 PowerShell을 악성 행위로 보고 끝내 버려
// 선택창의 '확인'이 먹지 않고, 다음부터는 실행 자체가 막혔다(spawn EPERM).
// 창 프로그램이 없을 때(Edge 앱 창으로 연 경우·개발 중 브라우저)만 예전 서버 길(/api/file-dialog, /api/folder-dialog)을 쓴다.
// 주고받는 말(글자 하나로): 화면 → 창 'pick\t번호\t종류\t여러개(1/0)\t시작 폴더', 창 → 화면 'picked\t번호\t경로(줄바꿈으로 묶음)' / 'pickerror\t번호\t알림'.
// Windows 경로에는 탭·줄바꿈이 들어갈 수 없어 구분자로 쓴다.
(() => {
  'use strict';
  const host = window.chrome && window.chrome.webview;
  const waiting = new Map();
  let next = 0;
  if (host) {
    host.addEventListener('message', (e) => {
      if (typeof e.data !== 'string') return;
      const [type, id, rest = ''] = e.data.split('\t');
      if (type !== 'picked' && type !== 'pickerror') return;
      const w = waiting.get(id);
      if (!w) return;
      waiting.delete(id);
      if (type === 'pickerror') w.reject(new Error(rest || '선택창을 열지 못했습니다.'));
      else w.resolve(rest ? rest.split('\n').filter(Boolean) : []);
    });
  }
  const post = async (path, body) => {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  };
  // kind: 'media' | 'project' | 'folder'. 고른 경로 목록(취소하면 빈 목록)
  window.nrsPick = (kind, { multiple = false, start = '' } = {}) => {
    if (host) {
      return new Promise((resolve, reject) => {
        const id = String(++next);
        waiting.set(id, { resolve, reject });
        host.postMessage(['pick', id, kind, multiple ? '1' : '0', String(start || '').replace(/[\t\r\n]/g, '')].join('\t'));
      });
    }
    if (kind === 'folder') return post('/api/folder-dialog', { start }).then((r) => (r.path ? [r.path] : []));
    return post('/api/file-dialog', { kind, multiple }).then((r) => (multiple ? r.paths || [] : r.path ? [r.path] : []));
  };
})();
