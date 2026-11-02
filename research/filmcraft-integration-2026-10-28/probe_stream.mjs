// filmcraft-cli run - 가 줄마다 바로 응답하는지(지속 세션으로 쓸 수 있는지) 확인
import { spawn } from 'node:child_process';
const fc = spawn('C:/Program Files/FilmCraft/filmcraft-cli.exe', ['run', '-', '--compact', '--keep-going'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const t0 = performance.now();
fc.stdout.on('data', (d) => console.log(`[${Math.round(performance.now() - t0)}ms] OUT`, String(d).slice(0, 200)));
fc.stderr.on('data', (d) => console.log(`[${Math.round(performance.now() - t0)}ms] ERR`, String(d).slice(0, 200)));
fc.on('exit', (c) => console.log(`[${Math.round(performance.now() - t0)}ms] exit`, c));
fc.stdin.write(JSON.stringify({ id: 'perf.stats', params: {} }) + '\n');
setTimeout(() => fc.stdin.write(JSON.stringify({ id: 'source.inspect', params: {} }) + '\n'), 1500);
setTimeout(() => fc.stdin.end(), 3000);
