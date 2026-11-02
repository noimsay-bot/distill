// 혼합 구조(안 C) 핵심 연결 실험 + 현재 앱 경로와 같은 조건 비교. 본 앱·사용자 데이터·실행 중인 4310 서버는 건드리지 않는다.
//   A(현재): 지속 미리보기 작업자(createFramePreviewClient) = FFmpeg 지속 디코더 + 프레임/결과 캐시 + 우리 복구 체인
//   B(혼합): FilmCraft 지속 세션(mcp)의 디코더·프레임 캐시 → previewSetup의 io 경계 → 같은 복구 체인(processChainFrame)
// 사용: node experiment.mjs <label> <media> [--denoise]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inspect } from '../../engine/media_io.mjs';
import { createProject, addSource } from '../../engine/project_store.mjs';
import { sha256File } from '../../engine/hash.mjs';
import { createFramePreviewClient } from '../../engine/frame_client.mjs';
import { decodeFrames, previewSetup, processChainFrame, displaySize, frameInterlace } from '../../engine/video_render.mjs';
import { PngPipe } from '../../engine/preview_cache.mjs';
import { pixelFormat } from '../../engine/exposure.mjs';
import { FcSession, frameTicks, decodePng, rgbToPlanar, comparePlanar } from './fc_session.mjs';

const [label, media] = process.argv.slice(2);
const withDenoise = process.argv.includes('--denoise');
const OUT = path.join(import.meta.dirname, 'out', label);
fs.mkdirSync(OUT, { recursive: true });
const ms = (t) => Math.round(performance.now() - t);
const result = { label, media, started: new Date().toISOString(), host: { cpu: os.cpus()[0].model, threads: os.cpus().length, ram_gb: Math.round(os.totalmem() / 2 ** 30) }, denoise: withDenoise };
const save = () => fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 1));

result.sha256_before = await sha256File(media);

// ---------- 공통: 우리 메타데이터 검사·프로젝트(복구 체인 설정의 기준) ----------
let t = performance.now();
const info = await inspect(media);
result.our_inspect_ms = ms(t);
t = performance.now();
const project = createProject(label);
await addSource(project, media, { info, sha256: result.sha256_before }); // 해시는 위에서 이미 계산 — 열기 시간에서 뺀다(앱도 D-054로 뒤로 미룸)
result.our_add_source_ms = ms(t);
const v = info.video[0], clip = project.clips[0], total = clip.out_frame_exclusive;
const il = await frameInterlace(media);
result.our_meta = { codec: v.codec_name, w: v.width, h: v.height, pix_fmt: v.pix_fmt, sar: v.sample_aspect_ratio, fps: `${v.fps_num}/${v.fps_den}`, field_order: v.field_order, interlace: il, color: { range: v.color_range, space: v.color_space, trc: v.color_transfer, prim: v.color_primaries }, frames: total, timecode: info.timecode ?? null, audio: info.audio?.map((a) => ({ index: a.index, codec: a.codec_name, ch: a.channels, rate: a.sample_rate, start: a.start_time })) };
const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
const frames = { start: 0, mid: Math.floor(total / 2), end: total - 2 };
// 효과 설정: temp 0 = 모든 효과 OFF. --denoise면 ON 단계에서 노이즈 감소(시간축 반경 1 → 이웃 프레임까지 io로 읽음)도 함께 켠다
const wb = (temp) => {
  const x = clip.filters.find((y) => y.id === 'white_balance'); x.enabled = temp !== 0; x.params = { ...x.params, temperature: temp };
  if (withDenoise) { const d = clip.filters.find((y) => y.id === 'video_denoise'); d.enabled = temp !== 0; d.params = { ...d.params, strength: 40, chroma: 30, spatial: 30, temporal_radius: 1 }; }
};
const disp = displaySize(f.width, f.height, 960);
save();

// ---------- A: 현재 앱 경로(서버가 /api/restore/frame에서 부르는 것과 같은 클라이언트) ----------
const A = { steps: [] };
const client = createFramePreviewClient();
const reqA = async (name, n) => {
  const t0 = performance.now();
  const r = await client.frame(project, n, { info, maxWidth: 960 });
  const step = { name, n, wall_ms: ms(t0), timings: r.timings_ms, cache: r.cache, applied: r.applied };
  A.steps.push(step);
  return r;
};
wb(0);
await reqA('off_start_first', frames.start);
await reqA('off_mid_seek', frames.mid);
await reqA('off_end_seek', frames.end);
await reqA('off_mid_repeat', frames.mid);
wb(20);
const aOn = await reqA('on_mid_first', frames.mid);
await reqA('on_mid_repeat', frames.mid);
wb(30);
await reqA('on_mid_value_change', frames.mid);
await reqA('on_start', frames.start);
await reqA('on_end', frames.end);
fs.writeFileSync(path.join(OUT, 'A_mid_processed.png'), aOn.images.processed);
// 취소 반응: 차가운 프레임 요청 직후 취소
wb(25);
{
  const t0 = performance.now();
  const p = client.frame(project, Math.floor(total / 3), { info, maxWidth: 960 }).then(() => 'done', (e) => e.code);
  await new Promise((r) => setTimeout(r, 30));
  client.cancel();
  A.cancel = { outcome: await p, settle_ms: ms(t0) - 30 };
}
A.stats = await client.stats();
result.A = A;
save();

// ---------- B: FilmCraft 지속 세션 + 우리 복구 체인 ----------
const B = { steps: [] };
t = performance.now();
const fc = new FcSession();
await fc.init();
B.session_start_ms = ms(t);
B.server = fc.server;
t = performance.now();
const opened = await fc.cmd('mediaBrowser.openInSource', { path: media });
B.open_ms = ms(t);
B.opened = opened;
B.source_inspect = await fc.cmd('source.inspect').catch((e) => ({ error: e.message }));
const tickOf = (n) => frameTicks(n, v.fps_num, v.fps_den);
let k = 0;
const fcPng = async (n, depth) => {
  const file = path.join(OUT, `fc_${n}_${depth}_${k++}.png`);
  const t0 = performance.now();
  const r = await fc.cmd('file.exportFrame', { path: file, target: 'source', format: 'png', depth, time: tickOf(n) });
  const exportMs = ms(t0);
  const buf = fs.readFileSync(file);
  fs.rmSync(file);
  return { buf, exportMs, r };
};
// 표시(효과 OFF): FilmCraft 프레임을 그대로 보여 주는 경우(8bit PNG, 원본 해상도)
const reqBoff = async (name, n) => {
  const t0 = performance.now();
  const { exportMs, r, buf } = await fcPng(n, 8);
  B.steps.push({ name, n, wall_ms: ms(t0), export_ms: exportMs, png_bytes: buf.length, png: `${r.width}x${r.height}@${r.depth}` });
};
await reqBoff('off_start_first', frames.start);
await reqBoff('off_mid_seek', frames.mid);
await reqBoff('off_end_seek', frames.end);
await reqBoff('off_mid_repeat', frames.mid);
B.perf_after_off = (await fc.cmd('perf.stats')).decode;

// 효과 ON: io 경계에 FilmCraft 디코더를 넣는다(16bit PNG → 원래 평면 형식). 변환한 프레임은 우리 쪽에서도 바이트 상한 없이 작은 Map으로 기억(실험)
const yuvMemo = new Map();
const convMs = [];
const io = {
  async frames(start, count) {
    const out = [];
    for (let m = start; m < start + count && m < total; m++) {
      if (!yuvMemo.has(m)) {
        const { buf } = await fcPng(m, 16);
        const t0 = performance.now();
        yuvMemo.set(m, rgbToPlanar(decodePng(buf), v.pix_fmt));
        convMs.push(ms(t0));
      }
      out.push(yuvMemo.get(m));
    }
    return { frames: out, f };
  },
  async decode(m) { return { buf: (await this.frames(m, 1)).frames[0], f }; },
  memo: null,
};
const pp = new PngPipe(f, v, disp);
const reqBon = async (name, n) => {
  const t0 = performance.now();
  const r = await previewSetup(project, n, { info, io });
  const t1 = performance.now();
  const out = r.active ? processChainFrame(r.chain, r.frames, r.center, n, r.stats) : r.orig;
  const t2 = performance.now();
  const png = await pp.encode(out);
  B.steps.push({ name, n, wall_ms: ms(t0), setup_decode_ms: Math.round(t1 - t0), process_ms: Math.round(t2 - t1), png_ms: ms(t2), applied: r.active, steps: r.chain.steps && Object.keys(r.chain.steps).filter((x) => r.chain.steps[x]) });
  return { out, png };
};
wb(20);
const bOn = await reqBon('on_mid_first', frames.mid);
await reqBon('on_mid_repeat', frames.mid);
wb(30);
await reqBon('on_mid_value_change', frames.mid);
await reqBon('on_start', frames.start);
await reqBon('on_end', frames.end);
fs.writeFileSync(path.join(OUT, 'B_mid_processed.png'), (await (async () => { wb(20); return (await reqBon('on_mid_again_for_compare', frames.mid)).png; })()));
B.rgb_to_yuv_ms = { n: convMs.length, median: convMs.sort((a, b) => a - b)[convMs.length >> 1] };
B.perf_after_on = (await fc.cmd('perf.stats')).decode;
// 파일 전환 반응: 차가운 프레임 요청 직후 같은 세션에 다른 파일 열기(요청은 순서대로 처리되어 앞 요청이 끝나야 답한다)
{
  const t0 = performance.now();
  const p1 = fcPng(Math.floor(total / 3), 8).then(() => ms(t0));
  const p2 = fc.cmd('mediaBrowser.openInSource', { path: media }).then(() => ms(t0));
  B.switch = { first_done_ms: await p1, open_other_done_ms: await p2, note: 'mcp 요청은 한 줄씩 순서대로 — 진행 중 디코드 취소 명령 없음(같은 파일 다시 열기로 측정)' };
}
result.B = B;
save();

// ---------- 정확도: B 입력(FilmCraft→PNG16→평면) 대 A 입력(FFmpeg 원래 형식) ----------
const fid = {};
for (const [name, n] of Object.entries(frames)) {
  const ref = (await decodeFrames(media, v, Math.max(0, n - 1), 3)).frames; // n-1, n, n+1
  const got = (await io.frames(n, 1)).frames[0];
  const c = n > 0 ? 1 : 0;
  fid[name] = { n, same_n: comparePlanar(got, ref[c], f.width, f.height, v.pix_fmt), prev: n > 0 ? comparePlanar(got, ref[0], f.width, f.height, v.pix_fmt).y.mae : null, next: comparePlanar(got, ref[c + 1], f.width, f.height, v.pix_fmt).y.mae };
}
// 같은 WB(+20)를 두 입력에 적용한 결과 차이(입력 왕복 오차가 결과에 얼마나 남는지)
wb(20);
{
  const rA = await previewSetup(project, frames.mid, { info });
  const outA = processChainFrame(rA.chain, rA.frames, rA.center, frames.mid, rA.stats);
  fid.processed_mid_A_vs_B = comparePlanar(bOn.out, outA, f.width, f.height, v.pix_fmt);
  fid.processed_changed_vs_orig_A = comparePlanar(outA, rA.orig, f.width, f.height, v.pix_fmt).y;
}
result.fidelity = fid;
save();

// ---------- 자원: FilmCraft 프로세스와 이 Node 프로세스(작업자 스레드 포함)·자식 ffmpeg ----------
const ps = spawnSync('powershell', ['-NoProfile', '-Command', `$o=@(); foreach($p in Get-CimInstance Win32_Process -Filter "ProcessId=${fc.pid} OR ParentProcessId=${process.pid}"){ $o += [pscustomobject]@{pid=$p.ProcessId; name=$p.Name; cpu_s=[math]::Round(($p.KernelModeTime+$p.UserModeTime)/1e7,2); ws_mb=[math]::Round($p.WorkingSetSize/1MB); peak_mb=[math]::Round($p.PeakWorkingSetSize/1KB)} }; $o | ConvertTo-Json -Compress`], { encoding: 'utf8' });
const cu = process.cpuUsage();
result.resources = { processes: JSON.parse(ps.stdout || '[]'), node_cpu_s: +((cu.user + cu.system) / 1e6).toFixed(2), node_rss_mb: Math.round(process.memoryUsage().rss / 2 ** 20), node_peak_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024) };

pp.close();
fc.close();
await client.close?.();
result.sha256_after = await sha256File(media);
result.source_unchanged = result.sha256_after === result.sha256_before;
result.finished = new Date().toISOString();
save();
console.log(JSON.stringify({ label, A: A.steps.map((s) => [s.name, s.wall_ms]), B: B.steps.map((s) => [s.name, s.wall_ms]), fidelity: Object.fromEntries(Object.entries(fid).map(([k2, x]) => [k2, x.same_n?.y ?? x.y ?? x])), unchanged: result.source_unchanged }, null, 1));
process.exit(0);
