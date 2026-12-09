// 편집 타임라인 계산(app/public/seq_ops.js) — EDIUS 단축키(D-136)가 쓰는 편집점 이동·자르기·구간 지우기·끼워 넣기·덮어쓰기·트림
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../app/public/seq_ops.js', import.meta.url), 'utf8'), ctx);
const O = ctx.window.SeqOps;
const plain = (v) => JSON.parse(JSON.stringify(v));
// 클립 셋: a(샷 프레임 0~9, 10f), b(100~119, 20f), c(0~4, 5f) → 편집점 0, 10, 30, 35
const base = () => [{ id: 1, name: 'a', in: 0, out: 9 }, { id: 2, name: 'b', in: 100, out: 119 }, { id: 3, name: 'c', in: 0, out: 4 }];
const ids = () => { let n = 100; return () => n++; };
// 타임라인 프레임 t가 가리키는 [샷, 샷 프레임]을 처음부터 끝까지 — 편집 결과를 프레임 단위로 비교한다
const frames = (clips) => clips.flatMap((c) => Array.from({ length: c.out - c.in + 1 }, (_, k) => `${c.name}${c.in + k}`));

test('SEQ-1 편집점: A(이전)·S(다음)는 클립 경계로, 끝(전체 길이)까지', () => {
  const c = base();
  assert.deepEqual(plain(O.editPoints(c)), [0, 10, 30, 35]);
  assert.equal(O.nextEdit(c, 0), 10);
  assert.equal(O.nextEdit(c, 10), 30);
  assert.equal(O.nextEdit(c, 15), 30);
  assert.equal(O.nextEdit(c, 35), null);
  assert.equal(O.prevEdit(c, 30), 10);
  assert.equal(O.prevEdit(c, 31), 30);
  assert.equal(O.prevEdit(c, 0), null);
  assert.equal(O.nearestEdit(c, 13), 10);
  assert.deepEqual(plain(O.editPoints([])), []);
});

test('SEQ-2 자르기·자른 자리 없애기: 프레임 순서 그대로, 같은 클립만 합침', () => {
  const c = base(), before = frames(c);
  const s = O.splitAt(c, 15, ids());
  assert.equal(s.length, 4);
  assert.deepEqual(frames(s), before);
  assert.deepEqual(plain(s.map((x) => [x.in, x.out])), [[0, 9], [100, 104], [105, 119], [0, 4]]);
  assert.equal(O.splitAt(c, 10, ids()).length, 3); // 경계에서는 자르지 않음
  assert.deepEqual(frames(c), before); // 받은 배열은 그대로
  const j = O.joinAt(s, 15);
  assert.deepEqual(plain(j.map((x) => [x.in, x.out])), [[0, 9], [100, 119], [0, 4]]);
  assert.equal(O.joinAt(c, 10), null); // a와 b는 다른 클립
});

test('SEQ-3 In~Out 지우기(D): 리플, 클립 가운데도 잘라서', () => {
  const c = base();
  const r = O.removeRange(c, 5, 15, ids()); // a5~a9, b100~b104 지움
  const want = frames(c); want.splice(5, 10);
  assert.deepEqual(frames(r), want);
  assert.equal(O.total(r), 25);
  assert.deepEqual(frames(O.removeRange(c, 30, 99, ids())), frames(c).slice(0, 30)); // 끝을 넘는 구간
  assert.deepEqual(frames(O.removeRange(c, 7, 7, ids())), frames(c)); // 빈 구간
});

test('SEQ-4 끼워 넣기([·E)·덮어쓰기(]): 커서 자리, 끝에서는 뒤에 잇기', () => {
  const c = base(), item = [{ name: 'x', in: 0, out: 2 }];
  const ins = O.insertAt(c, 12, item, ids());
  const want = frames(c); want.splice(12, 0, 'x0', 'x1', 'x2');
  assert.deepEqual(frames(ins), want);
  assert.ok(ins.every((x, i, a) => a.findIndex((y) => y.id === x.id) === i)); // 번호 겹침 없음
  const ow = O.overwriteAt(c, 12, item, ids());
  const want2 = frames(c); want2.splice(12, 3, 'x0', 'x1', 'x2');
  assert.deepEqual(frames(ow), want2);
  assert.equal(O.total(ow), O.total(c));
  assert.deepEqual(frames(O.insertAt(c, 35, item, ids())), [...frames(c), 'x0', 'x1', 'x2']);
  assert.deepEqual(frames(O.overwriteAt(c, 34, item, ids())), [...frames(c).slice(0, 34), 'x0', 'x1', 'x2']); // 끝을 넘으면 길어짐
  assert.deepEqual(frames(O.insertAt([], 0, item, ids())), ['x0', 'x1', 'x2']);
});

test('SEQ-5 트림 N·M: 커서 자리 클립의 앞을 커서까지 / 뒤를 커서부터', () => {
  const c = base();
  const n = O.trimInTo(c, 14); // b의 4프레임째 → b104부터
  assert.deepEqual(plain(n.clips[1]), { id: 2, name: 'b', in: 104, out: 119 });
  assert.equal(n.t, 10); // 커서는 그 클립 처음(커서 프레임 = 새 처음)
  assert.equal(frames(n.clips)[n.t], 'b104');
  const m = O.trimOutTo(c, 14); // b100~b103만 남음
  assert.deepEqual(plain(m.clips[1]), { id: 2, name: 'b', in: 100, out: 103 });
  assert.equal(m.t, 14);
  assert.equal(frames(m.clips)[m.t], 'c0');
  assert.equal(O.trimInTo(c, 10), null); // 클립 처음이면 할 것 없음
  assert.equal(O.trimOutTo(c, 35), null);
});

test('SEQ-6 편집점 트림(, .): 앞 클립 끝을 늘이고 줄임, 원본 길이·처음 넘지 않음, 0은 첫 클립 처음', () => {
  const c = base(), lim = { minIn: () => 0, maxOut: (x) => ({ a: 49, b: 119, c: 4 }[x.name]) };
  const p = O.trimEdit(c, 10, 3, lim);
  assert.deepEqual(plain(p.clips[0]), { id: 1, name: 'a', in: 0, out: 12 });
  assert.equal(p.t, 13); // 커서가 편집점을 따라감
  assert.equal(O.trimEdit(c, 10, -20, lim).clips[0].out, 0); // 한 프레임은 남김
  assert.equal(O.trimEdit(c, 30, 5, lim), null); // b는 원본 끝(119)
  assert.equal(O.trimEdit(c, 35, -2, lim).clips[2].out, 2); // 끝 편집점 = 마지막 클립 끝
  assert.equal(O.trimEdit(c, 0, 2, lim).clips[0].in, 2); // 처음 편집점 +2 = 앞 2프레임 잘림
  assert.equal(O.trimEdit(c, 0, -2, lim), null); // 원본 처음보다 앞은 없음
  assert.equal(O.trimEdit(c, 12, 1, lim), null); // 편집점이 아니면 안 함
});

test('SEQ-7 I/O를 클립에 맞추기(Z): 끝 포함 구간', () => {
  const c = base();
  assert.deepEqual(plain(O.clipSpan(c, 1)), [10, 29]);
  assert.deepEqual(plain(O.clipSpan(c, 0)), [0, 9]);
  assert.equal(O.indexAt(c, 10), 1);
  assert.equal(O.indexAt(c, 35), 3);
});

test('SEQ-8 앞뒤 흔들림 제안(D-142): 샷 처음·끝을 담은 클립만, 이미 더 잘랐거나 나눈 조각은 그쪽을 건드리지 않음', () => {
  const prop = { head: { frames: 20 }, tail: { frames: 10 } }; // 샷 100프레임: 0~19, 90~99가 흔들림
  assert.deepEqual(plain(O.edgeTrimFor({ id: 1, in: 0, out: 99 }, prop, 100)), { in: 20, out: 89, cutIn: 20, cutOut: 10, remain: 70 });
  assert.deepEqual(plain(O.edgeTrimFor({ id: 1, in: 5, out: 95 }, prop, 100)), { in: 20, out: 89, cutIn: 15, cutOut: 6, remain: 70 });
  assert.equal(O.edgeTrimFor({ id: 1, in: 30, out: 80 }, prop, 100), null, '이미 더 잘랐음');
  // 둘로 나눈 샷: 앞 조각은 앞만, 뒤 조각은 뒤만
  assert.deepEqual(plain(O.edgeTrimFor({ id: 1, in: 0, out: 49 }, prop, 100)), { in: 20, out: 49, cutIn: 20, cutOut: 0, remain: 30 });
  assert.deepEqual(plain(O.edgeTrimFor({ id: 2, in: 50, out: 99 }, prop, 100)), { in: 50, out: 89, cutIn: 0, cutOut: 10, remain: 40 });
  assert.equal(O.edgeTrimFor({ id: 1, in: 0, out: 15 }, prop, 100), null, '클립 전체가 흔들린 부분 안 — 지우지 않음');
  assert.equal(O.edgeTrimFor({ id: 1, in: 0, out: 99 }, { head: null, tail: null }, 100), null);
  assert.equal(O.edgeTrimFor({ id: 1, in: 0, out: 99 }, null, 100), null);
});

test('SEQ-9 앞뒤 흔들림 일괄 적용: in/out만 바꾸고 뒤를 당김, 늘리지 않음, 다른 클립·순서·id 그대로', () => {
  const c = base(); // a0~9, b100~119, c0~4
  const r = O.applyEdgeTrims(c, { 1: { in: 2, out: 9 }, 2: { in: 100, out: 115 } });
  assert.deepEqual(frames(r), [...frames([{ name: 'a', in: 2, out: 9 }, { name: 'b', in: 100, out: 115 }]), ...frames([c[2]])]);
  assert.equal(O.total(r), O.total(c) - 2 - 4, '줄어든 만큼 뒤가 당겨짐(빈틈 없음)');
  assert.deepEqual(r.map((x) => x.id), [1, 2, 3]);
  assert.deepEqual(plain(c), plain(base()), '받은 배열은 그대로');
  const wide = O.applyEdgeTrims(c, { 1: { in: -5, out: 50 }, 3: { in: 1, out: 3 } });
  assert.deepEqual(plain(wide[0]), plain(c[0]), '원래 구간 밖으로는 늘리지 않음');
  assert.deepEqual([wide[2].in, wide[2].out], [1, 3]);
  assert.equal(O.applyEdgeTrims(c, { 1: { in: 0, out: 9 } }), null, '바뀐 것 없음');
  assert.equal(O.applyEdgeTrims(c, { 1: { in: 8, out: 3 } }), null, '거꾸로 된 구간은 무시');
});

test('SEQ-10 여러 개 고르기·지우기(D-143): 구간에 걸친 클립, 클립 통째로 지우면 뒤를 당김, 채널만 빼면 그 클립에만 chOff', () => {
  const c = base(); // a0~9(10f), b100~119(20f), c0~4(5f) → 0~10, 10~30, 30~35
  assert.deepEqual(plain(O.clipsInSpan(c, 5, 12)), [0, 1]);
  assert.deepEqual(plain(O.clipsInSpan(c, 31, 12)), [1, 2], '거꾸로 끌어도 같음');
  assert.deepEqual(plain(O.clipsInSpan(c, 10, 10)), [], '폭 0이면 없음');
  const r = O.deleteSelection(c, new Set([1, 3]));
  assert.deepEqual(plain(r.map((x) => x.id)), [2]);
  assert.equal(O.total(r), 20, '지운 만큼 당김(빈틈 없음)');
  const ch = O.deleteSelection(c, new Set(), { 2: [2, 0], 3: [1] });
  assert.deepEqual(plain(ch.map((x) => x.chOff || null)), [null, [0, 2], [1]]);
  assert.equal(O.total(ch), O.total(c), '채널만 빼면 길이 그대로');
  assert.deepEqual(plain(c), plain(base()), '받은 배열은 그대로');
  assert.equal(O.deleteSelection(ch, new Set(), { 2: [0] }), null, '이미 뺀 채널은 바뀐 것 없음');
  const both = O.deleteSelection(c, new Set([2]), { 2: [1], 3: [3] });
  assert.deepEqual(plain(both.map((x) => [x.id, x.chOff || null])), [[1, null], [3, [3]]]);
  assert.equal(O.joinAt([{ ...c[0], out: 4 }, { ...c[0], id: 9, in: 5, chOff: [1] }], 5), null, '뺀 채널이 다르면 합치지 않음');
});
