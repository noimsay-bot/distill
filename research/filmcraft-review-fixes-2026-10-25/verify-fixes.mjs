// R1~R4 수정 확인(정상 동작 기대) — 리뷰 재현(research/filmcraft-review-2026-10-25)과 같은 1080p 시험 영상의 복사본으로 실제 HTTP API·엔진 경로를 돈다.
// 이 스크립트가 만드는 파일은 모두 이 폴더의 work/ 아래(시작할 때 비우고 끝나면 지움). 시험 서버는 이 프로세스 안의 임시 포트(127.0.0.1:0)에서 시작·종료.
// LOCALAPPDATA는 이 프로세스만 work/localappdata로 — 사용자 작업 목록·설정·원본은 건드리지 않는다. 결과: verify-fixes.json
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const work = path.join(root, 'work');
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(path.join(work, 'localappdata'), { recursive: true });
process.env.LOCALAPPDATA = path.join(work, 'localappdata');
const { createRestoreService } = await import('../../app/lib/restore_api.mjs');
const { createProject, addSource } = await import('../../engine/project_store.mjs');
const { renderProject, reusableRender } = await import('../../engine/render.mjs');
const { decodePcm } = await import('../../engine/pcm.mjs');
const { sha256File } = await import('../../engine/hash.mjs');
const { run, requireTool } = await import('../../engine/tools.mjs');

const fixture = path.resolve(root, '../filmcraft-performance-2026-10-25/media/common-1080p.mp4');
const fixtureSha = await sha256File(fixture);
const copy = (name) => { const f = path.join(work, name); fs.copyFileSync(fixture, f); return f; };
const handle = createRestoreService({ workDir: path.join(work, 'service'), getShot: () => null });
const server = http.createServer(async (req, res) => { if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end(); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (route, body) => {
  const r = await fetch(base + route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? await r.json() : null };
};
const finished = async () => { for (;;) { const s = (await call('/api/restore/state')).body; if (s.job?.finished) return s.job; await new Promise((r) => setTimeout(r, 25)); } };
const result = { fixture: { path: fixture, sha256: fixtureSha } };

try {
  // R1 — 실제 API: 열기 → 출력 → 정상 재사용 → 디스크 원본 변경(같은 크기 / 덧붙임) → 재렌더 → 원래대로 → 재사용
  {
    const src = copy('r1-source.mp4'), out = path.join(work, 'r1-output.mp4'), original = fs.readFileSync(src);
    await call('/api/restore/new', { path: src });
    let t = performance.now();
    await call('/api/restore/render', { output: out, overwrite: true });
    const first = await finished(); const renderMs = performance.now() - t;
    const outSha = await sha256File(out);
    t = performance.now();
    await call('/api/restore/render', { output: out });
    const reused = await finished(); const reuseMs = performance.now() - t;
    const changed = [];
    for (const [label, change] of [['same-size-content', () => { const b = Buffer.from(original); b[b.length >> 1] ^= 0xff; fs.writeFileSync(src, b); }], ['appended', () => fs.appendFileSync(src, 'x')], ['missing', () => fs.rmSync(src)]]) {
      change();
      await call('/api/restore/render', { output: out });
      const j = await finished();
      changed.push({ change: label, ok: j.ok, stage: j.stage ?? null, code: j.error?.code ?? null, output_unchanged: (await sha256File(out)) === outSha });
      fs.writeFileSync(src, original);
    }
    await call('/api/restore/render', { output: out });
    const back = await finished();
    result.R1 = { first: { ok: first.ok, stage: first.stage }, reuse: { ok: reused.ok, stage: reused.stage }, render_ms: Math.round(renderMs), reuse_ms: Math.round(reuseMs), source_hash_before_ms: first.report.timings_ms.source_hash_before, after_change: changed, restored: { ok: back.ok, stage: back.stage } };
    assert.equal(reused.stage, 'reused');
    assert.ok(changed.every((c) => !c.ok && c.code === 'MEDIA_MISMATCH' && c.stage !== 'reused' && c.output_unchanged), JSON.stringify(changed));
    assert.equal(back.stage, 'reused');
  }
  // R2 — 같은 영상 + 별도 음성 440Hz → 880Hz(올바른 새 해시·크기)
  {
    const wav = async (f, hz) => { const p = path.join(work, f); const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=1.28`, '-ac', '2', '-c:a', 'pcm_s16le', p]); assert.equal(r.code, 0, r.stderr); return p; };
    const a440 = await wav('companion-440.wav', 440), a880 = await wav('companion-880.wav', 880);
    const p = createProject('verify-companion');
    await addSource(p, fixture, { audio: { path: a440, sha256: await sha256File(a440) } });
    const af = p.clips[0].filters.find((f) => f.id === 'audio_restore'); af.enabled = true; af.params.highpass_hz = 80;
    const out = path.join(work, 'companion-output.mkv'), rp = path.join(work, 'companion-output.restoration_report.json');
    await renderProject(p, out, { reportPath: rp });
    const q = structuredClone(p);
    q.sources[0].audio = { path: a880, sha256: await sha256File(a880), size: fs.statSync(a880).size };
    const accepted = await reusableRender(q, out, rp);
    const fresh = path.join(work, 'companion-fresh.mkv'), frp = path.join(work, 'companion-fresh.restoration_report.json');
    await renderProject(q, fresh, { reportPath: frp });
    const zc = (x) => { let n = 0; for (let i = 1; i < x.length; i++) if ((x[i - 1] < 0) !== (x[i] < 0)) n++; return Math.round(n / 2 / (x.length / 48000)); };
    const [o1, o2] = await Promise.all([decodePcm(out), decodePcm(fresh)]);
    const again = await reusableRender(q, fresh, frp);
    result.R2 = { reuse_after_companion_change: !!accepted, old_output_hz: zc(o1.channels[0]), fresh_output_hz: zc(o2.channels[0]), fresh_samples: o2.channels[0].length, same_dependencies_reused: !!again?.reused };
    assert.equal(accepted, null);
    assert.ok(again?.reused);
  }
  // R3 — 60초 8채널 WAV, 첫 채널 파일에 바이트가 써진 뒤 렌더 취소
  {
    const source = path.join(work, 'pcm-abort-source.wav'), output = path.join(work, 'pcm-abort-output.wav');
    const g = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'anullsrc=sample_rate=48000:channel_layout=7.1', '-t', '60', '-c:a', 'pcm_s16le', source]);
    assert.equal(g.code, 0, g.stderr);
    const p = createProject('verify-pcm-abort');
    await addSource(p, source);
    const af = p.clips[0].filters.find((f) => f.id === 'audio_restore'); af.enabled = true; af.params.highpass_hz = 80;
    const prefix = `.pcm-abort-output.audio${process.pid}.f32.in.c`, ac = new AbortController();
    let saw = 0;
    const w = setInterval(() => { try { const s = fs.statSync(path.join(work, prefix + '0')).size; if (s > 0) { saw = s; ac.abort(); } } catch {} }, 2);
    let error = null;
    try { await renderProject(p, output, { signal: ac.signal }); } catch (e) { error = { name: e.name, code: e.code }; }
    clearInterval(w);
    const left = fs.readdirSync(work).filter((n) => n.startsWith('.pcm-abort-output'));
    const procs = process.platform === 'win32' ? (await run('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='ffmpeg.exe'\" | ForEach-Object { $_.CommandLine }"])).stdout.split(/\r?\n/).filter((l) => l.includes(prefix)) : [];
    result.R3 = { error, channel0_bytes_at_abort: saw, output_exists: fs.existsSync(output), leftovers: left, ffmpeg_still_running: procs.length };
    assert.ok(saw > 0 && error && !result.R3.output_exists && left.length === 0 && procs.length === 0, JSON.stringify(result.R3));
  }
  // R4 — 두 1080p 복사본, A의 새 프레임 계산 뒤에 줄 선 스코프가 기다리는 중 B로 전환(5회, 매번 새 프레임 번호)
  {
    const a = copy('scope-a.mp4'), b = copy('scope-b.mp4');
    const added = (await call('/api/restore/add', { paths: [a, b] })).body;
    const ia = added.workspace.items.findIndex((x) => path.resolve(x.path) === path.resolve(a)), ib = added.workspace.items.findIndex((x) => path.resolve(x.path) === path.resolve(b));
    const attempts = [];
    for (let i = 0; i < 5; i++) {
      await call('/api/restore/select', { index: ia });
      await call('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 40, chroma: 30, temporal_radius: 2 } });
      assert.equal((await call('/api/restore/frame', { frame: 2 + i * 4, max_width: 320 })).status, 200);
      const next = call('/api/restore/frame', { frame: 4 + i * 4, max_width: 320 });
      await new Promise((r) => setTimeout(r, 20));
      const scope = call('/api/restore/scope', { src: 'processed', kind: 'waveform' });
      await new Promise((r) => setTimeout(r, 2));
      const sw = await call('/api/restore/select', { index: ib });
      const [f, s] = await Promise.all([next, scope]);
      const st = (await call('/api/restore/state')).body;
      attempts.push({ switch: sw.status, old_frame: f.body.code || f.status, old_scope: s.body.code || s.status, active_is_b: path.resolve(st.project.sources[0].path) === path.resolve(b), frame_null: st.frame === null, stale_scope_image: (await call('/api/restore/image/processed_waveform')).status });
    }
    const fb = await call('/api/restore/frame', { frame: 3, max_width: 320 });
    const sb = await call('/api/restore/scope', { src: 'processed', kind: 'waveform' });
    result.R4 = { attempts, b_frame: fb.status, b_scope: sb.status, b_scope_made_at_matches: sb.body.made_at === fb.body.frame?.made_at, b_scope_image: (await call('/api/restore/image/processed_waveform')).status };
    assert.ok(attempts.every((x) => x.old_scope !== 'INTERNAL' && x.active_is_b && x.frame_null && x.stale_scope_image === 404), JSON.stringify(attempts));
    assert.equal(sb.status, 200);
  }
  result.fixture_unchanged = (await sha256File(fixture)) === fixtureSha;
  assert.ok(result.fixture_unchanged);
  result.ok = true;
} catch (e) {
  result.ok = false;
  result.error = String(e?.stack || e);
} finally {
  server.close();
  await handle.close();
  fs.writeFileSync(path.join(root, 'verify-fixes.json'), JSON.stringify(result, null, 2) + '\n');
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  result.work_removed = !fs.existsSync(work);
  fs.writeFileSync(path.join(root, 'verify-fixes.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
