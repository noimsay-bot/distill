// sidecar 시험·계측용 Node 클라이언트(FilmCraft 쪽 Rust 공급자와 같은 프로토콜).
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';

export function startSidecar(env = {}, port = 0) {
  const token = crypto.randomBytes(32).toString('hex');
  const p = spawn(process.execPath, [path.join(import.meta.dirname, 'sidecar.mjs'), String(port)], { env: { ...process.env, ...env, APRIME_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  return new Promise((resolve, reject) => {
    p.stdout.once('data', (d) => { try { const { port } = JSON.parse(String(d).split('\n')[0]); resolve({ p, port, token, stop: () => { p.stdin.end(); setTimeout(() => p.kill(), 1000).unref(); }, err: () => err }); } catch (e) { reject(e); } });
    p.on('exit', (c) => reject(new Error(`sidecar 종료 ${c}: ${err}`)));
  });
}

export class Conn {
  constructor(port, token) { this.port = port; this.token = token; this.chunks = []; this.have = 0; this.head = null; this.waiters = []; }
  connect() {
    return new Promise((resolve, reject) => {
      this.s = net.connect(this.port, '127.0.0.1', () => { this.s.setNoDelay(true); resolve(this); });
      this.s.on('error', reject);
      this.s.on('data', (d) => { this.chunks.push(d); this.have += d.length; this.#drain(); });
    });
  }
  // 조각을 모아 두었다가 필요한 바이트가 다 모였을 때만 한 번 잇는다(조각마다 잇으면 큰 프레임에서 제곱 비용 — 첫 측정에서 확인)
  #take(n) {
    const out = this.chunks.length === 1 && this.chunks[0].length === n ? this.chunks[0] : Buffer.concat(this.chunks, this.have);
    const rest = out.subarray(n);
    this.chunks = rest.length ? [rest] : []; this.have = rest.length;
    return out.subarray(0, n);
  }
  #drain() {
    for (;;) {
      if (!this.head) {
        if (this.have < 4) return;
        const first = this.chunks[0].length >= 4 ? this.chunks[0] : Buffer.concat(this.chunks, this.have);
        const hl = first.readUInt32LE(0);
        if (this.have < 4 + hl) return;
        const h = this.#take(4 + hl);
        this.head = JSON.parse(h.subarray(4));
      }
      if (this.have < this.head.bytes) return;
      const body = this.head.bytes ? Buffer.from(this.#take(this.head.bytes)) : Buffer.alloc(0);
      const head = this.head; this.head = null;
      this.waiters.shift()?.({ head, body });
    }
  }
  req(o) {
    return new Promise((resolve) => { this.waiters.push(resolve); this.s.write(JSON.stringify({ token: this.token, ...o }) + '\n'); });
  }
  close() { this.s?.destroy(); }
}
