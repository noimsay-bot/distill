// 2026-11-07 실제 P2 카드(E:, AVC-Intra 1440×1080i 10bit, 음성 모노 PCM 채널 파일) 재시험 — D-106~D-112를 실제 카드로.
// 앱과 같은 API를 시험 서버(--port, 따로 LOCALAPPDATA)에 보낸다. 원본 카드는 읽기만. 결과물은 p2-test/20261107/(git 제외).
// 사용: node research/p2-card-2026-11-07/run.mjs --port 4340 --shot 01047D [--at 400] [--only seg,fx,frame,pv,render]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from '../../engine/media_io.mjs';
import { sha256File } from '../../engine/hash.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../../p2-test/20261107');
fs.mkdirSync(OUT, { recursive: true });
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('port', 4340)), SHOT = arg('shot', '01047D'), AT = Number(arg('at', 400));
const ONLY = (arg('only', '') || '').split(',').filter(Boolean);
const BASE = `http://127.0.0.1:${PORT}`;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const resFile = path.join(HERE, `result-${SHOT}.json`);
const results = fs.existsSync(resFile) ? JSON.parse(fs.readFileSync(resFile, 'utf8')) : {};
const keep = (k, v) => { results[k] = v; fs.writeFileSync(resFile, JSON.stringify(results, null, 2)); };
async function api(p, body) {
  const r = await fetch(BASE + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (r.status !== 200) throw new Error(`${p}: ${j.error} [${j.code}]`);
  return j;
}
const state = () => api('/api/restore/state?light=1');
async function until(fn, what, limit = 3600000) {
  const t = Date.now();
  for (;;) { const s = await state(); const v = fn(s); if (v) return v; if (Date.now() - t > limit) throw new Error(`기다림 초과: ${what}`); await new Promise((r) => setTimeout(r, 300)); }
}
const ms = (t) => Math.round(performance.now() - t);
async function getBytes(url) {
  const r = await fetch(BASE + url);
  const b = await r.arrayBuffer();
  if (r.status !== 200 && r.status !== 206) throw new Error(`${url}: ${r.status} ${Buffer.from(b).toString().slice(0, 200)}`);
  return b.byteLength;
}
const on = (k) => !ONLY.length || ONLY.includes(k);
const SRC = `E:/CONTENTS/VIDEO/${SHOT}.MXF`;
const sleep = (n) => new Promise((x) => setTimeout(x, n));

// 0. 카드 읽기 + 원본 해시(전)
let t = performance.now();
const card = await api('/api/card', { dir: 'E:\\' });
keep('card', { load_ms: ms(t), shots: card.shots?.length ?? card.lib?.shots?.length ?? null });
log('카드', results.card);
const shaBefore = await sha256File(SRC);
keep('sha_before', shaBefore);

// 1. 복구 화면으로 열기
t = performance.now();
const v = await api('/api/restore/new-shot', { name: SHOT });
const openMs = ms(t);
await until((s) => !s.hashing || s.hashing.done, '원본 확인');
const info = v.info, vi = info.video[0];
const frames = v.project.clips[0].out_frame_exclusive;
const fps = vi.fps_num / vi.fps_den;
const atF = Math.min(frames - 160, Math.round(AT * fps));
keep('open', { open_ms: openMs, hashed_ms: ms(t), frames, audio: info.audio.map((a) => ({ ch: a.channels, sr: a.sample_rate, fmt: a.sample_fmt })), working_copy: v.working_copy, display_proxy: !!v.project.sources[0].display_proxy });
log('열기', JSON.stringify(results.open));

// 2. 표시 프록시 구간(D-106·D-108) — 복구 원본 화면과 편집 소스. 처음, 가운데, 뒤쪽(AT초)
if (on('seg')) {
  const out = {};
  for (const [kind, url] of [['restore', '/api/restore/video?sha=p2'], ['edit', `/api/proxy/${SHOT}`]]) {
    const sep = url.includes('?') ? '&' : '?';
    const inf = await (await fetch(`${BASE}${url}${sep}seg=info`)).json();
    const segSec = (inf.seg_frames * inf.fps_den) / inf.fps_num;
    const r = { mode: inf.mode, segs: inf.segs, seg_sec: segSec, audio: !!inf.audio };
    if (inf.mode === 'seg') {
      for (const [nm, sec] of [['first', 0], ['mid', AT / 2], ['back', AT]]) {
        const i = Math.floor(sec / segSec);
        const tt = performance.now();
        const sz = await Promise.all(['v', ...(inf.audio ? ['a'] : [])].map((k) => getBytes(`${url}${sep}seg=${k}&i=${i}`)));
        r[nm] = { i, ms: ms(tt), bytes: sz };
        await sleep(4000);
      }
    }
    out[kind] = r;
    log('구간', kind, JSON.stringify(r));
  }
  keep('seg', out);
}

// 3. 효과 켜기(자동 제안): 노이즈·WB·음성 — 화면에서 하는 것과 같이 제안값 적용
if (on('fx')) {
  const fx = {};
  for (const tool of ['dn', 'wb']) {
    try {
      const tt = performance.now();
      const s = (await api('/api/restore/auto', { tool, frame: atF })).suggestion;
      const id = tool === 'dn' ? 'video_denoise' : 'white_balance';
      if (s.params) await api('/api/restore/filter', { id, enabled: true, params: s.params });
      fx[tool] = { ms: ms(tt), params: s.params, measured: s.measured, warnings: s.warnings?.map((w) => w.code) };
    } catch (e) { fx[tool] = { error: e.message }; }
    log('자동', tool, JSON.stringify(fx[tool]).slice(0, 400));
  }
  try {
    const chans = info.audio[0]?.channels || 0, cp = [], onCh = [], meas = {};
    for (let c = 0; c < chans; c++) {
      try {
        const s = (await api('/api/restore/auto', { tool: 'audio', channels: [c] })).suggestion;
        const { channels, algorithm, ...p } = s.params;
        cp.push(p); onCh.push(c); meas[`CH${c + 1}`] = { strength: p.strength, ...s.measured };
      } catch (e) { cp.push({}); meas[`CH${c + 1}`] = { skipped: e.message }; }
    }
    if (onCh.length) await api('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { channel_params: cp, channels: onCh } });
    fx.audio = { channels: onCh, measured: meas };
  } catch (e) { fx.audio = { error: e.message }; }
  log('자동 음성', JSON.stringify(fx.audio).slice(0, 400));
  keep('fx', fx);
}

// 4. 새 프레임 첫 미리보기(노이즈 켬, D-111 남은 8초) — 처음 보는 프레임 3개, 같은 프레임 다시
if (on('frame')) {
  const r = [];
  for (const f of [atF, atF + 37, Math.round(frames / 3)]) {
    const tt = performance.now();
    const j = await api('/api/restore/frame', { frame: f });
    r.push({ frame: f, ms: ms(tt), timings: j.frame?.timings_ms, cache: j.frame?.cache });
  }
  const tt = performance.now();
  await api('/api/restore/frame', { frame: atF });
  r.push({ frame: atF, again: true, ms: ms(tt) });
  keep('frame', r);
  log('프레임', JSON.stringify(r.map((x) => [x.frame, x.ms])));
}

// 5. 재생 중 보정 영상 조각(D-112): AT 위치 앞뒤 30초 작업 구간, 조각별 시간·크기, 먼 조각 찾기
if (on('pv')) {
  const a = Math.max(0, atF - 300), b = Math.min(frames, atF + 600);
  const tt = performance.now();
  const j = await api('/api/restore/pv-build', { start_frame: a, end_frame: b, max_width: 960, at_frame: atF });
  const pv = j.pv, segs = [];
  const iAt = Math.floor((atF - a) / pv.seg_frames);
  for (const i of [iAt, iAt + 1, 0]) {
    const t1 = performance.now();
    // 조각 하나가 HTTP 기다림 한도(5분)보다 오래 걸릴 수 있어 상태로 기다린 뒤 받는다(0번은 받기 요청이 그 조각부터 만들게 함)
    if (i === 0) fetch(`${BASE}/api/restore/pv-video?k=${pv.key}&seg=v&i=0`).then((r) => r.arrayBuffer()).catch(() => {});
    await until((s) => s.pv?.built?.includes(i) || s.pv?.status === 'failed', `보정 조각 ${i}`, 4 * 3600000);
    const n = await getBytes(`/api/restore/pv-video?k=${pv.key}&seg=v&i=${i}`);
    segs.push({ i, ms: ms(t1), bytes: n });
    log('보정 조각', i, JSON.stringify(segs.at(-1)));
  }
  const s = await state();
  keep('pv', { range: [a, b], segs_total: pv.segs, seg_frames: pv.seg_frames, first_ms: segs[0].ms, total_ms: ms(tt), segs, built: s.pv?.built, bytes_per_sec: Math.round(segs.reduce((x, y) => x + y.bytes, 0) / (segs.length * 5)) });
}

// 6. 부분 구간 렌더(D-107): AT 위치 5초. 프레임 수·필드 순서·음성 길이·원본 SHA-256
if (on('render')) {
  const a = atF, b = atF + 150;
  const out = path.join(OUT, `${SHOT}_range_${a}_${b}.mkv`);
  const tt = performance.now();
  const r0 = await api('/api/restore/render', { output: out, overwrite: true, range: { in: a, out: b } });
  const job = await until((s) => s.job?.output === r0.job.output && s.job.finished && s.job, '렌더');
  if (!job.ok) { keep('render', { error: job.error }); log('렌더 실패', JSON.stringify(job.error)); }
  else {
    const o = await inspect(out);
    const ov = o.video[0];
    keep('render', { ms: ms(tt), range: [a, b], out: path.basename(out), frames_expected: b - a, nb_frames: ov?.nb_frames, duration: o.duration, field_order: ov?.field_order, codec: ov?.codec, pix_fmt: ov?.pix_fmt, audio: o.audio.map((x) => ({ codec: x.codec, ch: x.channels, sr: x.sample_rate, dur: x.duration })), report_range: job.report?.range_frames, frame_check: job.report?.frame_check, warnings: job.report?.warnings?.map((w) => w.code), timings_ms: job.report?.timings_ms });
    log('렌더', JSON.stringify(results.render));
  }
}

// 7. 원본 해시(후)
const shaAfter = await sha256File(SRC);
keep('sha_after', shaAfter);
keep('sha_same', shaAfter === shaBefore);
log('원본 SHA-256 같음:', shaAfter === shaBefore);
