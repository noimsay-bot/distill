// filmcraft-cli mcp(헤드리스)가 요청마다 바로 응답하는 지속 세션인지 확인
import { spawn } from 'node:child_process';
const fc = spawn('C:/Program Files/FilmCraft/filmcraft-cli.exe', ['mcp'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const t0 = performance.now();
let buf = '';
fc.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); console.log(`[${Math.round(performance.now() - t0)}ms]`, l.slice(0, 1500)); } });
fc.stderr.on('data', (d) => console.log('ERR', String(d).slice(0, 300)));
const send = (o) => fc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'nrs-probe', version: '0' } } });
setTimeout(() => { send({ method: 'notifications/initialized' }); send({ id: 2, method: 'tools/list', params: {} }); }, 500);
setTimeout(() => send({ id: 3, method: 'tools/call', params: { name: 'exec', arguments: { id: 'perf.stats', params: {} } } }), 1500);
setTimeout(() => fc.stdin.end(), 4000);
