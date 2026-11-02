// FilmCraft 지속 세션(헤드리스 `filmcraft-cli mcp`, stdio JSON-RPC) — 실험 전용.
// `run -`는 입력이 끝날 때까지 모았다가 실행해 지속 세션이 아니다(probe_stream.mjs). mcp는 요청마다 바로 답한다(probe_mcp.mjs).
// 같은 프로세스·같은 디코더·같은 FilmCraft 프레임 캐시를 여러 요청이 함께 쓴다.
import { spawn } from 'node:child_process';
import zlib from 'node:zlib';

export const FC_CLI = 'C:/Program Files/FilmCraft/filmcraft-cli.exe';
export const TICKS = 254016000000; // FilmCraft 초당 tick

export class FcSession {
  constructor() {
    this.p = spawn(FC_CLI, ['mcp'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.pid = this.p.pid;
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.err = '';
    this.p.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        const w = this.pending.get(m.id);
        if (!w) continue;
        this.pending.delete(m.id);
        m.error ? w.reject(new Error(`FilmCraft RPC: ${m.error.message}`)) : w.resolve(m.result);
      }
    });
    this.p.stderr.on('data', (d) => (this.err = (this.err + d).slice(-4000)));
    this.p.on('exit', (code) => { for (const w of this.pending.values()) w.reject(new Error(`FilmCraft 종료 ${code}: ${this.err.slice(-300)}`)); this.pending.clear(); });
  }
  rpc(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async init() {
    const r = await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'nrs-integration-experiment', version: '0' } });
    this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    this.server = r.serverInfo;
    return r;
  }
  // 엔진 명령 하나(command_run). 결과 JSON 또는 오류
  async cmd(id, params = {}) {
    const r = await this.rpc('tools/call', { name: 'command_run', arguments: { id, params } });
    const text = r.content?.map((c) => c.text).join('') ?? '';
    let val;
    try { val = JSON.parse(text); } catch { val = text; }
    if (r.isError) throw new Error(`FilmCraft ${id}: ${typeof val === 'string' ? val : JSON.stringify(val)}`);
    return val;
  }
  close() { try { this.p.stdin.end(); } catch {} setTimeout(() => { try { this.p.kill(); } catch {} }, 1500).unref(); }
}

// 프레임 n의 시작 시각(tick) — 30000/1001에서 8,475,667,200 tick/프레임(정수)
export const frameTicks = (n, num, den) => Math.round((n * TICKS * den) / num);

// PNG(8/16bit RGB/RGBA, 비인터레이스) → { width, height, bits, channels, data(Uint16Array, 0..65535 또는 0..255) }
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('PNG 아님');
  let o = 8, width = 0, height = 0, bits = 0, ctype = 0;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('latin1', o + 4, o + 8), body = buf.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); bits = body[8]; ctype = body[9]; if (body[12]) throw new Error('인터레이스 PNG 미지원'); }
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  const channels = { 2: 3, 6: 4, 0: 1, 4: 2 }[ctype];
  if (!channels || (bits !== 8 && bits !== 16)) throw new Error(`PNG 형식 미지원 ctype=${ctype} bits=${bits}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = (channels * bits) / 8, stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    prev = cur;
  }
  const n = width * height * channels, data = new Uint16Array(n);
  if (bits === 16) for (let i = 0; i < n; i++) data[i] = out.readUInt16BE(i * 2);
  else for (let i = 0; i < n; i++) data[i] = out[i];
  return { width, height, bits, channels, data };
}

// R'G'B'(PNG) → 평면 Y'CbCr(우리 엔진의 원래 형식 버퍼). BT.709 행렬, limited range, 색차는 2(×2) 평균.
// FilmCraft가 YUV→RGB에서 쓴 색차 보간·반올림을 모르므로 원본 디코드와 비트 단위로 같지 않다 — 오차를 따로 잰다
export function rgbToPlanar(png, pixFmt) {
  const { width: w, height: h, channels: ch, data, bits } = png;
  const deep = /10le$/.test(pixFmt), depth = deep ? 10 : 8, max = bits === 16 ? 65535 : 255;
  const sub422 = /422/.test(pixFmt), sub420 = /420/.test(pixFmt);
  const cw = w >> 1, chh = sub420 ? h >> 1 : h;
  const sc = 1 << (depth - 8);
  const Kr = 0.2126, Kb = 0.0722, Kg = 1 - Kr - Kb;
  const Y = new Float32Array(w * h), Cb = new Float32Array(w * h), Cr = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const r = data[i * ch] / max, g = data[i * ch + 1] / max, b = data[i * ch + 2] / max;
    const y = Kr * r + Kg * g + Kb * b;
    Y[i] = (16 + 219 * y) * sc; Cb[i] = (128 + 224 * ((b - y) / (2 * (1 - Kb)))) * sc; Cr[i] = (128 + 224 * ((r - y) / (2 * (1 - Kr)))) * sc;
  }
  const bpc = deep ? 2 : 1, ys = w * h, cs = cw * chh;
  const out = Buffer.alloc((ys + 2 * cs) * bpc);
  const put = (idx, v) => { const q = Math.max(0, Math.min((1 << depth) - 1, Math.round(v))); deep ? out.writeUInt16LE(q, idx * 2) : (out[idx] = q); };
  for (let i = 0; i < ys; i++) put(i, Y[i]);
  if (!sub422 && !sub420) throw new Error(`색차 형식 미지원 ${pixFmt}`);
  for (let y = 0; y < chh; y++) for (let x = 0; x < cw; x++) {
    const rows = sub420 ? [2 * y, 2 * y + 1] : [y];
    let sb = 0, sr = 0, k = 0;
    for (const yy of rows) for (const xx of [2 * x, 2 * x + 1]) { sb += Cb[yy * w + xx]; sr += Cr[yy * w + xx]; k++; }
    put(ys + y * cw + x, sb / k); put(ys + cs + y * cw + x, sr / k);
  }
  return out;
}

// 두 평면 버퍼 비교: 평면별 평균 절대 오차·최댓값(코드 값), Y의 짝/홀 줄 따로(필드 처리 확인)
export function comparePlanar(a, b, w, h, pixFmt) {
  const deep = /10le$/.test(pixFmt), bpc = deep ? 2 : 1, rd = (buf, i) => (deep ? buf.readUInt16LE(i * 2) : buf[i]);
  const cw = w >> 1, chh = /420/.test(pixFmt) ? h >> 1 : h, ys = w * h, cs = cw * chh;
  const stat = (off, n, rowW, rows) => {
    let s = 0, m = 0, se = 0, so = 0, ne = 0, no = 0;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(rd(a, off + i) - rd(b, off + i));
      s += d; if (d > m) m = d;
      if (rowW && Math.floor(i / rowW) % 2 === 0) { se += d; ne++; } else if (rowW) { so += d; no++; }
    }
    return { mae: +(s / n).toFixed(4), max: m, ...(rowW ? { mae_even_rows: +(se / ne).toFixed(4), mae_odd_rows: +(so / no).toFixed(4) } : {}) };
  };
  if (a.length !== b.length || a.length !== (ys + 2 * cs) * bpc) return { error: `크기 다름 ${a.length} vs ${b.length}` };
  return { y: stat(0, ys, w, h), cb: stat(ys, cs), cr: stat(ys + cs, cs), depth: deep ? 10 : 8 };
}
