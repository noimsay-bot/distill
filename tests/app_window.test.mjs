// 독립된 앱 창(D-152): 브라우저 찾기·앱 창 인수·창 닫힘 감지(화면 연결), 아이콘 파일
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { appWindowArgs, browserCandidates, createWindowWatch, findBrowser } from '../app/lib/app_window.mjs';
import { buildIco, ICO_SIZES } from '../tools/make_icon.mjs';

test('WIN 브라우저 찾기: 지정(NRS_BROWSER) > Edge > Chrome, 없으면 null', () => {
  const env = { NRS_BROWSER: 'X:\\my.exe', ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\LA' };
  const c = browserCandidates(env);
  assert.equal(c[0], 'X:\\my.exe');
  assert.ok(c.indexOf(path.join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe')) < c.indexOf(path.join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe')), 'Edge가 Chrome보다 먼저');
  const only = (want) => (p) => p === want;
  assert.equal(findBrowser({ ...env, NRS_BROWSER: undefined }, only(path.join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe'))), path.join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe'));
  assert.equal(findBrowser(env, () => false), null);
  assert.equal(findBrowser(env, () => { throw new Error('x'); }), null);
});

test('WIN 앱 창 인수: 주소창 없는 창 · 이 앱 전용 프로필 · 처음 실행 안내 끔', () => {
  const a = appWindowArgs('http://localhost:4310/', 'C:\\D\\NewsEditor\\window');
  assert.ok(a.includes('--app=http://localhost:4310/'));
  assert.ok(a.includes('--user-data-dir=C:\\D\\NewsEditor\\window'), '사용자 Edge 프로필과 섞이면 안 됨');
  for (const f of ['--no-first-run', '--no-default-browser-check', '--start-maximized']) assert.ok(a.includes(f), f);
});

test('WIN 창 닫힘: 연결이 모두 끊기고 여유 시간 안에 다시 붙지 않을 때만(새로 고침은 닫힘 아님)', () => {
  const timers = [];
  let closed = 0;
  const w = createWindowWatch({ graceMs: 5000, onClosed: () => closed++, setTimer: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.at(-1); }, clearTimer: (t) => { t.live = false; } });
  const fire = () => timers.filter((t) => t.live).forEach((t) => { t.live = false; t.fn(); });
  // 새로 고침: 끊겼다가 여유 안에 다시 붙음
  const d1 = w.attach();
  d1();
  assert.equal(timers.at(-1).ms, 5000);
  const d2 = w.attach();
  fire();
  assert.equal(closed, 0);
  // 창 두 개 중 하나만 닫힘
  const d3 = w.attach();
  d2();
  fire();
  assert.equal(closed, 0);
  assert.equal(w.open, 1);
  // 마지막 창 닫힘
  d3(); d3(); // 두 번 불러도 한 번만 셈
  assert.equal(w.open, 0);
  fire();
  assert.equal(closed, 1);
});

test('WIN 아이콘: ICO 머리·크기 목록, 저장소의 icon.ico가 모든 크기의 PNG를 담음', () => {
  const png = (n) => { const b = Buffer.alloc(24); b.write('\x89PNG', 0, 'latin1'); b.writeUInt32BE(n, 16); b.writeUInt32BE(n, 20); return b; };
  const ico = buildIco([{ size: 16, data: png(16) }, { size: 256, data: png(256) }]);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 2);
  assert.equal(ico[6], 16);
  assert.equal(ico[22], 0, '256은 0으로 적음');
  assert.equal(ico.readUInt32LE(6 + 12), 6 + 32);
  const real = fs.readFileSync(new URL('../app/public/icon.ico', import.meta.url));
  const n = real.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < n; i++) {
    const e = 6 + 16 * i, off = real.readUInt32LE(e + 12);
    assert.equal(real.subarray(off + 1, off + 4).toString('latin1'), 'PNG');
    sizes.push(real.readUInt32BE(off + 16));
    assert.equal(real[e] || 256, sizes.at(-1));
  }
  assert.deepEqual(sizes, ICO_SIZES);
});
