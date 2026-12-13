#!/usr/bin/env node
// 앱 아이콘 만들기(D-152·D-158): app/public/icon.svg(32px 이하는 icon-small.svg)를 원본으로, Edge(또는 Chrome) 헤드리스의 canvas로 크기마다 그려
//   app/public/icon.ico      실행 파일·바로 가기·작업 표시줄용(16·20·24·32·40·48·64·128·256)
//   app/public/icon-192.png  창 아이콘(웹 앱 매니페스트)
// 를 만든다. 만든 파일은 저장소에 넣는다 — 배포본을 만들 때는 이 스크립트가 필요 없다.
//   node tools/make_icon.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowser } from '../app/lib/app_window.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(REPO, 'app', 'public');
export const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const SMALL_MAX = 32; // 이 크기까지는 작은 판

// PNG 여러 장 → ICO(Windows Vista 이후는 PNG를 그대로 담은 ICO를 읽는다)
export function buildIco(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let off = head.length;
  pngs.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e); head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(off, e + 12);
    off += data.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.data)]);
}

// SVG를 크기마다 canvas에 바로 그려(큰 그림을 줄이지 않음 — 작은 크기도 또렷) PNG로 받는다. 결과는 --dump-dom으로 읽는다
export function renderPngs(browser, svgText, sizes, dir) {
  const src = 'data:image/svg+xml;base64,' + Buffer.from(svgText).toString('base64');
  const html = path.join(dir, 'render.html');
  fs.writeFileSync(html, `<!doctype html><body><pre id="o"></pre><script>
const im = new Image();
im.onload = () => { const out = {}; for (const n of ${JSON.stringify(sizes)}) { const c = document.createElement('canvas'); c.width = c.height = n;
  const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(im, 0, 0, n, n); out[n] = c.toDataURL('image/png'); }
  document.getElementById('o').textContent = JSON.stringify(out); };
im.src = ${JSON.stringify(src)};
</script>`);
  const dom = execFileSync(browser, ['--headless=new', '--disable-gpu', '--edge-skip-compat-layer-relaunch', `--user-data-dir=${path.join(dir, 'profile')}`,
    '--virtual-time-budget=5000', '--dump-dom', 'file:///' + html.replace(/\\/g, '/')], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  const m = /<pre id="o">([^<]*)<\/pre>/.exec(dom);
  if (!m || !m[1]) throw new Error('아이콘을 그리지 못했습니다(브라우저 출력에 결과가 없음).');
  const out = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  return sizes.map((size) => {
    const data = Buffer.from(out[size].split(',')[1], 'base64');
    if (data.readUInt32BE(16) !== size || data.readUInt32BE(20) !== size) throw new Error(`${size}px로 그리지 못했습니다.`);
    return { size, data };
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const browser = findBrowser();
  if (!browser) { console.error('Edge·Chrome을 찾지 못했습니다.'); process.exit(1); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-icon-'));
  try {
    const draw = (svg, sizes) => renderPngs(browser, fs.readFileSync(path.join(PUB, svg), 'utf8'), sizes, dir);
    const pngs = [...draw('icon-small.svg', ICO_SIZES.filter((n) => n <= SMALL_MAX)), ...draw('icon.svg', [...ICO_SIZES.filter((n) => n > SMALL_MAX), 192])];
    fs.writeFileSync(path.join(PUB, 'icon.ico'), buildIco(pngs.filter((p) => ICO_SIZES.includes(p.size))));
    fs.writeFileSync(path.join(PUB, 'icon-192.png'), pngs.find((p) => p.size === 192).data);
    console.log(`아이콘: ${path.join(PUB, 'icon.ico')} (${ICO_SIZES.join('·')}px), icon-192.png`);
  } finally { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* Edge가 아직 프로필을 잡고 있으면 임시 폴더는 남긴다 */ } }
}
