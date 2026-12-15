// 타임라인 클립의 연결 상태(D-163): 카드를 빼면 끊김, 다시 꽂거나 다른 드라이브 글자로 꽂으면 저절로 이어짐,
// 같은 자리에 같은 이름 클립이 든 다른 카드를 꽂으면 끊김 그대로(그 카드의 화면·소리를 쓰지 않는다)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { pipeFile } from '../app/lib/browser_proxy.mjs';
import { Library, sourceReplaced } from '../app/lib/library.mjs';
import { clipMark } from '../app/lib/p2.mjs';
import { FFMPEG } from '../app/lib/paths.mjs';
import { createSourceLinks, filesOfKey, moveShot, sameShotKey } from '../app/lib/source_links.mjs';

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-links-')); });
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

// 카드 흉내: 목록 읽기에는 CLIP의 XML과 파일이 있는지만 쓴다
function card(name, clips) {
  const C = path.join(dir, name, 'CONTENTS');
  for (const d of ['CLIP', 'VIDEO', 'AUDIO', 'PROXY', 'ICON']) fs.mkdirSync(path.join(C, d), { recursive: true });
  for (const [n, frames, start, size = 100] of clips) {
    fs.writeFileSync(path.join(C, 'CLIP', `${n}.XML`), `<?xml version="1.0"?><P2Main><ClipContent><ClipName>${n}</ClipName><Duration>${frames}</Duration><EssenceList><Video><Codec Class="50">AVC-I_1080/59.94i</Codec><StartTimecode>00:00:00:00</StartTimecode></Video><Audio></Audio></EssenceList><ClipMetadata><Device><ModelName>T</ModelName></Device><Shoot><StartDate>${start}</StartDate></Shoot></ClipMetadata></ClipContent></P2Main>`);
    fs.writeFileSync(path.join(C, 'VIDEO', `${n}.MXF`), Buffer.alloc(size));
    fs.writeFileSync(path.join(C, 'AUDIO', `${n}00.MXF`), Buffer.alloc(10));
  }
  return C;
}
const refOf = (s) => ({ key: s.key, dir: path.dirname(path.dirname(s.video[0].file)), frames: s.frames, start: s.shootStart });
// 빈 흉내(server.mjs loadSources와 같은 순서)
function bin() {
  const b = { lib: null, moved: 0, adds: 0 };
  b.links = createSourceLinks({ getLib: () => b.lib, onMoved: () => b.moved++, letters: () => [],
    addDir: (d, only) => { b.adds++; b.lib ??= new Library(); b.lib.add(d, { only, shallow: true }); },
    addFiles: (f) => { b.adds++; b.lib ??= new Library(); b.lib.addPaths(f); } });
  return b;
}

test('LINK-1 카드를 빼면 끊김, 다시 꽂으면 이어짐, 같은 자리의 다른 카드는 끊김 그대로', async () => {
  const at = (n) => path.join(dir, n);
  const C = card('slot', [['0001AA', 300, '2026-12-01T08:00:00+00:00'], ['0002BB', 200, '2026-12-01T08:10:00+00:00']]);
  // 다른 카드: 첫 클립의 이름·영상 크기가 같다(촬영 시각·길이만 다름)
  card('other', [['0001AA', 310, '2026-12-05T10:00:00+00:00']]);
  const b = bin();
  b.lib = new Library();
  b.lib.add(C);
  const [s1, s2] = b.lib.shots, shots = [refOf(s1), refOf(s2)], ok = async () => Object.values((await b.links.check({ shots })).shots).map((x) => x.ok);
  assert.deepEqual(await ok(), [true, true]);
  assert.equal(sourceReplaced(s1), false);
  fs.renameSync(at('slot'), at('away'));
  assert.deepEqual(await ok(), [false, false]);
  assert.equal(sourceReplaced(s1), false, '없는 것은 바뀐 것이 아니다');
  fs.renameSync(at('other'), at('slot'));
  assert.deepEqual(await ok(), [false, false], '이름·크기가 같아도 다른 카드');
  assert.equal(sourceReplaced(s1), true);
  fs.renameSync(at('slot'), at('other'));
  fs.renameSync(at('away'), at('slot'));
  assert.deepEqual(await ok(), [true, true]);
  assert.equal(sourceReplaced(s1), false);
  assert.equal(b.adds, 0);
  assert.equal(b.lib.shots.length, 2);
});

test('LINK-2 프로그램을 다시 켠 뒤: 적어 둔 자리에서 같은 클립을 찾아 빈에 넣고, 다른 카드면 넣지 않는다', async () => {
  const C = card('again', [['0005EE', 300, '2026-12-01T08:00:00+00:00'], ['0006FF', 200, '2026-12-01T08:10:00+00:00'], ['0007GG', 90, '2026-12-01T08:20:00+00:00']]);
  const was = new Library();
  was.add(C);
  const refs = was.shots.slice(0, 2).map(refOf), b = bin();
  const r = await b.links.check({ shots: refs });
  assert.deepEqual(refs.map((x) => r.shots[x.key].ok), [true, true]);
  assert.equal(r.changed, true);
  assert.equal(b.adds, 1, '카드마다 한 번에');
  assert.deepEqual(b.lib.shots.map((s) => s.id), ['0005EE', '0006FF'], '타임라인에 있는 클립만');
  assert.equal((await b.links.check({ shots: refs })).changed, false);
  // 촬영 시각이 다른 같은 이름 클립 = 다른 원본
  const c = bin(), r2 = await c.links.check({ shots: [{ ...refs[0], start: '2025-01-01T00:00:00+00:00' }, { ...refs[1], frames: 201 }] });
  assert.deepEqual(Object.values(r2.shots).map((x) => x.ok), [false, false]);
  assert.equal(c.adds, 0);
  assert.equal(c.lib, null);
});

test('LINK-3 일반 파일: 크기가 다르면 끊김, 되돌아오면 이어짐, 복구 결과 파일도 본다', async () => {
  const f = path.join(dir, 'a, b:1.mp4'.replace(':', '_'));
  execFileSync(FFMPEG, ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30000/1001', '-frames:v', '30', '-pix_fmt', 'yuv420p', f], { windowsHide: true });
  const was = new Library(), [s] = was.addPaths([f]), shots = [{ key: s.key, dir, frames: s.frames }], b = bin();
  const ok = async () => (await b.links.check({ shots, restored: [f, path.join(dir, 'none.mov')] }));
  let r = await ok();
  assert.equal(r.shots[s.key].ok, true);
  assert.deepEqual(r.restored, { [f]: true, [path.join(dir, 'none.mov')]: false });
  const orig = fs.readFileSync(f);
  fs.writeFileSync(f, Buffer.concat([orig, Buffer.alloc(5)]));
  assert.equal((await ok()).shots[s.key].ok, false);
  assert.equal(sourceReplaced(b.lib.shots[0]), true);
  fs.writeFileSync(f, orig);
  assert.equal((await ok()).shots[s.key].ok, true);
  fs.rmSync(f);
  assert.equal((await ok()).shots[s.key].ok, false);
});

test('LINK-4 key 읽기와 드라이브 글자: 일반 파일은 글자만 다르면 같은 원본, 경로 옮기기', () => {
  const k = 'file:E:\\A\\a,b.MP4:10,E:\\A\\c.MP4:20';
  assert.deepEqual(filesOfKey(k), [{ file: 'E:\\A\\a,b.MP4', size: 10 }, { file: 'E:\\A\\c.MP4', size: 20 }]);
  assert.equal(sameShotKey(k, k.replaceAll('E:', 'F:')), true);
  assert.equal(sameShotKey(k, k.replace(':20', ':21')), false);
  assert.equal(sameShotKey('p2:aa:0001', 'p2:bb:0001'), false);
  const p2 = { source: 'p2', key: 'p2:aa:0001', video: [{ file: 'E:\\CONTENTS\\VIDEO\\0001.MXF' }], channels: [{ inputs: ['E:\\CONTENTS\\AUDIO\\000100.MXF', null] }, { inputs: ['C:\\work\\ch2.wav'] }], proxy: 'E:\\CONTENTS\\PROXY\\0001.MOV', partProxies: ['E:\\CONTENTS\\PROXY\\0001.MOV'], icon: 'E:\\CONTENTS\\ICON\\0001.BMP' };
  moveShot(p2, 'G');
  assert.deepEqual([p2.key, p2.video[0].file, p2.channels[0].inputs, p2.channels[1].inputs[0], p2.proxy, p2.icon], ['p2:aa:0001', 'G:\\CONTENTS\\VIDEO\\0001.MXF', ['G:\\CONTENTS\\AUDIO\\000100.MXF', null], 'C:\\work\\ch2.wav', 'G:\\CONTENTS\\PROXY\\0001.MOV', 'G:\\CONTENTS\\ICON\\0001.BMP']);
  const file = { source: 'file', key: k, video: [{ file: 'E:\\A\\a,b.MP4' }, { file: 'E:\\A\\c.MP4' }], files: ['E:\\A\\a,b.MP4', 'E:\\A\\c.MP4'], channels: [], proxy: 'E:\\A\\a,b.MP4', icon: null };
  moveShot(file, 'G');
  assert.equal(file.key, k.replaceAll('E:', 'G:'));
  assert.equal(file.files[1], 'G:\\A\\c.MP4');
});

test('LINK-5 카드 클립의 정체: 시각이 달라도 내용이 같으면 같은 것, 시각·크기가 같으면 다시 읽지 않는다', () => {
  const C = card('mark', [['0001AA', 300, '2026-12-01T08:00:00+00:00']]), f = path.join(C, 'CLIP', '0001AA.XML'), m = clipMark(C, '0001AA');
  assert.equal(clipMark(C, '0001AA', m), m);
  fs.utimesSync(f, new Date(1e12), new Date(1e12));
  const n = clipMark(C, '0001AA', m);
  assert.notEqual(n, m);
  assert.equal(n.sha, m.sha);
  assert.equal(clipMark(C, 'none'), null);
});

test('LINK-6 보내는 중에 카드를 빼서 읽기가 실패하면 그 연결만 끊는다(서버가 꺼지지 않음)', async () => {
  const res = new PassThrough(), src = new Readable({ read() {} });
  res.resume();
  const closed = new Promise((r) => res.once('close', r));
  pipeFile(res, src);
  src.push(Buffer.alloc(10));
  src.destroy(Object.assign(new Error('EIO'), { code: 'EIO' }));
  await closed;
  assert.equal(res.destroyed, true);
});

test('LINK-BARE 이름표 없는 옛 클립(D-165): 전에 쓰던 폴더에서 이름·길이가 같은 것이 하나일 때만 잇는다', async () => {
  const C = card('bare1', [['0007AB', 120, '2026-12-01T08:00:00+00:00'], ['0008CD', 90, '2026-12-01T08:10:00+00:00']]);
  let lib = null; const known = [path.dirname(C)];
  const links = createSourceLinks({ getLib: () => lib, places: () => known, letters: () => [], addFiles: () => {}, addDir: (d, only) => { lib ??= new Library(); lib.add(d, { only, shallow: true }); } });
  assert.equal((await links.check({ bare: [{ name: '0007AB', frames: 121 }, { name: '0009ZZ', frames: 5 }] })).changed, false);
  assert.equal(lib, null, '길이가 다르면 넣지 않는다');
  const r = await links.check({ bare: [{ name: '0007AB', frames: 120 }] });
  assert.equal(r.changed, true);
  assert.deepEqual(lib.shots.map((s) => [s.id, s.frames]), [['0007AB', 120]]);
  // 같은 이름·길이의 클립이 다른 카드에도 있으면 어느 것인지 모르므로 잇지 않는다
  known.push(card('bare2', [['0008CD', 90, '2026-12-09T08:10:00+00:00']]));
  assert.equal((await links.check({ bare: [{ name: '0008CD', frames: 90 }] })).changed, false);
});
