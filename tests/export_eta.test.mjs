// 예상 남은 시간 · 풀취재 파일 이름(D-160)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { meltProgress } from '../app/lib/project.mjs';
import { batchRemaining, createEta, exportRemaining } from '../app/lib/eta.mjs';

const read = (f) => fs.readFileSync(new URL(`../app/public/${f}`, import.meta.url), 'utf8');
const win = {};
vm.runInNewContext(read('export_text.js'), { window: win });

test('ETA-1 남은 시간은 잰 속도로: 3초 전에는 모름, 일정하면 정확, 느려지면 늘고, 멈추면 0이 되지 않는다', () => {
  let t = 0;
  const eta = createEta({ total: 1000, now: () => t });
  assert.equal(eta.remaining(), null);
  eta.update(0);
  for (t = 500; t <= 2500; t += 500) eta.update(t / 50);
  t = 2900;
  assert.equal(eta.remaining(), null, '3초가 안 됨');
  for (t = 3000; t <= 10000; t += 500) eta.update(t / 50); // 프레임당 50ms
  t = 10000;
  assert.equal(eta.remaining(), 40000);
  t = 11000;
  assert.equal(eta.remaining(), 39000, '새 소식이 없는 사이에는 시간만큼 줄어든다');
  t = 40000;
  assert.ok(eta.remaining() > 100000, '30초 멈춰 있으면 늘어난다');
  // 뒤쪽이 4배 느린 타임라인: 최근 속도를 따라간다
  t = 10000;
  let n = 200;
  for (; t < 100000; t += 1000) eta.update((n += 5)); // 프레임당 200ms
  const left = eta.remaining(), real = (1000 - n) * 200;
  assert.ok(left > real * 0.85 && left < real * 1.05, `${left} / ${real}`);
  // 단계가 바뀌어 처음으로 돌아가면 다시 잰다
  eta.update(0);
  assert.equal(eta.remaining(), null);
});

test('ETA-4 melt 진행: 글자가 끊겨 와도 다 온 줄은 모두 읽고, 잘린 숫자는 쓰지 않는다', () => {
  const got = [], read = meltProgress((p, f) => got.push([f, p]));
  const text = [1, 45, 120].map((f) => `Current Frame: ${String(f).padStart(10)}, percentage: ${String(Math.floor(f / 1.5)).padStart(10)}\r`).join('');
  for (const c of text) read(c);
  assert.deepEqual(got, [[1, 0], [45, 30], [120, 80]]);
  read('log\nCurrent Frame:        14'); read('5, percentage:         9'); // 아직 덜 온 줄
  assert.equal(got.length, 3);
  read('6\r');
  assert.deepEqual(got.at(-1), [145, 96]);
});

test('ETA-2 출력 하나 = 인코드 + 마무리, 여러 구간 = 지금 것 + 기다리는 것', () => {
  const eta = { total: 1000, remaining: () => 10000 };
  assert.equal(exportRemaining({ eta, postPerFrame: 2 }), 12500);
  assert.equal(exportRemaining({ eta, postPerFrame: 2, postStartedAt: 1000 }, 2000), 1500, '마무리에 들어가면 지난 시간만큼 뺀다');
  assert.equal(exportRemaining({ eta, postStartedAt: 1000 }, 99000), 0);
  assert.equal(exportRemaining({ eta: { total: 1000, remaining: () => null } }), null);

  // 복구 렌더: 검증이 전체 프레임을 다시 읽으므로, 잰 적이 없으면 마무리도 인코드와 같은 속도로 본다
  const first = { total: 100, remaining: () => 5000, perFrame: () => 100 };
  assert.equal(exportRemaining({ eta: first, postLikeEncode: true }), 15500);
  assert.equal(exportRemaining({ eta: first, postPerFrame: 20, postLikeEncode: true }), 7500, '잰 속도가 있으면 그것으로');

  const items = [{ status: 'done', frames: 100, seconds: 10 }, { status: 'running', frames: 200 }, { status: 'waiting', frames: 300 }];
  assert.equal(batchRemaining(items, { remaining_ms: 5000, per_frame_ms: 50 }), 35000, '끝난 것이 있으면 그 전체 시간(준비·마무리까지)으로');
  assert.equal(batchRemaining(items.slice(1), { remaining_ms: 5000, per_frame_ms: 50, overhead_ms: 4000 }), 24000, '첫 구간에서는 지금 속도 + 준비·마무리 시간');
  assert.equal(batchRemaining(items, { elapsed_ms: 3000, remaining_ms: null, per_frame_ms: null }), 47000);
  assert.equal(batchRemaining(items, { remaining_ms: null, per_frame_ms: null }), 50000, '둘째를 재기 전에는 첫째에서 걸린 시간으로');
  assert.equal(batchRemaining(items.slice(1), null), null, '아무것도 재지 못했으면 모름');
  assert.equal(batchRemaining([items[0], { status: 'done', frames: 1, seconds: 1 }], null), 0);
});

test('ETA-3 글: 읽기 쉬운 단위로 올림', () => {
  const f = win.etaText;
  assert.deepEqual([null, undefined, 0, 2900, 12000, 55000, 56000, 61000, 590000, 591000, 3599000, 3601000, 7200000].map(f),
    ['남은 시간 계산 중', '남은 시간 계산 중', '곧 끝남', '곧 끝남', '약 15초 남음', '약 55초 남음', '약 1분 남음', '약 1분 10초 남음', '약 9분 50초 남음', '약 10분 남음', '약 1시간 남음', '약 1시간 1분 남음', '약 2시간 남음']);
});

test('POOL-1 풀취재: 이름 대신 _JTBC, 끄면 예전 규칙 그대로', () => {
  const f = win.exportBaseName, v = { date: '20261213', content: '방통위 브리핑', reporter: '윤재영', camera: '정철원' };
  assert.equal(f(v), '20261213 방통위 브리핑_윤재영 정철원');
  assert.equal(f({ ...v, pool: true }), '20261213 방통위 브리핑_JTBC');
  assert.equal(f({ ...v, reporter: '', camera: ' ', pool: true }), '20261213 방통위 브리핑_JTBC');
  assert.equal(f({ ...v, phrase: '[정제본_영상취재]', pool: true }), '[정제본_영상취재] 20261213 방통위 브리핑_JTBC');
  assert.equal(f({ ...v, reporter: '', camera: '' }), '20261213 방통위 브리핑');
  assert.equal(f({ content: 'a/b:c' }), 'abc');
  assert.equal(f({}), '출력');
  // 내보내기 창(D-169) 하나에 체크가 있고(따로 된 칸을 맞추지 않음), 흔들림 단추는 '흔들림 보정'
  const html = read('index.html');
  assert.ok(html.includes('id="pool"') && !html.includes('id="exqPool"'));
  assert.match(html, /data-auto="stab"><span class="ico">✦<\/span>흔들림 보정<\/button>/);
});

test('BIN-1 파일 서랍: 타임라인에 있는 클립 표시(ontl)가 시간 축 칸의 .tl 모양을 물려받지 않는다', () => {
  assert.match(read('index.html'), /\.clip\.ontl \{/);
  assert.doesNotMatch(read('bin.js'), /class="clip[^\n]*' tl'|toggle\('tl'/);
});
