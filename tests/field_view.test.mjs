// D-177: 가로로 눌러 담은 1440×1080(화소비 4:3) 인터레이스 원본이 원본 모니터에서 16:9로 꽉 차는지 실제 브라우저의 화소로 본다.
// (전에는 1920 폭 텍스처의 왼쪽 1440에만 그림이 들어가 4:3으로 눌리고 오른쪽 25%가 검었다.) 첫 필드만 보이는 것(D-138)도 같이 지킨다.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findBrowser } from '../app/lib/app_window.mjs';
import { requireTool } from '../engine/tools.mjs';

const SCRIPT = process.env.NRS_FIELD_VIEW || fileURLToPath(new URL('../app/public/field_view.js', import.meta.url));
const browser = findBrowser();
const skip = browser ? false : 'Edge·Chrome이 없음';
let dir, res;

// 위 필드 = 가로로 네 칸(밝기 60·110·160·210), 아래 필드 = 검정. 첫 필드(tff)만 보이면 검은 줄이 섞이지 않는다
const make = (name, w, h, sar) => execFileSync(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', `color=black:size=${w}x${h}:rate=30000/1001`, '-frames:v', '5',
  '-vf', `format=yuv420p,geq=lum='if(mod(Y,2),16,60+50*floor(4*X/W))':cb=128:cr=128,setsar=${sar}`, '-c:v', 'libx264', '-qp', '4', '-bf', '0', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart', path.join(dir, name)], { windowsHide: true });

const page = `<!doctype html><video id="v" muted preload="auto"></video><script src="/field_view.js"></script><script>
const v = document.getElementById('v'), out = {};
const load = (src) => new Promise((ok, no) => { v.onloadeddata = () => ok(); v.onerror = () => no(new Error(v.error.message)); v.src = src; });
function read(fields) {
  window.fieldView(v, null); window.fieldView(v, fields); // 그린 직후 같은 작업 안에서 읽는다
  const c = document.querySelector('canvas.fieldview'), d = document.createElement('canvas'); d.width = c.width; d.height = c.height;
  const g = d.getContext('2d'); g.drawImage(c, 0, 0);
  const at = (x, y) => g.getImageData(Math.round(x * (d.width - 1)), y, 1, 1).data[1];
  return { w: c.width, h: c.height, bars: [540, 541].map((y) => [0.125, 0.375, 0.625, 0.875, 1].map((x) => at(x, y))) };
}
(async () => {
  try {
    if (!document.createElement('canvas').getContext('webgl2')) { out.nogl = true; return; }
    await load('/narrow.mp4'); out.narrow = read('tff'); out.other = read('bff');
    await load('/square.mp4'); out.square = read('tff');   // 표시 크기가 같은(1920×1080) 다른 원본으로 바꿔도
    await load('/narrow.mp4'); out.again = read('tff');
  } catch (e) { out.error = String(e); } finally { fetch('/result', { method: 'POST', body: JSON.stringify(out) }); }
})();
</script>`;

before(async () => {
  if (skip) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-fieldview-'));
  make('narrow.mp4', 1440, 1080, '4/3');
  make('square.mp4', 1920, 1080, '1/1');
  let done; const result = new Promise((ok) => { done = ok; });
  const srv = http.createServer((q, r) => {
    if (q.url === '/result') { let b = ''; q.on('data', (d) => { b += d; }).on('end', () => { r.end(); done(JSON.parse(b)); }); return; }
    const f = q.url === '/field_view.js' ? SCRIPT : /^\/(narrow|square)\.mp4$/.test(q.url) ? path.join(dir, q.url) : null;
    r.setHeader('content-type', !f ? 'text/html; charset=utf-8' : f === SCRIPT ? 'text/javascript; charset=utf-8' : 'video/mp4');
    r.end(f ? fs.readFileSync(f) : page);
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const child = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${path.join(dir, 'profile')}`, `http://127.0.0.1:${srv.address().port}/`], { stdio: 'ignore', windowsHide: true });
  let timer;
  try {
    res = await Promise.race([result, new Promise((_, no) => { timer = setTimeout(() => no(new Error('브라우저가 60초 안에 답하지 않음')), 60_000); child.once('error', no); })]);
  } finally {
    clearTimeout(timer);
    if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* 이미 끝남 */ } } else child.kill();
    srv.closeAllConnections(); srv.close();
  }
}, { timeout: 120_000 });
after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); });

const usable = (t) => { assert.ifError(res.error); if (res.nogl) t.skip('이 브라우저에 WebGL2가 없음'); return !res.nogl; };
const full = (r, name) => {
  assert.deepEqual([r.w, r.h], [1920, 1080], name);
  const want = [60, 110, 160, 210, 210].map((y) => ((y - 16) * 255) / 219);
  for (const row of r.bars) row.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 4, `${name}: 칸 ${i + 1} 밝기 ${v} (기대 ${want[i].toFixed(0)})`));
};

test('FV-1 1440×1080(화소비 4:3)이 오른쪽 끝까지 16:9로 찬다', { skip }, (t) => { if (usable(t)) full(res.narrow, '1440'); });
test('FV-2 첫 필드만 보인다: 다른 필드를 고르면 그 필드의 줄(검정)만', { skip }, (t) => {
  if (usable(t)) for (const v of res.other.bars.flat()) assert.ok(v <= 4, `밝기 ${v}`);
});
test('FV-3 1920×1080 정사각 화소 원본도 그대로, 둘을 오가도 비율이 맞다', { skip }, (t) => {
  if (usable(t)) { full(res.square, '1920'); full(res.again, '다시 1440'); }
});
