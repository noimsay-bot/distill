// 리뷰 R1~R4(research/filmcraft-review-2026-10-25) 정상 동작 회귀 시험(D-090~D-092).
// 리뷰의 재현 스크립트는 문제가 있으면 성공하도록 쓰였다 — 여기서는 고친 뒤 기대하는 동작을 확인한다.
//   R1 원본이 바뀌거나 없으면 기존 출력을 재사용하지 않는다(엔진·실제 API), 정상이면 계속 재사용
//   R2 별도 음성·출처·마스크 참조·톤 맞추기 기준 등 의존성이 바뀌면 재사용하지 않는다, 예전 보고서는 다시 렌더
//   R3 음성 디코드 취소·실패 뒤 채널 임시 파일과 ffmpeg가 남지 않는다
//   R4 스코프 계산 중 파일 전환·프레임 변경에 INTERNAL 없이 STALE/CANCELLED, 이전 스코프가 새 상태에 남지 않는다
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createRestoreService } from '../app/lib/restore_api.mjs';
import { cleanupContext, makeContext, settleFiles } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { decodePcm, decodePcmToChannelFiles, readMonoF32 } from '../engine/pcm.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderDependencies, renderProject, reusableRender } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';

let ctx, server, base, handle;
before(async () => {
  ctx = await makeContext();
  // 시험 전용 작업 폴더의 서비스(사용자 작업 목록·설정·LOCALAPPDATA를 건드리지 않는다)
  handle = createRestoreService({ workDir: path.join(ctx.dir, 'work'), getShot: () => null });
  server = http.createServer(async (req, res) => {
    if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end();
  });
  server.keepAliveTimeout = 120000;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  await handle?.close();
  if (ctx) cleanupContext(ctx);
});
async function call(p, body) {
  const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = r.headers.get('content-type')?.includes('json') ? await r.json() : await r.arrayBuffer();
  return { status: r.status, body: j };
}
async function waitJob() {
  for (let i = 0; i < 600; i++) {
    const { body } = await call('/api/restore/state');
    if (body.job?.finished) return body.job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('렌더가 끝나지 않음');
}
const copy = (from, name) => { const f = path.join(ctx.dir, name); fs.copyFileSync(from, f); settleFiles([f]); return f; };
// 같은 크기로 내용만 바꾼다(가운데 1바이트 뒤집기)
function flipByte(file) {
  const fd = fs.openSync(file, 'r+'), pos = Math.floor(fs.statSync(file).size / 2), b = Buffer.alloc(1);
  fs.readSync(fd, b, 0, 1, pos); b[0] ^= 0xff; fs.writeSync(fd, b, 0, 1, pos); fs.closeSync(fd);
}
async function wav(name, freq, seconds, channels = 2) {
  const f = path.join(ctx.dir, name);
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${seconds}`, '-ac', String(channels), '-c:a', 'pcm_s16le', f]);
  assert.equal(r.code, 0, r.stderr);
  settleFiles([f]); // 재사용 시험 자료는 최근 쓰기 보호(2.5초) 밖으로 둔다.
  return f;
}
// 영점 교차로 잰 주파수(Hz)
const zcHz = (x, sr) => { let n = 0; for (let i = 1; i < x.length; i++) if ((x[i - 1] < 0) !== (x[i] < 0)) n++; return n / 2 / (x.length / sr); };
const enableHighpass = (p) => { const af = p.clips[0].filters.find((f) => f.id === 'audio_restore'); af.enabled = true; af.params.highpass_hz = 80; };

test('R1 엔진: 디스크 원본이 같은 크기로 바뀌거나 커지거나 없어지면 재사용 거부(MEDIA_MISMATCH), 출력은 그대로', async () => {
  const src = copy(ctx.files.video, 'r1_src.mov');
  const p = createProject('r1');
  await addSource(p, src);
  const out = path.join(ctx.dir, 'r1_out.mov'), rp = path.join(ctx.dir, 'r1_out.restoration_report.json');
  const t0 = performance.now();
  const report = await renderProject(p, out, { reportPath: rp });
  const renderMs = performance.now() - t0;
  assert.ok(report.dependencies, '보고서에 의존성 기록');
  const t1 = performance.now();
  const ok = await reusableRender(p, out, rp);
  const reuseMs = performance.now() - t1;
  assert.ok(ok?.reused, '원본이 그대로면 재사용');
  const outSha = await sha256File(out), reportText = fs.readFileSync(rp, 'utf8');
  const original = fs.readFileSync(src);
  for (const [label, change] of [['같은 크기 내용 변경', () => flipByte(src)], ['크기 변경', () => fs.appendFileSync(src, Buffer.from('changed'))], ['원본 없음', () => fs.rmSync(src)]]) {
    change();
    await assert.rejects(reusableRender(p, out, rp), (e) => e.code === 'MEDIA_MISMATCH', label);
    // 렌더도 같은 원본을 거부한다(같은 계약)
    await assert.rejects(renderProject(p, path.join(ctx.dir, 'r1_fresh.mov')), (e) => e.code === 'MEDIA_MISMATCH', label);
    assert.equal(await sha256File(out), outSha, `${label}: 기존 출력을 지우거나 바꾸지 않음`);
    assert.equal(fs.readFileSync(rp, 'utf8'), reportText, `${label}: 보고서도 그대로`);
    assert.equal(p.sources[0].sha256, report.sources[0].sha256_before, `${label}: 프로젝트 해시를 바뀐 원본으로 고치지 않음`);
    fs.writeFileSync(src, original);
    settleFiles([src]); // 되돌린 뒤 기록이 끝난 파일로(방금 쓴 파일은 재사용하지 않음 — D-093)
  }
  assert.ok(fs.existsSync(path.join(ctx.dir, 'r1_fresh.mov')) === false);
  // 원래 내용으로 돌아오면 다시 재사용
  assert.ok((await reusableRender(p, out, rp))?.reused);
  // 원본 확인 중 취소: 결과를 돌려주지 않고 CANCELLED
  const ac = new AbortController();
  const pending = reusableRender(p, out, rp, { signal: ac.signal });
  setImmediate(() => ac.abort());
  await assert.rejects(pending, (e) => e.code === 'CANCELLED');
  console.log(JSON.stringify({ render_ms: Math.round(renderMs), reuse_with_source_hash_ms: Math.round(reuseMs) }));
});

test('R1 API: 열기 → 출력 → 디스크 원본 변경 → 재렌더는 실패(재사용 성공 없음), 되돌리면 재사용', async () => {
  const src = copy(ctx.files.video, 'r1_api_src.mov'), out = path.join(ctx.dir, 'r1_api_out.mov');
  const original = fs.readFileSync(src);
  assert.equal((await call('/api/restore/new', { path: src })).status, 200);
  let t0 = performance.now();
  assert.equal((await call('/api/restore/render', { output: out, overwrite: true })).status, 200);
  const first = await waitJob();
  const renderMs = performance.now() - t0;
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.notEqual(first.stage, 'reused');
  const outSha = await sha256File(out);
  t0 = performance.now();
  await call('/api/restore/render', { output: out });
  const same = await waitJob();
  const reuseMs = performance.now() - t0;
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.stage, 'reused', '같은 원본·설정이면 재사용');
  for (const [label, change] of [['같은 크기 내용 변경', () => flipByte(src)], ['크기 변경', () => fs.appendFileSync(src, Buffer.from('api-changed'))]]) {
    change();
    await call('/api/restore/render', { output: out });
    const job = await waitJob();
    assert.equal(job.ok, false, `${label}: ${JSON.stringify(job)}`);
    assert.equal(job.error.code, 'MEDIA_MISMATCH');
    assert.notEqual(job.stage, 'reused');
    assert.equal(job.report, undefined, '성공 보고서를 게시하지 않음');
    assert.equal(await sha256File(out), outSha, '기존 출력 그대로');
    fs.writeFileSync(src, original);
    settleFiles([src]); // 되돌린 뒤 기록이 끝난 파일로(방금 쓴 파일은 재사용하지 않음 — D-093)
  }
  await call('/api/restore/render', { output: out });
  const back = await waitJob();
  assert.equal(back.ok, true);
  assert.equal(back.stage, 'reused');
  console.log(JSON.stringify({ api_render_ms: Math.round(renderMs), api_reuse_ms: Math.round(reuseMs) }));
});

test('R2 별도 음성만 바꾸면 재사용 거부 → 새 렌더는 새 음성, 같은 의존성이면 계속 재사용', async () => {
  const dur = (await inspect(ctx.files.video)).duration;
  const a440 = await wav('r2_440.wav', 440, dur), a880 = await wav('r2_880.wav', 880, dur);
  const p = createProject('r2');
  await addSource(p, ctx.files.video, { audio: { path: a440, sha256: await sha256File(a440) } });
  enableHighpass(p);
  const out = path.join(ctx.dir, 'r2_out.mkv'), rp = path.join(ctx.dir, 'r2_out.restoration_report.json');
  await renderProject(p, out, { reportPath: rp });
  assert.ok((await reusableRender(p, out, rp))?.reused);
  const q = structuredClone(p);
  q.sources[0].audio = { path: a880, sha256: await sha256File(a880), size: fs.statSync(a880).size };
  assert.equal(await reusableRender(q, out, rp), null, '새 음성은 올바르게 등록돼도 예전 출력과 의존성이 다르다');
  const out2 = path.join(ctx.dir, 'r2_out2.mkv'), rp2 = path.join(ctx.dir, 'r2_out2.restoration_report.json');
  await renderProject(q, out2, { reportPath: rp2 });
  const [o1, o2, s2] = await Promise.all([decodePcm(out), decodePcm(out2), decodePcm(a880)]);
  assert.ok(Math.abs(zcHz(o1.channels[0], 48000) - 440) < 5, '예전 출력은 440Hz');
  assert.ok(Math.abs(zcHz(o2.channels[0], 48000) - 880) < 5, '새 출력은 새 음성(880Hz)');
  assert.equal(o2.channels[0].length, s2.channels[0].length, '새 음성의 표본 수 그대로');
  assert.ok((await reusableRender(q, out2, rp2))?.reused, '같은 의존성이면 계속 재사용');
  // 같은 출력 경로로 바꾼 음성을 렌더하면 재사용하지 않고 덮어쓰기 정책을 따른다
  await assert.rejects(renderProject(q, out, { reportPath: rp }), (e) => e.code === 'OUTPUT_EXISTS');
});

test('R2 의존성 항목별 비교와 예전 보고서 호환(없으면 다시 렌더)', async () => {
  const p = createProject('r2deps');
  await addSource(p, ctx.files.video);
  const out = path.join(ctx.dir, 'r2d_out.mov'), rp = path.join(ctx.dir, 'r2d_out.restoration_report.json');
  await renderProject(p, out, { reportPath: rp });
  assert.ok((await reusableRender(p, out, rp))?.reused);
  const variants = {
    origin: (x) => { x.sources[0].origin = [{ path: 'C:/card/V0.MXF', sha256: '1'.repeat(64) }]; },
    mask_id: (x) => { x.clips[0].filters.find((f) => f.id === 'masked_exposure').mask_id = 'face1'; },
    range: (x) => { x.clips[0].out_frame_exclusive -= 1; },
    source_size: (x) => { x.sources[0].size += 1; },
    filter_param: (x) => { x.clips[0].filters.find((f) => f.id === 'audio_restore').params.highpass_hz = 90; },
  };
  for (const [name, mutate] of Object.entries(variants)) {
    const q = structuredClone(p);
    mutate(q);
    assert.equal(await reusableRender(q, out, rp).catch((e) => e.code), null, name);
  }
  // 예전 보고서(dependencies 없음) → 같다고 가정하지 않는다
  const old = JSON.parse(fs.readFileSync(rp, 'utf8'));
  delete old.dependencies;
  fs.writeFileSync(rp, JSON.stringify(old));
  assert.equal(await reusableRender(p, out, rp), null);
  // 불완전한 의존성(항목 빠짐)도 다시 렌더
  old.dependencies = { version: 1 };
  fs.writeFileSync(rp, JSON.stringify(old));
  assert.equal(await reusableRender(p, out, rp), null);
});

test('R2 톤 맞추기 기준 파일 내용이 바뀌면 의존성이 달라진다', async () => {
  const ref = await wav('r2_ref.wav', 300, 1, 1);
  const p = createProject('r2match');
  await addSource(p, ctx.files.video);
  const af = p.clips[0].filters.find((f) => f.id === 'audio_restore');
  af.enabled = true;
  af.params.match = { amount: 50, ref_path: ref };
  const d1 = await renderDependencies(p, path.join(ctx.dir, 'x.mov'));
  assert.equal(d1.audio.match_refs[0].sha256, await sha256File(ref));
  flipByte(ref); // 같은 경로·같은 크기, 다른 내용
  const d2 = await renderDependencies(p, path.join(ctx.dir, 'x.mov'));
  assert.notEqual(JSON.stringify(d1), JSON.stringify(d2));
});

// 이 작업의 채널 파일 경로를 쓰는 ffmpeg가 아직 있는지(Windows: 프로세스 명령줄)
async function ffmpegUsing(marker) {
  if (process.platform !== 'win32') return [];
  const r = await run('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='ffmpeg.exe'\" | ForEach-Object { $_.CommandLine }"]);
  return r.stdout.split(/\r?\n/).filter((l) => l.includes(marker));
}
const leftovers = (dir, prefix) => fs.readdirSync(dir).filter((n) => n.startsWith(prefix));

test('R3 채널 파일에 바이트가 써진 뒤 취소: 채널 임시 파일·ffmpeg가 남지 않는다(디코드·렌더)', async () => {
  const dir = path.join(ctx.dir, 'r3');
  fs.mkdirSync(dir);
  const source = path.join(dir, 'r3_src.wav');
  const g = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'anoisesrc=sample_rate=48000:amplitude=0.1', '-af', 'pan=7.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0|c6=c0|c7=c0', '-t', '60', '-c:a', 'pcm_s16le', source]);
  assert.equal(g.code, 0, g.stderr);
  const srcSha = await sha256File(source);
  // 1) 디코드 함수 직접
  const base1 = path.join(dir, 'dec.f32.in');
  const ac = new AbortController();
  let saw = false;
  const watch = setInterval(() => { try { if (fs.statSync(`${base1}.c0`).size > 0) { saw = true; ac.abort(); } } catch {} }, 2);
  try {
    await assert.rejects(decodePcmToChannelFiles(source, base1, { signal: ac.signal }), (e) => e.name === 'AbortError' || e.code === 'CANCELLED');
  } finally { clearInterval(watch); }
  assert.ok(saw, '취소는 채널 파일에 실제 바이트가 생긴 뒤');
  assert.deepEqual(leftovers(dir, 'dec.f32.in.c'), [], '채널 임시 파일 없음(기다리지 않고 바로)');
  assert.deepEqual(await ffmpegUsing(base1), [], '실행 중인 ffmpeg 없음');
  // 2) 렌더 전체(리뷰 재현과 같은 경로)
  const p = createProject('r3');
  await addSource(p, source);
  enableHighpass(p);
  const out = path.join(dir, 'r3_out.wav');
  // 작업마다 임시 이름이 달라진다. 이 시험만 쓰는 폴더에서 실제 채널 파일을 찾는다.
  let marker;
  const ac2 = new AbortController();
  saw = false;
  const watch2 = setInterval(() => {
    try {
      const name = fs.readdirSync(dir).find(n => n.endsWith('.audio.f32.in.c0'));
      if (name && fs.statSync(path.join(dir, name)).size > 0) {
        marker = name.slice(0, -1);
        saw = true;
        ac2.abort();
      }
    } catch {}
  }, 2);
  try { await assert.rejects(renderProject(p, out, { signal: ac2.signal })); }
  finally { clearInterval(watch2); }
  assert.ok(saw);
  assert.equal(fs.existsSync(out), false, '완성 출력 없음');
  assert.deepEqual(fs.readdirSync(dir), ['r3_src.wav'], '렌더 임시 파일 없음');
  assert.deepEqual(await ffmpegUsing(marker), []);
  assert.equal(await sha256File(source), srcSha, '원본 불변');
});

test('R3 시작 직후 취소·디코드 실패도 정리, 정상 다채널 디코드는 채널 순서·표본·길이 그대로', async () => {
  const dir = path.join(ctx.dir, 'r3b');
  fs.mkdirSync(dir);
  // 채널마다 다른 주파수(300·600·900·1200Hz — 채널 순서는 decodePcm 인터리브 순서와 같아야 함)
  const src = path.join(dir, 'r3b_src.wav');
  const g = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', ...[300, 600, 900, 1200].flatMap((f) => ['-f', 'lavfi', '-i', `sine=frequency=${f}:sample_rate=48000:duration=2`]), '-filter_complex', '[0:a][1:a][2:a][3:a]join=inputs=4:channel_layout=4.0', '-c:a', 'pcm_s16le', src]);
  assert.equal(g.code, 0, g.stderr);
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(decodePcmToChannelFiles(src, path.join(dir, 'pre.f32.in'), { signal: pre.signal }));
  assert.deepEqual(leftovers(dir, 'pre.f32.in'), []);
  // 디코드 실패(출력 폴더 없음 → ffmpeg 비정상 종료)
  await assert.rejects(decodePcmToChannelFiles(src, path.join(dir, 'missing', 'x.f32.in')), (e) => e.code === 'DECODE_FAILED');
  // 구간 디코드가 시간축 검사에서 실패하면(음성 없는 구간) 파일을 만들기 전에 거부
  await assert.rejects(decodePcmToChannelFiles(src, path.join(dir, 'late.f32.in'), { start: 5, end: 6 }), (e) => e.code === 'NO_AUDIO_IN_RANGE');
  assert.deepEqual(leftovers(dir, 'late.f32.in'), []);
  // 정상
  const ref = await decodePcm(src);
  const r = await decodePcmToChannelFiles(src, path.join(dir, 'ok.f32.in'));
  assert.equal(r.channels, 4);
  assert.equal(r.frames, ref.channels[0].length);
  for (let c = 0; c < 4; c++) {
    const x = readMonoF32(r.files[c], r.frames);
    assert.deepEqual(Buffer.from(x.buffer), Buffer.from(ref.channels[c].buffer), `CH${c + 1} 표본 동일`);
    assert.ok(Math.abs(zcHz(x, 48000) - zcHz(ref.channels[c], 48000)) < 1, `CH${c + 1} 순서`);
  }
  assert.equal(r.files.every((f) => fs.existsSync(f)), true, '성공한 작업의 채널 파일은 다음 단계용으로 남는다');
});

test('R4 스코프 계산 중 같은 파일 새 프레임·다른 파일 전환: INTERNAL 없음, 이전 스코프가 새 상태에 남지 않음', async () => {
  const a = copy(ctx.files.video, 'r4_a.mov'), b = copy(ctx.files.video422, 'r4_b.mov');
  const shaA = await sha256File(a), shaB = await sha256File(b);
  const added = await call('/api/restore/add', { paths: [a, b] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const items = added.body.workspace.items;
  const ia = items.findIndex((x) => path.resolve(x.path) === path.resolve(a)), ib = items.findIndex((x) => path.resolve(x.path) === path.resolve(b));
  await call('/api/restore/select', { index: ia });
  // 프레임마다 무거운 처리(노이즈 시간 반경 2) — 새 프레임 계산이 작업자를 붙잡는 동안 스코프 요청이 그 뒤에 줄 선다(캐시 적중이 아닌 새 결과 키)
  await call('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 40, chroma: 30, temporal_radius: 2 } });
  const f10 = await call('/api/restore/frame', { frame: 10 });
  assert.equal(f10.status, 200, JSON.stringify(f10.body));
  const sc0 = await call('/api/restore/scope', { src: 'processed', kind: 'waveform' });
  assert.equal(sc0.status, 200, '정상 스코프');
  // 1) 같은 파일 새 프레임: 프레임 40 계산 중에 프레임 10 기준 스코프 요청 → STALE(프레임 40 스코프로 둔갑하지 않음)
  const nextFrame = call('/api/restore/frame', { frame: 40 });
  await new Promise((r) => setTimeout(r, 20));
  const stale = await call('/api/restore/scope', { src: 'processed', kind: 'parade' });
  assert.equal((await nextFrame).status, 200);
  assert.equal(stale.status, 400, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'STALE');
  assert.equal((await call('/api/restore/image/processed_parade')).status, 404, '이전 프레임 스코프 그림 없음');
  // 2) 파일 전환: A의 프레임을 만든 뒤, 다음 새 프레임 계산 + 그 뒤에 줄 선 스코프(앞 프레임 기준)가 기다리는 중 B로 전환
  const attempts = [];
  for (let i = 0; i < 3; i++) {
    const done = await call('/api/restore/frame', { frame: 60 + i * 40 });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const fr = call('/api/restore/frame', { frame: 80 + i * 40 });
    await new Promise((r) => setTimeout(r, 20));
    const scope = call('/api/restore/scope', { src: 'processed', kind: 'waveform' });
    await new Promise((r) => setTimeout(r, 2));
    const sw = await call('/api/restore/select', { index: ib });
    assert.equal(sw.status, 200);
    const [f, s] = await Promise.all([fr, scope]);
    attempts.push({ frame: f.body.code || f.status, scope: s.body.code || s.status });
    assert.notEqual(s.body.code, 'INTERNAL', JSON.stringify(s.body));
    assert.notEqual(f.body.code, 'INTERNAL', JSON.stringify(f.body));
    assert.ok(['STALE', 'CANCELLED'].includes(s.body.code), `스코프는 버려짐: ${JSON.stringify(s.body)}`);
    const st = (await call('/api/restore/state')).body;
    assert.equal(path.resolve(st.project.sources[0].path), path.resolve(b));
    assert.equal(st.frame, null, 'A의 프레임이 B 상태에 없음');
    for (const k of ['processed_waveform', 'orig_waveform', 'processed']) assert.equal((await call(`/api/restore/image/${k}`)).status, 404, `A의 ${k} 그림 없음`);
    await call('/api/restore/select', { index: ia });
  }
  // 3) B에서 새 프레임·스코프는 정상
  await call('/api/restore/select', { index: ib });
  const fb = await call('/api/restore/frame', { frame: 3 });
  assert.equal(fb.status, 200, JSON.stringify(fb.body));
  const sb = await call('/api/restore/scope', { src: 'orig', kind: 'vectorscope' });
  assert.equal(sb.status, 200, JSON.stringify(sb.body));
  assert.equal(sb.body.made_at, fb.body.frame.made_at);
  assert.equal((await call('/api/restore/image/orig_vectorscope')).status, 200);
  assert.equal(await sha256File(a), shaA);
  assert.equal(await sha256File(b), shaB);
  console.log(JSON.stringify({ switch_attempts: attempts }));
});
