// 컷편집 시퀀스 → MLT: 사용자가 정한 in/out, 같은 샷 여러 번(자르기)에도 producer는 한 번
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildProject } from '../app/lib/project.mjs';

test('SEQ-mlt 순서·구간·자른 샷 재사용', () => {
  const shot = (name, frames) => ({ name, label: name, frames });
  const items = [
    { shot: shot('A', 300), kind: 'sync', mltPath: 'C:/x/a.mlt', range: [10, 99], caption: '1. A' },
    { shot: shot('B', 200), kind: 'sync', mltPath: 'C:/x/b.mlt', range: [0, 49], caption: '2. B' },
    { shot: shot('A', 300), kind: 'sync', mltPath: 'C:/x/a.mlt', range: [150, 199], caption: '3. A' },
  ];
  const r = buildProject(items, {});
  const entries = [...r.xml.matchAll(/<entry producer="(clip_\w+)" in="(\d+)" out="(\d+)"\/>/g)].map((m) => [m[1], Number(m[2]), Number(m[3])]);
  assert.deepEqual(entries, [['clip_A', 10, 99], ['clip_B', 0, 49], ['clip_A', 150, 199]]);
  assert.equal((r.xml.match(/<producer id="clip_A"/g) || []).length, 1, '같은 샷 producer가 두 번 나옴');
  assert.equal(r.total, 90 + 50 + 50);
});
