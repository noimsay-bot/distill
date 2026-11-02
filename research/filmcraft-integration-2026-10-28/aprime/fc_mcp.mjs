// FilmCraft MCP 지속 세션(설치본 0.6.0 또는 격리 빌드본) — 앱 데이터(APPDATA·LOCALAPPDATA)를 연구 폴더 아래로 격리한다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const FC_INSTALLED = 'C:/Program Files/FilmCraft/filmcraft-cli.exe';
export const FC_BUILT = 'D:/filmcraft-aprime/target/release/filmcraft-cli.exe';
export const FC_GUI_BUILT = 'D:/filmcraft-aprime/target/release/filmcraft.exe';

export function isolatedEnv(tag, extra = {}) {
  const root = path.join(import.meta.dirname, 'work', 'fcdata', tag);
  for (const d of ['Roaming', 'Local', 'Temp']) fs.mkdirSync(path.join(root, d), { recursive: true });
  return { ...process.env, APPDATA: path.join(root, 'Roaming'), LOCALAPPDATA: path.join(root, 'Local'), TEMP: path.join(root, 'Temp'), TMP: path.join(root, 'Temp'), ...extra };
}

export class Mcp {
  constructor(exe = FC_INSTALLED, env = isolatedEnv('mcp')) {
    this.p = spawn(exe, ['mcp'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
    this.pid = this.p.pid; this.seq = 0; this.pending = new Map(); this.buf = ''; this.err = '';
    this.p.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        const w = this.pending.get(m.id);
        if (w) { this.pending.delete(m.id); m.error ? w.reject(new Error(JSON.stringify(m.error))) : w.resolve(m.result); }
      }
    });
    this.p.stderr.on('data', (d) => (this.err = (this.err + d).slice(-4000)));
    this.closed = new Promise((r) => this.p.on('close', r));
  }
  rpc(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  }
  async init() {
    const r = await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'aprime', version: '0' } });
    this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return r;
  }
  async cmd(id, params = {}) {
    const r = await this.rpc('tools/call', { name: 'command_run', arguments: { id, params } });
    const text = r.content?.map((c) => c.text).join('') ?? '';
    let v; try { v = JSON.parse(text); } catch { v = text; }
    if (r.isError) throw new Error(typeof v === 'string' ? v : JSON.stringify(v));
    return v;
  }
  async close() { this.p.stdin.end(); await Promise.race([this.closed, new Promise((r) => setTimeout(r, 3000))]); if (this.p.exitCode == null) this.p.kill(); }
}
