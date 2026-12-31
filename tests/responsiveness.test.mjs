import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { capCacheAsync, capCacheSoon } from '../app/lib/cache_cap.mjs';
import { recallProbe, rememberProbe } from '../app/lib/probe_memo.mjs';
import { Library, prefetchFiles } from '../app/lib/library.mjs';
import { makeContext, cleanupContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { spawn } from 'node:child_process';
import { createClipKindService, measureLevels, hasVoice } from '../app/lib/clip_kind.mjs';
import { requireTool, run } from '../engine/tools.mjs';

// 이전 서버 측 RMS 계산과 실제 FFmpeg 출력 전체를 비교한다.
async function pcmLevels(ffmpeg, file) {
  const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-vn', '-af', 'pan=mono|c0=c0', '-ar', '48000', '-f', 's16le', '-'], { windowsHide: true });
  const parts = []; let bytes = 0;
  p.stdout.on('data', d => { parts.push(d); bytes += d.length; });
  await new Promise((resolve, reject) => { p.on('error', reject); p.on('close', code => code === 0 ? resolve() : reject(new Error('PCM 해독 실패'))); });
  const b = Buffer.concat(parts), db = [];
  for (let o = 0; o + 9600 <= b.length; o += 9600) {
    let sum = 0;
    for (let i = o; i < o + 9600; i += 2) sum += (b.readInt16LE(i) / 32768) ** 2;
    db.push(10 * Math.log10(sum / 4800 + 1e-20));
  }
  db.sort((a, b) => a - b);
  const q = f => db[Math.floor(f * (db.length - 1))];
  return { result: db.length ? { p95_db: Math.round(q(.95) * 10) / 10, spread_db: Math.round((q(.95) - q(.5)) * 100) / 100 } : null, bytes };
}

test('반응 속도: 네이티브 CH1 분석은 이전 RMS·판정과 같고 무음·불완전 창을 보존', async () => {
  const ctx = await makeContext();
  try {
    const ffmpeg = requireTool('ffmpeg');
    const cases = [ctx.files.video];
    for (const [name, source] of [['silence', 'anullsrc=r=48000:cl=mono'], ['changing', 'aevalsrc=0.1*sin(2*PI*440*t)*(0.2+0.8*abs(sin(t))):s=48000'], ['short', 'anullsrc=r=48000:cl=mono']]) {
      const f = path.join(ctx.dir, `${name}.wav`);
      const r = await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', source, '-t', name === 'short' ? '0.05' : '3.25', '-c:a', 'pcm_s16le', f]);
      assert.equal(r.code, 0, r.stderr); cases.push(f);
    }
    const measurements = [];
    for (const f of cases) {
      const hash = await sha256File(f);
      let t = performance.now(); const old = await pcmLevels(ffmpeg, f); const previous = performance.now() - t;
      t = performance.now(); const native = await measureLevels(ffmpeg, f); const current = performance.now() - t;
      assert.deepEqual(native, old.result); assert.equal(hasVoice(native), hasVoice(old.result));
      assert.equal(await sha256File(f), hash);
      measurements.push({ file: path.basename(f), previous_ms: previous, native_ms: current, previous_pcm_bytes: old.bytes });
    }
    console.log(JSON.stringify({ ch1_measurements: measurements, source_unchanged: true }));
  } finally { cleanupContext(ctx); }
});

test('반응 속도: 타임라인 경계·끝·트림·순서 변경은 기존 계산과 같음', () => {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../app/public/seq_ops.js', import.meta.url), 'utf8'), ctx);
  const O = ctx.window.SeqOps;
  const clips = Array.from({ length: 10000 }, (_, i) => ({ id: i, in: i % 13, out: i % 13 + i % 37 }));
  let idx = O.timelineIndex(clips);
  for (const t of [-1, 0, 1, 37, O.total(clips) - 1, O.total(clips), O.total(clips) + 1]) {
    assert.equal(JSON.stringify(idx.at(t)), JSON.stringify(O.at(clips, t)));
  }
  for (const i of [0, 1, 9999, 10000, -1]) assert.equal(idx.startOf(i), O.startOf(clips, i));
  let sum = 0;
  const bench = (fn) => { const t = performance.now(); for (let i = 0; i < 5000; i++) sum += fn((i * 7919) % idx.total)?.i || 0; return performance.now() - t; };
  const linear = bench(t => O.at(clips, t)), indexed = bench(t => idx.at(t));
  clips[0].out += 10; clips.reverse(); idx = O.timelineIndex(clips);
  assert.equal(idx.total, O.total(clips));
  assert.equal(JSON.stringify(idx.at(500)), JSON.stringify(O.at(clips, 500)));
  console.log(JSON.stringify({ timeline_10000_clips_5000_seeks_ms: { linear, indexed }, checksum: sum }));
});

test('반응 속도: 연결 클립은 싱크 확정 뒤 남은 조각을 해독하지 않음, 누락 원본은 거부', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-kind-fast-'));
  try {
    const files = ['a', 'b', 'c'].map(n => { const f = path.join(dir, n); fs.writeFileSync(f, n); return f; });
    const shot = { key: 'p2:test', id: 'test', source: 'p2', seconds: 90, channels: [{ inputs: files }] };
    let reads = 0;
    const svc = createClipKindService({ getShot: () => shot, shotDir: () => path.join(dir, 'cache'), ffmpeg: '', measure: async () => { reads++; return { p95_db: -30, spread_db: 4 }; } });
    assert.equal((await svc.kindOf('test')).kind, 'sync'); assert.equal(reads, 1);
    assert.equal((await svc.kindOf('test')).kind, 'sync'); assert.equal(reads, 1);
    fs.unlinkSync(files[2]);
    await assert.rejects(svc.kindOf('test'), /카드나 드라이브/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('반응 속도: 비동기 캐시 정리 중 이벤트 처리·현재 항목 보존·중복 정리 병합', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-cache-'));
  try {
    const old = new Date(Date.now() - 3600000);
    for (let i = 0; i < 100; i++) { const f = path.join(root, String(i)); fs.writeFileSync(f, Buffer.alloc(100)); fs.utimesSync(f, old, old); }
    let beats = 0;
    const timer = setInterval(() => beats++, 1);
    let r;
    try { r = await capCacheAsync(root, 100, [path.join(root, '0')]); } finally { clearInterval(timer); }
    assert.equal(r.before, 10000); assert.equal(r.after, 100); assert.equal(r.removed.length, 99);
    assert.ok(fs.existsSync(path.join(root, '0'))); assert.ok(beats > 0, '정리 중 이벤트 루프가 응답한다');
    const p = capCacheSoon(root, [path.join(root, '0')], 0);
    assert.equal(capCacheSoon(root, [], 0), p);
    await p;
    assert.ok(fs.existsSync(path.join(root, '0')));
    assert.deepEqual(await capCacheAsync(path.join(root, 'missing'), 1), { before: 0, after: 0, removed: [] });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('반응 속도: 실제 미디어 재열기 메타데이터 재사용·교체 무효화·원본 SHA 유지', async () => {
  const ctx = await makeContext();
  try {
    const file = ctx.files.video, hash = await sha256File(file);
    let start = performance.now();
    await prefetchFiles([file, file]);
    const cold = performance.now() - start;
    const a = new Library(); a.addPaths([file]);
    assert.equal(a.shots.length, 1);
    start = performance.now();
    await prefetchFiles([file]);
    const b = new Library(); b.addPaths([file]);
    const warm = performance.now() - start;
    assert.equal(b.shots[0].codec, a.shots[0].codec);
    assert.equal(b.shots[0].frames, a.shots[0].frames);
    assert.equal(await sha256File(file), hash);
    const copy = path.join(ctx.dir, 'memo.bin'); fs.writeFileSync(copy, 'original');
    rememberProbe(copy, { streams: [] }); assert.ok(recallProbe(copy));
    const old = fs.statSync(copy); fs.writeFileSync(copy, 'replaced'); fs.utimesSync(copy, old.atime, old.mtime);
    assert.equal(recallProbe(copy), null, '같은 크기·복원한 수정 시각도 변경 시각으로 무효화');
    console.log(JSON.stringify({ media_open_ms: { cold_probe: cold, warm_reopen: warm }, source_unchanged: true }));
  } finally { cleanupContext(ctx); }
});
