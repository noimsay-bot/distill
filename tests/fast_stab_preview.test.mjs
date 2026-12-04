// 흔들림 분석을 나눠서 빠르게·옮긴 자리의 보정음을 파일 없이·화면 버퍼 장부 맞추기(D-133) — 빨라져도 값은 같아야 한다
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createRestoreService } from '../app/lib/restore_api.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { detectHeads, faceDetectorAvailable, headTap } from '../engine/face.mjs';
import { inspect } from '../engine/media_io.mjs';
import { previewAudio } from '../engine/preview.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { analyzeShake } from '../engine/stabilize.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const SELF = fileURLToPath(import.meta.url);
const opened = async (file) => (await inspect(file)).video[0];

if (process.env.NRS_STAB_CHILD) {
  // SIMD를 끈 프로세스에서 같은 파일을 분석한 값
  const [file, interlaced] = JSON.parse(process.env.NRS_STAB_CHILD);
  process.stdout.write(JSON.stringify(await analyzeShake(file, await opened(file), { interlaced, tff: true, threads: 1 })));
} else {
  let ctx, shake, shakeI;
  before(async () => {
    ctx = await makeContext();
    // 흔들리는 화면: 큰 시험 그림 안에서 잘라 내는 자리를 움직인다. 2.5초에 다른 장면
    const ff = requireTool('ffmpeg');
    const src = "color=gray:s=800x600:r=60:d=5,noise=alls=90:all_seed=5,gblur=2.5,eq=contrast=4,noise=alls=6:allf=t,crop=640:400:'80+14*sin(n/9)+3*sin(n/3)':'100+11*cos(n/8)+2*sin(n/2.3)',eq=brightness='if(lt(t,2.5),0,0.3)':eval=frame";
    shake = path.join(ctx.dir, 'shake.mkv');
    shakeI = path.join(ctx.dir, 'shake_i.mkv');
    let r = await run(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', src, '-vf', 'fps=30', '-c:v', 'ffv1', '-pix_fmt', 'yuv422p', shake]);
    assert.equal(r.code, 0, r.stderr);
    r = await run(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', src, '-vf', 'tinterlace=interleave_top,setfield=tff', '-c:v', 'ffv1', '-pix_fmt', 'yuv422p', shakeI]);
    assert.equal(r.code, 0, r.stderr);
  });
  after(() => { if (ctx) cleanupContext(ctx); });

  test('FS-1 흔들림 분석: 작업자 1개·여러 개·SIMD 없이·쉬어 가며 해도 값이 완전히 같다', async () => {
    for (const [file, interlaced, units] of [[shake, false, 150], [shakeI, true, 300]]) {
      const v = await opened(file), o = { interlaced, tff: true };
      const one = await analyzeShake(file, v, { ...o, threads: 1 });
      assert.equal(one.motion.length, units);
      assert.ok(one.motion.filter((m) => Math.hypot(m[0], m[1]) > 1).length > units / 3, '움직임을 재지 못함');
      let held = 0;
      const many = await analyzeShake(file, v, { ...o, threads: 4, background: true, totalFrames: 150, onProgress: (x) => assert.ok(x >= 0 && x < 1), hold: () => (++held % 3 ? null : new Promise((r) => setTimeout(r, 20))) });
      assert.deepEqual(many, one);
      assert.ok(held > 0);
      const c = spawnSync(process.execPath, [SELF], { env: { ...process.env, NRS_NO_WASM: '1', NRS_STAB_CHILD: JSON.stringify([file, interlaced]), NODE_TEST_CONTEXT: '' }, encoding: 'utf8' });
      assert.equal(c.status, 0, c.stderr);
      assert.deepEqual(JSON.parse(c.stdout), JSON.parse(JSON.stringify(one)));
    }
  });

  test('FS-2 흔들림 분석 취소: 바로 끝나고 오류로 알린다', async () => {
    const ac = new AbortController(), v = await opened(shake);
    const p = analyzeShake(shake, v, { signal: ac.signal, hold: () => new Promise((r) => setTimeout(r, 50)) });
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(p);
  });

  test('FS-3 같은 디코드에서 함께 뽑은 얼굴용 화면 = 따로 뽑은 결과', { skip: !faceDetectorAvailable() }, async () => {
    for (const [file, interlaced] of [[shake, false], [shakeI, true]]) {
      const v = await opened(file), tap = headTap(v, { totalFrames: 150 });
      try {
        const a = await analyzeShake(file, v, { interlaced, tff: true, tap: tap.args });
        assert.deepEqual(a, await analyzeShake(file, v, { interlaced, tff: true }), '함께 뽑아도 흔들림 값은 같다');
        // 얼굴 찾기에 들어가는 화면이 바이트까지 같은지
        const alone = path.join(ctx.dir, `alone${interlaced}.gray`);
        const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', file, ...tap.args.slice(0, -1), alone]);
        assert.equal(r.code, 0, r.stderr);
        assert.ok(fs.readFileSync(alone).equals(fs.readFileSync(tap.file)));
        assert.deepEqual(await detectHeads(file, v, { totalFrames: 150, tap }), await detectHeads(file, v, { totalFrames: 150 }));
      } finally { tap.close(); }
      assert.equal(fs.existsSync(tap.file), false, '임시 화면을 지운다');
    }
  });

  const wav = (f, ch) => { const b = fs.readFileSync(f), x = new Float32Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length)); return Array.from({ length: ch }, (_, c) => x.filter((__, i) => i % ch === c)); };
  const bytes = (x) => Buffer.from(x.buffer, x.byteOffset, x.byteLength);

  test('FS-4 파일 없이 받은 표본 = WAV 표본, 음량 맞춤 값만 재도 같은 값', async () => {
    const p = createProject('fs');
    await addSource(p, ctx.files.stereo);
    const a = p.clips[0].filters.find((x) => x.id === 'audio_restore');
    a.enabled = true;
    a.params = { ...a.params, strength: 50, channels: [0] }; // 둘째 채널은 원음 그대로 → processed가 null
    const o = { start: 0.5, duration: 2 };
    const f = await previewAudio(p, { ...o, outDir: path.join(ctx.dir, 'fs4') });
    const none = path.join(ctx.dir, 'fs4none');
    const m = await previewAudio(p, { ...o, outDir: none, inline: true, measure: 'match' });
    const q = await previewAudio(p, { ...o, outDir: none, inline: true, measure: false });
    assert.equal(fs.existsSync(none), false, '파일을 쓰지 않는다');
    assert.equal(m.files, null);
    const orig = wav(f.files.orig, 2), proc = wav(f.files.processed, 2);
    for (const r of [m, q]) {
      r.pcm.orig.forEach((x, c) => assert.ok(bytes(x).equals(bytes(orig[c])), `원음 CH${c + 1}`));
      r.pcm.processed.forEach((x, c) => assert.ok(bytes(x ?? r.pcm.orig[c]).equals(bytes(proc[c])), `보정음 CH${c + 1}`));
      assert.equal(r.pcm.processed[1], null);
      assert.deepEqual(r.peaks, f.peaks);
    }
    assert.ok(!bytes(m.pcm.processed[0]).equals(bytes(m.pcm.orig[0])), '첫 채널은 처리된다');
    assert.equal(m.listen_match_db, f.listen_match_db);
    assert.equal(m.loudness, null);
    assert.equal(q.loudness, null);
  });

  test('FS-5 미리듣기 API: 표본이 든 응답, 첫 창 바로 뒤의 다음 창은 첫 창 다음에 만들고 더 새 요청이 있으면 만들지 않는다', async () => {
    const handle = createRestoreService({ workDir: path.join(ctx.dir, 'work') });
    const server = http.createServer(async (req, res) => { if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end(); });
    server.keepAliveTimeout = 120000;
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`, order = [];
    const post = async (p, body) => {
      const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const buf = Buffer.from(await r.arrayBuffer());
      if (r.headers.get('content-type').includes('json')) return { status: r.status, json: JSON.parse(buf) };
      const n = buf.readUInt32LE(0), head = JSON.parse(buf.subarray(4, 4 + n));
      assert.equal(n % 4, 0);
      return { status: r.status, head, body: buf.subarray(4 + n) };
    };
    const asked = (name, body) => post('/api/restore/preview', body).then((r) => { order.push(name); return r; });
    try {
      assert.equal((await post('/api/restore/new', { path: ctx.files.noisy })).status, 200);
      await post('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { strength: 50, channels: [0] } });
      // 다음 창 요청이 먼저 닿아도 첫 창 뒤에
      const next = asked('next', { start: 3, duration: 2, quick: true, next: true, inline: true, measure: false, after: 7 });
      const first = asked('first', { start: 0, duration: 3, now: true, quick: true, inline: true, measure: 'match', seq: 7 });
      const [a, b] = await Promise.all([first, next]);
      assert.deepEqual(order, ['first', 'next']);
      for (const [r, s, d] of [[a, 0, 3], [b, 3, 2]]) {
        assert.ok(r.head, JSON.stringify(r.json));
        const { preview, planes } = r.head;
        assert.ok(Math.abs(preview.start - s) < 0.001 && preview.samples === d * 48000 && preview.active);
        assert.equal(preview.pcm, undefined);
        assert.equal(r.body.length, planes.length * preview.samples * 4);
        assert.deepEqual(planes, [{ kind: 'orig', channel: 0 }, { kind: 'processed', channel: 0 }]);
      }
      assert.equal((await fetch(`${base}/api/restore/audio/orig`)).status, 404, '파일로 만들지 않은 미리듣기');
      // 파일로 부르면 예전처럼 — 표본도 같다
      const f = await post('/api/restore/preview', { start: 0, duration: 3, quick: true });
      assert.equal(f.status, 200);
      const w = Buffer.from(await (await fetch(`${base}/api/restore/audio/processed`)).arrayBuffer());
      assert.ok(w.subarray(44).equals(a.body.subarray(a.body.length / 2)));
      // 기다리는 동안 더 새 다음 창 요청이 오면 옛것은 만들지 않는다
      const o1 = post('/api/restore/preview', { start: 3, duration: 2, quick: true, next: true, inline: true, after: 99 });
      await new Promise((r) => setTimeout(r, 100));
      const o2 = post('/api/restore/preview', { start: 5, duration: 1, quick: true, next: true, inline: true });
      assert.equal((await o1).json.code, 'SUPERSEDED');
      assert.ok((await o2).head);
    } finally {
      server.close();
      server.closeAllConnections();
      await handle.close();
    }
  });

  // 크롬은 SourceBuffer가 차면(영상 150MB) 앱에 알리지 않고 먼 부분을 지운다. 그 자리로 돌아가면 다시 받아야 한다
  test('FS-6 화면: 브라우저가 몰래 지운 구간으로 돌아가면 다시 받는다(받았다는 기록만 믿고 기다리지 않는다)', async () => {
    const asked = [];
    class SB extends EventTarget {
      list = []; timestampOffset = 0; appendWindowStart = 0; appendWindowEnd = Infinity;
      get buffered() { const l = [...this.list].sort((a, b) => a[0] - b[0]); return { length: l.length, start: (i) => l[i][0], end: (i) => l[i][1] }; }
      appendBuffer() { const t = this.timestampOffset; queueMicrotask(() => { this.list.push([t, t + 5]); this.dispatchEvent(new Event('updateend')); }); }
      remove(a, b) { queueMicrotask(() => { this.list = this.list.filter(([s, e]) => e <= a || s >= b); this.dispatchEvent(new Event('updateend')); }); }
      abort() {}
    }
    const made = [];
    class MS extends EventTarget { static isTypeSupported() { return true; } readyState = 'open'; constructor() { super(); setTimeout(() => this.dispatchEvent(new Event('sourceopen'))); } addSourceBuffer() { const s = new SB(); made.push(s); return s; } endOfStream() {} }
    const avcc = new Uint8Array([0, 0, 0, 1, 0x61, 0x76, 0x63, 0x43, 1, 0x64, 0, 0x28, 0, 0, 0, 0]);
    const fetch = async (u) => {
      const q = new URL(u, 'http://x').searchParams;
      if (q.get('seg') === 'info') return { ok: true, json: async () => ({ mode: 'seg', segs: 40, seg_frames: 150, fps_num: 30, fps_den: 1, frames: 6000, duration: 200, audio: null, part_over: 0 }) };
      asked.push(Number(q.get('i')));
      let n = 0;
      return { ok: true, headers: { get: () => '0' }, arrayBuffer: async () => avcc.buffer, body: { getReader: () => ({ read: async () => (n++ ? { done: true } : { done: false, value: avcc }) }) } };
    };
    const window = { MediaSource: MS };
    vm.runInNewContext(fs.readFileSync(new URL('../app/public/seg_player.js', import.meta.url), 'utf8'), { window, MediaSource: MS, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} }, fetch, AbortController, console, queueMicrotask, setTimeout });
    const video = Object.assign(new EventTarget(), { dataset: {}, currentTime: 0, paused: true, seeking: false, getAttribute: () => null });
    const settle = () => new Promise((r) => setTimeout(r, 60));
    const seek = async (t) => { video.currentTime = t; video.seeking = true; video.dispatchEvent(new Event('seeking')); await settle(); video.seeking = false; };
    await window.attachProxyVideo(video, '/v');
    await settle();
    await seek(50.5);
    await seek(1);
    assert.deepEqual(asked, [0, 10], '남아 있는 구간은 다시 받지 않는다');
    made[0].list = made[0].list.filter(([s]) => s !== 0); // 브라우저가 몰래 지움
    await seek(1);
    assert.deepEqual(asked, [0, 10, 0]);
    assert.equal(window.segPlayerState(video).lost, 1);
    assert.deepEqual([...window.segPlayerState(video).v], [0, 10]);
  });
}
