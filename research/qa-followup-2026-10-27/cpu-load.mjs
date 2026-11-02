// 진단용 CPU 부하(정수 연산만, 미디어 생성 없음): node cpu-load.mjs [스레드 수] [초]
import { Worker } from 'node:worker_threads';
const n = Number(process.argv[2]) || 8, sec = Number(process.argv[3]) || 600;
const ws = Array.from({ length: n }, () => new Worker('let x=0; for(;;){ x = (x * 1103515245 + 12345) | 0; }', { eval: true }));
setTimeout(() => { ws.forEach((w) => w.terminate()); }, sec * 1000);
