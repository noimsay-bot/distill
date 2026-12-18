// 음성 화면의 실제 이벤트와 로컬 복구 API를 연결한다. 그림·동영상·재생 장치만 생략한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import vm from 'node:vm';
import { createRestoreService } from '../app/lib/restore_api.mjs';
import { isAudioActive } from '../engine/audio.mjs';
import { speechLikeV3, SR } from '../engine/fixtures.mjs';
import { writeWavF32 } from '../engine/preview.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-workflow-'));
const mono = path.join(dir, 'mono.wav'), four = path.join(dir, 'four.wav');
let handle, server, base;
before(async () => {
  process.env.LOCALAPPDATA = dir;
  const x = speechLikeV3(7, { gain: 0.12 }).x;
  writeWavF32(mono, [x], SR);
  writeWavF32(four, [x, x, x, x], SR);
  handle = createRestoreService({ workDir: path.join(dir, 'api') });
  server = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://localhost')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await handle.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
async function request(action, body) {
  const res = await fetch(base + '/api/restore/' + action, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const v = await res.json();
  if (!res.ok) throw Object.assign(new Error(v.error), { code: v.code });
  return v;
}
const read = (file) => fs.readFileSync(new URL('../app/public/' + file, import.meta.url), 'utf8').replaceAll('\r', '');
const noop = () => {};
function screen(fetcher = (url, options) => fetch(base + url, options)) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, dataset: {}, style: {}, children: [], classList: { toggle: noop, add: noop, remove: noop },
      addEventListener(event, fn) { this['on' + event] = fn; }, querySelectorAll: () => [], getContext: noop,
    });
    return elements.get(id);
  }
  const document = { getElementById: element, createElement: element, querySelectorAll: () => [], querySelector: element, addEventListener: noop };
  const ctx = vm.createContext({ document, window: {}, fetch: fetcher, setTimeout, clearTimeout, setInterval: noop, addEventListener: noop, noop });
  const run = (src) => vm.runInContext(src, ctx);
  const src = read('restore.js');
  run(src.slice(0, src.indexOf("TimelineView.bind('tl'")));
  run('watchHashing = renderAudioPanel = renderVideoPanel = renderCardState = renderJob = drawTimeline = renderXRestore = syncPvSource = schedulePv = drawAll = stop = loadFrame = noop;');
  const apply = (v) => ctx.apply(v, { meta: false });
  return { run, element, apply, filter: () => run('audioFilter()'), auto: () => ctx.runAuto('audio') };
}
const sounds = { low: -80, voice: 0 };
const suggestion = { params: { sounds, highpass_hz: 80 }, warnings: [], measured: { sounds: [] } };
const withSounds = (url, options) => url.endsWith('/auto') ? Response.json({ suggestion }) : fetch(base + url, options);
async function open(ui, file, separation = true) {
  const v = await request('new', { path: file });
  v.capabilities.separation = { available: separation };
  ui.apply(v);
  return v;
}

test('모노는 처음 꺼져 있고 자동 복구와 직접 켜기에서 CH1이 실제로 선택된다', async () => {
  const ui = screen(withSounds);
  await open(ui, mono);
  assert.deepEqual(ui.filter().params.channels, []);
  await ui.auto();
  assert.deepEqual(ui.filter().params.channels, [0], ui.element('autoNote_audio').innerHTML);
  assert.deepEqual(ui.filter().params.sounds, sounds);
  assert.ok(isAudioActive(ui.filter()));
  const duck = { ranges: [{ start_sec: 1, end_sec: 2 }], depth_db: 20 };
  await ui.run('setParams(' + JSON.stringify({ duck }) + ')');
  assert.deepEqual(ui.filter().params.duck, duck);
  for (const checked of [false, true]) {
    const button = ui.element('chOn');
    button.checked = checked;
    await button.onchange();
    assert.equal(isAudioActive(ui.filter()), checked);
    assert.deepEqual(ui.filter().params.channels, checked ? [0] : []);
  }
});

test('소리 나누기·일반 자동 복구 모두 수동 출력, 원음 유지, 다른 채널을 보존한다', async () => {
  const ui = screen(withSounds);
  await open(ui, four);
  const manual = {
    level: 85, compress: 20, out_gain_db: 5, limit_db: -3,
    bypass_ranges: [{ start_sec: 1, end_sec: 2 }],
    duck: { ranges: [{ start_sec: 3, end_sec: 4 }], depth_db: 24 },
    burst: { ranges: [{ start_sec: 4, end_sec: 4.2 }] },
  };
  await ui.run('setParams({ out_gain_db: 3 })');
  ui.run('selectCh(1)');
  await ui.run('setParams(' + JSON.stringify(manual) + ')');
  ui.run('S.capabilities.separation.available = true');
  await ui.auto();
  const check = () => {
    const { channels, channel_params: cps } = ui.filter().params;
    assert.deepEqual(channels, [1], ui.element('autoNote_audio').innerHTML);
    assert.deepEqual(cps[0], { out_gain_db: 3 });
    for (const k of Object.keys(manual)) {
      if (k === 'burst') assert.deepEqual(cps[1].burst.ranges.filter((r) => !r.auto), manual.burst.ranges);
      else assert.deepEqual(cps[1][k], manual[k], k);
    }
    return cps[1];
  };
  assert.deepEqual(check().sounds, sounds);
  const fallback = screen();
  fallback.apply(await request('state'));
  fallback.run('selectCh(1); S.capabilities.separation.available = false');
  await fallback.auto();
  assert.match(fallback.element('autoNote_audio').innerHTML, /자동 복구 적용/);
  assert.equal(fallback.filter().params.channel_params[1].sounds, null);
  ui.apply(await request('state'));
  check();
});

test('음성 값 기본으로는 대기 중인 조정과 신·구 소리 나누기를 함께 지운다', async () => {
  const ui = screen(withSounds);
  await open(ui, four);
  ui.run('selectCh(1)');
  await ui.auto();
  assert.ok(isAudioActive(ui.filter()));
  ui.run('queueParams({ sounds: { low: -77 } })');
  await ui.element('resetAudio').onclick();
  assert.equal(ui.run('Object.keys(pending).length'), 0);
  assert.equal(isAudioActive(ui.filter()), false);
  await ui.run('setParams({ stems: { voice: 100, noise: 20 } })');
  assert.ok(isAudioActive(ui.filter()));
  await ui.element('resetAudio').onclick();
  assert.equal(ui.run('effP().stems'), null);
  assert.equal(ui.run('effP().sounds'), null);
  assert.equal(isAudioActive(ui.filter()), false);
});

test('음성만 강조는 기존 소리 나누기와 충돌하지 않고 한 번에 전환된다', async () => {
  const ui = screen(withSounds);
  await open(ui, four);
  ui.run('selectCh(1)');
  await ui.auto();
  assert.deepEqual(ui.run('effP().sounds'), sounds);
  const before = ui.run('S.audioRevision');
  await ui.element('voicePreset').onclick();
  assert.equal(ui.run('S.audioRevision'), before + 1);
  const cp = ui.run('effP()');
  assert.equal(cp.sounds, null);
  assert.equal(cp.stems, null);
  assert.equal(cp.separation.strength, 80);
  assert.equal(cp.separation.mode, 'mask');
  assert.equal(cp.level, 100);
  assert.equal(cp.limit_db, -2);
});

test('늦은 자동 응답을 클립 전환·복귀·삭제, 채널 변경, 수동 조정 뒤에 적용하지 않는다', async () => {
  for (const change of ['전환', '복귀', '삭제', '채널', '수동']) {
    let ready, release;
    const started = new Promise((r) => { ready = r; });
    const blocked = new Promise((r) => { release = r; });
    const ui = screen(async (url, options) => {
      if (!url.endsWith('/auto')) return fetch(base + url, options);
      ready();
      await blocked;
      return Response.json({ suggestion });
    });
    const v = await open(ui, four);
    ui.run('selectCh(1)');
    const pending = ui.auto();
    await started;
    if (change === '전환' || change === '복귀') await open(ui, mono);
    if (change === '복귀') ui.apply(await request('select', { index: v.workspace.active }));
    if (change === '삭제') ui.apply(await request('remove', { index: v.workspace.active }));
    if (change === '채널') ui.run('selectCh(0); selectCh(1)');
    if (change === '수동') await ui.run('setParams({ out_gain_db: 5 })');
    const current = await request('state');
    release();
    await pending;
    assert.deepEqual((await request('state')).project.clips, current.project.clips, change);
    assert.equal(ui.run('soundInfo[1]'), undefined);
    assert.doesNotMatch(ui.element('autoNote_audio').innerHTML, /적용/);
    if (change !== '채널') await assert.rejects(request('filter', {
      id: 'audio_restore', enabled: true, clipEpoch: v.clipEpoch, audioRevision: v.audioRevision,
    }), { code: 'STALE' });
  }
});

test('다른 클립을 열면 전에 찾은 소리와 제안이 비워지고 이전 상태 응답도 무시한다', async () => {
  const ui = screen(withSounds);
  await open(ui, four);
  await ui.auto();
  const old = await request('state');
  assert.ok(ui.run('soundInfo[0]'));
  await open(ui, mono);
  ui.apply(old);
  assert.equal(ui.run('soundInfo[0]'), undefined);
  assert.equal(ui.run('autoNotes[0]'), undefined);
  assert.equal(ui.run('nChannels()'), 1);
  assert.equal(ui.filter().enabled, false);
});

test('이전 채널의 슬라이더 조정을 저장하는 중 다음 채널을 조정해도 값이 섞이지 않는다', async () => {
  const ui = screen();
  await open(ui, four);
  await ui.run('queueParams({ level: 31 }); selectCh(1); setParams({ out_gain_db: 3 })');
  assert.deepEqual(ui.filter().params.channel_params, [{ level: 31 }, { out_gain_db: 3 }, null, null]);
});

test('서버가 거부한 설정을 적용됐다고 표시하지 않는다', async () => {
  const ui = screen((url, opts) => url.endsWith('/filter') ? Response.json({ code: 'BAD_PARAM', error: '거부' }, { status: 400 }) : withSounds(url, opts));
  await open(ui, mono);
  await ui.auto();
  assert.equal(ui.filter().enabled, false);
  assert.equal(ui.element('fxStatus').textContent, '거부');
  assert.doesNotMatch(ui.element('autoNote_audio').innerHTML, /적용/);
});

test('예전 프로젝트의 공통·채널별 대체를 모두 끄면 미리듣기에도 남지 않는다', async () => {
  const ui = screen();
  const { project } = await open(ui, four);
  const file = path.join(dir, 'legacy.json');
  const substitute = { from_channel: 2, ranges: [{ start_sec: 1, end_sec: 1.25 }] };
  const f = project.clips[0].filters.find((x) => x.id === 'audio_restore');
  f.enabled = true;
  Object.assign(f.params, { channels: [0, 1], strength: 0, highpass_hz: 0, substitute, channel_params: [null, { substitute }] });
  fs.writeFileSync(file, JSON.stringify(project));
  ui.apply(await request('open', { file }));
  assert.equal(ui.run('legacySub()'), true);
  await ui.element('legacyFx').onclick({ target: { id: 'legacyOff' } });
  assert.equal(ui.run('legacySub()'), false);
  assert.equal(ui.filter().params.substitute, null);
  assert.equal(ui.filter().params.channel_params[1].substitute, null);
  assert.equal((await request('preview', { duration: 3, measure: false })).preview.active, false);
  await assert.rejects(request('filter', { id: f.id, params: { substitute } }), { code: 'BAD_PARAM' });
});

test('단독 MXF는 같은 원본·출력 구간의 채널만 참조하고 렌더 중 편집을 반영하지 않는다', () => {
  const js = read('seq.js');
  const shots = [{ name: 'A', key: 'card-A', frames: 150 }];
  const window = { binShots: () => shots };
  const Q = { sel: 2, clips: [
    { id: 1, name: 'A', key: 'card-A', in: 0, out: 49 },
    { id: 2, name: 'A', key: 'card-A', in: 100, out: 149, chOff: [1] },
    { id: 3, name: 'A', key: 'card-B', in: 0, out: 49, chOff: [0] },
  ] };
  const T = { off: [false, false], mute: [true, false] };
  const between = (a, b) => js.slice(js.indexOf(a), js.indexOf(b, js.indexOf(a)));
  vm.runInNewContext(between('const shotOf =', 'let monQ') + between('window.seqRestoreSnapshot =', 'window.seqOnCard ='), {
    window, Q, T, api: (url, body) => body,
  });
  const build = (a, b, snapshot) => window.seqBuildRestored('A', { range: { in: a, out: b } }, snapshot);
  assert.equal(build(0, 50).clips[0].chOff, undefined);
  assert.equal(build(0, 150).clips[0].chOff, undefined);
  assert.equal(build(99, 149).clips[0].chOff, undefined);
  assert.deepEqual(build(100, 150).clips[0].chOff, [1]);
  Q.clips.push({ ...Q.clips[1], id: 4, chOff: [3] });
  const original = window.seqRestoreSnapshot('A');
  Q.sel = null;
  Q.clips[1].chOff[0] = 2;
  T.mute[0] = false;
  assert.equal(build(110, 140).clips[0].chOff, undefined);
  assert.deepEqual(build(110, 140, original).clips[0].chOff, [1]);
  assert.equal(build(110, 140, original).tracks.mute[0], true);
  shots[0].key = 'card-B';
  assert.throws(() => build(110, 140, original), /바뀌었습니다/);
});

test('CH2만 +6dB일 때 비교 청취는 CH2만 −6dB, 무음에서는 다음 유효값을 쓴다', async () => {
  const ui = screen();
  await open(ui, four);
  await request('filter', { id: 'audio_restore', enabled: true, params: {
    channels: [1], strength: 0, highpass_hz: 0, channel_params: [null, { out_gain_db: 6 }],
  } });
  const { preview } = await request('preview', { start: 0, duration: 6, measure: 'match' });
  assert.deepEqual(preview.listen_match_by_channel_db, [0, -6, 0, 0]);
  assert.notEqual(preview.listen_match_db, -6);
  ui.element('listenMatch').checked = true;
  ui.run('S.preview = ' + JSON.stringify({ listen_match_db: preview.listen_match_db, listen_match_by_channel_db: preview.listen_match_by_channel_db }));
  ui.run('selectCh(1)');
  assert.ok(Math.abs(20 * Math.log10(ui.run("abGain('processed')")) + 6) < 0.2);
  assert.equal(ui.run("abGain('orig')"), 1);
  ui.run('selectCh(2)');
  assert.equal(ui.run("abGain('processed')"), 1);
  const next = { listen_match_by_channel_db: [-1, -6] };
  ui.run('carryMatch')({ listen_match_by_channel_db: [0, null] }, next);
  assert.equal(next.listen_match_by_channel_db[0], 0);
  assert.equal(next.listen_match_by_channel_db[1], -6);
  assert.equal(ui.run("abGain('processed', { listen_match_db: -2, listen_match_by_channel_db: [0,0,null] })"), 1);
  assert.equal((await request('state')).project.clips[0].filters.find((f) => f.id === 'audio_restore').params.channel_params[1].out_gain_db, 6);
});
