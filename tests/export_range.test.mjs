// 구간 내보내기(D-154): In~Out 구간 계산, 여러 구간을 순서대로(실패·중지·이름 확인), 실제 서버로 전체 + 일부를 MXF로 뽑아 프레임·소리·원본 확인
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createExportBatch } from '../app/lib/export_batch.mjs';
import { buildProject } from '../app/lib/project.mjs';
import { rangeTag } from '../app/lib/shotxml.mjs';
import { sha256File } from '../engine/hash.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL('../app/public/seq_ops.js', import.meta.url), 'utf8'), ctx);
const O = ctx.window.SeqOps;
const plain = (v) => JSON.parse(JSON.stringify(v));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-range-'));
let server = null;
after(() => { server?.kill(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

test('RANGE-1 구간 계산: 없는 쪽은 처음/끝, 밖은 잘라 냄, 구간의 프레임만 순서대로', () => {
  // a(샷 0~9) · b(100~119, 뺀 채널 있음) · c(0~4) = 35프레임
  const c = [{ id: 1, name: 'a', in: 0, out: 9 }, { id: 2, name: 'b', in: 100, out: 119, chOff: [2] }, { id: 3, name: 'c', in: 0, out: 4 }];
  assert.deepEqual(plain(O.ioSpan(c, null, null)), [0, 34]);
  assert.deepEqual(plain(O.ioSpan(c, 5, null)), [5, 34]);
  assert.deepEqual(plain(O.ioSpan(c, null, 12)), [0, 12]);
  assert.deepEqual(plain(O.ioSpan(c, 30, 99)), [30, 34]);
  assert.equal(O.ioSpan(c, 40, 50), null);
  assert.equal(O.ioSpan([], null, null), null);
  const frames = (clips) => plain(clips).flatMap((x) => Array.from({ length: x.out - x.in + 1 }, (_, k) => `${x.name}${x.in + k}`));
  const all = frames(c);
  for (const [a, b] of [[0, 34], [5, 12], [10, 29], [9, 10], [12, 12], [30, 34]]) assert.deepEqual(frames(O.sliceRange(c, a, b)), all.slice(a, b + 1), `${a}~${b}`);
  assert.deepEqual(plain(O.sliceRange(c, 5, 12)), [{ id: 1, name: 'a', in: 5, out: 9 }, { id: 2, name: 'b', in: 100, out: 102, chOff: [2] }]);
  assert.deepEqual(frames(c), all, '받은 배열은 그대로');
});

test('RANGE-2 같은 샷을 잘라 조각마다 다른 채널을 빼면 조각마다 자기 샷 MLT를 쓴다', () => {
  const shot = { name: 's1', label: 'S1', frames: 100 };
  const { xml } = buildProject([['a', 0, 9], ['b', 10, 19], ['a', 20, 29]].map(([f, x, y]) => ({ shot, kind: 'sync', mltPath: `C:/t/${f}.mlt`, range: [x, y] })), {});
  const res = Object.fromEntries([...xml.matchAll(/<producer id="(clip[^"]*)"[\s\S]*?resource">([^<]*)</g)].map((m) => [m[1], path.basename(m[2])]));
  assert.equal(Object.keys(res).length, 2);
  assert.deepEqual([...xml.matchAll(/<entry producer="(clip[^"]*)"/g)].map((m) => res[m[1]]), ['a.mlt', 'b.mlt', 'a.mlt']);
  // 트랙 상태가 다르면 샷 MLT 이름도 다르고, 같으면 같다(끝의 꺼진 값은 없는 것과 같음)
  const tag = (mute, off) => rangeTag({ mute, off });
  assert.equal(tag([false, true], []), tag([false, true, false], [false]));
  assert.notEqual(tag([true], []), tag([], [true]));
  assert.match(rangeTag(null), /^[A-Za-z0-9_-]+$/);
});

test('RANGE-3 여러 구간: 시작 전에 모두 확인, 하나씩 차례로, 실패하면 다음으로, 중지하면 남은 것도 멈춤', async () => {
  const log = [], onDisk = new Set(['D/있음.mxf']);
  let active = 0, gate = null, busy = false;
  const mk = () => createExportBatch({
    targetOf: (d, n) => ({ name: String(n || '').trim(), path: `${d}/${String(n || '').trim()}.mxf` }),
    exists: (f) => onDisk.has(f),
    busy: () => busy,
    prepare: async (it) => { if (it.bad) throw new Error('빈에 없는 클립'); log.push(`준비 ${it.filename}`); return { id: it.id }; },
    run: async (project, o) => {
      assert.equal(active, 0, '둘이 같이 돌면 안 됨');
      active++; log.push(`시작 ${o.filename}`);
      const job = { ok: false, proc: { kill: () => gate?.() }, abort: new AbortController() };
      const done = (async () => {
        if (o.filename === '기다림') await new Promise((r) => (gate = r)); else await new Promise((r) => setTimeout(r, 5));
        active--;
        job.ok = !['실패', '기다림'].includes(o.filename); job.seconds = 1; job.log = job.ok ? '' : '첫 줄\n마지막 이유'; job.verify = job.ok ? { ok: true } : undefined;
      })();
      return { job, done };
    },
  });
  const item = (filename, x = {}) => ({ id: filename, filename, ...x });
  const b = mk();
  const refuse = async (items, re, body = {}) => { await assert.rejects(b.start({ outDir: 'D', items, ...body }), re); assert.equal(b.running(), false); };
  await refuse([], /구간이 없습니다/);
  await refuse([item('가')], /저장 위치/, { outDir: ' ' });
  await refuse([item('가'), item(' ')], /2번째 구간의 파일 이름이 비어/);
  await refuse([item('A'), item('a')], /1번째와 2번째 구간의 파일 이름이 같습니다/);
  await refuse([item('가'), item('있음')], (e) => e.code === 'EXISTS' && e.target === 'D/있음.mxf');
  await refuse([item('가'), item('나', { bad: true })], /2번째 구간\(나\): 빈에 없는 클립/);
  assert.ok(!log.some((l) => l.startsWith('시작')), '하나라도 문제면 아무것도 출력하지 않음');
  busy = true; await refuse([item('가')], (e) => e.code === 'BUSY'); busy = false;

  log.length = 0;
  await b.start({ outDir: 'D', overwrite: true, items: [item('가'), item('실패'), item('있음')] });
  await assert.rejects(b.start({ outDir: 'D', items: [item('다')] }), (e) => e.code === 'BUSY');
  await b.wait();
  assert.deepEqual(log, ['준비 가', '준비 실패', '준비 있음', '시작 가', '시작 실패', '시작 있음']);
  let v = plain(b.view());
  assert.deepEqual(v.items.map((x) => x.status), ['done', 'failed', 'done']);
  assert.match(v.items[1].error, /마지막 이유/);
  assert.ok(v.finished && !v.cancelled);

  await b.start({ outDir: 'D', items: [item('가'), item('기다림'), item('다')] });
  while (!gate) await new Promise((r) => setTimeout(r, 2));
  b.cancel(); gate(); // server.mjs처럼: 남은 것을 막고 지금 것을 멈춘다
  await b.wait();
  v = plain(b.view());
  assert.deepEqual(v.items.map((x) => x.status), ['done', 'cancelled', 'waiting']);
  assert.ok(v.finished && v.cancelled);
});

// ---------------------------------------------------------------- 실제 서버·melt·ffprobe
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const W = 160, H = 90;
test('RANGE-4 실제 출력: 전체와 일부 구간을 한 번에 → 일부의 첫·끝 프레임이 In·Out 프레임, 트랙 상태는 구간마다, 원본 그대로', { timeout: 300000 }, async () => {
  const ffmpeg = requireTool('ffmpeg');
  const media = path.join(dir, 'cam'), out = path.join(dir, '정제본');
  fs.mkdirSync(media);
  const src = ['A001.mov', 'A002.mov'].map((n) => path.join(media, n));
  // 프레임마다 화면이 다른 시험 영상 3초 + 채널마다 높이가 다른 소리(CH1 400Hz · CH2 1500Hz)
  for (const [i, f] of src.entries()) {
    const r = await run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=1920x1080:r=30000/1001:d=3,hue=h=${i * 120}`, '-f', 'lavfi', '-i', 'sine=f=400:r=48000:d=3', '-f', 'lavfi', '-i', 'sine=f=1500:r=48000:d=3',
      '-filter_complex', '[1:a][2:a]join=inputs=2:channel_layout=stereo[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'pcm_s16le', f]); // BT.709 표시 → 빠른 출력(D-168)
    assert.equal(r.code, 0, r.stderr);
  }
  const before = await Promise.all(src.map(sha256File));
  const port = await freePort();
  server = spawn(process.execPath, [fileURLToPath(new URL('../app/server.mjs', import.meta.url)), '--no-open', '--port', String(port)], { env: { ...process.env, LOCALAPPDATA: path.join(dir, 'data') }, windowsHide: true, stdio: 'ignore' });
  const api = async (p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(j.error), j);
    return j;
  };
  for (let i = 0; ; i++) { try { await api('/api/state'); break; } catch (e) { if (i > 80) throw e; await new Promise((r) => setTimeout(r, 250)); } }
  const card = await api('/api/files', { paths: src });
  const L = card.shots[0].frames;
  assert.ok(L >= 89 && L <= 91, `샷 ${L}프레임`);
  const clips = card.picked.map((name, i) => ({ id: i + 1, name, kind: 'sync', in: 5, out: 64 })); // 60 + 60프레임
  const T = { mute: [false, false, false, false], off: [false, false, false, false] };
  const item = (filename, a, b, tracks = T) => ({ id: filename, filename, range: { in: a, out: b }, clips: plain(O.sliceRange(clips, a, b)), tracks });
  const A = 50, B = 99; // 클립 경계(60)를 걸친 구간 50프레임
  // 같은 샷을 쓰는 두 구간의 트랙 상태가 다르다: 일부 구간은 CH1 음소거
  const items = [item('전체', 0, 119), item('일부 sk', A, B, { ...T, mute: [true, false, false, false] })];
  await assert.rejects(api('/api/export/batch', { outDir: out, items: [{ ...items[0], range: { in: 0, out: 70 } }] }), /구간 길이가 클립과 맞지 않습니다/);
  // 보고서만 있어도 목록 전체를 확인한다. 확인 후 새 파일이 생겼다면 승인한 목록이 아니다.
  const report = path.join(out, '일부 sk.export_report.json'), late = path.join(out, '전체.mxf');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(report, 'old report');
  let approval;
  await assert.rejects(api('/api/export/batch', { outDir: out, items }), e => {
    approval = e.approval;
    return e.code === 'EXISTS' && e.target === report && !!approval;
  });
  fs.writeFileSync(late, 'other');
  await assert.rejects(api('/api/export/batch', { outDir: out, items, approval, overwrite: true }), { code: 'OUTPUT_CHANGED' });
  assert.equal(fs.readFileSync(late, 'utf8'), 'other');
  assert.equal(fs.readFileSync(report, 'utf8'), 'old report');
  fs.unlinkSync(late);
  fs.unlinkSync(report);
  await api('/api/export/batch', { outDir: out, items });
  await assert.rejects(api('/api/export/batch', { outDir: out, items }), (e) => e.code === 'BUSY');
  const etas = []; // 예상 남은 시간(D-160): [전체, 지금 것]
  const wait = async () => { for (;;) { const { exportBatch: b, exportJob: j } = await api('/api/progress'); if (b.finished) return b; etas.push([b.remaining_ms, j?.remaining_ms]); await new Promise((r) => setTimeout(r, 300)); } };
  const b = await wait();
  assert.deepEqual(b.items.map((x) => [x.status, x.verify?.ok]), [['done', true], ['done', true]], JSON.stringify(b.items));
  assert.deepEqual(b.items.map((x) => x.frames), [120, B - A + 1]);
  const known = etas.filter(([all]) => all != null);
  assert.ok(known.length > 0 && known.every(([all]) => all >= 0 && all < 300000), JSON.stringify(etas));
  assert.equal((await api('/api/state')).project, null, '편집 타임라인의 출력용 프로젝트는 바꾸지 않음');
  const files = items.map((x) => path.join(out, `${x.filename}.mxf`));
  assert.deepEqual(fs.readdirSync(out).filter((f) => !/\.json(\.tmp)?$/.test(f)).sort(), ['일부 sk.mxf', '전체.mxf'].sort(), '임시 파일이 남지 않음'); // 보고서는 SHA-256을 채우며 잠깐 .tmp로 다시 쓴다
  // 출력 SHA-256은 끝난 뒤 뒤에서 계산해 보고서에 채운다(D-168) — 끝났다고 알린 때는 '계산 중'일 수 있다
  const reportOf = () => JSON.parse(fs.readFileSync(path.join(out, '일부 sk.export_report.json'), 'utf8'));
  for (let i = 0; reportOf().output.sha256_status === '계산 중'; i++) { assert.ok(i < 200, 'SHA-256이 보고서에 채워지지 않음'); await new Promise((r) => setTimeout(r, 100)); }
  const rep = reportOf();
  assert.equal(rep.output.sha256_status, '완료');
  assert.ok(!fs.readdirSync(out).some((f) => f.endsWith('.tmp')), '보고서 임시 파일이 남지 않음');
  assert.equal(rep.renderer.used, 'ffmpeg', JSON.stringify(rep.renderer)); // BT.709 표시 1080p 원본은 빠른 출력으로 — 아래 In·Out 프레임 확인이 빠른 출력의 프레임 위치를 지킨다
  assert.deepEqual(rep.timeline.range, { in_frame: A, out_frame_inclusive: B });
  assert.equal(rep.timeline.frames, B - A + 1);
  assert.equal(rep.output.sha256, await sha256File(files[1]));

  const gray = async (f) => { const r = path.join(dir, `${path.basename(f)}.gray`); assert.equal((await run(ffmpeg, ['-v', 'error', '-y', '-i', f, '-map', '0:v:0', '-vf', `scale=${W}:${H},format=gray`, '-f', 'rawvideo', r])).code, 0); const d = fs.readFileSync(r); return Array.from({ length: d.length / (W * H) }, (_, k) => d.subarray(k * W * H, (k + 1) * W * H)); };
  const [whole, part] = [await gray(files[0]), await gray(files[1])];
  assert.deepEqual([whole.length, part.length], [120, B - A + 1]);
  const diff = (x, y) => { let s = 0; for (let i = 0; i < x.length; i++) s += Math.abs(x[i] - y[i]); return s / x.length; };
  const nearest = (p) => whole.map((w, k) => [diff(w, p), k]).sort((x, y) => x[0] - y[0])[0][1];
  for (const k of [0, 1, 9, 10, part.length - 1]) assert.equal(nearest(part[k]), A + k, `일부 ${k}번째 프레임`);

  // 소리: 전체는 CH1에 소리가 있고, 일부는 CH1만 무음(구간마다 자기 트랙 상태)
  const rms = async (f, tr) => { const r = await run(ffmpeg, ['-hide_banner', '-i', f, '-map', `0:a:${tr}`, '-af', 'volumedetect', '-f', 'null', '-']); return Number(r.stderr.match(/mean_volume: (-?[\d.]+|-inf)/)?.[1].replace('-inf', '-200')); };
  assert.ok(await rms(files[0], 0) > -40 && await rms(files[0], 1) > -40);
  assert.ok(await rms(files[1], 0) < -80, 'CH1 음소거');
  assert.ok(await rms(files[1], 1) > -40);

  // 이미 있는 파일: 덮어쓰기 전에 묻게 거부, 덮어쓰기면 다시 만든다. 중지하면 남은 것은 만들지 않고 예전 파일은 그대로
  await assert.rejects(api('/api/export/batch', { outDir: out, items: [items[1]] }), (e) => e.code === 'EXISTS' && e.target === [files[1], report].join('\n') && !!e.approval);
  const old = await Promise.all(files.map(sha256File));
  await api('/api/export/batch', { outDir: out, overwrite: true, items });
  await api('/api/export/cancel', {});
  const c = await wait();
  assert.equal(c.cancelled, true);
  assert.ok(c.items.every((x) => x.status !== 'done'), JSON.stringify(c.items));
  assert.deepEqual(await Promise.all(files.map(sha256File)), old, '중지하면 예전 파일 그대로');
  assert.ok(!fs.readdirSync(out).some((f) => f.startsWith('.nrs_export_')), '중지 뒤 임시 파일 없음');
  // 중지한 뒤 다시 시작할 수 있다
  await api('/api/export/batch', { outDir: out, overwrite: true, items: [items[1]] });
  assert.equal((await wait()).items[0].status, 'done');
  assert.deepEqual(await Promise.all(src.map(sha256File)), before, '원본 그대로');
});
