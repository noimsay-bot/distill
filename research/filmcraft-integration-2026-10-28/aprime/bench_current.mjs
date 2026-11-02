// 현재 앱 정지 프레임 경로(createFramePreviewClient) 한 회차 — 별도 프로세스로 띄워 반복한다(bench_runner.mjs).
// 같은 시험 프로젝트(work/*.project.json), 같은 프레임 번호, 표시 폭 960(앱 화면 요청과 같은 값)과 원본 크기(null) 둘 다.
// 출력: 단계별 벽시계 시간 + 작업자가 보고한 단계(디코드·처리·PNG) + 캐시 적중 여부 + 이 프로세스 CPU·최대 RSS.
import fs from 'node:fs';
import { inspect } from '../../../engine/media_io.mjs';
import { loadProject } from '../../../engine/project_store.mjs';
import { createFramePreviewClient } from '../../../engine/frame_client.mjs';
import { procs } from './procs.mjs';

const [label, widthArg] = process.argv.slice(2);
const media = JSON.parse(fs.readFileSync(new URL('./work/media.json', import.meta.url)))[label];
const maxWidth = widthArg === 'full' ? null : Number(widthArg || 960);
const cpu0 = process.cpuUsage();
const t00 = performance.now();
const info = await inspect(media.file);
const inspectMs = performance.now() - t00;
const project = loadProject(media.project);
const clip = project.clips[0];
const wb = clip.filters.find((x) => x.id === 'white_balance');
const total = clip.out_frame_exclusive;
const N = { start: 0, mid: Math.floor(total / 2), end: total - 1 };
const client = createFramePreviewClient();
const steps = [];
async function step(name, n, on, temp = 20) {
  wb.enabled = on; wb.params = { ...wb.params, temperature: temp };
  const t = performance.now();
  const r = await client.frame(project, n, { info, maxWidth });
  steps.push({ name, n, on, ms: +(performance.now() - t).toFixed(1), worker: r.timings_ms, result_hit: r.cache?.result_hit ?? null, frames_decoded: r.cache?.frames_decoded ?? null, applied: r.applied });
}
await step('off_start_first', N.start, false);
await step('off_mid_seek', N.mid, false);
await step('off_end_seek', N.end, false);
await step('off_mid_repeat', N.mid, false);
await step('on_mid_first', N.mid, true);
await step('on_mid_repeat', N.mid, true);
await step('on_mid_value_change', N.mid, true, 30);
await step('on_mid_plus1', N.mid + 1, true, 30);
// 취소: 효과 ON 새 프레임 요청 직후 취소 → 정리까지
{
  wb.enabled = true; wb.params = { ...wb.params, temperature: 25 };
  const p = client.frame(project, Math.floor(total / 3), { info, maxWidth }).catch((e) => e.code);
  await new Promise((r) => setTimeout(r, 30));
  const t = performance.now();
  client.cancel?.();
  const code = await p;
  steps.push({ name: 'cancel_settle', ms: +(performance.now() - t).toFixed(1), code: typeof code === 'string' ? code : 'completed' });
}
const cpu = process.cpuUsage(cpu0);
const out = { label, maxWidth, inspect_ms: +inspectMs.toFixed(1), steps, stats: (await client.stats?.()) ?? null, procs: procs([process.pid]), cpu_s: +((cpu.user + cpu.system) / 1e6).toFixed(2), max_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024), note: 'cpu_s·max_rss_mb는 이 Node 프로세스(작업자 스레드 포함)만. procs는 같은 시점 Win32_Process 스냅샷(이 프로세스와 직계 자식 ffmpeg를 따로)' };
client.close?.();
console.log(JSON.stringify(out));
process.exit(0);
