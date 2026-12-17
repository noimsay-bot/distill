// 오늘 일정 내보내기(D-171): P2 카드의 촬영 날짜(Shoot/StartDate, 카메라가 UTC로 적음)를 이 PC 날짜로 바꿔 오늘 찍은 클립만 고르고,
// 타임라인에 올림 → 앞뒤 흔들림 모두 수락 → SYNC/SK 모음 → In·Out 전체 → 내보내기 창. 날짜 계산은 순수 함수로, 흐름은 코드 모양으로 확인한다
// (실제 카드·화면으로 돌린 결과는 TEST_REPORT).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = (f) => fs.readFileSync(new URL(`../app/public/${f}`, import.meta.url), 'utf8');
const ctx = { window: {} };
vm.runInNewContext(read('seq_ops.js'), ctx);
const O = ctx.window.SeqOps;
// P2 클립 XML처럼 UTC '+00:00'으로 적은 시각
const p2Utc = (d) => d.toISOString().replace(/\.\d+Z$/, '+00:00');

test('TODAY-1 촬영 시각(UTC)을 이 PC 날짜로 바꾼다 — 자정 앞뒤로 날짜가 갈린다', () => {
  assert.equal(O.localDay(p2Utc(new Date(2026, 11, 16, 0, 5))), '2026-12-16');
  assert.equal(O.localDay(p2Utc(new Date(2026, 11, 15, 23, 59))), '2026-12-15');
  assert.equal(O.localDay(new Date(2026, 0, 2, 12)), '2026-01-02');
  assert.equal(O.localDay(''), null);
  assert.equal(O.localDay('없음'), null);
  assert.equal(O.localDay(undefined), null);
});

test('TODAY-2 한국 시각: UTC 12-15 16:30은 12-16, UTC 12-15 14:59는 12-15', () => {
  const was = process.env.TZ;
  process.env.TZ = 'Asia/Seoul';
  try {
    assert.equal(O.localDay('2026-12-15T16:30:00+00:00'), '2026-12-16');
    assert.equal(O.localDay('2026-12-15T14:59:59+00:00'), '2026-12-15');
  } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
});

test('TODAY-3 그날 찍은 클립만 받은 순서대로, 없으면 마지막 촬영일을 알린다', () => {
  const at = (d, h, m) => p2Utc(new Date(2026, 11, d, h, m));
  const clips = [
    { key: 'a', shootStart: at(14, 9, 0) },
    { key: 'b', shootStart: at(16, 0, 10) },
    { key: 'c', shootStart: at(15, 23, 50) },
    { key: 'd', shootStart: at(16, 18, 30) },
    { key: 'e', shootStart: '' },
  ];
  const r = O.clipsOfDay(clips, '2026-12-16');
  assert.deepEqual([...r.clips.map((c) => c.key)], ['b', 'd']);
  assert.equal(r.latest, '2026-12-16');
  const none = O.clipsOfDay(clips.filter((c) => c.key !== 'b' && c.key !== 'd'), '2026-12-16');
  assert.deepEqual([...none.clips], []);
  assert.equal(none.latest, '2026-12-15');
  assert.equal(O.clipsOfDay([], '2026-12-16').latest, null);
});

test('TODAY-4 편집 도구줄의 단추 → 오늘 클립 → 흔들림 모두 수락 → SYNC/SK 모음 → In·Out 전체 → 내보내기 창(내보내기는 사용자가)', () => {
  const html = read('index.html'), seq = read('seq.js'), bin = read('bin.js');
  assert.match(html, /<button class="tbtn only-edit hue-today" id="seqToday"[^>]*>📅 오늘 일정 내보내기<\/button>/);
  assert.match(seq, /\$\('seqToday'\)\.onclick = todayExport/);
  const f = seq.slice(seq.indexOf('async function todayExport'), seq.indexOf("$('seqToday').onclick"));
  const order = ['binTodayShots()', 'confirm(', "edit('today'", 'shakeAllClips(', 'acceptShake(new Set(shakeProps()', 'gatherClips(', 'Q.tIn = 0; Q.tOut = total() - 1', "openExportDialog?.('timeline')"];
  let at = -1;
  for (const s of order) { const i = f.indexOf(s); assert.ok(i > at, `순서가 다름: ${s}`); at = i; }
  // 있던 타임라인은 물어보고 바꾼다, 흔들림 찾기를 멈추거나 판정하지 못하면 그 자리에서 그친다
  assert.match(f, /Q\.clips\.length && !confirm\(/);
  assert.match(f, /job\.cancelled\) return msg/);
  assert.match(f, /if \(!g\) return;/);
  // 창만 띄운다 — 바로 내보내기·목록 추가·서버 출력은 부르지 않는다
  assert.doesNotMatch(f, /exqOnce|exqAdd|\/api\/export|\.click\(\)/);
  // 빈: 지금 보는 P2 카드(없으면 카드 폴더 설정)에서 오늘 클립을 빈에 넣는다
  const b = bin.slice(bin.indexOf('window.binTodayShots'), bin.indexOf('// 화면 순서대로'));
  assert.match(b, /TR\.view\?\.p2/);
  assert.match(b, /B\.settings\.contentsDir/);
  assert.match(b, /SeqOps\.clipsOfDay\(v\.clips\.filter\(\(c\) => c\.source === 'p2'\)/);
  assert.match(b, /binEnsure\(r\.clips\.map\(\(c\) => c\.key\), v\.dir\)/);
});
