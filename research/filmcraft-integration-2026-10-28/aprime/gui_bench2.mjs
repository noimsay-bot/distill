// FilmCraft 0.13.0 GUI(격리 빌드, 수정 없는 기본판) 측정: 파일 하나(+별도 WAV)를 불러와 소스 모니터·단일 클립 타임라인에 표시하고
// 처음/중간/끝 탐색, 짧은 연속 재생(표시·누락 프레임, 음성 부족), 캡처, 파일 전환, 파일 교체 뒤 갱신(media.refreshChanged)을 잰다.
// A′ 공급자 크레이트를 넣은 재빌드가 보안 프로그램의 rustc 실행 차단으로 막혀, 이 스크립트는 (1) FilmCraft 자체 디코드와
// (2) FFmpeg가 디코드한 평면을 담은 Y4M(+WAV) 파일 경계 두 가지를 같은 절차로 잰다.
// 사용: node gui_bench2.mjs <tag> <video> [--wav a.wav,b.wav] [--frames N] [--play 10] [--switch <file>] [--replace <file>] [--exe <path>]
//       [--require-gpu](CPU 합성으로 떨어지면 측정 중단) [--allow-update-check](업데이트 확인을 끄지 못하는 빌드로 이전 조건 재현)
// 결과: out/gui/<tag>.<시각>.json (+ PNG). 앱 데이터는 work/fcdata/gui2_<tag>로 격리, 끝나면 자기 프로세스만 닫는다.
import fs from 'node:fs';
import path from 'node:path';
import { backendFromLog, launchGui, waitMonitor } from './gui.mjs';
import { procs } from './procs.mjs';
import { inspect } from '../../../engine/media_io.mjs';
import { sha256File } from '../../../engine/hash.mjs';
import { avsync } from './avsync_check.mjs';
import { avsyncPts } from './avsync_pts.mjs';

const [tag, video, ...rest] = process.argv.slice(2);
const opt = (k, d) => { const i = rest.indexOf(k); return i < 0 ? d : rest[i + 1]; };
const wavs = opt('--wav', '') ? opt('--wav').split(',') : [];
const playS = Number(opt('--play', 10));
const doExport = rest.includes('--export');
const switchTo = opt('--switch', null), replaceWith = opt('--replace', null);
const exe = opt('--exe', 'D:/filmcraft-aprime/vanilla_bin/filmcraft.exe');
const OUT = path.join(import.meta.dirname, 'out', 'gui');
fs.mkdirSync(OUT, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let N = Number(opt('--frames', 0));
if (!N) { const i = await inspect(video); N = Math.round((i.duration * i.video[0].fps_num) / i.video[0].fps_den); }
const inputs = [video, ...wavs, switchTo].filter(Boolean);
const before = Object.fromEntries(await Promise.all(inputs.map(async (f) => [f, await sha256File(f)])));
const res = { tag, video, wavs, exe, frames: N, started: new Date().toISOString(), steps: [] };
const graphics = opt('--graphics', null); // default(Vulkan 선택) / dx12 / software
res.graphics = graphics ?? 'default';
const allowUpdateCheck = rest.includes('--allow-update-check'); // 패치 안 된 빌드로 이전 조건을 재현할 때만
const g = await launchGui({ tag: `gui2_${tag}`, exe, extraArgs: graphics ? ['--graphics', graphics] : [], allowUpdateCheck });
res.startup_ms = g.startup_ms; res.pid = g.p.pid;
res.update_check_disabled = g.update_check_disabled;
res.backend_at_start = backendFromLog(g.log()); // 측정 조건: 실제 합성 경로(GPU 실패 시 CPU 합성)
if (rest.includes('--require-gpu') && res.backend_at_start.compositor === 'cpu_fallback') { res.error = 'GPU 합성 초기화 실패(CPU 합성) — --require-gpu라 측정 중단'; }
const c = g.c;
async function step(name, fn) {
  const t0 = performance.now();
  try { const v = await fn(); res.steps.push({ name, ok: true, ms: Math.round(performance.now() - t0), v }); return v; }
  catch (e) { res.steps.push({ name, ok: false, ms: Math.round(performance.now() - t0), error: String(e.message || e).slice(0, 600) }); return null; }
}
const firstId = (r) => r?.items?.[0] ?? r?.ids?.[0];
const show = async (f) => { await c.exec('playhead.set', { frame: f }); return waitMonitor(c, f, { timeoutMs: 120000 }); };
let work = video;
try {
  if (res.error) throw new Error(res.error);
  await c.call('ui.resize', { width: 1600, height: 1000 }).catch(() => {});
  if (replaceWith) { // 교체 시험은 사본으로(원래 시험 파일은 그대로 둔다)
    work = path.join(path.dirname(video), `_replace_${tag}${path.extname(video)}`);
    fs.copyFileSync(video, work);
  }
  const imp = await step('import', () => c.exec('file.import', { paths: [work] }));
  const id = firstId(imp);
  if (id == null) throw new Error('가져오기 실패: ' + JSON.stringify(imp).slice(0, 400));
  await step('status_after_import', () => c.exec('media.status', { item: id }));
  await step('source_open', () => c.exec('source.open', { item: id }));
  await sleep(800);
  await step('shot_source', () => c.call('ui.screenshot', { path: path.join(OUT, `${tag}.source.png`) }));
  await step('new_sequence', () => c.exec('file.newSequenceFromClip', { items: [id] }));
  // 별도 음성: 같은 시퀀스 0프레임에 오디오 트랙으로만 놓는다(합치지 않음)
  for (const [i, w] of wavs.entries()) {
    await step(`place_wav${i}`, async () => {
      const r = await c.exec('file.import', { paths: [w] });
      return c.exec('timeline.place', { item: firstId(r), frame: 0, video: false, audio: true, ...(i > 0 ? { audioTrack: 'new' } : {}) }); // 두 번째부터는 새 오디오 트랙(같은 트랙에 겹쳐 덮지 않게)
    });
  }
  const seq = await step('inspect', () => c.exec('sequence.inspect', {}));
  const st0 = await c.call('perf.stats');
  res.display = { resolution: st0.playback?.resolution, draftDecode: st0.playback?.draftDecode, workers: st0.frames?.workers };
  const mid = N >> 1, end = N - 1;
  for (const [nm, f] of [['seek_start', 0], ['seek_mid', mid], ['seek_end', end], ['seek_mid_again', mid], ['seek_mid_plus1', mid + 1]]) {
    await step(nm, () => show(f));
  }
  await step('status_after_seeks', () => c.exec('media.status', { item: id }));
  await step('shot_program_mid', async () => { await show(mid); return c.call('ui.screenshot', { path: path.join(OUT, `${tag}.program_mid.png`) }); });
  await step('os_screen_mid', async () => { // GUI 자체 캡처는 프로그램 모니터(GPU 합성)가 검게 나와 OS 화면 픽셀도 남긴다
    await show(mid); await sleep(700);
    const png = path.join(OUT, `${tag}.os_screen_mid.png`);
    const ps = "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save('" + png.replace(/'/g, "''") + "'); 'ok'";
    const { execFileSync } = await import('node:child_process');
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }).trim();
  });
  await step('export_frame_mid', async () => { await show(mid); return c.exec('file.exportFrame', { target: 'program', path: path.join(OUT, `${tag}.frame_mid.png`) }); });
  if (playS > 0) {
    await show(0);
    const b = await c.call('perf.stats');
    await step('play', async () => {
      const t0 = performance.now();
      await c.call('ui.playback', { action: 'play' });
      await sleep(playS * 1000);
      await c.call('ui.playback', { action: 'stop' });
      const wall = (performance.now() - t0) / 1000;
      const a = await c.call('perf.stats');
      const shown = (a.playback.shown ?? 0) - (b.playback.shown ?? 0), dropped = (a.playback.dropped ?? 0) - (b.playback.dropped ?? 0);
      return { wall_s: +wall.toFixed(2), end_frame: a.monitor.playheadFrame, shown, dropped, drop_rate: shown + dropped ? +(dropped / (shown + dropped)).toFixed(4) : null, playback: a.playback, audio: a.audio ?? null, frames: a.frames };
    });
  }
  res.resources_after_play = procs([g.p.pid]);
  if (doExport) { // FilmCraft 타임라인 A/V 정렬: 내장 H.264+AAC 내보내기 → 번쩍임·삐 시각 차(실시간 출력 장치 동기는 아님)
    const ef = path.join(OUT, `${tag}.export.mp4`);
    await step('export_av', async () => { const r = await c.exec('file.exportMedia', { path: ef, format: 'h264', audio: true, wait: true }); return { export: r, avsync: await avsync(ef), avsync_pts: await avsyncPts(ef) }; }); // avsync(1판)는 이전 결과와 비교용, 판정은 avsync_pts
  }
  if (replaceWith) { // 파일을 바꿔 쓴 뒤 갱신: 같은 프레임이 새 내용으로 다시 디코드되는지(내보낸 프레임 바이트 비교)
    const f = Number(opt('--replace-frame', mid));
    await step('replace_refresh', async () => {
      await c.exec('media.refreshChanged', {});
      await show(f);
      const p0 = path.join(OUT, `${tag}.replace_before.png`), p1 = path.join(OUT, `${tag}.replace_after.png`);
      await c.exec('file.exportFrame', { target: 'program', path: p0 });
      // (가) 같은 경로 덮어쓰기 + media.refreshChanged. Windows에서 FilmCraft가 연 파일은 덮어쓰기가 막힐 수 있다 → (나) media.relink로 새 결과 파일에 다시 잇기
      let how = 'overwrite+refreshChanged', overwriteError = null, r;
      try { fs.copyFileSync(replaceWith, work); r = await c.exec('media.refreshChanged', {}); }
      catch (e) { overwriteError = String(e.code || e.message); how = 'relink'; const t = performance.now(); r = await c.exec('media.relink', { item: id, path: replaceWith, force: true }); r.relink_ms = Math.round(performance.now() - t); }
      await show(f === 0 ? 1 : f - 1); const w = await show(f);
      await c.exec('file.exportFrame', { target: 'program', path: p1 });
      return { how, overwriteError, refresh: r, show: w, png_changed: !fs.readFileSync(p0).equals(fs.readFileSync(p1)) };
    });
  }
  if (switchTo) {
    await step('switch', async () => {
      const r = await c.exec('file.import', { paths: [switchTo] });
      await c.exec('file.newSequenceFromClip', { items: [firstId(r)] });
      return show(10);
    });
  }
  res.sequence = seq;
  res.resources_end = procs([g.p.pid]);
  res.final_perf = await c.call('perf.stats');
} catch (e) {
  res.error = String(e.stack || e).slice(0, 1200);
} finally {
  res.gui_log_tail = g.log().slice(-2000);
  res.backend_at_end = backendFromLog(g.log());
  await c.call('app.quit', {}).catch(() => {});
  await sleep(2000);
  if (g.p.exitCode == null) g.p.kill();
  if (work !== video) fs.rmSync(work, { force: true });
  res.sources_unchanged = Object.fromEntries(await Promise.all(inputs.map(async (f) => [path.basename(f), (await sha256File(f)) === before[f]])));
  fs.writeFileSync(path.join(OUT, `${tag}.${stamp}.json`), JSON.stringify(res, null, 1));
}
console.log(JSON.stringify({ tag, error: res.error, display: res.display, steps: res.steps.map((s) => ({ name: s.name, ok: s.ok, ms: s.v?.ms ?? s.ms, err: s.ok ? undefined : s.error?.slice(0, 160) })), play: res.steps.find((s) => s.name === 'play')?.v ? (({ wall_s, shown, dropped, drop_rate, end_frame, playback }) => ({ wall_s, shown, dropped, drop_rate, end_frame, audio: playback.audio }))(res.steps.find((s) => s.name === 'play').v) : null, unchanged: res.sources_unchanged, res: res.resources_end }));
setTimeout(() => process.exit(0), 1500).unref();
