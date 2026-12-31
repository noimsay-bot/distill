// 복구 결과를 편집 타임라인 클립에 다시 넣는다(원본 대신 복구 렌더 파일을 쓰는 연결).
// - 복구 렌더는 샷 전체(작업용 묶음 파일 또는 원본 파일)를 프레임 그대로 처리한다 → 클립의 in/out(샷 기준 프레임)을 그대로 쓴다.
// - 연결할 때: 렌더 보고서(같은 이름 .restoration_report.json)의 출력 SHA-256 = 파일, 원본 불변, 보고서 원본 = 이 샷,
//   영상 패킷 수·음성 길이 = 복구한 원본, 음성 채널 수 = 샷인지 확인한다. 하나라도 다르면 연결하지 않는다.
// - 구간 렌더(D-107, 보고서 range_frames.full = false) 연결(D-109): 영상 패킷 수 = 구간 프레임 수, 음성 길이 = 구간 길이(원본 음성 끝에서는 거기까지).
//   복구 원본이 타임라인과 같은 29.97 고정 간격일 때만(원본 프레임 = 샷 프레임). 연결 정보 range = 샷 프레임 [in, out) — 그 안에 다 들어가는 클립만 쓰고,
//   출력·재생 때 클립 in/out에서 shift(= range.in)를 뺀다.
//   음성만 구간 렌더한 결과(.wav, D-119): 영상은 샷 그대로라 위치를 옮기지 않는다(shift 0) — 대신 음성을 구간 첫 표본 자리까지 표본 단위로 늦춰
//   샷 전체 길이의 채널로 만든다(앞뒤는 무음, 클립은 구간 안만 쓸 수 있어 들리지 않음). 늦출 표본 수 = 보고서 audio_time(처리 음성 첫 표본의 미디어 시각) × 표본율.
// - 출력할 때: 연결 당시 크기·수정 시각이 다르면 SHA-256을 다시 계산해 바뀐 파일은 거부한다.
// - 타임라인용 샷 사본: 영상 = 복구 파일(음성만 복구한 .wav면 원본 영상), 채널 = 복구 파일 음성을 채널별 WAV로(32비트 부동소수점, 샘플 그대로).
//   원본 샷과 같은 배치 규칙(shotxml.mjs)을 그대로 쓴다. 원본 파일은 읽지도 바꾸지도 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from '../../engine/hash.mjs';
import { inspect } from '../../engine/media_io.mjs';
import { EngineError, run } from '../../engine/tools.mjs';
import { FPS } from './p2.mjs';
import { cutFile } from './restore_source.mjs';

const sameFile = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
export const reportPathFor = (file) => file.slice(0, file.length - path.extname(file).length) + '.restoration_report.json';
// 복구 파일 음성 채널 k → 샷 채널 번호. P2 묶음은 입력이 있는 채널만 순서대로 합쳤다(restore_source.mjs)
const usedChannels = (shot) => shot.channels.map((c, i) => (c.inputs.length || shot.source === 'file' ? i : -1)).filter((i) => i >= 0);

async function countVideoPackets(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]);
  return parseInt(String(r.stdout), 10) || 0; // mov는 "299," 처럼 끝에 쉼표가 붙는다
}
// 음성 길이(초) = 패킷 시각으로 잰다. 컨테이너마다 스트림 길이 표기가 달라서(mkv는 스트림 길이가 없고 전체 길이만 있음) 표기값끼리 비교하지 않는다
async function audioSeconds(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', file]);
  // 빈 줄은 버린다: Number('') = 0이라 음성이 없는 파일(P2 영상 MXF 등)이 '0초 음성'으로 읽혀 연결이 RESTORED_DURATION으로 실패했다(D-148)
  const rows = String(r.stdout).split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(',').map((v) => (v.trim() === '' ? NaN : Number(v)))).filter((x) => Number.isFinite(x[0]));
  if (!rows.length) return null;
  const last = rows.reduce((m, x) => (x[0] > m[0] ? x : m), rows[0]);
  return last[0] + (Number.isFinite(last[1]) ? last[1] : 0) - Math.min(...rows.map((x) => x[0]));
}

// '파일 불러오기'로 연 복구 작업(샷 id가 없음)의 원본 파일 → 그 파일 하나로 된 빈 샷들.
// 복구 렌더는 그 파일 전체를 처리하므로, 샷 영상이 그 파일 한 조각일 때만 샷 전체 = 복구 원본이다(연결 클립·분할 파일은 아님).
// 연결 자체의 검사는 linkRestored가 그대로 한다(보고서 원본 = shot.video[0].file 규칙).
export function shotsForSource(shots, file) {
  if (typeof file !== 'string' || !file) return [];
  return shots.filter((s) => s.video?.length === 1 && sameFile(s.video[0].file, file));
}

// 자른 구간만 연 작업(D-178, restore_source.mjs cutSource)의 작업 파일이면 { in, out }(샷 프레임), 아니면 null
function cutOf(shot, restoreSrcDir, file) {
  try {
    const c = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8'));
    return c.kind === 'cut' && sameFile(cutFile(restoreSrcDir, shot.id, c.cut), file) && shot.video.length === 1 && sameFile(c.origin, shot.video[0].file) && c.cut.out <= shot.frames ? c.cut : null;
  } catch { return null; }
}

// 반환: 클립에 붙일 연결 정보 { file, sha256, size, mtime_ms, report, has_video, frames, effects, linked_at }
export async function linkRestored(shot, file, { ffprobe, restoreSrcDir }) {
  const fail = (code, msg) => { throw new EngineError(code, msg, 4); };
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('BAD_PARAM', '복구 결과 파일 경로가 올바르지 않습니다.');
  file = path.resolve(file);
  if (!fs.existsSync(file)) fail('RESTORED_MISSING', `복구 결과 파일이 없습니다: ${file}`);
  const origin = [...shot.video.map((v) => v.file), ...shot.channels.flatMap((c) => c.inputs)];
  if (origin.some((f) => sameFile(f, file))) fail('RESTORED_IS_SOURCE', '원본 파일은 복구 결과로 연결할 수 없습니다.');
  const reportPath = reportPathFor(file);
  let report;
  try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch { fail('RESTORED_NO_REPORT', '복구 렌더 보고서(.restoration_report.json)가 없어 연결하지 않습니다. 복구 화면에서 렌더한 파일만 넣을 수 있습니다.'); }
  if (report.no_generation !== true) fail('RESTORED_BAD_REPORT', '보고서에 비생성형 처리 표시가 없습니다.');
  if (!report.sources?.length || !report.sources.every((s) => s.unchanged)) fail('RESTORED_BAD_REPORT', '보고서에 원본이 바뀌었다고 기록되어 있습니다.');
  // 보고서의 원본이 이 샷이어야 한다: 작업용 묶음 파일(restore-src/<샷>.mov) 또는 한 조각 원본 파일 그대로
  const expected = [path.join(restoreSrcDir, `${shot.id}.mov`), ...(shot.video.length === 1 ? [shot.video[0].file] : [])];
  const cut = cutOf(shot, restoreSrcDir, report.sources[0].path);
  if (!cut && !expected.some((f) => sameFile(f, report.sources[0].path))) fail('RESTORED_OTHER_SHOT', '이 복구 결과는 이 샷에서 만든 것이 아닙니다.');
  const sha256 = await sha256File(file);
  if (report.output?.sha256 !== sha256) fail('RESTORED_CHANGED', '복구 결과 파일이 보고서와 다릅니다(렌더 뒤에 바뀜).');

  // 기준 = 복구한 원본(작업용 묶음 파일 또는 원본 파일). 샷 프레임 수는 타임라인(29.97) 시간 기준이라 30fps 등 원본의 실제 프레임 수와 다를 수 있다
  const srcPath = report.sources[0].path;
  if (!fs.existsSync(srcPath)) fail('RESTORED_SOURCE_MISSING', `복구한 원본(작업용 파일)이 없어 대조할 수 없습니다: ${srcPath}`);
  const info = await inspect(file);
  const hasVideo = info.video.length > 0;
  // 구간 작업의 프레임 0 = 샷 프레임 cut.in — 전체를 렌더했어도 샷에서는 구간 결과다. 아래 rf·range는 작업 파일 기준, 연결 정보에서 cut.in을 더한다
  const base = cut?.in ?? 0, length = cut ? cut.out - cut.in : shot.frames;
  const rf = cut && report.range_frames?.full !== false ? { in: 0, out_exclusive: length, full: false } : report.range_frames;
  let range = null;
  if (rf && rf.full === false) {
    const sv = (await inspect(srcPath)).video[0];
    if (!sv || Math.abs(sv.fps_num / sv.fps_den - FPS) > 1e-6) fail('RESTORED_RANGE_FPS', `복구 원본이 29.97 고정 간격이 아니라(${sv ? `${sv.fps_num}/${sv.fps_den}` : '영상 없음'}) 구간 결과를 샷 프레임에 맞출 수 없습니다. 샷 전체를 렌더하세요.`);
    if (!(Number.isInteger(rf.in) && Number.isInteger(rf.out_exclusive) && rf.in >= 0 && rf.out_exclusive > rf.in && rf.out_exclusive <= length)) fail('RESTORED_BAD_REPORT', `보고서의 구간(${rf.in}~${rf.out_exclusive})이 샷(${length}프레임)과 맞지 않습니다.`);
    range = { in: rf.in, out: rf.out_exclusive };
    if (hasVideo) {
      const n = await countVideoPackets(ffprobe, file);
      if (n !== range.out - range.in) fail('RESTORED_FRAMES', `구간 복구 결과 영상 프레임 수(${n})가 구간(${range.out - range.in})과 다릅니다.`);
    } else {
      // 음성만: 처리 음성 첫 표본의 미디어 시각이 구간 시작 근처여야 한다(음성이 구간보다 늦게 시작하면 그 자리) — 그 자리까지 늦춘다
      const at = Number(report.audio_time?.media_start_seconds), sr = info.audio[0]?.sample_rate;
      if (!(Number.isFinite(at) && sr > 0 && at >= range.in / FPS - 1 / sr && at < range.out / FPS)) fail('RESTORED_BAD_REPORT', '보고서에 음성 구간 시작 시각이 없거나 구간과 맞지 않습니다.');
      range.audio_delay_samples = Math.max(0, Math.round((base / FPS + at) * sr));
    }
  } else if (hasVideo) {
    const [n, m] = [await countVideoPackets(ffprobe, file), await countVideoPackets(ffprobe, srcPath)];
    if (n !== m) fail('RESTORED_FRAMES', `복구 결과 영상 프레임 수(${n})가 복구한 원본(${m})과 다릅니다. 샷 전체를 렌더한 결과만 넣을 수 있습니다.`);
  }
  const want = usedChannels(shot).length;
  if (want) {
    const a = info.audio[0];
    if (!a) fail('RESTORED_NO_AUDIO', '복구 결과에 음성이 없습니다.');
    if ((shot.source !== 'file' || shot.channels.length > 1) && a.channels !== want) fail('RESTORED_CHANNELS', `복구 결과 음성 채널 수(${a.channels})가 샷(${want})과 다릅니다.`);
    // 원본 음성이 영상보다 짧을 수 있다(타임라인에서는 모자란 부분을 무음으로 채움)
    const full = (await audioSeconds(ffprobe, srcPath)) ?? length / FPS;
    // 구간이면 구간 길이(원본 음성이 구간 끝 전에 끝나면 거기까지)
    const ref = range ? Math.max(0, Math.min((range.out - range.in) / FPS, full - range.in / FPS)) : full;
    const dur = (await audioSeconds(ffprobe, file)) ?? 0;
    if (Math.abs(dur - ref) > 1 / FPS + 1e-3) fail('RESTORED_DURATION', `복구 결과 음성 길이(${dur.toFixed(3)}초)가 복구한 원본(${ref.toFixed(3)}초)과 1프레임 넘게 다릅니다.`);
  } else if (!hasVideo) fail('RESTORED_NO_VIDEO', '복구 결과에 영상도 음성도 없습니다.');
  if (range) { range.in += base; range.out += base; }
  const st = fs.statSync(file);
  return {
    file, sha256, size: st.size, mtime_ms: Math.round(st.mtimeMs), report: reportPath, has_video: hasVideo, frames: shot.frames, ...(range && { range: { in: range.in, out: range.out }, shift: hasVideo ? range.in : 0 }), ...(range?.audio_delay_samples != null && { audio_delay_samples: range.audio_delay_samples }),
    effects: (report.filters || []).filter((f) => f.enabled).map((f) => f.id), linked_at: new Date().toISOString(),
  };
}

// 출력 직전 확인: 크기·수정 시각이 같으면 그대로, 다르면 SHA-256을 다시 계산한다
export async function verifyLink(link) {
  if (!link?.file || !fs.existsSync(link.file)) throw new EngineError('RESTORED_MISSING', `복구 결과 파일이 없습니다: ${link?.file}`, 4);
  const st = fs.statSync(link.file);
  if (st.size === link.size && Math.round(st.mtimeMs) === link.mtime_ms) return;
  if ((await sha256File(link.file)) !== link.sha256) throw new EngineError('RESTORED_CHANGED', `복구 결과 파일이 연결한 뒤 바뀌었습니다: ${link.file}`, 4);
}

// 편집 모드 재생(표시 전용, browser_proxy.mjs serveProxy에 넘기는 모양). 원본 프록시와 같은 2채널 배치로 듣게 한다:
// 미리보기 채널 c = 샷 채널 c(P2 카드 프록시는 CH1·CH2). 영상이 있는 결과는 그 파일 그대로, 음성만(.wav)이면 영상 = 샷 프록시, 음성 = 복구 파일
// delay = 음성만 구간 결과의 늦출 표본 수(D-119) — 샷 프록시 영상과 같은 자리에서 들리게
// pair(D-179) = 옮긴 채널을 들려줄 샷 채널 [왼쪽, 오른쪽]. 결과 파일에는 usedChannels 순서로 들어 있다
export function restoredPreview(shot, file, hasVideo, key, delay = 0, pair = null) {
  if (hasVideo && pair) {
    const at = pair.map((c) => usedChannels(shot).indexOf(c));
    return at.includes(-1) ? null : { id: `restored_${key}`, proxy: file, monitorStreams: 1, monitorPick: at };
  }
  if (hasVideo) return { id: `restored_${key}`, proxy: file };
  if (!shot.proxy) return null;
  let audioFilter;
  if (shot.source !== 'file' || shot.channels.length > 1) {
    const used = usedChannels(shot);
    audioFilter = 'pan=stereo|' + (pair || [0, 1]).map((c, side) => (used.includes(c) ? `c${side}=c${used.indexOf(c)}` : `c${side}=0*c0`)).join('|');
  }
  if (delay > 0) audioFilter = [audioFilter, `adelay=delays=${delay}S:all=1`].filter(Boolean).join(',');
  return { id: `restored_${key}`, proxy: shot.proxy, audio: file, audioFilter };
}

// 타임라인용 샷 사본(shotxml.mjs가 그대로 쓰는 모양). dir = 이 샷의 작업 폴더
export async function restoredShot(shot, link, dir, { ffmpeg }) {
  await verifyLink(link);
  const tag = link.sha256.slice(0, 16);
  const out = path.join(dir, 'restored', tag);
  fs.mkdirSync(out, { recursive: true });
  const used = usedChannels(shot);
  // 구간 결과(D-109): 사본은 구간 길이의 샷 — 출력은 클립 in/out에서 range.in을 뺀 위치를 쓴다(buildSequence)
  // 음성만 구간 결과(D-119)는 샷 전체 길이 — 음성을 audio_delay_samples만큼 늦춰 채운다
  const frames = link.range && link.has_video ? link.range.out - link.range.in : shot.frames;
  const delay = !link.has_video && link.audio_delay_samples > 0 ? `adelay=delays=${link.audio_delay_samples}S:all=1,` : '';
  const sec = (frames / FPS).toFixed(6);
  const inputs = [];
  for (const [k, ch] of used.entries()) {
    const wav = path.join(out, `ch${ch + 1}.wav`);
    if (!fs.existsSync(wav)) {
      const tmp = `${wav}.part.wav`;
      // P2·채널이 여럿인 일반 파일(D-127): 복구 파일 채널 k만(샘플 그대로). 채널이 하나뿐인 일반 파일: 모노로 합침
      const af = shot.source === 'file' && shot.channels.length === 1 ? ['-af', `${delay}apad`, '-ac', '1'] : ['-af', `pan=mono|c0=c${k},${delay}apad`];
      const r = await run(ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', link.file, '-map', '0:a:0', ...af, '-t', sec, '-ar', '48000', '-c:a', 'pcm_f32le', tmp]);
      if (r.code !== 0) { fs.rmSync(tmp, { force: true }); throw new EngineError('RESTORED_AUDIO_FAILED', `복구 결과 음성을 채널로 나누지 못했습니다: ${r.stderr.slice(-300)}`, 5); }
      fs.renameSync(tmp, wav);
    }
    inputs[ch] = wav;
  }
  return {
    ...shot,
    restored: { sha256: link.sha256, file: link.file },
    frames,
    video: link.has_video ? [{ file: link.file, frames }] : shot.video,
    channels: shot.channels.map((c, i) => ({ ...c, inputs: inputs[i] ? [inputs[i]] : [] })),
    mltDir: out,
  };
}
