// 정지 프레임 미리보기의 재사용 부품(D-085): 바이트 상한 LRU 캐시, 원본 디코더 세션(같은 ffmpeg로 이어 읽기), 메모리 파이프 PNG 변환.
// 캐시는 표시·분석 재사용 전용이다 — 렌더(최종 출력)는 이 캐시를 쓰지 않고 원본을 다시 디코드한다.
import { spawn } from 'node:child_process';
import { EngineError, requireTool } from './tools.mjs';
import { cfrSeekArgs } from './video_render.mjs';

// ---------------------------------------------------------------- 바이트 상한 LRU
// 항목마다 크기(바이트)를 받아 합이 budget을 넘으면 가장 오래 안 쓴 것부터 버린다. 종류(kind)별 hit/miss·바이트를 센다.
export class ByteLru {
  constructor(budget) {
    this.budget = Math.max(0, budget);
    this.map = new Map(); // key → { value, bytes, kind }
    this.bytes = 0;
    this.peak = 0;
    this.evictions = 0;
    this.evictedBytes = 0;
    this.kinds = {};
  }
  #k(kind) { return (this.kinds[kind] ??= { hits: 0, misses: 0, entries: 0, bytes: 0 }); }
  get(key, kind = 'other') {
    const e = this.map.get(key);
    const k = this.#k(kind);
    if (!e) { k.misses++; return undefined; }
    k.hits++;
    this.map.delete(key); // 최근 사용으로
    this.map.set(key, e);
    return e.value;
  }
  has(key) { return this.map.has(key); }
  set(key, value, bytes, kind = 'other') {
    this.delete(key);
    if (bytes > this.budget) return false; // 한 항목이 상한보다 크면 넣지 않는다(다른 것을 다 버리지 않게)
    const k = this.#k(kind);
    this.map.set(key, { value, bytes, kind });
    this.bytes += bytes; k.bytes += bytes; k.entries++;
    while (this.bytes > this.budget) {
      const [oldKey, old] = this.map.entries().next().value;
      this.map.delete(oldKey);
      this.bytes -= old.bytes;
      const ok = this.#k(old.kind); ok.bytes -= old.bytes; ok.entries--;
      this.evictions++; this.evictedBytes += old.bytes;
    }
    this.peak = Math.max(this.peak, this.bytes);
    return true;
  }
  delete(key) {
    const e = this.map.get(key);
    if (!e) return false;
    this.map.delete(key);
    this.bytes -= e.bytes;
    const k = this.#k(e.kind); k.bytes -= e.bytes; k.entries--;
    return true;
  }
  // 조건에 맞는 항목을 지운다(예: 다른 원본의 항목)
  deleteWhere(fn) { for (const [key, e] of [...this.map]) if (fn(key, e)) this.delete(key); }
  clear() { this.deleteWhere(() => true); }
  stats() {
    const r = (x) => Math.round(x / 1048576 * 10) / 10;
    return { budget_mb: r(this.budget), mb: r(this.bytes), peak_mb: r(this.peak), bytes: this.bytes, peak_bytes: this.peak, entries: this.map.size, evictions: this.evictions, evicted_mb: r(this.evictedBytes), kinds: Object.fromEntries(Object.entries(this.kinds).map(([k, v]) => [k, { ...v, mb: r(v.bytes), bytes: undefined }])) };
  }
}

// ---------------------------------------------------------------- 원시 프레임 읽기(청크를 프레임 버퍼 하나에 바로 복사)
// ffmpeg stdout의 청크를 모아 Buffer.concat을 반복하지 않고, 프레임 크기 버퍼에 한 번씩만 복사한다. 필요한 만큼만 읽고 멈춘다(pause → ffmpeg가 파이프에서 기다림).
export class RawFrameReader {
  constructor(stream, frameSize) {
    this.s = stream; this.size = frameSize;
    this.chunks = []; this.have = 0; this.ended = false; this.error = null; this.waiter = null;
    this.copied = 0; // 복사한 바이트(계측)
    stream.on('data', (d) => { this.chunks.push(d); this.have += d.length; if (this.have >= this.size) stream.pause(); this.#wake(); });
    stream.on('end', () => { this.ended = true; this.#wake(); });
    stream.on('error', (e) => { this.error = e; this.#wake(); });
  }
  #wake() { const w = this.waiter; this.waiter = null; w?.(); }
  // 다음 프레임 하나(Buffer, 새로 할당) 또는 끝이면 null
  async read() {
    while (this.have < this.size) {
      if (this.error) throw this.error;
      if (this.ended) return null;
      this.s.resume();
      await new Promise((r) => (this.waiter = r));
    }
    const out = Buffer.allocUnsafe(this.size);
    let o = 0;
    while (o < this.size) {
      const c = this.chunks[0], n = Math.min(c.length, this.size - o);
      c.copy(out, o, 0, n);
      o += n;
      if (n === c.length) this.chunks.shift(); else this.chunks[0] = c.subarray(n);
    }
    this.have -= this.size;
    this.copied += this.size;
    return out;
  }
}

// ---------------------------------------------------------------- 디코더 세션: 프레임 a부터 이어서 읽는 ffmpeg 하나를 유지
// decodeFrames와 같은 seek 인수·픽셀 형식·passthrough로 시작하고 필요한 만큼 이어 읽는다.
// 앞으로 조금 이동(다음 프레임·이웃)은 같은 프로세스에서 이어 읽는다. 뒤로 가거나 멀리 가면 새로 시작한다. CFR 전용(VFR은 프레임 번호 = PTS 순서가 아니어서 쓰지 않음).
export class DecoderSession {
  constructor(file, v, f, start, { onSpawn } = {}) {
    this.file = file; this.v = v; this.f = f; this.next = start; this.dead = false; this.err = '';
    const seek = cfrSeekArgs(v, start);
    // MXF는 스트림 정보가 머리글에 있어 앞부분을 조금만 읽어도 된다(D-131, 시작 약 0.15초 빠름 — 프레임은 같음)
    this.p = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', ...(/\.mxf$/i.test(file) ? ['-probesize', '500000'] : []), ...seek, '-i', file, '-map', `0:${v.index}`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.p.stderr.on('data', (d) => (this.err = (this.err + d).slice(-2000)));
    this.p.on('error', (e) => { this.dead = true; this.err ||= e.message; });
    this.p.on('close', () => (this.dead = true));
    this.reader = new RawFrameReader(this.p.stdout, f.frameSize);
    this.lastUsed = Date.now();
    onSpawn?.();
  }
  // 다음 프레임(번호 this.next). 끝이면 null
  async read() {
    this.lastUsed = Date.now();
    const b = await this.reader.read();
    if (b) this.next++;
    return b;
  }
  close() { this.dead = true; try { this.p.kill(); } catch {} }
}

// ---------------------------------------------------------------- 표시용 PNG: 임시 파일 없이 파이프로(rawToPng와 같은 ffmpeg 인수·같은 PNG 바이트)
function colorArgs(v) {
  const a = [];
  if (v.color_primaries) a.push('-color_primaries', v.color_primaries);
  if (v.color_transfer) a.push('-color_trc', v.color_transfer);
  if (v.color_space) a.push('-colorspace', v.color_space);
  if (v.color_range) a.push('-color_range', v.color_range);
  return a;
}
export function rawToPngBuffer(buf, f, v, size = null, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const scale = size && (size.width !== f.width || size.height !== f.height) ? ['-vf', `scale=${size.width}:${size.height}:flags=area`] : [];
    const p = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${f.width}x${f.height}`, ...colorArgs(v), '-i', 'pipe:0', ...scale, '-frames:v', '1', '-compression_level', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal });
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    p.stdin.on('error', () => {}); // ffmpeg가 먼저 끝나면(오류) EPIPE — 종료 코드로 알린다
    p.on('error', (e) => reject(e.name === 'AbortError' ? new EngineError('CANCELLED', '미리보기를 취소했습니다.', 130) : e));
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new EngineError('PREVIEW_FAILED', `미리보기 이미지 생성 실패: ${err.slice(-200)}`, 5))));
    p.stdin.end(buf);
  });
}

// ---------------------------------------------------------------- 지속 PNG 변환기: 같은 형식·크기의 그림은 ffmpeg 하나에 이어서 넣는다
// rawToPngBuffer와 같은 인수(+ 지연 없이 바로 내보내기: 인코더 단일 스레드·패킷마다 flush). Windows에서 프로세스 시작만 약 85ms라 그림마다 새로 띄우지 않는다.
// 출력은 PNG가 이어 붙은 흐름 — 청크(길이·종류)를 따라가 IEND에서 끊는다. 실패하면 호출하는 쪽이 rawToPngBuffer로 대신한다.
export class PngPipe {
  constructor(f, v, size = null) {
    this.waiters = []; this.acc = Buffer.alloc(0); this.dead = false; this.err = '';
    const scale = size && (size.width !== f.width || size.height !== f.height) ? ['-vf', `scale=${size.width}:${size.height}:flags=area`] : [];
    this.p = spawn(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-probesize', '32', '-f', 'rawvideo', '-pix_fmt', f.pixFmt, '-s', `${f.width}x${f.height}`, ...colorArgs(v), '-i', 'pipe:0', ...scale, '-threads', '1', '-compression_level', '1', '-flush_packets', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.p.stdout.on('data', (d) => this.#take(d));
    this.p.stderr.on('data', (d) => (this.err = (this.err + d).slice(-2000)));
    this.p.stdin.on('error', () => {});
    const die = (why) => { if (this.dead) return; this.dead = true; const e = new EngineError('PREVIEW_FAILED', `미리보기 이미지 변환기 종료: ${why} ${this.err.slice(-200)}`, 5); for (const w of this.waiters.splice(0)) w.reject(e); };
    this.p.on('error', (e) => die(e.message));
    this.p.on('close', (code) => die(`종료 코드 ${code}`));
  }
  #take(d) {
    this.acc = this.acc.length ? Buffer.concat([this.acc, d]) : d;
    for (;;) {
      let o = 8, end = -1;
      while (o + 8 <= this.acc.length) {
        const len = this.acc.readUInt32BE(o), type = this.acc.toString('latin1', o + 4, o + 8);
        o += 12 + len;
        if (type === 'IEND') { if (o <= this.acc.length) end = o; break; }
      }
      if (end < 0) return;
      const png = Buffer.from(this.acc.subarray(0, end));
      this.acc = this.acc.subarray(end);
      this.waiters.shift()?.resolve(png);
    }
  }
  encode(buf) {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(new EngineError('PREVIEW_FAILED', '미리보기 이미지 변환기가 닫혔습니다.', 5));
      this.waiters.push({ resolve, reject });
      this.p.stdin.write(buf);
    });
  }
  close() { if (this.dead) return; this.dead = true; for (const w of this.waiters.splice(0)) w.reject(new EngineError('CANCELLED', '미리보기를 취소했습니다.', 130)); try { this.p.stdin.end(); this.p.kill(); } catch {} }
}
