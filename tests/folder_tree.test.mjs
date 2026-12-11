// 빈 불러오기 폴더 트리: 한 단계 목록, P2 카드·영상 수 표시, 숨김·시스템 폴더 제외, 잘못된 경로 오류
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { listDir, listRoots } from '../app/lib/folder_tree.mjs';

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-tree-'));
  const mk = (p) => fs.mkdirSync(path.join(dir, p), { recursive: true });
  const touch = (p) => fs.writeFileSync(path.join(dir, p), '');
  mk('폰/DCIM'); touch('폰/a.MP4'); touch('폰/b.mov'); touch('폰/c.txt'); touch('폰/d.LRV');
  mk('카드10/CONTENTS/CLIP'); mk('카드10/CONTENTS/VIDEO');
  mk('카드2'); mk('.git'); mk('$RECYCLE.BIN'); mk('System Volume Information');
});
after(() => dir && fs.rmSync(dir, { recursive: true, force: true }));

test('TREE 한 단계 목록: 숨김·시스템 폴더 빼고 이름순(숫자 자연 정렬), P2·영상 수·하위 폴더 표시', () => {
  const r = listDir(dir);
  assert.equal(r.path, path.resolve(dir));
  assert.equal(r.parent, path.dirname(path.resolve(dir)));
  assert.deepEqual(r.folders.map((f) => f.name), ['카드2', '카드10', '폰']);
  const by = Object.fromEntries(r.folders.map((f) => [f.name, f]));
  assert.equal(by['폰'].videos, 2, '영상 확장자만 센다(.LRV 프록시·.txt 제외)');
  assert.equal(by['폰'].hasChildren, true);
  assert.equal(by['폰'].p2, false);
  assert.equal(by['카드10'].p2, true, 'CONTENTS/CLIP이 있으면 P2 카드');
  assert.equal(by['카드2'].hasChildren, false);
  assert.equal(by['카드2'].videos, 0);
  // P2 CONTENTS 자체도 P2로 보인다
  assert.equal(listDir(path.join(dir, '카드10')).folders[0].p2, true);
});

test('TREE 잘못된 경로·없는 폴더는 오류, 드라이브·바로 가기', () => {
  assert.throws(() => listDir('상대경로'), (e) => e.code === 'BAD_PARAM');
  assert.throws(() => listDir(path.join(dir, '없음')), (e) => e.code === 'NOT_FOUND');
  const r = listRoots({ recent: [path.join(dir, '폰'), path.join(dir, '없는 소스')] });
  assert.ok(r.drives.some((d) => d.name === 'C:'), JSON.stringify(r.drives.map((d) => d.name)));
  const recent = r.places.find((p) => p.recent);
  assert.equal(recent?.name, '폰');
  assert.equal(recent.videos, 2);
  assert.ok(!r.places.some((p) => p.path.endsWith('없는 소스')), '없는 최근 소스는 빼야 함');
});

test('드라이브 글자만(D-149): 루트가 있는 드라이브만, 확인 중 오류는 없는 것으로 — 꽂고 빼기 감지용', async () => {
  const { driveLetters } = await import('../app/lib/folder_tree.mjs');
  const seen = [];
  const fake = (have) => (root) => { seen.push(root); if (root === 'F:\\') throw new Error('장치 준비 안 됨'); return have.includes(root[0]); };
  assert.deepEqual(driveLetters('CDEF', fake('CE')), ['C', 'E']);
  assert.deepEqual(seen, ['C:\\', 'D:\\', 'E:\\', 'F:\\']);
  assert.deepEqual(driveLetters('CDEF', fake('CDE')), ['C', 'D', 'E'], '리더기를 꽂으면 글자가 늘어남');
  if (process.platform === 'win32') assert.ok(driveLetters().includes(path.parse(os.homedir()).root[0].toUpperCase()));
});
