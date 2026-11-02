// MP4/MOV VFR 판정을 표본 표(moov의 stts·ctts)로(D-110). 예전에는 ffprobe로 영상 패킷 전체를 읽었다(variablePacketTiming) —
// 디먹서가 파일 내용 전체를 읽으므로 느린 카드·USB 리더에서는 파일 크기만큼 걸린다. 표본 표는 같은 시각(DTS = stts 누적, PTS = DTS + ctts)을
// 담고 있어 moov만 읽으면 된다(보통 수백 KB~수 MB).
// 판정은 variablePacketTiming과 같다: PTS를 정렬한 이웃 간격(0보다 큰 것)의 최대 − 최소 > 1 tick + 2µs → VFR.
// 다음이면 null(부르는 쪽이 예전 전체 읽기로 판정 — fail closed): moov 없음·읽기/해석 실패, 조각 MP4(mvex·moof), 64비트 크기 상자 외의 이상한 크기,
// 영상 트랙을 못 찾음·여럿인데 고를 수 없음, 편집 목록(elst)이 항목 2개 이상이거나 빈 편집·재생 속도 ≠ 1(표본을 버리거나 늘리는 경우), 표본 수 0.
import fs from 'node:fs';

const MAX_MOOV = 256 * 1024 * 1024;
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  let off = 0;
  while (off < len) {
    const n = fs.readSync(fd, b, off, len - off, pos + off);
    if (!n) break;
    off += n;
  }
  return off === len ? b : null;
}

// 최상위 상자에서 moov 찾기(mdat 등은 건너뜀). 조각 MP4(moof)면 null
function findMoov(fd, size) {
  let pos = 0, moov = null;
  while (pos + 8 <= size) {
    const h = readAt(fd, pos, 16);
    if (!h) return null;
    let len = h.readUInt32BE(0), hdr = 8;
    const type = h.toString('latin1', 4, 8);
    if (len === 1) { len = Number(h.readBigUInt64BE(8)); hdr = 16; } else if (len === 0) len = size - pos;
    if (len < hdr || pos + len > size) return null;
    if (type === 'moof') return null;
    if (type === 'moov') {
      if (len > MAX_MOOV) return null;
      moov = readAt(fd, pos + hdr, len - hdr);
      if (!moov) return null;
    }
    pos += len;
  }
  return moov;
}

function children(buf) {
  const out = [];
  let pos = 0;
  while (pos + 8 <= buf.length) {
    let len = buf.readUInt32BE(pos), hdr = 8;
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (len === 1) { if (pos + 16 > buf.length) throw new Error('box'); len = Number(buf.readBigUInt64BE(pos + 8)); hdr = 16; } else if (len === 0) len = buf.length - pos;
    if (len < hdr || pos + len > buf.length) throw new Error('box');
    out.push({ type, body: buf.subarray(pos + hdr, pos + len) });
    pos += len;
  }
  return out;
}
const child = (buf, type) => children(buf).find((c) => c.type === type)?.body;

function trackTiming(trak) {
  const mdia = child(trak, 'mdia');
  const hdlr = mdia && child(mdia, 'hdlr');
  if (!hdlr || hdlr.toString('latin1', 8, 12) !== 'vide') return null;
  const tkhd = child(trak, 'tkhd');
  const trackId = tkhd ? (tkhd[0] === 1 ? tkhd.readUInt32BE(20) : tkhd.readUInt32BE(12)) : null;
  const mdhd = child(mdia, 'mdhd');
  const timescale = mdhd[0] === 1 ? mdhd.readUInt32BE(20) : mdhd.readUInt32BE(12);
  // 편집 목록: 항목 하나(속도 1, 빈 편집 아님)만 — 시작을 옮기는 것뿐이라 간격이 같다. 그 밖에는 판정하지 않음
  const edts = child(trak, 'edts'), elst = edts && child(edts, 'elst');
  if (elst) {
    const v = elst[0], n = elst.readUInt32BE(4), w = v === 1 ? 20 : 12;
    if (n > 1) throw new Error('elst');
    if (n === 1) {
      const mediaTime = v === 1 ? Number(elst.readBigInt64BE(8 + 8)) : elst.readInt32BE(8 + 4);
      const rate = elst.readInt16BE(8 + w - 4);
      if (mediaTime < 0 || rate !== 1) throw new Error('elst');
    }
  }
  const stbl = child(child(mdia, 'minf'), 'stbl');
  const stts = child(stbl, 'stts');
  if (!stts) throw new Error('stts');
  const deltas = [];
  for (let i = 0, n = stts.readUInt32BE(4); i < n; i++) {
    const count = stts.readUInt32BE(8 + i * 8), delta = stts.readUInt32BE(12 + i * 8);
    for (let k = 0; k < count; k++) deltas.push(delta);
  }
  const ctts = child(stbl, 'ctts');
  const offs = new Array(deltas.length).fill(0);
  if (ctts) {
    const v = ctts[0];
    let s = 0;
    for (let i = 0, n = ctts.readUInt32BE(4); i < n; i++) {
      const count = ctts.readUInt32BE(8 + i * 8), off = v === 1 ? ctts.readInt32BE(12 + i * 8) : ctts.readUInt32BE(12 + i * 8);
      for (let k = 0; k < count && s < offs.length; k++) offs[s++] = off;
    }
  }
  return { trackId, timescale, deltas, offs };
}

// 반환: { vfr, samples, timescale } 또는 null(판정 못 함 → 전체 읽기). streamId = ffprobe stream.id("0x1" 등, 트랙 번호) — 영상 트랙이 여럿이면 이것으로 고른다
export function mp4VideoTiming(file, streamId) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const moov = findMoov(fd, fs.fstatSync(fd).size);
    if (!moov || child(moov, 'mvex')) return null;
    const tracks = children(moov).filter((c) => c.type === 'trak').map((c) => trackTiming(c.body)).filter(Boolean);
    const want = streamId != null && /^0x[0-9a-f]+$/i.test(String(streamId)) ? parseInt(String(streamId), 16) : null;
    const t = tracks.length === 1 && (want == null || tracks[0].trackId === want) ? tracks[0] : tracks.find((x) => want != null && x.trackId === want);
    if (!t || !t.deltas.length || !(t.timescale > 0)) return null;
    let dts = 0;
    const pts = t.deltas.map((d, i) => { const p = dts + t.offs[i]; dts += d; return p; }).sort((a, b) => a - b);
    let min = Infinity, max = 0;
    for (let i = 1; i < pts.length; i++) {
      const d = pts[i] - pts[i - 1];
      if (d > 0) { min = Math.min(min, d); max = Math.max(max, d); }
    }
    // variablePacketTiming과 같은 기준(초): max − min > 1 tick + 2µs
    return { vfr: max > 0 && (max - min) / t.timescale > 1 / t.timescale + 0.000002, samples: pts.length, timescale: t.timescale };
  } catch {
    return null;
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch {}
  }
}
