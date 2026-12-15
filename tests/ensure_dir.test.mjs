// 드라이브 맨 위 저장 위치(D-167): 저장 위치를 D:\로 고르면 출력이 'EPERM: operation not permitted, mkdir 'D:\''로 실패했다.
// Windows의 Node는 실제 드라이브 맨 위에 recursive mkdir을 하면 드라이브가 있어도 EPERM을 던진다(subst 드라이브는 괜찮아 재현이 안 됨).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ensureDir } from '../engine/ensure_dir.mjs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('DIR-1 드라이브 맨 위: 있는 폴더는 만들지 않고 넘어간다(Node의 mkdir은 EPERM)', { skip: process.platform !== 'win32' && 'Windows 전용' }, () => {
  const root = path.parse(os.homedir()).root; // C:\
  assert.throws(() => fs.mkdirSync(root, { recursive: true }), (e) => e.code === 'EPERM', '이 Node에서 재현되지 않으면 시험을 고쳐야 함');
  assert.doesNotThrow(() => ensureDir(root));
});

test('DIR-2 없는 폴더는 여러 단계까지 만들고, 같은 이름의 파일이 있으면 오류', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-dir-'));
  try {
    const deep = path.join(dir, '뉴스 출력', '12월');
    ensureDir(deep);
    assert.ok(fs.statSync(deep).isDirectory());
    ensureDir(deep); // 두 번째는 그대로
    const file = path.join(dir, '파일');
    fs.writeFileSync(file, 'x');
    assert.throws(() => ensureDir(file));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('DIR-3 사용자가 고른 위치에 쓰는 곳(타임라인·정제본 출력, 복구 프로젝트 저장)은 ensureDir을 쓴다', () => {
  const server = read('app/server.mjs');
  const begin = server.slice(server.indexOf('async function beginExport'), server.indexOf('const target = exportTarget(outDir'));
  assert.match(begin, /ensureDir\(outDir\)/);
  assert.doesNotMatch(begin, /mkdirSync\(outDir/);
  assert.match(read('engine/project_store.mjs'), /ensureDir\(path\.dirname\(out\)\)/);
});
