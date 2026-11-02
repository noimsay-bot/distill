// A′ 2·3·5·6번: 격리 빌드한 FilmCraft GUI에 사이드카 공급자(.ffsrc)를 불러와 소스 모니터·단일 클립 타임라인에 표시하고,
// 처음/중간/끝 탐색, 짧은 연속 재생, 화면 캡처, 파일 전환, 캐시 무효화(media.refreshChanged)를 잰다.
// 사용: node gui_bench.mjs <label> <orig|restored> [--play 10] [--switch <label2>] [--invalidate]
// 결과: out/gui/<label>.<mode>.<시각>.json (+ 캡처 PNG). 앱 데이터는 work/fcdata/gui_* 로 격리, 끝나면 자기 프로세스만 닫는다.
import fs from 'node:fs';
import path from 'node:path';
import { procs } from './procs.mjs';
import { startSidecar, Conn } from './client.mjs';
import { launchGui, waitMonitor } from './gui.mjs';

const [label, mode = 'orig', ...rest] = process.argv.slice(2);
const opt = (k, d) => { const i = rest.indexOf(k); return i < 0 ? d : (rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : true); };
const playS = Number(opt('--play', 10));
const switchTo = opt('--switch', null);
const invalidate = !!opt('--invalidate', false);
const OUT = path.join(import.meta.dirname, 'out', 'gui');
fs.mkdirSync(OUT, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const manifest = (l, m = mode) => path.join(import.meta.dirname, 'work', 'manifests', `${l}.${m}.ffsrc`);
const res = { label, mode, started: new Date().toISOString(), steps: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sc = await startSidecar({}, 47310);
const sconn = await new Conn(sc.port, sc.token).connect();
const g = await launchGui({ tag: `gui_${label}_${mode}`, aprimeToken: sc.token });
res.startup_ms = g.startup_ms; res.pids = { sidecar: sc.p.pid, gui: g.p.pid };
const c = g.c;
async function step(name, fn) {
  const t0 = performance.now();
  try { const v = await fn(); res.steps.push({ name, ok: true, ms: Math.round(performance.now() - t0), v }); return v; }
  catch (e) { res.steps.push({ name, ok: false, ms: Math.round(performance.now() - t0), error: String(e.message || e).slice(0, 600) }); return null; }
}
const save = () => fs.writeFileSync(path.join(OUT, `${label}.${mode}.${stamp}.json`), JSON.stringify(res, null, 1));

try {
  await c.call('ui.resize', { width: 1600, height: 1000 }).catch(() => {});
  const imp = await step('import', () => c.exec('file.import', { paths: [manifest(label)] }));
  const id = imp?.items?.[0] ?? imp?.ids?.[0] ?? imp?.imported?.[0];
  res.import_result = imp;
  if (id == null) throw new Error('가져오기 실패: ' + JSON.stringify(imp).slice(0, 400));
  await step('status_after_import', () => c.exec('media.status', { item: id }));
  // 소스 모니터에 표시
  await step('open_in_source', () => c.exec('source.open', { item: id }));
  await sleep(500);
  await step('shot_source', () => c.call('ui.screenshot', { path: path.join(OUT, `${label}.${mode}.source.png`) }));
  // 단일 클립 타임라인
  await step('new_sequence', () => c.exec('file.newSequenceFromClip', { items: [id] }));
  const seq = await step('inspect', () => c.exec('sequence.inspect', {}));
  const st0 = await c.call('perf.stats');
  res.display = { resolution: st0.playback?.resolution, draftDecode: st0.playback?.draftDecode, workers: st0.frames?.workers };
  const meta = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'work', 'media.json'), 'utf8'))[label];
  const N = meta.frames, mid = N >> 1, end = N - 1;
  // 탐색: 처음(첫 표시) → 중간 → 끝 → 중간 다시(캐시) → 중간+1
  for (const [nm, f] of [['seek_start', 0], ['seek_mid', mid], ['seek_end', end], ['seek_mid_again', mid], ['seek_mid_plus1', mid + 1]]) {
    await step(nm, async () => { await c.exec('playhead.set', { frame: f }); return waitMonitor(c, f, { timeoutMs: 120000 }); });
  }
  await step('shot_program_mid', async () => { await c.exec('playhead.set', { frame: mid }); await waitMonitor(c, mid); return c.call('ui.screenshot', { path: path.join(OUT, `${label}.${mode}.program_mid.png`) }); });
  // 짧은 연속 재생(처음부터)
  if (playS > 0) {
    await c.exec('playhead.set', { frame: 0 }); await waitMonitor(c, 0);
    const before = await c.call('perf.stats');
    await step('play', async () => {
      const t0 = performance.now();
      await c.call('ui.playback', { action: 'play' });
      await sleep(playS * 1000);
      const during = await c.call('perf.stats');
      await c.call('ui.playback', { action: 'stop' });
      const wall = (performance.now() - t0) / 1000;
      const after = await c.call('perf.stats');
      const shown = (after.playback.shown ?? 0) - (before.playback.shown ?? 0), dropped = (after.playback.dropped ?? 0) - (before.playback.dropped ?? 0);
      return { wall_s: +wall.toFixed(2), playhead_frame: after.monitor.playheadFrame, shown, dropped, playback: after.playback, audio: after.audio ?? during.audio ?? null, frames: after.frames };
    });
  }
  res.resources_after_play = procs([sc.p.pid, g.p.pid]);
  // 파일 전환: 다른 원본을 불러와 그 소스로 시퀀스를 만들고 첫 표시까지
  if (switchTo) {
    await step('switch_import', async () => {
      const r = await c.exec('file.import', { paths: [manifest(switchTo)] });
      const id2 = r?.items?.[0] ?? r?.ids?.[0];
      await c.exec('file.newSequenceFromClip', { items: [id2] });
      await c.exec('playhead.set', { frame: 10 });
      return { import: r, show: await waitMonitor(c, 10, { timeoutMs: 120000 }) };
    });
  }
  // 캐시 무효화: 효과 설정을 바꾼 것처럼 manifest를 고쳐 쓰고(크기·시각 변경) media.refreshChanged → 같은 프레임이 다시 공급되는지
  if (invalidate) {
    const mf = manifest(label);
    const orig = fs.readFileSync(mf, 'utf8');
    try {
      await c.exec('media.refreshChanged', {}); // 첫 호출은 도장만 기록
      const s0 = (await sconn.req({ op: 'stats' })).head;
      fs.writeFileSync(mf, orig.replace(/}\s*$/, `,"rev":"${Date.now()}"}`));
      await step('invalidate_refresh', async () => {
        const r = await c.exec('media.refreshChanged', {});
        await c.exec('playhead.set', { frame: mid });
        const w = await waitMonitor(c, mid, { timeoutMs: 120000 });
        const s1 = (await sconn.req({ op: 'stats' })).head;
        return { refresh: r, show: w, sidecar_before: s0, sidecar_after: s1 };
      });
    } finally { fs.writeFileSync(mf, orig); }
  }
  res.sequence = seq;
  res.sidecar_stats = (await sconn.req({ op: 'stats' })).head;
  res.resources_end = procs([sc.p.pid, g.p.pid]);
  res.final_perf = await c.call('perf.stats');
} catch (e) {
  res.error = String(e.stack || e).slice(0, 1200);
} finally {
  res.gui_log_tail = g.log().slice(-2000);
  res.sidecar_err_tail = sc.err().slice(-1500);
  save();
  await c.call('app.quit', {}).catch(() => {});
  await sleep(1500);
  if (g.p.exitCode == null) g.p.kill();
  sconn.close(); sc.stop();
}
console.log(JSON.stringify({ label, mode, error: res.error, steps: res.steps.map((s) => [s.name, s.ok, s.ms, s.ok ? (s.v?.ms ?? '') : s.error?.slice(0, 120)]), display: res.display }, null, 1));
setTimeout(() => process.exit(0), 2500).unref();
