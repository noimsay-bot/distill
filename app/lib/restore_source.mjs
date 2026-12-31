// 빈(P2 카드·카메라 폴더)의 샷을 복구 엔진이 다룰 수 있는 파일 하나로 묶는다.
// - 영상: 스트림 복사(재인코딩 없음). 연결 클립·분할 파일은 concat 디먹서로 이어 붙인다.
// - P2 음성: 채널별 모노 MXF를 한 스트림의 다채널 PCM으로 합친다(amerge). 원본과 같은 비트 깊이 PCM이라 샘플 값은 그대로다.
// - 원본 파일 목록과 SHA-256은 프로젝트 원본 항목의 origin에 기록한다(묶음 파일은 작업용 사본 — 원본이 아님).
// 일반 카메라 파일이 한 조각이면 묶지 않고 원본 파일을 그대로 쓴다.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from '../../engine/hash.mjs';
import { inspect } from '../../engine/media_io.mjs';

function run(bin, args, onOut) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; try { onOut?.(String(d)); } catch {} }); // 진행 알림의 오류로 서버가 꺼지지 않게
    p.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const concatList = (dir, name, files) => {
  const f = path.join(dir, `${name}.txt`);
  // concat 디먹서 목록: 작은따옴표 이스케이프
  fs.writeFileSync(f, files.map((x) => `file '${x.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  return f;
};
async function countVideoPackets(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]);
  return parseInt(r.out, 10) || 0; // mov는 "4938," 처럼 끝에 쉼표가 붙는다(Number면 0이 되어 실제 P2 묶음이 늘 실패했다)
}
// 원본 확인(SHA-256)은 파일 전체를 읽는다(카메라 파일 14GB면 몇 분). 그동안 사용자가 옮기거나 재생하면 같은 디스크를 두고 다퉈 화면이 늦어지므로,
// 사용자 요청(미리듣기·프레임·재생 구간)을 만드는 동안과 그 직후 잠깐은 읽기를 멈춘다(D-131). 읽는 내용·결과는 같다.
// 렌더·저장처럼 확인을 기다리는 일이 있으면(urgent) 멈추지 않는다
const USER_HOLD_MAX_MS = 8000, USER_QUIET_MS = 1000;
const gate = { holds: 0, until: 0, urgent: 0 };
export const hashGate = {
  // 사용자 요청 시작. 돌려준 함수를 부르면 끝(오래 열린 연결이 확인을 끝없이 막지 않게 상한을 둔다)
  hold() {
    gate.holds++;
    let off = false;
    const release = () => { if (off) return; off = true; clearTimeout(timer); gate.holds--; gate.until = Date.now() + USER_QUIET_MS; };
    const timer = setTimeout(release, USER_HOLD_MAX_MS);
    timer.unref();
    return release;
  },
  async urgent(promise) { gate.urgent++; try { return await promise; } finally { gate.urgent--; } },
  blocked: () => !gate.urgent && (gate.holds > 0 || Date.now() < gate.until),
  // 사용자 조작이 잠잠해질 때까지 기다린다(늦어도 maxMs 뒤에는 나아간다 — 쉬지 않고 조작해도 뒤의 일이 끝나게)
  async turn(maxMs = 15000) { const t = Date.now(); while (hashGate.blocked() && Date.now() - t < maxMs) await new Promise((r) => setTimeout(r, 100)); },
};
// 진행률을 알리며 SHA-256(큰 작업 파일 확인 — 화면에 "확인 중 n%")
export function sha256WithProgress(file, onFraction = () => {}) {
  const size = fs.statSync(file).size || 1;
  let done = 0;
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file, { highWaterMark: 1 << 22 });
    let free = 0; // 오래 기다린 뒤에는 이만큼(바이트)은 쉬지 않고 읽는다
    s.on('data', (d) => { h.update(d); done += d.length; onFraction(done / size); if (free > 0) free -= d.length; else if (hashGate.blocked()) { s.pause(); hashGate.turn().then(() => { if (hashGate.blocked()) free = 1 << 28; s.resume(); }); } })
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

// MOV 헤더에 적힌 영상 프레임 수(파일 전체를 읽지 않음 — 묶음 파일은 우리가 방금 만든 MOV)
async function headerFrames(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames', '-of', 'csv=p=0', file]);
  return parseInt(r.out, 10) || 0;
}
async function audioCodec(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_fmt,bits_per_raw_sample,bits_per_sample', '-of', 'json', file]);
  const s = JSON.parse(r.out || '{}').streams?.[0] || {};
  const bits = Number(s.bits_per_raw_sample || s.bits_per_sample) || 0;
  if (String(s.sample_fmt).startsWith('s32') || bits > 16) return 'pcm_s24le';
  return 'pcm_s16le';
}

// 음성 헤더: 채널 수·샘플레이트·길이(샘플). 파일 전체를 읽지 않는다(스트림 길이, 없으면 컨테이너 길이)
async function audioHeader(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels,sample_rate,duration:format=duration', '-of', 'json', file]);
  const j = JSON.parse(r.out || '{}'), s = j.streams?.[0];
  if (!s) return null;
  const sr = Number(s.sample_rate), sec = Number(s.duration) || Number(j.format?.duration);
  return { channels: Number(s.channels), sampleRate: sr, samples: Number.isFinite(sec) && sec > 0 ? Math.round(sec * sr) : null };
}
// 합친 음성 검증: amerge는 가장 짧은 입력에서 끝나므로, 채널 하나가 짧으면 다른 채널 소리가 잘려도 영상 패킷 수로는 모른다.
// 채널 수 = 합친 채널 수, 샘플레이트 같음, 길이 = 채널마다 조각 길이 합(1프레임 이내). 헤더에 길이가 없으면 확인하지 못했다고 적는다(거부하지 않음)
async function checkMergedAudio(ffprobe, file, chans) {
  const fail = (msg) => { throw Object.assign(new Error(msg), { code: 'WRAP_MISMATCH' }); };
  const out = await audioHeader(ffprobe, file);
  if (!out) fail('묶음 파일에 음성이 없습니다.');
  if (out.channels !== chans.length) fail(`묶음 파일 음성 채널 수(${out.channels})가 원본 채널 수(${chans.length})와 다릅니다.`);
  const totals = [];
  // 채널·조각 헤더는 한꺼번에 읽는다(D-086 — 4채널 P2는 ffprobe 5번을 차례로 기다렸다). 판정은 예전 순서 그대로
  const heads = await Promise.all(chans.map((c) => Promise.all(c.inputs.map((f) => audioHeader(ffprobe, f)))));
  for (const [ci, c] of chans.entries()) {
    let n = 0;
    for (const [fi, f] of c.inputs.entries()) {
      const h = heads[ci][fi];
      if (!h) fail(`원본 음성 파일에 음성이 없습니다: ${f}`);
      if (h.sampleRate !== out.sampleRate) fail(`원본 음성 샘플레이트(${h.sampleRate})가 묶음 파일(${out.sampleRate})과 다릅니다: ${f}`);
      n = h.samples == null || n == null ? null : n + h.samples;
    }
    totals.push(n);
  }
  if (out.samples == null || totals.includes(null)) return `음성 ${out.channels}채널 · 길이는 헤더에 없어 확인 못 함`;
  const tol = Math.ceil(out.sampleRate * 1001 / 30000); // 1프레임
  if (totals.some((n) => Math.abs(out.samples - n) > tol)) {
    const sec = (n) => `${(n / out.sampleRate).toFixed(3)}초`;
    const shortest = totals.indexOf(Math.min(...totals));
    const uneven = Math.max(...totals) - totals[shortest] > tol;
    fail(`묶음 파일 음성 길이(${sec(out.samples)})가 원본 채널 길이(${chans.map((c, i) => `${c.role} ${sec(totals[i])}`).join(' · ')})와 1프레임 넘게 다릅니다.${uneven ? ` 채널 길이가 서로 달라 가장 짧은 ${chans[shortest].role} 채널에 맞춰 잘렸습니다.` : ''}`);
  }
  return `음성 ${out.channels}채널 ${out.samples}샘플 = 원본 채널 길이(1프레임 이내)`;
}

// 원본 SHA-256: 같은 경로·크기·수정 시각이면 이 실행 동안 다시 읽지 않는다(카드에서 큰 파일을 여러 번 읽지 않게)
const shaCache = new Map();
const statKey = (f) => { const st = fs.statSync(f); return `${path.resolve(f)}|${st.size}|${Math.round(st.mtimeMs)}`; };
export async function originSha(f, onFraction = () => {}) {
  const k = statKey(f);
  if (!shaCache.has(k)) shaCache.set(k, sha256WithProgress(f, onFraction).catch((e) => { shaCache.delete(k); throw e; }));
  else onFraction(1);
  return shaCache.get(k);
}

// 카드의 작은 파일 여럿을 하나씩 이어 읽어 운영체제 캐시에 올린다. ffmpeg가 채널별 음성 4개를 번갈아 조금씩 읽으면
// P2 리더기(USB)가 초당 17MB까지 떨어졌다(이어 읽기 약 53MB, 2026-12-04 실측). 너무 크면(캐시에 남지 않음) 하지 않는다. 실패해도 ffmpeg가 직접 읽는다
async function readAhead(files, pace, max = 2 * 1024 ** 3) {
  try {
    if (files.reduce((n, f) => n + fs.statSync(f).size, 0) > max) return;
    for (const f of files) for await (const _ of fs.createReadStream(f, { highWaterMark: 1 << 22 })) await pace?.();
  } catch {}
}

// P2 한 조각 클립: 영상은 카드의 원본 MXF를 그대로 쓰고(복사 없음), 음성 채널만 작업용 WAV 하나로 합친다(엔진 src.audio).
// 예전에는 영상까지 MOV로 복사해(2분45초 = 1.2GB) 카드 읽기·쓰기·해시에 큰 시간이 들었다. 음성은 4채널 24bit 48kHz면 1분에 약 35MB.
// 같은 원본(경로·크기·수정 시각)으로 이미 만든 WAV가 있으면 다시 쓴다(옆 .json 기록).
// 같은 WAV를 만드는 일은 하나만 — 미리 준비하던 중에 열면 그 일을 이어받는다(join이 pace를 풀어 쉬지 않고 끝낸다)
const p2Jobs = new Map(); // WAV 경로 → { promise, rush, listeners }
async function p2Direct(shot, workDir, tools, finish, originFiles, onProgress) {
  const video = shot.video[0].file;
  const done = (audio, note) => finish({ file: video, audio, wrapped: false, note }, (origin) => origin[0].sha256);
  if (!shot.channels.some((c) => c.inputs.length)) return done(null, 'P2: 영상 원본 그대로(음성 채널 없음)');
  const r = await p2Audio(shot, workDir, tools, originFiles, onProgress, true);
  return done(r.audio, r.note);
}
function p2Audio(shot, workDir, tools, originFiles, onProgress, rush) {
  const key = path.join(workDir, `${shot.id}.audio.wav`) + '|' + originFiles.map(statKey).join('|');
  let j = p2Jobs.get(key);
  if (!j) {
    j = { rush, listeners: new Set() };
    p2Jobs.set(key, j);
    j.promise = makeP2Audio(shot, workDir, tools, originFiles, (...a) => { for (const f of j.listeners) f(...a); }, async () => { if (!j.rush) await hashGate.turn(2000); }).finally(() => p2Jobs.delete(key));
  }
  if (rush) j.rush = true;
  if (onProgress) j.listeners.add(onProgress);
  return j.promise;
}
// 편집 화면에서 고른 P2 클립의 복구용 음성을 한가할 때 미리 만든다(D-132). 재생·미리보기 요청이 있으면 쉰다
export async function warmP2Audio(shot, workDir, tools) {
  if (shot?.source !== 'p2' || shot.video.length !== 1 || !shot.channels.some((c) => c.inputs.length)) return false;
  const files = [...shot.video.map((v) => v.file), ...shot.channels.flatMap((c) => c.inputs)];
  if (files.some((f) => !fs.existsSync(f))) return false;
  await p2Audio(shot, workDir, tools, files, null, false);
  return true;
}
async function makeP2Audio(shot, workDir, { ffmpeg, ffprobe }, originFiles, onProgress, pace) {
  const chans = shot.channels.filter((c) => c.inputs.length);
  const done = (audio, note) => ({ audio, note });
  fs.mkdirSync(workDir, { recursive: true });
  const out = path.join(workDir, `${shot.id}.audio.wav`);
  const side = `${out}.json`;
  const stamp = originFiles.map(statKey);
  try {
    const prev = JSON.parse(fs.readFileSync(side, 'utf8'));
    const st = fs.statSync(out);
    if (prev.sha256 && JSON.stringify(prev.stamp) === JSON.stringify(stamp) && prev.out_size === st.size && Math.round(st.mtimeMs) === prev.out_mtime) {
      return done({ path: out, sha256: prev.sha256 }, `${prev.note} (이전에 만든 음성 파일 다시 씀)`);
    }
  } catch {}
  fs.rmSync(side, { force: true });
  fs.rmSync(out, { force: true });
  const tmp = path.join(workDir, `.${shot.id}.part${process.pid}.wav`);
  onProgress('음성 채널 읽는 중', 0);
  const [codec] = await Promise.all([audioCodec(ffprobe, chans[0].inputs[0]), readAhead(chans.map((c) => c.inputs[0]), pace)]);
  const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', ...chans.flatMap((c) => ['-i', c.inputs[0]])];
  if (chans.length > 1) args.push('-filter_complex', `${chans.map((_, i) => `[${i}:a]`).join('')}amerge=inputs=${chans.length}[a]`, '-map', '[a]');
  else args.push('-map', '0:a');
  args.push('-c:a', codec, '-rf64', 'auto', tmp);
  onProgress('음성 채널 합치는 중', 0);
  const total = shot.frames / (30000 / 1001);
  const r = await run(ffmpeg, args, (s) => { const m = [...s.matchAll(/out_time_us=(\d+)/g)].at(-1); if (m && total > 0) onProgress('음성 채널 합치는 중', Math.min(1, Number(m[1]) / 1e6 / total)); });
  if (r.code !== 0) { fs.rmSync(tmp, { force: true }); throw Object.assign(new Error(`음성 채널을 합치지 못했습니다: ${r.err.trim().slice(-400)}`), { code: 'WRAP_FAILED' }); }
  const [checked, hashed] = await Promise.allSettled([checkMergedAudio(ffprobe, tmp, chans), sha256File(tmp)]); // 함께(둘 다 끝난 뒤에야 지우거나 이름을 바꾼다)
  for (const x of [checked, hashed]) if (x.status === 'rejected') { fs.rmSync(tmp, { force: true }); throw x.reason; }
  const audioNote = checked.value, sha256 = hashed.value;
  fs.renameSync(tmp, out);
  const st = fs.statSync(out);
  const note = `P2: 영상 원본 그대로(복사 없음) + 음성 ${chans.length}채널(${chans.map((c) => c.role).join('/')})을 작업용 WAV ${codec}로 · ${audioNote}`;
  fs.writeFileSync(side, JSON.stringify({ stamp, out_size: st.size, out_mtime: Math.round(st.mtimeMs), sha256, note }));
  return done({ path: out, sha256 }, note);
}

// 일반 파일 한 개인데 음성이 스트림 여럿(XDCAM MXF 등 — 채널마다 스트림, D-127): 영상은 원본 그대로, 음성 스트림을 채널 순서대로
// 작업용 WAV 하나로 합친다(엔진 src.audio — 엔진은 첫 음성 스트림만 처리하므로). 표본 그대로(같은 PCM 깊이), 섞지 않음.
// 같은 원본(경로·크기·수정 시각)으로 이미 만든 WAV가 있으면 다시 쓴다(옆 .json 기록)
async function fileStreamsDirect(shot, workDir, { ffmpeg, ffprobe }, finish, originFiles, onProgress) {
  const video = shot.video[0].file;
  const streams = shot.audioStreams;
  const total = streams.reduce((a, b) => a + b, 0);
  const done = (audio, note) => finish({ file: video, audio, wrapped: false, note }, (origin) => origin[0].sha256);
  fs.mkdirSync(workDir, { recursive: true });
  const out = path.join(workDir, `${shot.id}.audio.wav`);
  const side = `${out}.json`;
  const stamp = originFiles.map(statKey);
  try {
    const prev = JSON.parse(fs.readFileSync(side, 'utf8'));
    const st = fs.statSync(out);
    if (prev.sha256 && prev.kind === 'file-streams' && JSON.stringify(prev.stamp) === JSON.stringify(stamp) && prev.out_size === st.size && Math.round(st.mtimeMs) === prev.out_mtime) {
      return done({ path: out, sha256: prev.sha256 }, `${prev.note} (이전에 만든 음성 파일 다시 씀)`);
    }
  } catch {}
  fs.rmSync(side, { force: true });
  fs.rmSync(out, { force: true });
  const tmp = path.join(workDir, `.${shot.id}.part${process.pid}.wav`);
  const codec = await audioCodec(ffprobe, video);
  const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-i', video,
    '-filter_complex', `${streams.map((_, k) => `[0:a:${k}]`).join('')}amerge=inputs=${streams.length}[a]`, '-map', '[a]', '-c:a', codec, '-rf64', 'auto', tmp];
  onProgress('음성 채널 합치는 중', 0);
  const sec = shot.frames / (30000 / 1001);
  const r = await run(ffmpeg, args, (s) => { const m = [...s.matchAll(/out_time_us=(\d+)/g)].at(-1); if (m && sec > 0) onProgress('음성 채널 합치는 중', Math.min(1, Number(m[1]) / 1e6 / sec)); });
  if (r.code !== 0) { fs.rmSync(tmp, { force: true }); throw Object.assign(new Error(`음성 채널을 합치지 못했습니다: ${r.err.trim().slice(-400)}`), { code: 'WRAP_FAILED' }); }
  // 검증: 채널 수 = 스트림 채널 합, 길이 = 첫 음성 스트림 길이(1프레임 이내 — amerge는 가장 짧은 스트림에서 끝난다)
  const head = await audioHeader(ffprobe, tmp);
  const src = await audioHeader(ffprobe, video);
  const fail = (msg) => { fs.rmSync(tmp, { force: true }); throw Object.assign(new Error(msg), { code: 'WRAP_MISMATCH' }); };
  if (!head || head.channels !== total) fail(`합친 음성 채널 수(${head?.channels})가 원본 채널 수(${total})와 다릅니다.`);
  let lenNote = '길이는 헤더에 없어 확인 못 함';
  if (head.samples != null && src?.samples != null) {
    const tol = Math.ceil(head.sampleRate * 1001 / 30000);
    if (Math.abs(head.samples - src.samples) > tol) fail(`합친 음성 길이(${(head.samples / head.sampleRate).toFixed(3)}초)가 원본 음성(${(src.samples / src.sampleRate).toFixed(3)}초)과 1프레임 넘게 다릅니다(스트림 길이가 서로 다름).`);
    lenNote = `${head.samples}샘플 = 원본(1프레임 이내)`;
  }
  fs.renameSync(tmp, out);
  const sha256 = await sha256File(out);
  const st = fs.statSync(out);
  const note = `영상 원본 그대로(복사 없음) + 음성 스트림 ${streams.length}개(${streams.map((n) => `${n}ch`).join('+')})를 작업용 WAV ${total}채널 ${codec}로 · ${lenNote}`;
  fs.writeFileSync(side, JSON.stringify({ kind: 'file-streams', stamp, out_size: st.size, out_mtime: Math.round(st.mtimeMs), sha256, note }));
  return done({ path: out, sha256 }, note);
}

// ---- 자른 구간만 열기(D-178) ----
// 긴 파일(76분, 37GB)에서 일부만 잘라 복구로 열어도 파일 전체의 음성을 뽑고 전체 SHA-256을 읽어 수십 분을 기다렸다.
// 모든 프레임이 키프레임인 원본(AVC-Intra·ProRes·DNxHD…)은 어느 프레임에서 잘라도 정확하므로, 그 구간의 영상 패킷을 그대로 옮기고(재인코딩 없음)
// 음성 스트림을 채널 순서대로 합친(PCM 표본 그대로, 섞지 않음) 작업용 MOV를 만든다. 원본은 그 구간만 읽는다.
// 원본 확인: 복구가 읽는 것은 이 작업 파일이고 그 SHA-256을 확인한다. 원본 파일은 크기·수정 시각을 만들기 전후로 대조해 기록하며,
// 전체 SHA-256은 전체를 읽어야 하므로 계산하지 않는다(null과 까닭을 기록 — 확인한 것처럼 적지 않는다).
const INTRA = ['prores', 'dnxhd', 'mjpeg', 'dvvideo'];
export const cutFile = (dir, id, r) => path.join(dir, `${id}.cut_${r.in}_${r.out}.mov`);
// range = 샷 프레임 [in, out). 구간으로 열 수 있으면 { in, out }, 아니면 null(전체를 여는 예전 길)
export async function cutRange(shot, range) {
  if (!range || !Number.isInteger(range.in) || !Number.isInteger(range.out) || range.in < 0 || range.out <= range.in || range.out > shot.frames || range.out - range.in >= shot.frames) return null;
  if (shot.source !== 'file' || shot.video.length !== 1 || !(shot.audioStreams?.length > 1)) return null; // 그 밖은 여는 데 전체를 읽지 않는다
  if (!fs.existsSync(shot.video[0].file)) return null; // 원본이 없다는 알림은 여는 쪽에서
  const v = (await inspect(shot.video[0].file)).video[0];
  if (!v || v.vfr || v.fps_num * 1001 !== v.fps_den * 30000 || !(/intra/i.test(v.profile || '') || INTRA.includes(v.codec))) return null;
  return { in: range.in, out: range.out };
}
// 시작 타임코드를 n프레임 뒤로(29.97, ';' = 드롭 프레임). 읽을 수 없으면 null
export function shiftTimecode(tc, n) {
  const m = /^(\d\d):(\d\d):(\d\d)([:;.])(\d\d)$/.exec(tc || '');
  if (!m) return null;
  const [h, mi, s, f] = [m[1], m[2], m[3], m[5]].map(Number), df = m[4] !== ':', min = h * 60 + mi;
  let k = (min * 60 + s) * 30 + f - (df ? 2 * (min - Math.floor(min / 10)) : 0) + n;
  k %= df ? 2589408 : 2592000;
  if (df) { const d = Math.floor(k / 17982), r = k % 17982; k += 18 * d + (r >= 2 ? 2 * Math.floor((r - 2) / 1798) : 0); }
  const p = (x) => String(x).padStart(2, '0');
  return `${p(Math.floor(k / 108000))}:${p(Math.floor(k / 1800) % 60)}:${p(Math.floor(k / 30) % 60)}${m[4]}${p(k % 30)}`;
}
// 구간 파일의 SHA-256도 원본처럼 뒤에서 읽는다(D-054 — deferHash면 기다리지 않고 sha256 = null, hashing이 끝나면 값). 옆 기록의 sha256도 끝난 뒤에 적는다
async function cutSource(shot, cut, workDir, { ffmpeg, ffprobe }, onProgress, { deferHash, onHash }) {
  const src = shot.video[0].file, stamp = statKey(src), st0 = fs.statSync(src);
  const origin = [{ path: src, sha256: null, size: st0.size, mtime_ms: Math.round(st0.mtimeMs), range_frames: { in: cut.in, out_exclusive: cut.out }, note: '자른 구간만 읽음 — 전체 SHA-256은 계산하지 않고 크기·수정 시각을 대조' }];
  const done = async (rec, note) => {
    const hashing = (async () => {
      if (!rec.sha256) {
        const sha256 = await sha256WithProgress(out, (x) => { onHash(x); if (!deferHash) onProgress('구간 파일 확인 중', x); });
        fs.writeFileSync(side, JSON.stringify({ ...rec, sha256 }));
        rec = { ...rec, sha256 };
      }
      if (statKey(src) !== stamp) throw Object.assign(new Error(`구간을 옮긴 뒤 원본이 바뀌었습니다: ${src}`), { code: 'SOURCE_CHANGED' });
      return { origin, sha256: rec.sha256 };
    })();
    hashing.catch(() => {});
    if (!deferHash) await hashing;
    return { file: out, sha256: rec.sha256, wrapped: true, cut, origin, note, hashing };
  };
  fs.mkdirSync(workDir, { recursive: true });
  const out = cutFile(workDir, shot.id, cut), side = `${out}.json`;
  try {
    const prev = JSON.parse(fs.readFileSync(side, 'utf8')), st = fs.statSync(out);
    if (prev.kind === 'cut' && prev.stamp === stamp && prev.out_size === st.size && Math.round(st.mtimeMs) === prev.out_mtime) return await done(prev, `${prev.note} (이전에 만든 구간 파일 다시 씀)`);
  } catch {}
  fs.rmSync(side, { force: true });
  fs.rmSync(out, { force: true });
  const info = await inspect(src), codec = await audioCodec(ffprobe, src), sr = info.audio[0].sample_rate, n = cut.out - cut.in;
  const total = shot.audioStreams.reduce((a, b) => a + b, 0), fd = 1001 / 30000, s0 = info.video[0].start_time || 0;
  const a0 = Math.round((s0 + cut.in * fd) * sr), a1 = Math.round((s0 + cut.out * fd) * sr);
  const tmp = path.join(workDir, `.${shot.id}.cut_${cut.in}_${cut.out}.part${process.pid}.${Date.now()}.mov`);
  const fail = (code, msg) => { fs.rmSync(tmp, { force: true }); throw Object.assign(new Error(msg), { code }); };
  // 영상: 그 프레임에서 바로(모두 키프레임 — 1/4프레임 뒤를 찾으면 시각 반올림에도 그 프레임, D-137) 프레임 수만큼 복사.
  // 음성: 같은 자리에서 읽고 표본 번호로 자른다. 스트림마다 자른 뒤 합쳐 채널끼리 어긋나지 않게
  const k = shot.audioStreams.length;
  const fc = shot.audioStreams.map((_, i) => `[0:a:${i}]atrim=start_pts=${a0}:end_pts=${a1},asetpts=PTS-STARTPTS[s${i}]`);
  fc.push(`${shot.audioStreams.map((_, i) => `[s${i}]`).join('')}amerge=inputs=${k}[a]`);
  const tc = shiftTimecode(info.timecode, cut.in);
  const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-copyts', '-noaccurate_seek', '-ss', (s0 + (cut.in + 0.25) * fd).toFixed(6), '-i', src,
    '-filter_complex', fc.join(';'), '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-frames:v', String(n), '-bsf:v', 'setts=pts=PTS-STARTPTS:dts=DTS-STARTDTS', '-c:a', codec, '-map_metadata', '0', ...(tc ? ['-timecode', tc] : []), tmp];
  onProgress('자른 구간 읽는 중', 0);
  const r = await run(ffmpeg, args, (s) => { const m = [...s.matchAll(/frame=\s*(\d+)/g)].at(-1); if (m) onProgress('자른 구간 읽는 중', Math.min(1, Number(m[1]) / n)); });
  if (r.code !== 0) fail('WRAP_FAILED', `자른 구간을 읽지 못했습니다: ${r.err.trim().slice(-400)}`);
  const got = await headerFrames(ffprobe, tmp), a = await audioHeader(ffprobe, tmp), want = a1 - a0;
  if (got !== n) fail('WRAP_MISMATCH', `구간 파일 영상 프레임 수(${got})가 자른 구간(${n})과 다릅니다.`);
  if (a?.channels !== total) fail('WRAP_MISMATCH', `구간 파일 음성 채널 수(${a?.channels})가 원본 채널 수(${total})와 다릅니다.`);
  // 원본 음성이 영상보다 1프레임 안에서 짧게 끝날 수 있다. 그보다 모자라면 쓰지 않는다
  if (a.samples == null || Math.abs(a.samples - want) > Math.ceil(sr * fd)) fail('WRAP_MISMATCH', `구간 파일 음성 길이(${a.samples}표본)가 자른 구간(${want}표본)과 1프레임 넘게 다릅니다.`);
  if (statKey(src) !== stamp) fail('SOURCE_CHANGED', `구간을 읽는 동안 원본이 바뀌었습니다: ${src}`);
  fs.renameSync(tmp, out);
  const st = fs.statSync(out);
  const note = `자른 구간 ${n}프레임만 원본에서 그대로 복사(재인코딩 없음) + 음성 ${total}채널 ${codec}`;
  const rec = { kind: 'cut', stamp, origin: src, cut, out_size: st.size, out_mtime: Math.round(st.mtimeMs), sha256: null, note };
  fs.writeFileSync(side, JSON.stringify(rec));
  return done(rec, note);
}

// 반환: { file, sha256(file의), audio?: { path, sha256 }(음성이 다른 파일일 때), origin: [{ path, sha256 }], wrapped, note }
// onProgress(단계, 0~1): 화면에 "묶는 중 43%" 등을 보이게(큰 클립은 수십 초 걸린다)
// opts.deferHash(D-054): 원본 SHA-256을 기다리지 않고 돌려준다 — origin[].sha256과 (작업 파일이 원본 그대로일 때) sha256이 null이고,
//   hashing(Promise<{ origin, sha256 }>)이 끝나면 그 값을 쓴다. 진행률은 opts.onHash(0~1). 열기·첫 화면이 카드 전체 읽기를 기다리지 않게
export async function shotWorkingSource(shot, workDir, { ffmpeg, ffprobe }, onProgress = () => {}, { deferHash = false, onHash = () => {}, cut = null } = {}) {
  // cut(D-178) = cutRange가 확인한 구간 — 전체 해시를 시작하기 전에 갈라진다
  if (cut) {
    if (!fs.existsSync(shot.video[0].file)) throw Object.assign(new Error(`원본 파일이 없습니다: ${shot.video[0].file}`), { code: 'SOURCE_MISSING' });
    return cutSource(shot, cut, workDir, { ffmpeg, ffprobe }, onProgress, { deferHash, onHash });
  }
  const originFiles = [...shot.video.map((v) => v.file), ...(shot.source === 'p2' ? shot.channels.flatMap((c) => c.inputs) : [])];
  for (const f of originFiles) if (!fs.existsSync(f)) throw Object.assign(new Error(`원본 파일이 없습니다: ${f}`), { code: 'SOURCE_MISSING' });
  // 원본 해시는 묶음 파일 만들기와 동시에 읽는다(같은 파일을 두 번 따로 읽지 않게 — 운영체제 캐시를 같이 씀)
  // 원본 확인 진행률(읽은 바이트 비율) — 묶기·음성 합치기가 끝난 뒤 화면에 보인다
  const sizes = originFiles.map((f) => fs.statSync(f).size), totalBytes = sizes.reduce((a, b) => a + b, 0) || 1, fracs = sizes.map(() => 0);
  let showHash = false;
  const hashFrac = () => fracs.reduce((a, x, i) => a + x * sizes[i], 0) / totalBytes;
  // 파일은 하나씩 읽는다: P2 리더기(USB, 초당 약 90MB)에서 영상·음성 5개를 한꺼번에 읽으면 서로 느려지고 재생까지 밀렸다(D-132)
  const hashing = (async () => {
    const out = [];
    for (const [i, f] of originFiles.entries()) out.push({ path: f, sha256: await originSha(f, (x) => { fracs[i] = x; try { onHash(hashFrac()); } catch {} if (showHash) onProgress('원본 확인 중', hashFrac()); }) });
    return out;
  })();
  const reportHash = () => { showHash = true; onProgress('원본 확인 중', hashFrac()); };
  hashing.catch(() => {}); // 아래에서 기다린다 — 그 전에 다른 단계가 실패해도 처리되지 않은 거부로 서버가 꺼지지 않게
  // 결과: sha256Of(origin) = 작업 파일의 SHA-256(원본 그대로 쓰면 원본 해시). 미루면 원본 해시 자리는 null, hashing이 끝나면 채운다
  const finish = async (r, sha256Of) => {
    if (deferHash) {
      const later = hashing.then((origin) => ({ origin, sha256: sha256Of(origin) }));
      later.catch(() => {}); // 부른 쪽이 다른 단계에서 실패해 기다리지 않아도 처리되지 않은 거부로 서버가 꺼지지 않게
      return { ...r, sha256: r.wrapped ? sha256Of() : null, origin: originFiles.map((f) => ({ path: f, sha256: null })), hashing: later };
    }
    reportHash();
    const origin = await hashing;
    return { ...r, sha256: sha256Of(origin), origin };
  };

  if (shot.source !== 'p2' && shot.video.length === 1 && shot.audioStreams?.length > 1) return fileStreamsDirect(shot, workDir, { ffmpeg, ffprobe }, finish, originFiles, onProgress);
  if (shot.source !== 'p2' && shot.video.length === 1) return finish({ file: shot.video[0].file, wrapped: false, note: '원본 파일 그대로' }, (origin) => origin[0].sha256);
  if (shot.source === 'p2' && shot.video.length === 1) return p2Direct(shot, workDir, { ffmpeg, ffprobe }, finish, originFiles, onProgress);

  fs.mkdirSync(workDir, { recursive: true });
  const out = path.join(workDir, `${shot.id}.mov`);
  // 같은 원본(경로·크기·수정 시각)으로 이미 만든 묶음 파일이 있으면 다시 만들지 않는다(기록: 묶음 파일 옆 .json)
  const side = `${out}.json`;
  const stamp = originFiles.map(statKey);
  try {
    const prev = JSON.parse(fs.readFileSync(side, 'utf8'));
    const st = fs.statSync(out);
    if (prev.sha256 && JSON.stringify(prev.stamp) === JSON.stringify(stamp) && prev.out_size === st.size && Math.round(st.mtimeMs) === prev.out_mtime) {
      return finish({ file: out, wrapped: true, note: `${prev.note} (이전에 만든 묶음 파일 다시 씀)` }, () => prev.sha256);
    }
  } catch {}
  fs.rmSync(side, { force: true });
  if (fs.existsSync(out)) fs.rmSync(out);
  const tmp = path.join(workDir, `.${shot.id}.part${process.pid}.mov`);
  const args = ['-v', 'error', '-nostdin', '-y'];
  const multi = shot.video.length > 1;
  if (multi) args.push('-f', 'concat', '-safe', '0', '-i', concatList(workDir, `${shot.id}_v`, shot.video.map((v) => v.file)));
  else args.push('-i', shot.video[0].file);
  let note;
  if (shot.source === 'p2') {
    const chans = shot.channels.filter((c) => c.inputs.length);
    chans.forEach((c, i) => {
      if (multi) args.push('-f', 'concat', '-safe', '0', '-i', concatList(workDir, `${shot.id}_a${i}`, c.inputs));
      else args.push('-i', c.inputs[0]);
    });
    const codec = chans.length ? await audioCodec(ffprobe, chans[0].inputs[0]) : null;
    if (chans.length > 1) args.push('-filter_complex', `${chans.map((_, i) => `[${i + 1}:a]`).join('')}amerge=inputs=${chans.length}[a]`, '-map', '0:v', '-map', '[a]', '-c:a', codec);
    else if (chans.length === 1) args.push('-map', '0:v', '-map', '1:a', '-c:a', codec);
    else args.push('-map', '0:v');
    note = `P2 묶음: 영상 ${shot.video.length}조각 스트림 복사 + 음성 ${chans.length}채널(${chans.map((c) => c.role).join('/')})을 한 스트림 ${codec}로`;
  } else if (shot.audioStreams?.length > 1) {
    const n = shot.audioStreams.length;
    args.push('-filter_complex', `${shot.audioStreams.map((_, k) => `[0:a:${k}]`).join('')}amerge=inputs=${n}[a]`, '-map', '0:v', '-map', '[a]', '-c:a', await audioCodec(ffprobe, shot.video[0].file));
    note = `분할 파일 ${shot.video.length}개 영상 스트림 복사로 이어 붙임 + 음성 스트림 ${n}개를 한 스트림 ${shot.audioStreams.reduce((a, b) => a + b, 0)}채널로(D-127)`;
  } else {
    args.push('-map', '0');
    note = `분할 파일 ${shot.video.length}개 스트림 복사로 이어 붙임`;
  }
  args.push('-c:v', 'copy', '-map_metadata', '0', tmp);
  if (shot.source !== 'p2' && !(shot.audioStreams?.length > 1)) args.splice(args.indexOf('-c:v'), 2, '-c', 'copy');
  // 묶는 진행률: ffmpeg -progress의 out_time(초) / 샷 길이
  args.splice(args.indexOf('-nostdin') + 1, 0, '-progress', 'pipe:1');
  onProgress('묶는 중', 0);
  const total = shot.frames / (30000 / 1001);
  const r = await run(ffmpeg, args, (s) => { const m = [...s.matchAll(/out_time_us=(\d+)/g)].at(-1); if (m && total > 0) onProgress('묶는 중', Math.min(1, Number(m[1]) / 1e6 / total)); });
  if (!deferHash) { reportHash(); await hashing.catch((e) => { fs.rmSync(tmp, { force: true }); throw e; }); }
  if (r.code !== 0) {
    fs.rmSync(tmp, { force: true });
    throw Object.assign(new Error(`작업용 묶음 파일을 만들지 못했습니다: ${r.err.trim().slice(-400)}`), { code: 'WRAP_FAILED' });
  }
  // 스트림 복사 검증: 영상 패킷 수 = 원본 프레임 수 합. P2는 클립 XML의 Duration(= 영상 패킷 수, 실제 카드로 확인)으로 대조해
  // 카드의 큰 원본을 한 번 더 읽지 않는다. 일반 분할 파일은 원본 패킷을 센다
  let want = 0;
  if (shot.source === 'p2') want = shot.video.reduce((n, v) => n + v.frames, 0);
  else for (const v of shot.video) want += await countVideoPackets(ffprobe, v.file);
  const got = await headerFrames(ffprobe, tmp);
  if (got !== want) {
    fs.rmSync(tmp, { force: true });
    throw Object.assign(new Error(`묶음 파일 영상 패킷 수(${got})가 원본(${want})과 다릅니다.`), { code: 'WRAP_MISMATCH' });
  }
  const chans = shot.source === 'p2' ? shot.channels.filter((c) => c.inputs.length) : [];
  const audioNote = chans.length ? await checkMergedAudio(ffprobe, tmp, chans).catch((e) => { fs.rmSync(tmp, { force: true }); throw e; }) : null;
  fs.renameSync(tmp, out);
  const sha256 = await sha256WithProgress(out, (x) => onProgress('작업 파일 확인 중', x)); // 작업용 파일 해시는 만들 때 한 번만(다시 열 때는 기록을 쓴다)
  const st = fs.statSync(out);
  const done = `${note} · 영상 패킷 ${got} = ${want}${audioNote ? ` · ${audioNote}` : ''}`;
  fs.writeFileSync(side, JSON.stringify({ stamp, out_size: st.size, out_mtime: Math.round(st.mtimeMs), sha256, note: done }));
  return finish({ file: out, wrapped: true, note: done }, () => sha256);
}
