// 소스 브라우저: 폴더 바로 안만 미리 읽기(shallow), 고른 클립만 빈에 넣기(only), 같은 클립 중복 없음, 소스 항목 합치기
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Library, prefetchProbes } from '../app/lib/library.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';

let ctx, dir;
before(async () => {
  ctx = await makeContext();
  dir = path.join(ctx.dir, 'cam');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  for (const n of ['A001.mov', 'A002.mov']) fs.copyFileSync(ctx.files.video, path.join(dir, n));
  fs.copyFileSync(ctx.files.video, path.join(dir, 'sub', 'B001.mov'));
});
after(() => ctx && cleanupContext(ctx));

test('BROWSE 폴더 바로 안만 미리 읽고, 고른 클립만 빈에 넣고, 같은 클립은 두 번 넣지 않는다', async () => {
  const before = await Promise.all(['A001.mov', 'A002.mov', 'sub/B001.mov'].map((n) => sha256File(path.join(dir, n))));
  // 미리보기: 하위 폴더(sub/B001)는 빼고 바로 안의 2개
  await prefetchProbes([dir], { shallow: true });
  const view = new Library();
  view.add(dir, { shallow: true });
  assert.deepEqual(view.shots.map((s) => s.label).sort(), ['A001.mov', 'A002.mov']);
  const keyA2 = view.shots.find((s) => s.label === 'A002.mov').key;
  const keyA1 = view.shots.find((s) => s.label === 'A001.mov').key;

  // 빈에 A002만
  const bin = new Library();
  bin.add(dir, { only: [keyA2], shallow: true });
  assert.deepEqual(bin.shots.map((s) => s.label), ['A002.mov']);
  assert.equal(bin.shots[0].key, keyA2, '미리보기와 빈의 key가 같아야 함(빈에 있음 표시)');
  assert.equal(bin.sources.length, 1);
  assert.match(bin.sources[0].label, /\(1샷\)$/);
  // 같은 폴더에서 A001을 더하고, A002를 다시 넣어도 하나뿐 — 소스 항목은 하나로 합쳐짐
  bin.add(dir, { only: [keyA1, keyA2], shallow: true });
  assert.deepEqual(bin.shots.map((s) => s.label).sort(), ['A001.mov', 'A002.mov']);
  assert.equal(bin.sources.length, 1);
  assert.match(bin.sources[0].label, /\(2샷\)$/);
  assert.equal(new Set(bin.shots.map((s) => s.id)).size, 2);
  // 이미 다 있는 클립만 다시 넣으면 오류 없이 그대로
  bin.add(dir, { only: [keyA2], shallow: true });
  assert.equal(bin.shots.length, 2);
  // 폴더 전체 불러오기(예전 방식)는 하위 폴더까지 3개
  const full = new Library();
  full.add(dir);
  assert.equal(full.shots.length, 3);
  // 원본은 읽기만
  assert.deepEqual(await Promise.all(['A001.mov', 'A002.mov', 'sub/B001.mov'].map((n) => sha256File(path.join(dir, n)))), before);
});

test('FILES 파일 선택창에서 고른 파일: 고른 순서대로 샷, 다른 폴더도, 다시 골라도 중복 없음', async () => {
  const picks = [path.join(dir, 'sub', 'B001.mov'), path.join(dir, 'A002.mov')];
  const { prefetchFiles } = await import('../app/lib/library.mjs');
  await prefetchFiles(picks);
  const lib = new Library();
  const shots = lib.addPaths(picks);
  assert.deepEqual(shots.map((s) => s.label), ['B001.mov', 'A002.mov'], '고른 순서');
  assert.equal(lib.shots.length, 2, '고르지 않은 A001은 넣지 않음');
  assert.equal(lib.sources.length, 2, '폴더별 소스');
  const again = lib.addPaths([path.join(dir, 'A002.mov')]);
  assert.equal(again[0], shots[1], '이미 있는 파일은 같은 샷');
  assert.equal(lib.shots.length, 2);
});

test('BROWSE 영상이 없는 폴더 미리보기는 오류(빈 목록으로 표시)', () => {
  const empty = path.join(ctx.dir, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  assert.throws(() => new Library().add(empty, { shallow: true }), /영상 파일을 찾지 못했습니다/);
});
