// MKV/WebM VFR 판정을 블록 머리만 읽어서(D-117). 예전에는 ffprobe로 영상 패킷 전체를 읽었다(variablePacketTiming) —
// 디먹서가 파일 내용 전체를 읽으므로 느린 카드·USB 리더에서는 파일 크기만큼 걸린다. 매트로스카는 블록마다 시각(클러스터 시각 + 블록 상대 시각)이
// 머리에 있고 크기가 앞에 적혀 있어, 블록 내용은 건너뛰고 머리 몇 바이트만 읽으면 같은 시각을 얻는다(Cues는 키프레임만이라 쓰지 않는다).
// 판정은 variablePacketTiming과 같다: PTS를 정렬한 이웃 간격(0보다 큰 것)의 최대 − 최소 > 1 tick + 2µs → VFR.
// 다음이면 null(부르는 쪽이 예전 전체 읽기로 판정 — fail closed): EBML·Segment가 아님, 읽기/해석 실패, 크기를 모르는 클러스터(생방송 기록 등),
// 영상 트랙이 하나가 아님, 영상 트랙에 CodecDelay·묶음(lacing) 블록, 영상 블록 0개.
import fs from 'node:fs';

const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, INFO: 0x1549a966, SCALE: 0x2ad7b1, TRACKS: 0x1654ae6b, ENTRY: 0xae, NUMBER: 0xd7, TYPE: 0x83, CODEC_DELAY: 0x56aa,
  CLUSTER: 0x1f43b675, TIMESTAMP: 0xe7, SIMPLE: 0xa3, GROUP: 0xa0, BLOCK: 0xa1 };

function reader(fd, size) {
  // 블록 내용(프레임 하나 수십 KB~수 MB)을 건너뛰므로 머리마다 작게 읽는다 — 느린 매체에서 읽는 양 = 블록 수 × 4KB
  const B = 1 << 12;
  const buf = Buffer.alloc(B);
  let bpos = -1, blen = 0;
  // pos부터 n바이트(n ≤ B). 파일 끝을 넘으면 null
  const at = (pos, n) => {
    if (pos < 0 || pos + n > size) return null;
    if (bpos < 0 || pos < bpos || pos + n > bpos + blen) {
      bpos = pos;
      blen = fs.readSync(fd, buf, 0, Math.min(B, size - pos), pos);
      if (blen < n) return null;
    }
    return buf.subarray(pos - bpos, pos - bpos + n);
  };
  // 요소 머리: { id, size(모르면 -1), data(내용 시작 위치) }
  const head = (pos) => {
    const h = at(pos, Math.min(12, size - pos));
    if (!h || !h.length) return null;
    const vint = (o, keepMarker) => {
      const first = h[o];
      if (first === undefined || first === 0) return null;
      let len = 1;
      while (!(first & (0x80 >> (len - 1)))) len++;
      if (o + len > h.length) return null;
      let v = keepMarker ? first : first & (0xff >> len);
      let allOnes = v === (0xff >> len);
      for (let i = 1; i < len; i++) { v = v * 256 + h[o + i]; if (h[o + i] !== 0xff) allOnes = false; }
      return { v, len, allOnes };
    };
    const id = vint(0, true);
    if (!id || id.len > 4) return null;
    const sz = vint(id.len, false);
    if (!sz) return null;
    return { id: id.v, size: sz.allOnes ? -1 : sz.v, data: pos + id.len + sz.len };
  };
  const uint = (pos, n) => {
    if (n < 1 || n > 8) return null;
    const b = at(pos, n);
    if (!b) return null;
    let v = 0;
    for (const x of b) v = v * 256 + x;
    return v;
  };
  return { at, head, uint };
}

// 반환: { vfr, packets, tick_seconds } 또는 null
export function mkvVideoTiming(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    const r = reader(fd, size);
    const ebml = r.head(0);
    if (!ebml || ebml.id !== ID.EBML || ebml.size < 0) return null;
    const seg = r.head(ebml.data + ebml.size);
    if (!seg || seg.id !== ID.SEGMENT) return null;
    const segEnd = seg.size < 0 ? size : Math.min(size, seg.data + seg.size);
    let scale = 1e6, video = [], tracksSeen = false;
    const ticks = [];
    // 클러스터는 트랙 뒤에 오는 것이 보통이지만 앞에 올 수도 있어 트랙 번호를 모른 채 블록을 모은다(트랙 번호, 시각)
    const blocks = [];
    let bad = false;
    const block = (pos, cts) => {
      const h = r.at(pos, Math.min(12, size - pos));
      if (!h) { bad = true; return; }
      const first = h[0];
      if (!first) { bad = true; return; }
      let len = 1;
      while (!(first & (0x80 >> (len - 1)))) len++;
      if (len > 8 || len + 3 > h.length) { bad = true; return; }
      let tn = first & (0xff >> len);
      for (let i = 1; i < len; i++) tn = tn * 256 + h[i];
      const rel = h.readInt16BE(len), flags = h[len + 2];
      blocks.push(tn, cts + rel, (flags & 0x06) ? 1 : 0);
    };
    for (let pos = seg.data; pos < segEnd && !bad;) {
      const e = r.head(pos);
      if (!e) return null;
      if (e.size < 0) return null; // 크기 모르는 클러스터 등
      const end = e.data + e.size;
      if (end > size) return null;
      if (e.id === ID.INFO) {
        for (let p = e.data; p < end;) {
          const c = r.head(p);
          if (!c || c.size < 0) return null;
          if (c.id === ID.SCALE) scale = r.uint(c.data, c.size);
          p = c.data + c.size;
        }
        if (!(scale > 0)) return null;
      } else if (e.id === ID.TRACKS) {
        tracksSeen = true;
        for (let p = e.data; p < end;) {
          const t = r.head(p);
          if (!t || t.size < 0) return null;
          if (t.id === ID.ENTRY) {
            let num = null, type = null, delay = 0;
            for (let q = t.data; q < t.data + t.size;) {
              const c = r.head(q);
              if (!c || c.size < 0) return null;
              if (c.id === ID.NUMBER) num = r.uint(c.data, c.size);
              else if (c.id === ID.TYPE) type = r.uint(c.data, c.size);
              else if (c.id === ID.CODEC_DELAY) delay = r.uint(c.data, c.size);
              q = c.data + c.size;
            }
            if (type === 1) { if (delay) return null; video.push(num); }
          }
          p = t.data + t.size;
        }
      } else if (e.id === ID.CLUSTER) {
        let cts = null;
        for (let p = e.data; p < end && !bad;) {
          const c = r.head(p);
          if (!c || c.size < 0) return null;
          if (c.id === ID.TIMESTAMP) cts = r.uint(c.data, c.size);
          else if (c.id === ID.SIMPLE) { if (cts == null) return null; block(c.data, cts); }
          else if (c.id === ID.GROUP) {
            if (cts == null) return null;
            for (let q = c.data; q < c.data + c.size;) {
              const g = r.head(q);
              if (!g || g.size < 0) return null;
              if (g.id === ID.BLOCK) block(g.data, cts);
              q = g.data + g.size;
            }
          }
          p = c.data + c.size;
        }
      }
      pos = end;
    }
    if (bad || !tracksSeen || video.length !== 1 || video[0] == null) return null;
    const vt = video[0];
    for (let i = 0; i < blocks.length; i += 3) {
      if (blocks[i] !== vt) continue;
      if (blocks[i + 2]) return null; // 묶음 블록(영상에선 드묾) — 프레임 수를 머리로 알 수 없어 예전 경로
      ticks.push(blocks[i + 1]);
    }
    if (!ticks.length) return null;
    ticks.sort((a, b) => a - b);
    const tick = scale / 1e9;
    let min = Infinity, max = 0;
    for (let i = 1; i < ticks.length; i++) {
      const d = (ticks[i] - ticks[i - 1]) * tick;
      if (d > 0) { min = Math.min(min, d); max = Math.max(max, d); }
    }
    return { vfr: max - min > tick + 0.000002, packets: ticks.length, tick_seconds: tick };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
