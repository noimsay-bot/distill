// 소스 라이브러리: P2 카드와 일반 카메라 파일(스마트폰·고프로·오스모·드론 등)을 같은 '샷' 구조로 다룬다.
//
// 샷 공통 구조
//   id, label, source('p2'|'file'), device, codec, width, height, fps, vfr
//   frames(프로젝트 29.97 기준), seconds, startTc, shootStart
//   video: [{ file, frames }]              — 이어 붙일 영상 조각(P2 연결 클립, 고프로 분할 파일)
//   channels: [{ role, inputs: [file] }]   — 채널별 모노 오디오 입력(조각 순서대로)
//      role: 'voice'(무선·외부 마이크 후보) | 'ambient'(현장음) | 'mixed'(일반 카메라 내장 마이크: 현장음 겸 음성 후보)
//   proxy: 분석·미리보기용 저해상도 파일(P2 PROXY, 고프로 LRV, DJI LRF), icon: 썸네일
//
// 채널 운용(사용자 확인, 2026-10-16): P2 ch1·ch3 = 무선/외부 마이크 음성(선택 사용), ch2·ch4 = ENG 프런트 마이크 현장음(항상)
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clipMark, FPS, P2Card } from './p2.mjs';
import { FFPROBE } from './paths.mjs';
import { recallProbe, rememberProbe } from './probe_memo.mjs';

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mxf', '.mts', '.m2ts', '.avi', '.mkv', '.m4v', '.3gp']);
const UNSUPPORTED_EXT = { '.insv': 'Insta360 360° 원본입니다. Insta360 Studio에서 MP4로 내보낸 파일을 넣으세요.', '.360': 'GoPro MAX 360° 원본입니다. GoPro Player에서 MP4로 내보낸 파일을 넣으세요.' };
const samePath = (a, b) => { const x = path.resolve(a), y = path.resolve(b); return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y; };
const PROXY_EXT = new Set(['.lrv', '.lrf', '.thm']);

const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');

// P2 CONTENTS 폴더 찾기: 선택한 폴더가 CONTENTS거나, 그 아래 CONTENTS가 있거나, 카드 안 폴더(CONTENTS의 VIDEO·AUDIO·PROXY 등)면
// 카드 안 폴더를 일반 폴더로 읽으면 영상 MXF만 잡혀 소리(AUDIO의 채널별 MXF)가 없고 파일마다 ffprobe를 돌렸다(66클립 20초, D-132)
const P2_SUB = new Set(['video', 'audio', 'clip', 'proxy', 'icon', 'voice']);
export function findP2Contents(dir) {
  const d = path.resolve(dir);
  if (fs.existsSync(path.join(d, 'CLIP')) && fs.existsSync(path.join(d, 'VIDEO'))) return d;
  const c = path.join(d, 'CONTENTS');
  if (fs.existsSync(path.join(c, 'CLIP'))) return c;
  const up = path.dirname(d);
  if (P2_SUB.has(path.basename(d).toLowerCase()) && fs.existsSync(path.join(up, 'CLIP')) && fs.existsSync(path.join(up, 'VIDEO'))) return up;
  return null;
}
// 카드 자체(CONTENTS)이거나 그 안인지 — 이 폴더의 MXF는 카드 클립으로만 읽는다
const inCard = (dir, contents) => !!contents && (path.resolve(dir) === contents || path.dirname(path.resolve(dir)) === contents);

// 카메라 폴더의 영상 파일을 미리 병렬로 검사해 둔다(6개씩, 비동기). 아래 동기 probe()는 여기서 꺼내 쓴다.
// 하나씩 동기로 검사하면 파일 수만큼 서버 전체가 멈췄다(파일당 약 0.1~0.2초).
const probeCache = new Map(); // 경로 → ffprobe JSON | null
export function prefetchProbes(dirs, { shallow = false } = {}) {
  return prefetchFiles(dirs.filter((d) => d && !inCard(d, findP2Contents(d))).flatMap((d) => (fs.existsSync(d) ? (shallow ? shallowFiles(path.resolve(d)) : walk(path.resolve(d))) : [])));
}
// 파일 목록을 직접(파일 선택창에서 고른 것)
export async function prefetchFiles(list) {
  const p2Dir = new Map(); // 카드 안 파일은 카드 XML로 읽으므로 ffprobe가 필요 없다
  const inP2 = (f) => { const d = path.dirname(path.resolve(f)); if (!p2Dir.has(d)) p2Dir.set(d, inCard(d, findP2Contents(d))); return p2Dir.get(d); };
  const files = [...new Set(list)].filter((f) => VIDEO_EXT.has(path.extname(f).toLowerCase()) && !probeCache.has(f) && !recallProbe(f) && !inP2(f));
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < files.length; i = next++) {
      const out = await new Promise((resolve) => execFile(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', files[i]], { maxBuffer: 1 << 24, windowsHide: true }, (e, so) => resolve(e ? null : so)));
      try { probeCache.set(files[i], out ? JSON.parse(out) : null); } catch { probeCache.set(files[i], null); }
      rememberProbe(files[i], probeCache.get(files[i])); // 표시 프록시가 첫 재생 때 다시 ffprobe를 돌리지 않게(D-129)
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, files.length) }, worker));
}

function probe(file) {
  if (probeCache.has(file)) {
    const v = probeCache.get(file);
    probeCache.delete(file); // 한 번 쓰면 버린다(같은 경로가 나중에 바뀌었을 수 있음)
    return v; // 비동기 검사 실패를 동기 검사로 반복해 화면을 멈추지 않는다.
  }
  const known = recallProbe(file);
  if (known) return known;
  try {
    const out = execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {
      maxBuffer: 1 << 24,
      windowsHide: true,
    });
    const json = JSON.parse(out.toString());
    rememberProbe(file, json); // D-129
    return json;
  } catch {
    return null;
  }
}
const ratio = (s) => {
  const [a, b] = String(s || '0/1').split('/').map(Number);
  return b ? a / b : 0;
};

function deviceName(file, info) {
  const tags = { ...(info?.format?.tags || {}) };
  for (const st of info?.streams || []) Object.assign(tags, st.tags || {});
  const t = (k) => Object.entries(tags).find(([key]) => key.toLowerCase() === k)?.[1];
  const base = path.basename(file).toUpperCase();
  const handler = String(t('handler_name') || '');
  const model = t('com.apple.quicktime.model') || t('model') || t('com.android.model');
  const make = t('com.apple.quicktime.make') || t('make') || t('com.android.manufacturer');
  if (/gopro/i.test(handler) || /^G[HXL]\d{6}\.MP4$|^GOPR\d{4}\.MP4$|^GP\d{6}\.MP4$/.test(base)) return 'GoPro';
  if (/^DJI_|dji/i.test(base) || /dji/i.test(handler) || /dji/i.test(String(t('encoder') || ''))) return 'DJI';
  if (/insta360/i.test(String(t('encoder') || '') + handler)) return 'Insta360';
  if (model || make) return [make, model].filter(Boolean).join(' ').trim();
  return '카메라';
}

// 고프로 분할 파일 묶기: GX01NNNN, GX02NNNN … (GH/GX/GL) 와 구형 GOPRNNNN + GPccNNNN
function chapterKey(file) {
  const b = path.basename(file).toUpperCase();
  let m = b.match(/^G([HX])(\d{2})(\d{4})\.MP4$/);
  if (m) return { key: `G${m[1]}${m[3]}`, order: Number(m[2]) };
  m = b.match(/^GOPR(\d{4})\.MP4$/);
  if (m) return { key: `GOPR${m[1]}`, order: 0 };
  m = b.match(/^GP(\d{2})(\d{4})\.MP4$/);
  if (m) return { key: `GOPR${m[2]}`, order: Number(m[1]) };
  return null;
}

// 저해상도 프록시: 고프로 GX01NNNN.MP4 ↔ GL01NNNN.LRV, DJI xxx.MP4 ↔ xxx.LRF
function findProxy(file) {
  const dir = path.dirname(file);
  const stem = path.basename(file, path.extname(file));
  const names = [`${stem}.LRV`, `${stem}.lrv`, `${stem}.LRF`, `${stem}.lrf`];
  const gp = stem.match(/^G([HX])(\d{6})$/i);
  if (gp) names.push(`GL${gp[2]}.LRV`, `GL${gp[2]}.lrv`);
  for (const n of names) if (fs.existsSync(path.join(dir, n))) return path.join(dir, n);
  return null;
}

// 폴더 바로 안의 파일만(소스 브라우저 미리보기)
function shallowFiles(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(dir, e.name)); } catch { return []; }
}

function walk(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (/^(\$RECYCLE\.BIN|System Volume Information|MISC)$/i.test(e.name)) continue;
      if (findP2Contents(p)) continue; // P2 구조는 별도로 처리
      walk(p, out, depth + 1);
    } else out.push(p);
  }
  return out;
}

// 샷이 들어 있는 폴더: P2 = CONTENTS, 일반 파일 = 그 파일의 폴더
export const shotHome = (shot) => { const d = path.dirname(shot.video[0]?.file || ''); return shot.source === 'p2' ? path.dirname(d) : d; };

// 일반 파일의 처음·중간·끝을 확인한다. 타임라인에서 반복 확인할 때는 파일 상태가 같은 동안만 재사용한다.
const identities = new Map();
export function mediaIdentity(files) {
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const s = fs.statSync(file, { bigint: true });
    const key = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
    let entry = identities.get(file);
    if (entry?.key !== key) {
      const size = Number(s.size), n = Math.min(size, 65536);
      const data = Buffer.alloc(n), part = crypto.createHash('sha256').update(String(size));
      const fd = fs.openSync(file, 'r');
      try {
        for (const pos of new Set([0, Math.floor((size - n) / 2), size - n])) {
          if (fs.readSync(fd, data, 0, n, pos) !== n) throw new Error('원본을 끝까지 읽지 못했습니다.');
          part.update(data);
        }
      } finally { fs.closeSync(fd); }
      entry = { key, digest: part.digest('hex') };
      identities.set(file, entry);
    }
    hash.update(entry.digest);
  }
  return hash.digest('hex');
}

// 그 자리에 지금 있는 것이 이 샷의 원본이 아닌가(다른 카드로 바뀜, 파일이 바뀜 — D-163). 아예 없는 것은 여기서 가리지 않는다.
// 카드 클립은 CLIP/<이름>.XML 내용, 일반 파일은 내용 지문(옛 자료는 크기)으로 본다
export function sourceReplaced(shot) {
  if (shot.source === 'p2') return !!shot.marks && shot.parts.some((p, i) => { const want = shot.marks[i], now = want && clipMark(shotHome(shot), p.name, want); return !!now && now.sha !== want.sha; });
  if (shot.identity) {
    try { return mediaIdentity(shot.video.map((v) => v.file)) !== shot.identity; }
    catch (e) { return e.code !== 'ENOENT'; }
  }
  return shot.video.some((v, i) => { const size = shot.sizes?.[i]; try { return size != null && fs.statSync(v.file).size !== size; } catch { return false; } });
}

// 일반 카메라 샷의 key: 파일 경로·크기(같은 파일이면 같은 key)
const fileKey = (files) => `file:${files.map((f) => `${path.resolve(f)}:${fs.statSync(f).size}`).join(',')}`;

export class Library {
  constructor() {
    this.sources = []; // { dir, type, label, count }
    this.shots = [];
    this.unsupported = []; // { file, reason }
    this.byId = new Map();
    this.p2 = new Map(); // shot id → { card, clipNames }
  }

  get id() {
    return sha(this.shots.map((s) => s.key).sort().join('|')).slice(0, 10);
  }
  get label() {
    return this.sources.map((s) => s.label).join(' + ');
  }

  shot(id) {
    return this.byId.get(id);
  }

  uniqueId(base) {
    let id = base.replace(/[^A-Za-z0-9]/g, '').slice(0, 24) || 'clip';
    let n = 2;
    const orig = id;
    while (this.byId.has(id)) id = `${orig}${n++}`;
    return id;
  }

  // 폴더를 추가한다. P2 카드면 P2로, 아니면 일반 카메라 파일로 읽는다.
  // opts.only: 이 key의 샷만 넣는다(소스 브라우저에서 고른 클립). 이미 있는 샷(같은 key)은 다시 넣지 않는다.
  // opts.shallow: 일반 파일은 폴더 바로 안만 찾는다(하위 폴더 제외). P2 카드는 카드 전체.
  add(dir, { only = null, shallow = false } = {}) {
    const resolved = path.resolve(dir);
    if (!only && !shallow && this.sources.some((s) => s.dir === resolved)) return;
    const keep = only && new Set(only);
    const contents = findP2Contents(resolved);
    const before = this.shots.length;
    if (contents) this.addP2(contents, keep);
    // P2가 아닌 파일(같은 메모리카드 안의 다른 폴더)도 함께 찾는다. CONTENTS 자체를 고른 경우는 제외(P2 내부 파일 중복 방지)
    // 소스 브라우저 미리보기(shallow)에서 P2 카드를 고르면 카드 클립만 보인다(EDIUS 소스 브라우저와 같게)
    if (!inCard(resolved, contents) && !(shallow && contents)) this.addFiles(resolved, !!contents, { keep, shallow });
    // 고른 클립이 모두 이미 빈에 있으면 오류가 아니다(아무것도 더하지 않음)
    if (this.shots.length === before && !this.unsupported.length && !(keep && [...keep].every((k) => this.hasKey(k))))
      throw new Error('영상 파일을 찾지 못했습니다. P2 카드의 CONTENTS 폴더나 카메라 폴더를 선택하세요.');
    this.shots.sort((a, b) => (a.shootStart || '').localeCompare(b.shootStart || '') || a.id.localeCompare(b.id));
  }

  hasKey(key) {
    return this.shots.some((s) => s.key === key);
  }

  // files: 이 영상 파일들이 든 클립만(연결 클립은 한 조각만 골라도 전체)
  addP2(contents, keep = null, files = null) {
    const card = new P2Card(contents).load();
    let added = 0;
    for (const s of card.shots) {
      const key = `p2:${card.id}:${s.name}`;
      if ((keep && !keep.has(key)) || this.hasKey(key)) continue;
      if (files && !s.parts.some((p) => files.some((f) => samePath(card.videoPath(p.name), f)))) continue;
      added++;
      const id = this.uniqueId(s.name);
      const shot = {
        id,
        key,
        label: s.label,
        source: 'p2',
        device: s.model || 'P2',
        codec: s.codec,
        width: 1920,
        height: 1080,
        fps: FPS,
        vfr: false,
        frames: s.frames,
        seconds: s.seconds,
        startTc: s.startTc,
        shootStart: s.shootStart,
        parts: s.parts,
        continuesOnOtherCard: s.continuesOnOtherCard,
        marks: s.parts.map((p) => clipMark(contents, p.name)),
        video: s.parts.map((p) => ({ file: card.videoPath(p.name), frames: p.frames, audioIndex: -1 })),
        channels: Array.from({ length: s.channels }, (_, ch) => ({
          // ch1·ch3 = 무선/외부 마이크(음성 후보), ch2·ch4 = 프런트 마이크(현장음)
          role: ch % 2 === 0 ? 'voice' : 'ambient',
          inputs: s.parts.map((p) => card.audioPath(p.name, ch)),
        })),
        proxy: card.proxyPath(s.name),
        partProxies: s.parts.map((p) => card.proxyPath(p.name)),
        icon: card.iconPath(s.name),
      };
      this.shots.push(shot);
      this.byId.set(id, shot);
    }
    if (added) this.addSource({ dir: contents, type: 'p2', label: `P2 ${card.shots[0]?.model || ''}`.trim(), count: added });
  }
  // 같은 폴더에서 클립을 여러 번 나눠 넣으면 소스 항목 하나로 합친다
  addSource(src) {
    const s = this.sources.find((x) => x.dir === src.dir && x.type === src.type);
    if (s) s.count += src.count;
    else this.sources.push({ ...src });
    for (const x of this.sources) x.label = `${x.label.replace(/ \(\d+샷\)$/, '')} (${x.count}샷)`;
  }

  // 파일 선택창에서 고른 파일들: 폴더별로 묶어 일반 카메라 파일로 넣는다(분할 파일은 고른 것끼리만 이어 붙임). 반환: 경로 순서대로 그 파일의 샷
  addPaths(paths) {
    const list = paths.map((p) => path.resolve(p));
    const byDir = new Map();
    for (const f of list) { const d = path.dirname(f); if (!byDir.has(d)) byDir.set(d, []); byDir.get(d).push(f); }
    for (const [d, files] of byDir) {
      // 카드 안의 영상 파일을 고르면 그 카드 클립(채널별 음성·카메라 프록시 포함)으로 넣는다(D-132)
      const contents = findP2Contents(d);
      if (inCard(d, contents)) this.addP2(contents, null, files); else this.addFiles(d, false, { list: files });
    }
    this.shots.sort((a, b) => (a.shootStart || '').localeCompare(b.shootStart || '') || a.id.localeCompare(b.id));
    return list.map((f) => this.shots.find((s) => (s.source === 'file' ? s.files : s.video.map((v) => v.file)).some((x) => samePath(x, f)))).filter((s, i, a) => s && a.indexOf(s) === i);
  }

  addFiles(dir, insideP2, { keep = null, shallow = false, list = null } = {}) {
    const files = list || (shallow ? shallowFiles(dir) : walk(dir));
    const groups = new Map();
    let count = 0;
    for (const f of files) {
      const ext = path.extname(f).toLowerCase();
      if (PROXY_EXT.has(ext)) continue;
      if (UNSUPPORTED_EXT[ext]) {
        this.unsupported.push({ file: f, reason: UNSUPPORTED_EXT[ext] });
        continue;
      }
      if (!VIDEO_EXT.has(ext)) continue;
      const ch = chapterKey(f);
      const key = ch ? path.join(path.dirname(f), ch.key) : f;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ file: f, order: ch ? ch.order : 0 });
    }
    for (const list of groups.values()) {
      list.sort((a, b) => a.order - b.order);
      const files = list.map((x) => x.file);
      const key = fileKey(files);
      if ((keep && !keep.has(key)) || this.hasKey(key)) continue;
      const shot = this.makeFileShot(files);
      if (shot) {
        this.shots.push(shot);
        this.byId.set(shot.id, shot);
        count++;
      }
    }
    if (count) this.addSource({ dir, type: 'file', label: `${insideP2 ? '기타 ' : ''}카메라 파일 ${path.basename(dir) || dir}`, count });
  }

  makeFileShot(files) {
    const infos = files.map((f) => ({ file: f, info: probe(f) }));
    const first = infos[0];
    const v = first.info?.streams?.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
    if (!v) {
      this.unsupported.push({ file: first.file, reason: '영상 스트림을 읽지 못했습니다.' });
      return null;
    }
    const audio = first.info.streams.filter((s) => s.codec_type === 'audio');
    const durOf = (x) => Number(x.info?.format?.duration) || 0;
    const video = infos.map((x) => ({ file: x.file, frames: Math.max(1, Math.round(durOf(x) * FPS)), audioIndex: -1 }));
    const frames = video.reduce((s, p) => s + p.frames, 0);
    const rFps = ratio(v.r_frame_rate);
    const aFps = ratio(v.avg_frame_rate);
    const rotation = Number(v.tags?.rotate || v.side_data_list?.find((d) => d.rotation != null)?.rotation || 0);
    const vertical = Math.abs(rotation) % 180 === 90 ? v.width > v.height : v.height > v.width;
    const tags = first.info.format.tags || {};
    // 촬영 시각: 파일 태그 → 안 되면 파일 수정 시각
    let created = new Date(tags.creation_time || tags['com.apple.quicktime.creationdate'] || NaN);
    if (isNaN(created) || created.getFullYear() < 2000) created = fs.statSync(first.file).mtime;
    const stem = path.basename(first.file, path.extname(first.file));
    const id = this.uniqueId(stem);
    return {
      id,
      key: fileKey(files),
      label: files.length > 1 ? `${path.basename(files[0])} 외 ${files.length - 1}` : path.basename(first.file),
      source: 'file',
      device: deviceName(first.file, first.info),
      codec: `${(v.codec_name || '').toUpperCase()} ${v.width}x${v.height} ${aFps ? aFps.toFixed(2) : '?'}fps`,
      width: v.width,
      height: v.height,
      fps: aFps || rFps,
      vfr: rFps > 0 && aFps > 0 && Math.abs(rFps - aFps) / rFps > 0.01,
      vertical,
      frames,
      seconds: frames / FPS,
      startTc: tags.timecode || v.tags?.timecode || [created.getHours(), created.getMinutes(), created.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':'),
      shootStart: created.toISOString(),
      parts: video.map((p) => ({ name: path.basename(p.file), frames: p.frames })),
      identity: mediaIdentity(files),
      sizes: video.map((p) => fs.statSync(p.file).size),
      video,
      hasAudio: audio.length > 0,
      audioDesc: audio.map((a) => `${a.codec_name} ${a.channels}ch`).join(', '),
      files,
      // 일반 파일(D-127): 파일에 있는 모든 음성 스트림의 모든 채널을 각각 한 채널로 다룬다(XDCAM MXF = 채널마다 스트림, MP4 = 스테레오 스트림 하나 등).
      // audioStreams = 음성 스트림마다 채널 수(파일 안 순서). 채널 번호는 스트림 순서대로 이어 붙인다.
      // 역할: 채널이 하나면 'mixed'(양쪽 현장음), 여럿이면 P2와 같이 홀수 채널(CH1·CH3) = voice, 짝수 채널(CH2·CH4) = ambient.
      // 실제 WAV(채널마다 하나)는 prepareFileAudio()가 만든다.
      audioStreams: audio.map((a) => Math.max(1, Number(a.channels) || 1)),
      channels: fileChannelRoles(audio.reduce((n, a) => n + Math.max(1, Number(a.channels) || 1), 0)).map((role) => ({ role, inputs: [] })),
      proxy: findProxy(first.file) || first.file,
      icon: null,
      // 편집 모니터: 프록시가 원본 그대로이고 채널이 스트림 여럿에 나뉘었거나 한 스트림에 3개 이상이면 CH1·CH2를 그대로 왼쪽·오른쪽으로(browser_proxy)
      ...(!findProxy(first.file) && files.length === 1 && (audio.length > 1 || (audio[0] && Number(audio[0].channels) > 2)) && { monitorStreams: audio.length }),
    };
  }

  summary(analysis = {}) {
    return {
      id: this.id,
      label: this.label,
      sources: this.sources,
      unsupported: this.unsupported,
      totalSeconds: this.shots.reduce((s, x) => s + x.seconds, 0),
      shots: this.shots.map((s) => ({
        id: s.id,
        name: s.id,
        key: s.key,
        identity: s.identity,
        dir: shotHome(s), // 타임라인 클립이 적어 두었다가, 다시 켜거나 다시 꽂았을 때 원본을 찾는 자리(D-163)
        label: s.label,
        source: s.source,
        device: s.device,
        codec: s.codec,
        vfr: s.vfr,
        vertical: !!s.vertical,
        frames: s.frames,
        seconds: s.seconds,
        startTc: s.startTc,
        shootStart: s.shootStart,
        parts: s.parts,
        channels: s.channels.map((c) => c.role),
        chPick: canPickMonitor(s),
        hasAudio: s.source === 'p2' ? true : s.hasAudio,
        audioDesc: s.audioDesc,
        analysis: analysis[s.id] || null,
      })),
    };
  }
}

// 편집 모니터가 CH3부터의 채널을 골라 들려줄 수 있는가(D-179): P2는 영상 파일이 하나인 클립(채널마다 음성 파일이 있다),
// 일반 파일은 원본을 그대로 재생하고 채널이 여럿인 것. 나뉜 클립·따로 있는 저해상도 파일로 재생하는 것은 CH1·CH2만
export const canPickMonitor = (s) => (s.source === 'p2' ? s.video.length === 1 : !!s.monitorStreams);

// 일반 파일 채널 역할(D-127): 하나면 'mixed', 여럿이면 홀수 = voice, 짝수 = ambient(P2 배치 규칙과 같음)
export function fileChannelRoles(n) {
  if (n <= 0) return [];
  if (n === 1) return ['mixed'];
  return Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 'voice' : 'ambient'));
}
// 파일 채널 c → [음성 스트림 순번(a:k), 그 스트림 안 채널]
export function fileChannelSource(shot, c) {
  const streams = shot.audioStreams?.length ? shot.audioStreams : [shot.channels.length || 1];
  let k = 0, base = 0;
  while (k < streams.length && c >= base + streams[k]) { base += streams[k]; k++; }
  return k < streams.length ? [k, c - base] : null;
}
// 일반 파일의 오디오를 채널마다 48kHz WAV 하나로 꺼낸다(분할 파일 이어 붙임, 표본 그대로·모노). 캐시. (비동기: 서버를 멈추지 않음)
// 채널이 하나뿐인 예전 방식(스트림 하나를 모노로 합침)은 그 파일의 첫 스트림만 읽어 다른 스트림 채널을 잃었다(D-127)
export function fileAudioPath(shot, dir, c = 0) {
  return path.join(dir, 'audio', `${shot.id}_ch${c + 1}.wav`);
}
export function attachCachedFileAudio(shot, dir) {
  if (shot.source !== 'file' || !shot.hasAudio) return;
  const outs = shot.channels.map((_, c) => fileAudioPath(shot, dir, c));
  if (outs.length && outs.every((f) => fs.existsSync(f))) outs.forEach((f, c) => (shot.channels[c].inputs = [f]));
}
const filePrep = new Map(); // 같은 샷을 동시에 두 번 꺼내지 않게
export function prepareFileAudio(shot, dir, ffmpeg) {
  if (shot.source !== 'file' || !shot.hasAudio || !shot.channels.length) return Promise.resolve(null);
  const outs = shot.channels.map((_, c) => fileAudioPath(shot, dir, c));
  if (outs.every((f) => fs.existsSync(f))) {
    outs.forEach((f, c) => (shot.channels[c].inputs = [f]));
    return Promise.resolve(outs);
  }
  const key = outs[0];
  if (filePrep.has(key)) return filePrep.get(key);
  fs.mkdirSync(path.dirname(outs[0]), { recursive: true });
  const inputs = shot.video.flatMap((p) => ['-i', p.file]);
  const n = shot.video.length;
  const streams = shot.audioStreams?.length ? shot.audioStreams : [1];
  // 음성 스트림마다: 분할 파일 이어 붙이고(concat) 채널로 나눈 뒤(channelsplit), 채널마다 길이를 영상에 맞춰 무음으로 채운다(apad). 한 필터그래프.
  const fc = [], maps = [];
  let c = 0;
  streams.forEach((nch, k) => {
    const joined = n > 1 ? `${shot.video.map((_, i) => `[${i}:a:${k}]`).join('')}concat=n=${n}:v=0:a=1` : `[0:a:${k}]anull`;
    const labels = Array.from({ length: nch }, (_, j) => `c${c + j}`);
    // 채널 고르기는 번호로(pan c0=cJ — 섞지 않음, 표본 그대로). 채널 배치 이름(stereo 등)에 기대지 않는다
    if (nch > 1) fc.push(`${joined},asplit=${nch}${labels.map((l) => `[${l}s]`).join('')}`);
    else fc.push(`${joined}[${labels[0]}s]`);
    labels.forEach((l, j) => { fc.push(`[${l}s]pan=mono|c0=c${j},apad[${l}]`); maps.push(l); });
    c += nch;
  });
  const sec = (shot.frames / FPS).toFixed(6);
  const tmps = outs.map((f) => f + '.part.wav');
  const args = ['-v', 'error', '-nostdin', '-y', ...inputs, '-filter_complex', fc.join(';')];
  maps.forEach((l, i) => args.push('-map', `[${l}]`, '-ar', '48000', '-c:a', 'pcm_s24le', '-t', sec, tmps[i]));
  const pr = new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      filePrep.delete(key);
      if (code !== 0) { tmps.forEach((t) => fs.rmSync(t, { force: true })); return reject(new Error('오디오 추출 실패: ' + err.slice(-500))); }
      tmps.forEach((t, i) => fs.renameSync(t, outs[i]));
      outs.forEach((f, i) => (shot.channels[i].inputs = [f]));
      resolve(outs);
    });
  });
  filePrep.set(key, pr);
  return pr;
}
