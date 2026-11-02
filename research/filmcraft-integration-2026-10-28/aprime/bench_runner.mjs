// 반복 측정 실행기: 각 회차를 새 프로세스로 띄워(차가운 시작 조건을 같게) 번갈아 돌리고, 단계별 중앙값·사분위 범위를 낸다.
// 사용: node bench_runner.mjs <reps> <스크립트> <인자 묶음1> [<인자 묶음2> ...]   (인자 묶음은 "label mode ..." 처럼 공백 구분 한 문자열)
//   예) node bench_runner.mjs 5 bench_current.mjs "mp4_720p 960" "synth_avci 960"
// 빌드·인코딩이 돌고 있으면(cargo/rustc/melt) 측정을 시작하지 않는다 — 부하 중 수치는 버린다.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const [repsArg, script, ...sets] = process.argv.slice(2);
const reps = Number(repsArg);
const busy = () => {
  const o = execFileSync('powershell.exe', ['-NoProfile', '-Command', "(Get-Process cargo,rustc,melt -ErrorAction SilentlyContinue | Measure-Object).Count"], { encoding: 'utf8', windowsHide: true });
  return Number(o.trim());
};
if (busy()) { console.error('빌드·인코딩 프로세스가 돌고 있어 측정하지 않는다'); process.exit(2); }
const OUT = path.join(import.meta.dirname, 'out', 'bench');
fs.mkdirSync(OUT, { recursive: true });
const runs = [];
for (let r = 0; r < reps; r++) {
  for (const set of r % 2 ? [...sets].reverse() : sets) { // 순서 치우침을 줄이려고 회차마다 번갈아
    const args = set.includes('|') ? set.split('|') : set.split(' '); // 공백 있는 경로는 '|'로 구분
    const t0 = performance.now();
    const p = spawnSync(process.execPath, [path.join(import.meta.dirname, script), ...args], { encoding: 'utf8', windowsHide: true, timeout: 600000 });
    const line = p.stdout.trim().split('\n').filter((l) => l.startsWith('{')).at(-1);
    let v = null; try { v = JSON.parse(line); } catch {}
    runs.push({ rep: r, set, wall_ms: Math.round(performance.now() - t0), code: p.status, result: v, stderr: p.stderr.slice(-400) });
    process.stderr.write(`rep ${r} ${set} code=${p.status}\n`);
  }
}
const q = (a, f) => { const s = [...a].sort((x, y) => x - y); const i = (s.length - 1) * f, lo = Math.floor(i); return +(s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo)).toFixed(1); };
const summary = {};
for (const set of sets) {
  const rs = runs.filter((x) => x.set === set && x.result);
  const by = {};
  for (const x of rs) for (const s of x.result.steps ?? []) (by[s.name] ??= []).push(s.ms ?? s.v?.ms);
  summary[set] = { n: rs.length, steps: Object.fromEntries(Object.entries(by).map(([k, a]) => { const b = a.filter((y) => typeof y === 'number'); return [k, b.length ? { median: q(b, 0.5), p25: q(b, 0.25), p75: q(b, 0.75), min: Math.min(...b), max: Math.max(...b), n: b.length } : null]; })) };
}
const file = path.join(OUT, `${path.basename(script, '.mjs')}_${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(file, JSON.stringify({ script, reps, sets, node: process.version, summary, runs }, null, 1));
console.log(JSON.stringify({ file, summary }, null, 1));
