// DISTILL — 로컬 서버.
// 화면(public/index.html)은 브라우저로 열고, 편집 엔진은 설치된 Shotcut/melt/ffmpeg를 그대로 쓴다.
// 소스: P2 카드 + 일반 카메라 파일(스마트폰·고프로·오스모·드론 등)을 함께 불러올 수 있다.
// 사용: node server.mjs [--port 4310] [--no-open] [--app]   (포트는 환경 변수 NRS_PORT로도 지정)
//   --embedded: 'DISTILL.exe'(자체 창, D-153)의 엔진으로. 창을 열지 않고 준비되면 'NRS_READY <주소>'를 출력. 다른 서버가 포트를 쓰면 늘 다음 포트(떠 있는 서버를 같이 쓰지 않음)
//   --app: WebView2가 없는 PC용 — Edge·Chrome 앱 창으로 열고, 창을 닫으면 서버도 끝낸다(D-152)
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeShot, RULES } from './lib/analyzer.mjs';
import { writeZoneCube, zoneParams } from './lib/hdr.mjs';
import { canPickMonitor, attachCachedFileAudio, findP2Contents, Library, prefetchFiles, prefetchProbes, prepareFileAudio, sourceReplaced } from './lib/library.mjs';
import { defaultContentsDir } from './lib/p2.mjs';
import { avcIntraFullFile, browserPlayable, pipeFile, serveProxy, warmProxy } from './lib/browser_proxy.mjs';
import { screenQuiet, setSegFill } from './lib/proxy_segments.mjs';
import { pickLocalFile, pickLocalFiles, pickLocalFolder } from './lib/file_dialog.mjs';
import { driveLetters, listDir, listRoots } from './lib/folder_tree.mjs';
import { rejectReason } from './lib/local_guard.mjs';
import { appWindowArgs, createWindowWatch, findBrowser } from './lib/app_window.mjs';
import { DATA_DIR, FFMPEG, FFPROBE, MELT, SETTINGS_FILE, SHOTCUT, SHOTCUT_DIR } from './lib/paths.mjs';
import { buildProject, exportXdcam } from './lib/project.mjs';
import { createRestoreService } from './lib/restore_api.mjs';
import { createWorkStore } from './lib/work_store.mjs';
import { createEdgeShakeService } from './lib/edge_shake_api.mjs';
import { createClipKindService } from './lib/clip_kind.mjs';
import { hashGate } from './lib/restore_source.mjs';
import { linkRestored, restoredPreview, restoredShot, shotsForSource } from './lib/restored_clip.mjs';
import { createExportBatch } from './lib/export_batch.mjs';
import { batchRemaining, createEta, exportRemaining, overheadMs } from './lib/eta.mjs';
import { DEFAULT_PRESET, checkSupported, describePreset, ffmpegCaps, ffmpegVideoArgs, finalizeArgs, finalizeMxf, presetArgs, validatePreset, verifyExport } from './lib/export_preset.mjs';
import { sha256File } from '../engine/hash.mjs';
import { planFast, renderFast, videoFacts, warmVideoFacts } from './lib/fast_export.mjs';
import { recallProbe } from './lib/probe_memo.mjs';

import { ensureDir } from '../engine/ensure_dir.mjs';
import { applyChannelState, basePlan, writeShotMlt, channelMap, clipChannels, mapChannels, rangeTag } from './lib/shotxml.mjs';
import { emptyCandidates } from './lib/channel_presence.mjs';
import { createChannelSoundService } from './lib/channel_sound.mjs';
import { checkOutputLocation, planOutputs, publishOutputs, stageName } from '../engine/output_guard.mjs';
import { createSourceLinks, resolveShot } from './lib/source_links.mjs';
import { createWaveService } from './lib/channel_wave.mjs';
import * as voice from './lib/voice.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
// 포트: --port > NRS_PORT > 4310. 직접 지정하지 않았는데 다른 프로그램이 4310을 쓰고 있으면 다음 포트(최대 +10)로 연다(D-058)
const PORT_ARG = argv.includes('--port') ? Number(argv[argv.indexOf('--port') + 1]) : NaN;
const PORT_FIXED = Number.isInteger(PORT_ARG) && PORT_ARG > 0 || Number(process.env.NRS_PORT) > 0;
let PORT = (Number.isInteger(PORT_ARG) && PORT_ARG > 0 ? PORT_ARG : Number(process.env.NRS_PORT)) || 4310;
const PORT_FIRST = PORT;
const APP_MODE = argv.includes('--app');
const EMBEDDED = argv.includes('--embedded');
const ANALYSIS_THREADS = 3;
const VOICE_THREADS = 3;
const ANALYSIS_VERSION = 3; // 분석 규칙이 바뀌면 올린다(캐시 무효화)

// ------------------------------------------------------------------ 설정
function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch {
    return {};
  }
}
function saveSettings(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
}
const settings = {
  phrases: ['[정제본_영상취재]'],
  phrase: '[정제본_영상취재]',
  dateOn: true,
  outDir: path.join(process.env.USERPROFILE || '', 'Desktop'),
  contentsDir: defaultContentsDir(),
  hdrStrength: 100,
  voiceAmount: 100, // 음성 복구 강도: 100 = 최대(감쇠 한계 없음)
  // DEVELOPMENT_SPEC: DeepFilterNet은 검증 전 기본 비활성. true일 때만 분석 후 미리 복구 렌더링
  voicePrecompute: false,
  ...loadSettings(),
};

// 지난 출력에서 잰 속도(프레임당 ms) — 예상 남은 시간에서 아직 시작하지 않은 단계를 어림할 때만 쓴다(D-160)
const speeds = {
  get: (kind) => settings.exportSpeed?.[kind],
  set(kind, v) { settings.exportSpeed = { ...settings.exportSpeed, [kind]: v }; try { saveSettings(settings); } catch {} },
};

// ------------------------------------------------------------------ 상태
const state = {
  lib: null, // Library
  analysis: {}, // shot.id → 분석 결과
  job: null,
  project: null,
  exportJob: null,
  voice: { tasks: new Map(), total: 0, done: 0, failed: 0, running: 0 },
};
const voiceQueue = [];

// 샷별 작업 폴더: 카드·폴더가 바뀌어도 섞이지 않고, 한 번 처리한 결과는 다시 쓰인다.
const shotDir = (shot) => path.join(DATA_DIR, 'shots', crypto.createHash('sha1').update(shot.key).digest('hex').slice(0, 16));
const analysisFile = (shot) => path.join(shotDir(shot), 'analysis.json');

function loadCachedAnalysis(shot) {
  try {
    const j = JSON.parse(fs.readFileSync(analysisFile(shot), 'utf8'));
    return j.version === ANALYSIS_VERSION ? j.analysis : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ 음성 복구 대기열
function queueVoice(shot, ch, strength, front = false) {
  const key = `${shot.key}|${ch}|${voice.attenDb(strength)}`;
  const v = state.voice;
  if (v.tasks.has(key)) {
    const t = v.tasks.get(key);
    if (front && t.queued) {
      const i = voiceQueue.indexOf(t);
      if (i > 0) voiceQueue.unshift(...voiceQueue.splice(i, 1));
    }
    return t.promise;
  }
  const t = { key, shot, ch, strength, dir: shotDir(shot), queued: true };
  t.promise = new Promise((resolve) => (t.resolve = resolve));
  v.tasks.set(key, t);
  v.total++;
  front ? voiceQueue.unshift(t) : voiceQueue.push(t);
  pumpVoice();
  return t.promise;
}
function pumpVoice() {
  const v = state.voice;
  while (v.running < VOICE_THREADS && voiceQueue.length) {
    const t = voiceQueue.shift();
    t.queued = false;
    v.running++;
    voice
      .restoreChannel(t.shot, t.ch, t.strength, t.dir)
      .then((file) => t.resolve(file))
      .catch((e) => {
        v.failed++;
        console.error('음성 복구 실패', t.key, e.message);
        t.resolve(null);
      })
      .finally(() => {
        v.running--;
        v.done++;
        pumpVoice();
      });
  }
}

// 이 샷에서 복구할 음성 채널
//  P2: ch1·ch3 중 음성이 감지된 채널(같은 마이크 복제면 하나). 사용자가 싱크로 바꿨는데 감지된 채널이 없으면 레벨이 가장 큰 음성 채널.
//  일반 카메라: 내장 마이크(채널 0)
function voiceChannelsFor(shot, analysis) {
  if (!shot.channels.length) return [];
  if (shot.source === 'file') { const v = shot.channels.findIndex((c) => c.role === 'voice' || c.role === 'mixed'); return v >= 0 && shot.channels[v].inputs.length ? [v] : []; }
  if (analysis?.voiceChannels?.length) return analysis.voiceChannels;
  const cands = shot.channels.map((c, i) => (c.role === 'voice' ? i : -1)).filter((i) => i >= 0);
  const lvl = (ch) => analysis?.perChannel?.[ch]?.ch1RmsDb ?? -100;
  const best = cands.sort((a, b) => lvl(b) - lvl(a))[0];
  return best != null && lvl(best) > -55 ? [best] : [];
}
function voiceBus(shot, analysis, strength, front = false) {
  const chs = voiceChannelsFor(shot, analysis);
  if (!chs.length || !voice.available()) return Promise.resolve(null);
  return voice.restoreVoiceBus(shot, chs, strength, shotDir(shot), (ch) => queueVoice(shot, ch, strength, front));
}
function queueSyncVoices() {
  if (!settings.voicePrecompute || !voice.available() || !state.lib) return;
  for (const s of state.lib.shots) {
    const a = state.analysis[s.id];
    if (a?.isSync) for (const ch of voiceChannelsFor(s, a)) queueVoice(s, ch, settings.voiceAmount);
  }
}
function voiceStatus() {
  const v = state.voice;
  return { available: voice.available(), total: v.total, done: v.done, failed: v.failed, running: v.running, queued: voiceQueue.length };
}

// ------------------------------------------------------------------ 소스 불러오기
// 표시 프록시 미리 만들기(D-129): 불러온 클립의 첫 구간을 낮은 우선순위로 — 처음 누를 때 첫 화면이 바로 나오게.
// 한 번에 너무 많이 잡지 않게 앞 WARM_MAX개만(카드에 클립이 수십 개여도). 보는 클립의 나머지는 proxy_segments의 이어 채우기가 한다
setSegFill(true);
const WARM_MAX = 6;
function warmShots(shots) {
  const tools = { ffmpeg: FFMPEG, ffprobe: FFPROBE };
  (async () => {
    for (const s of shots.slice(0, WARM_MAX)) await warmProxy(s, path.join(DATA_DIR, 'preview'), tools);
    // 나머지 클립도 '바로 재생되는 프록시인가' 검사(ffprobe, 파일 머리만 읽음)를 미리(D-137) — 카드 클립은 불러올 때 ffprobe를 돌리지 않아
    // 클립마다 처음 재생할 때 0.1~1초를 기다렸다. 화면이 무언가를 기다리는 동안은 쉰다
    for (const s of shots) {
      if (!s.proxy || !fs.existsSync(s.proxy)) continue;
      await screenQuiet(5000);
      await browserPlayable(FFPROBE, s.proxy).catch(() => {});
    }
  })();
}
// 편집 모니터가 보일 것(D-137). orig = 원본 화질: P2 카드 클립(영상 파일 하나)은 카메라 프록시(640×360, 2초마다 키프레임) 대신
// 원본 AVC-Intra를 옮겨 담아(다시 압축 없음) 보이고 CH1·CH2 음성 파일을 왼쪽·오른쪽으로. 모든 프레임이 키프레임이라 어느 프레임이든 바로 보인다.
// 카드에 프록시가 없으면 언제나 원본(예전에는 재생되지 않았다). 여러 파일로 나뉜 클립·일반 파일은 그대로
// pair(D-179) = 옮긴 채널을 들려줄 원본 채널 [왼쪽, 오른쪽] — 프록시에는 CH1·CH2만 있어 CH3부터는 원본 음성 파일에서 읽는다
function monitorShot(shot, orig, pair) {
  if (shot && pair) {
    if (!canPickMonitor(shot)) return null;
    if (shot.source !== 'p2') return { ...shot, monitorPick: pair };
    const files = pair.map((c) => shot.channels[c]?.inputs[0]).map((f) => (f && fs.existsSync(f) ? f : null)), have = files.filter(Boolean);
    const video = !orig && shot.proxy && fs.existsSync(shot.proxy) ? shot.proxy : shot.video[0].file;
    // 한쪽 채널 파일이 카드에 없으면 그쪽은 소리 없음(다른 채널로 메우지 않는다)
    return { id: `${shot.id}_${orig ? 'orig' : 'pick'}`, proxy: video, ...(have.length && { audioInputs: have }), ...(have.length === 1 && { audioFilter: files[0] ? 'pan=stereo|c0=c0|c1=0*c0' : 'pan=stereo|c0=0*c0|c1=c1' }) };
  }
  if (!shot || shot.source !== 'p2' || shot.video.length !== 1 || (!orig && shot.proxy && fs.existsSync(shot.proxy))) return shot;
  const audioInputs = shot.channels.slice(0, 2).map((c) => c.inputs[0]).filter((f) => f && fs.existsSync(f));
  return { id: `${shot.id}_orig`, proxy: shot.video[0].file, ...(audioInputs.length && { audioInputs }) };
}
const monitorPair = (url) => { const m = url.searchParams.get('ch')?.match(/^(\d{1,2})-(\d{1,2})$/); return m ? [Number(m[1]), Number(m[2])] : null; };
// only: 소스 브라우저에서 고른 클립(샷 key)만 넣는다 — 그 폴더 바로 안(P2는 카드)에서 찾는다
// 불러온 샷의 원본 형식(ffprobe)을 뒤에서 미리 읽어 둔다(D-168) — 출력할 때 '준비 중'이 바로 끝나게. 낮은 우선순위로 2개씩
function warmCard(lib) {
  const files = lib.shots.flatMap((s) => s.video.map((v) => v.file));
  warmVideoFacts(FFPROBE, files, { concurrency: 2, background: true }).catch(() => {});
}
async function loadSources(dirs, append, only = null) {
  await prefetchProbes(dirs, { shallow: !!only }); // 카메라 파일 검사를 병렬·비동기로 먼저(서버가 멈추지 않게)
  const lib = append && state.lib ? state.lib : new Library();
  const had = new Set(append ? lib.shots.map((s) => s.id) : []); // 더하기면 새로 들어온 클립만 미리 만든다
  if (!append) {
    voiceQueue.length = 0;
    state.analysis = {};
  }
  for (const d of dirs) lib.add(d, only ? { only, shallow: true } : {});
  state.lib = lib;
  warmCard(lib);
  for (const s of lib.shots) {
    attachCachedFileAudio(s, shotDir(s));
    if (!state.analysis[s.id]) {
      const cached = loadCachedAnalysis(s);
      if (cached) state.analysis[s.id] = cached;
    }
  }
  settings.sources = lib.sources.map((s) => s.dir);
  settings.contentsDir = dirs[dirs.length - 1];
  saveSettings(settings);
  queueSyncVoices(); // 이전 분석이 있으면 바로 복구 시작(캐시된 것은 즉시 끝남)
  warmShots(lib.shots.filter((s) => !had.has(s.id)));
  return summary();
}
// 이름으로 빈의 샷 찾기. 그 자리에 다른 카드·파일이 들어와 있으면 없는 것으로 본다 — 엉뚱한 화면·소리를 이 클립의 것으로 보이거나 재지 않게(D-163)
const liveShot = (name) => { const s = state.lib?.shot(String(name || '')); return s && !sourceReplaced(s) ? s : null; };
const summary = () => (state.lib ? state.lib.summary(state.analysis) : null);

// 파일 선택창에서 고른 영상 파일을 빈에 더한다(항상 더하기). picked = 고른 순서대로 그 파일들의 샷 이름(타임라인에 얹을 때 씀)
async function loadFiles(paths) {
  const list = (Array.isArray(paths) ? paths : []).map(String).filter((p) => path.isAbsolute(p));
  if (!list.length) throw new Error('불러올 파일을 고르세요.');
  const missing = list.filter((p) => !fs.existsSync(p));
  if (missing.length) throw new Error(`파일이 없습니다: ${missing.map((p) => path.basename(p)).join(', ')}`);
  await prefetchFiles(list);
  const lib = state.lib || new Library();
  const shots = lib.addPaths(list);
  state.lib = lib;
  warmCard(lib);
  for (const s of lib.shots) {
    attachCachedFileAudio(s, shotDir(s));
    if (!state.analysis[s.id]) { const cached = loadCachedAnalysis(s); if (cached) state.analysis[s.id] = cached; }
  }
  if (!shots.length) throw new Error(lib.unsupported.length ? `영상으로 읽을 수 없습니다: ${lib.unsupported.slice(-3).map((u) => `${path.basename(u.file)} — ${u.reason}`).join(' · ')}` : '고른 파일에서 영상을 찾지 못했습니다.');
  settings.sources = lib.sources.map((s) => s.dir);
  saveSettings(settings);
  warmShots(shots);
  return { ...summary(), picked: shots.map((s) => s.id) };
}

// 소스 브라우저: 고른 폴더의 클립만 미리 읽는다(빈은 바꾸지 않음). P2 카드면 카드 클립, 아니면 폴더 바로 안의 영상
const browseCache = new Map(); // 폴더 → { lib, at }
async function browseFolder(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('폴더는 전체 경로로 지정하세요.');
  const d = path.resolve(dir);
  await prefetchProbes([d], { shallow: true });
  const lib = new Library();
  let empty = false;
  try { lib.add(d, { shallow: true }); } catch { empty = true; }
  browseCache.delete(d);
  browseCache.set(d, { lib, at: Date.now() });
  while (browseCache.size > 8) browseCache.delete(browseCache.keys().next().value); // 최근 8개 폴더만
  const inBin = new Set(state.lib?.shots.map((x) => x.key) || []);
  return {
    dir: d, p2: !!findP2Contents(d), empty: empty && !lib.unsupported.length, missing: !fs.existsSync(d),
    clips: lib.shots.map((x) => ({ id: x.id, key: x.key, label: x.label, source: x.source, device: x.device, codec: x.codec, frames: x.frames, seconds: x.seconds,
      startTc: x.startTc, shootStart: x.shootStart, parts: x.parts.length, channels: x.channels.length, audioDesc: x.audioDesc || null, vertical: !!x.vertical, vfr: !!x.vfr,
      files: x.source === 'p2' ? x.parts.map((p) => p.name) : x.files.map((f) => path.basename(f)), inBin: inBin.has(x.key) })),
    unsupported: lib.unsupported.map((u) => ({ file: path.basename(u.file), reason: u.reason })),
  };
}

async function runAnalysis(ids) {
  const lib = state.lib;
  const queue = ids.map((id) => lib.shot(id)).filter((s) => s && !sourceReplaced(s));
  state.job = { type: 'analyze', total: queue.length, done: 0, message: '분석 중' };
  const worker = async () => {
    while (queue.length) {
      const shot = queue.shift();
      try {
        await prepareFileAudio(shot, shotDir(shot), FFMPEG);
        const a = await analyzeShot(lib, shot);
        state.analysis[shot.id] = a;
        fs.mkdirSync(shotDir(shot), { recursive: true });
        fs.writeFileSync(analysisFile(shot), JSON.stringify({ version: ANALYSIS_VERSION, rules: RULES, analysis: a }));
        // 싱크로 판정되면 바로 음성 복구 예약
        if (settings.voicePrecompute && a.isSync && voice.available()) for (const ch of voiceChannelsFor(shot, a)) queueVoice(shot, ch, settings.voiceAmount);
      } catch (e) {
        state.analysis[shot.id] = { done: false, error: String(e.message || e) };
      }
      state.job.done++;
    }
  };
  await Promise.all(Array.from({ length: ANALYSIS_THREADS }, worker));
  state.job.finished = true;
  state.job.message = '분석 완료';
}

function launchShotcut(file) {
  spawn(SHOTCUT, [file], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
}

// 샷 하나의 배치 계획과 MLT 파일
async function shotForTimeline(shot, kind, opts, front = true) {
  // 일반 카메라 파일의 음성 WAV는 분석 때 만들어진다 — 분석 없이 타임라인에 넣어도 소리가 빠지지 않게 여기서 준비
  // (복구 결과 사본은 restoredShot()이 채널 WAV를 이미 만들었다)
  if (shot.source !== 'p2' && shot.hasAudio !== false && !shot.restored) await prepareFileAudio(shot, shotDir(shot), FFMPEG);
  shot = mapChannels(shot, opts.map); // 타임라인에서 옮긴 채널(D-179)
  const analysis = opts.map ? null : state.analysis[shot.id]; // 예전 분석의 채널 번호는 옮기기 전 자리다
  const plan = basePlan(shot, analysis);
  // 채널 배치는 클립 종류(싱크/스케치)와 상관없이 편집 타임라인의 채널 상태(음소거·끄기)로 정한다(D-127 — 자동 분석을 지워 종류가 늘 스케치였고,
  // 그러면 음성 채널이 출력에서 빠졌다). 음성을 빼려면 그 채널을 끈다
  if (kind === 'sync') {
    if (opts.noise === true) { // 사용자가 켰을 때만 (기본 OFF)
      const file = await voiceBus(shot, analysis, opts.voiceAmount ?? settings.voiceAmount, front);
      if (file) {
        plan.voiceFile = file;
        plan.voiceChannels = [];
      }
    }
    if (!plan.voiceFile && shot.source === 'p2' && !plan.voiceChannels.length && analysis) plan.voiceChannels = voiceChannelsFor(shot, analysis);
  }
  applyChannelState(shot, plan, opts.channels, opts.channels ? await emptyCandidates(FFMPEG, shot, plan, opts.channels) : null); // D-139
  plan.limitedVideo = await Promise.all(shot.video.map((p) => avcIntraFullFile(FFPROBE, p.file).catch(() => false))); // D-138
  return { plan, mltPath: writeShotMlt(shot, plan, shot.mltDir || shotDir(shot), opts.tag || '') };
}

async function arrange(body) {
  const lib = state.lib;
  if (!lib) throw new Error('먼저 소스를 불러오세요.');
  const opts = body.opts || {};
  const items = [];
  for (const sel of body.items || []) {
    if (!sel.include) continue;
    const shot = lib.shot(sel.name);
    if (!shot) continue;
    const analysis = state.analysis[shot.id];
    let lutPath = null;
    // 역광 보정은 인터뷰(싱크) 클립에만 적용
    if (analysis?.exposureNeeded && opts.exposure && sel.kind === 'sync') {
      const strength = Math.max(0, Math.min(100, opts.hdrStrength ?? 100)) / 100;
      lutPath = writeZoneCube(path.join(shotDir(shot), 'luts', `${shot.id}.cube`), zoneParams(analysis.subjectLuma, analysis.backgroundLuma, strength));
    }
    const { plan, mltPath } = await shotForTimeline(shot, sel.kind, opts);
    items.push({ shot: { ...shot, name: shot.id }, kind: sel.kind, analysis, lutPath, voiceRestored: !!plan.voiceFile, mltPath });
  }
  if (!items.length) throw new Error('배치할 클립이 없습니다.');
  const result = buildProject(items, opts);
  // melt/MLT에는 영문 경로만 넘긴다 (Windows에서 한글 경로 인코딩 문제 방지)
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const dir = path.join(DATA_DIR, 'timelines');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `timeline_${stamp}.mlt`);
  fs.writeFileSync(file, result.xml);
  state.project = { path: file, createdAt: Date.now(), ...result, xml: undefined };
  if (body.launch !== false) launchShotcut(file);
  return state.project;
}

// 컷편집 시퀀스(화면 타임라인) → 한 트랙 MLT. 출력(/api/export)은 이 프로젝트를 그대로 렌더한다.
// clips: [{ name, kind: 'sync'|'sketch', in, out, restored? }] — in/out은 샷 기준 프레임(out 포함)
// restored = /api/sequence/restored가 돌려준 연결 정보: 그 클립은 원본 대신 복구 결과 파일을 쓴다(같은 in/out)
// tag = 파일 이름 앞말, shotTag = 샷 MLT 이름 꼬리표. state는 건드리지 않는다(부르는 쪽이 정한다)
async function makeSequence(body, tag, shotTag = '') {
  const channelsOf = (c) => { const o = clipChannels(body.tracks, c.chOff, c.chMap); return { ...o, tag: (o.tag || '') + shotTag }; };
  const lib = state.lib;
  if (!lib) throw new Error('먼저 빈에 소스를 불러오세요.');
  const clips = Array.isArray(body.clips) ? body.clips : [];
  if (!clips.length) throw new Error('타임라인에 클립이 없습니다.');
  // 원본 형식(ffprobe)을 먼저 여러 개씩 동시에 — 예전에는 클립마다 차례로 돌아 62클립에 약 30초가 '준비 중'이었다(D-168).
  // 카드를 불러올 때 뒤에서 미리 해 두므로(warmCard) 보통은 바로 끝난다
  await warmVideoFacts(FFPROBE, clips.flatMap((c) => {
    if (c.restored?.has_video) return [c.restored.file];
    const shot = c.key ? resolveShot(lib.shots, c) : lib.shot(String(c.name));
    return shot ? shot.video.map((v) => v.file) : [];
  }));
  const items = [];
  for (const [i, c] of clips.entries()) {
    // key(D-163): 그 원본 샷이어야 한다 — 이름만 같은 다른 카드의 클립으로 바꿔 내보내지 않는다
    const shot = c.key ? resolveShot(lib.shots, c) : lib.shot(String(c.name));
    if (!shot) throw new Error(`${i + 1}번째 클립(${c.name})을 빈에서 찾을 수 없습니다. 카드·드라이브 연결을 확인하세요(타임라인에서 붉은색).`);
    // 끊긴 원본으로는 만들지 않는다 — 렌더러가 그 자리를 다른 그림으로 채울 수 있다(D-163)
    const gone = !c.restored?.has_video && shot.video.find((v) => !fs.existsSync(v.file));
    if (gone) throw new Error(`${i + 1}번째 클립(${shot.label})의 원본이 연결되어 있지 않습니다: ${gone.file}. 카드·드라이브를 다시 꽂으세요.`);
    if (!c.restored?.has_video && sourceReplaced(shot)) throw new Error(`${i + 1}번째 클립(${shot.label})의 자리에 다른 카드나 파일이 있습니다: ${shot.video[0].file}. 원래 카드를 다시 꽂으세요.`);
    const a = Math.round(Number(c.in)), b = Math.round(Number(c.out));
    if (!(a >= 0 && b >= a && b < shot.frames)) throw new Error(`${i + 1}번째 클립의 구간(${c.in}~${c.out})이 샷 길이(${shot.frames}f)를 벗어났습니다.`);
    const kind = c.kind === 'sync' ? 'sync' : 'sketch';
    if (c.restored) {
      if (c.restored.frames !== shot.frames) throw new Error(`${i + 1}번째 클립의 복구 결과가 지금 샷 길이와 다릅니다. 원본으로 되돌리세요.`);
      // 구간 복구 결과(D-109): 클립이 그 구간 안에 다 들어가야 하고, 복구 파일에서는 range.in만큼 앞 위치
      const r = c.restored.range;
      if (r && !(a >= r.in && b < r.out)) throw new Error(`${i + 1}번째 클립(${a}~${b})이 복구한 구간(${r.in}~${r.out - 1}) 밖을 씁니다. 클립을 구간 안으로 줄이거나 원본으로 되돌리세요.`);
      const rs = await restoredShot(shot, c.restored, shotDir(shot), { ffmpeg: FFMPEG });
      rememberRestored(c.restored);
      const { mltPath } = await shotForTimeline(rs, kind, channelsOf(c));
      const off = r ? (c.restored.shift ?? r.in) : 0; // 음성만 구간 결과는 0(D-119)
      items.push({ shot: { ...rs, name: `${shot.id}_r${c.restored.sha256.slice(0, 8)}` }, kind: 'sync', analysis: state.analysis[shot.id], mltPath, range: [a - off, b - off], caption: `${i + 1}. ${shot.label} (복구)`, label: shot.label });
      continue;
    }
    const { mltPath } = await shotForTimeline(shot, kind, channelsOf(c));
    items.push({ shot: { ...shot, name: shot.id }, kind: 'sync', analysis: state.analysis[shot.id], mltPath, range: [a, b], caption: `${i + 1}. ${shot.label}`, label: shot.label });
  }
  const result = buildProject(items, {});
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dir = path.join(DATA_DIR, 'timelines');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${tag}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.mlt`);
  fs.writeFileSync(file, result.xml);
  const project = { path: file, createdAt: Date.now(), total: result.total, clips: items.length, fromSequence: true,
    // 빠른 출력(D-168)이 해독할 원본 조각: 클립마다 영상 파일 조각과 샷 기준 구간(shot MLT와 같은 계산)
    fastItems: items.map((it) => ({ shot: { label: it.label, video: it.shot.video.map((v) => ({ file: v.file, frames: v.frames })) }, label: it.label, range: it.range })),
    clipList: clips.map((c, i) => ({ index: i + 1, shot: String(c.name), label: items[i].label, in: Math.round(Number(c.in)), out: Math.round(Number(c.out)), ...(channelMap(c.chMap) && { channel_map: channelMap(c.chMap) }), restored: c.restored ? { file: c.restored.file, sha256: c.restored.sha256, effects: c.restored.effects, report: c.restored.report } : null })) };
  return project;
}
async function buildSequence(body) {
  // 복구 결과 정제본 출력(body.restoreExport): 편집 타임라인의 출력용 MLT(state.project)는 건드리지 않고 따로 둔다
  if (body.restoreExport) return (state.restoreProject = { ...await makeSequence(body, 'restored'), origin: 'restore', requestId: body.requestId });
  return (state.project = await makeSequence(body, 'sequence'));
}
// 구간 내보내기(D-154): 구간마다 출력용 MLT. 화면의 타임라인 위치(range, 프레임·끝 포함)는 보고서에 남긴다
async function rangeProject(item, i) {
  const project = await makeSequence(item, `range${String(i + 1).padStart(3, '0')}`, rangeTag(item.tracks));
  const a = Number(item.range?.in), b = Number(item.range?.out);
  if (!(Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b - a + 1 === project.total)) throw new Error('구간 길이가 클립과 맞지 않습니다. 구간을 다시 잡으세요.');
  return { ...project, origin: 'range', range: { in_frame: a, out_frame_inclusive: b } };
}
const exportTarget = (outDir, filename) => { const name = sanitizeName(String(filename || '')); return { name, path: path.join(outDir, `${name}.mxf`) }; };
const reportOf = (file) => file.replace(/\.mxf$/i, '') + '.export_report.json';
function libraryFiles(source) {
  return [...(state.lib?.shots || []).flatMap((s) => [...s.video.map((v) => v.file), ...s.channels.flatMap((c) => c.inputs), s.proxy]),
    source?.path, ...Object.values(restoredFiles), ...(source?.fastItems || []).flatMap((it) => it.shot.video.map((v) => v.file))];
}
const protectedMedia = (source) => [...libraryFiles(source), ...restoreApi.openFiles()];
const outputApproval = (plan) => crypto.createHash('sha256').update(JSON.stringify(plan)).digest('hex');
function preflightExport(file, body, source) {
  const paths = [file, reportOf(file)];
  const plan = planOutputs(paths, protectedMedia(source), true);
  const taken = plan.filter((p) => p.stamp);
  if (!body.overwrite && taken.length) throw Object.assign(new Error('같은 이름의 파일이 있습니다.'), { code: 'EXISTS', target: taken.map((p) => p.file).join('\n') });
  return plan;
}
const exportBatch = createExportBatch({ targetOf: exportTarget, preflight: preflightExport, approvalOf: outputApproval, exists: (f) => fs.existsSync(f), prepare: rangeProject, run: beginExport, busy: () => !!state.exportJob && !state.exportJob.finished });

// 복구 결과 연결: 클립에 붙일 정보를 만든다(검사만, 시퀀스는 화면이 바꾼다)
const RESTORED_LINKS = path.join(DATA_DIR, 'restored-links.json');
const restoredFiles = (() => { try { return JSON.parse(fs.readFileSync(RESTORED_LINKS, 'utf8')); } catch { return {}; } })(); // SHA-256 앞 16자 → 파일(편집 모드 재생용)
function rememberRestored(link) {
  const k = link.sha256.slice(0, 16);
  if (restoredFiles[k] === link.file) return;
  restoredFiles[k] = link.file;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(RESTORED_LINKS, JSON.stringify(restoredFiles, null, 2));
}
async function linkRestoredClip(body) {
  const shot = liveShot(body.name);
  if (!shot) throw new Error('빈에 그 샷이 없습니다.');
  const link = await linkRestored(shot, body.file, { ffprobe: FFPROBE, restoreSrcDir: path.join(DATA_DIR, 'restore-src') });
  rememberRestored(link);
  return link;
}

// 원본 미리듣기용 WAV (조각 이어 붙임, 캐시)
const pending = new Map();
function ffmpegToFile(out, args) {
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (pending.has(out)) return pending.get(out);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = out + '.part' + path.extname(out);
  const pr = new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-v', 'error', '-nostdin', '-y', ...args, tmp], { windowsHide: true, stdio: 'ignore' });
    proc.on('close', (code) => {
      pending.delete(out);
      if (code === 0) {
        fs.renameSync(tmp, out);
        resolve(out);
      } else resolve(null);
    });
  });
  pending.set(out, pr);
  return pr;
}
function originalPreview(shot, ch) {
  const inputs = shot.channels[ch]?.inputs || [];
  if (!inputs.length) return Promise.resolve(null);
  const concat = inputs.length > 1 ? ['-filter_complex', `${inputs.map((_, i) => `[${i}:a]`).join('')}concat=n=${inputs.length}:v=0:a=1[a]`, '-map', '[a]'] : [];
  return ffmpegToFile(path.join(shotDir(shot), 'voice', `${shot.id}_ch${ch + 1}_orig.wav`), [...inputs.flatMap((f) => ['-i', f]), ...concat, '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le']);
}
function thumbnail(shot) {
  if (shot.icon && fs.existsSync(shot.icon)) return Promise.resolve(shot.icon);
  const src = shot.proxy || shot.video[0].file;
  const at = Math.min(1, shot.seconds / 2).toFixed(2);
  return ffmpegToFile(path.join(shotDir(shot), 'thumb.jpg'), ['-ss', at, '-i', src, '-frames:v', '1', '-vf', 'scale=160:-2', '-q:v', '4']);
}

function sanitizeName(s) {
  return s.replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
}

// 출력 프리셋: 기본(EDIUS JTBC 값) + 사용자 프리셋(settings.presets)
const allPresets = () => [DEFAULT_PRESET, ...(settings.presets || [])];
const presetById = (id) => allPresets().find((p) => p.id === id) || null;
async function presetsView() {
  const caps = await ffmpegCaps(FFMPEG);
  return { presets: allPresets().map((p) => ({ ...p, desc: describePreset(p) })), selected: presetById(settings.presetId)?.id || DEFAULT_PRESET.id, caps: { pix_fmts: caps.pix_fmts, audio_codecs: caps.audio_codecs } };
}
async function savePreset(body) {
  const p = validatePreset(body.preset);
  if (p.id === DEFAULT_PRESET.id) p.id = `user-${Date.now().toString(36)}`; // 기본 프리셋은 바꾸지 않는다(새 프리셋으로 저장)
  checkSupported(p, await ffmpegCaps(FFMPEG));
  settings.presets = [...(settings.presets || []).filter((x) => x.id !== p.id), p];
  settings.presetId = p.id;
  saveSettings(settings);
  return presetsView();
}

async function startExport(body) {
  // body.restore = 복구 결과 정제본 출력(buildSequence restoreExport로 만든 한 클립 MLT). 인코드·마무리·검증·보고서는 타임라인 출력과 같다
  const source = body.restore ? state.restoreProject : state.project;
  if (!source) throw new Error(body.restore ? '복구 결과로 만든 출력 타임라인이 없습니다. 다시 렌더하세요.' : '먼저 타임라인을 구성하세요.');
  if (body.restore && body.requestId !== source.requestId) throw new Error('복구 출력 요청이 바뀌었습니다. 다시 시작하세요.');
  if (exportBatch.running()) throw new Error('구간 내보내기 중입니다. 끝난 뒤 다시 하세요.');
  const { job } = await beginExport(source, body);
  return { target: job.target, savedInShotcut: job.savedInShotcut };
}
// 출력 하나를 시작한다 → { job, done }. done은 검증·보고서까지 끝나면(실패해도) 풀린다. 결과는 job.ok
// 보고서 쓰기: 임시 이름 → 이름 바꾸기(반쯤 쓴 보고서가 남지 않게)
function writeReport(file, report, plan) {
  const tmp = stageName(file);
  try {
    fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    publishOutputs(plan, [[tmp, file]], protectedMedia());
  } finally { fs.rmSync(tmp, { force: true }); }
}
// 출력 SHA-256은 출력이 끝난 뒤 뒤에서 하나씩(D-168): 다 읽어야 하는 일이라(16GB 40초) 끝남을 붙잡지 않는다.
// 다 되면 보고서의 output.sha256을 채운다. 그 사이 파일이 바뀌면(크기·시각) 기록하지 않고 그렇다고 남긴다
let hashChain = Promise.resolve();
function hashLater(job, file, reportPath) {
  const before = fs.statSync(file);
  const plan = planOutputs([reportPath], protectedMedia(), true);
  hashChain = hashChain.then(async () => {
    let sha = null, status;
    try {
      sha = await sha256File(file);
      const after = fs.statSync(file);
      status = after.size === before.size && after.mtimeMs === before.mtimeMs ? '완료' : '계산 중 파일이 바뀌어 기록하지 않음';
      if (status !== '완료') sha = null;
    } catch (e) { status = `계산 실패: ${e.message}`; }
    try {
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      if (report.output?.path === file) {
        Object.assign(report.output, { sha256: sha, sha256_status: status });
        report.timings_ms = job.timings_ms;
        writeReport(reportPath, report, plan);
      }
    } catch (e) { status = `보고서에 기록 못 함: ${e.message}`; }
    job.sha256 = sha || status;
  });
  return hashChain;
}

async function beginExport(source, body) {
  const preset = presetById(body.presetId ?? settings.presetId) || DEFAULT_PRESET;
  checkSupported(preset, await ffmpegCaps(FFMPEG));
  if (state.exportJob && !state.exportJob.finished) throw new Error('이미 출력 중입니다.');
  const outDir = body.outDir || settings.outDir;
  checkOutputLocation(path.join(outDir, 'output.mxf'));
  ensureDir(outDir); // D:\ 같은 드라이브 맨 위도(D-167)
  const target = exportTarget(outDir, exportTarget(outDir, body.filename).name || '출력').path;
  const outputPlan = source.outputPlan || preflightExport(target, body, source);
  const saved = fs.statSync(source.path).mtimeMs > source.createdAt + 1000;
  if (body.approval && body.approval !== outputApproval(outputPlan)) throw new Error('출력 위치나 기존 파일이 바뀌었습니다. 다시 확인하세요.');
  const job = { target, requestId: body.requestId, origin: source.origin || 'timeline', percent: 0, finished: false, ok: false, savedInShotcut: saved, startedAt: Date.now(), preset: { id: preset.id, name: preset.name, desc: describePreset(preset) } };
  const project = source;
  // 예상 남은 시간(D-160): 인코드는 지금 잰 속도로, 마무리·검증·보고서는 지난 출력에서 잰 시간으로
  const speedKind = job.origin === 'restore' ? 'restore' : 'timeline';
  job.clock = { eta: createEta({ total: project.total }), postPerFrame: speeds.get(speedKind)?.post };
  state.exportJob = job;
  // 영문 임시 파일로 출력한 뒤 한글 파일명으로 옮긴다.
  // 임시 파일 위치(D-088): 마무리(ffmpeg) 결과는 출력 폴더에 숨김 이름으로 — 최종 이름으로는 같은 폴더 안 이름 바꾸기만(다른 드라이브로 전체 복사 없음).
  // melt 인코드 결과도 출력 폴더 경로가 영문(ASCII)이면 거기에, 아니면 예전처럼 작업 폴더에(melt의 한글 경로 문제를 피함 — 마무리 단계가 어차피 다시 쓴다)
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const stamp = crypto.randomUUID();
  const ascii = /^[\x20-\x7e]*$/.test(path.resolve(outDir));
  const encoded = path.join(ascii ? outDir : DATA_DIR, `.nrs_export_${stamp}_${process.pid}.melt.mxf`); // 1단계(melt 인코드)
  const temp = path.join(outDir, `.nrs_export_${stamp}_${process.pid}.mxf`); // 2단계(트랙 구성·타임코드 마무리)
  job.temp = { encoded_on_output_volume: ascii, finalize_on_output_volume: true };
  job.timings_ms = {};
  let lap = performance.now();
  const mark = (k) => { const now = performance.now(); job.timings_ms[k] = Math.round(now - lap); lap = now; };
  job.abort = new AbortController();
  // 1) 빠른 출력(D-168): ffmpeg가 원본을 직접 해독·인코드해 최종 MXF를 바로 쓴다(음성은 같은 MLT를 melt가 렌더).
  //    이 길로 같은 결과를 낼 수 없는 원본(fastBlocker)이 있거나 도중에 문제가 생기면 2) 예전 melt 출력으로 한다
  const runFast = async () => {
    const items = project.fastItems;
    if (!items?.length) return { skipped: '타임라인 정보 없음' };
    await warmVideoFacts(FFPROBE, items.flatMap((it) => it.shot.video.map((v) => v.file)));
    const plan = planFast(items, preset, (file) => videoFacts(recallProbe(file)));
    if (!plan.segments) return { skipped: plan.reason };
    job.renderer = 'ffmpeg';
    if (job.abort.signal.aborted) return { r: { ok: false, log: '취소됨' } };
    const f = renderFast({ ffmpeg: FFMPEG, melt: MELT, projectPath: project.path, plan, preset, out: temp, onProgress: (p, frame) => { job.percent = p; job.clock.eta.update(frame); } });
    const stop = () => f.cancel();
    job.abort.signal.addEventListener('abort', stop);
    const r = await f.done;
    job.abort.signal.removeEventListener('abort', stop);
    job.fast_timings_ms = r.timings_ms;
    return { r, segments: plan.segments.length };
  };
  const runMelt = async () => {
    job.renderer = 'melt';
    const r = await exportXdcam(project.path, encoded, (p, frame) => { job.percent = Math.min(99, p); job.clock.eta.update(frame); }, { args: presetArgs(preset), onSpawn: (p) => (job.proc = p) });
    job.proc = undefined;
    mark('encode');
    let ok = r.ok && !job.abort.signal.aborted;
    if (ok) {
      job.phase = 'finalize';
      try {
        await finalizeMxf(encoded, temp, preset, { ffmpeg: FFMPEG, signal: job.abort.signal });
      } catch (e) {
        ok = false;
        r.log += `\n${e.message}`;
        fs.rmSync(temp, { force: true });
      }
      job.phase = undefined;
      mark('finalize');
    }
    fs.rmSync(encoded, { force: true });
    return { ...r, ok };
  };
  const done = (async () => {
    let r;
    const fast = await runFast().catch((e) => ({ r: { ok: false, log: e.message } }));
    if (fast.skipped) job.fast = { used: false, reason: fast.skipped };
    if (fast.r?.ok) {
      job.fast = { used: true, segments: fast.segments };
      r = fast.r;
      mark('encode');
    } else if (fast.r && job.abort.signal.aborted) {
      r = fast.r;
      mark('encode');
    } else {
      if (fast.r) {
        // 빠른 출력이 도중에 실패 — 지우고 처음부터 melt로(예전 방식). 무엇이 실패했는지는 보고서에 남긴다
        job.fast = { used: false, reason: '빠른 출력 실패 → melt로 다시 출력', log: fast.r.log.slice(0, 1500) };
        fs.rmSync(temp, { force: true });
        Object.assign(job, { percent: 0 });
        job.clock.eta = createEta({ total: project.total });
        mark('fast_failed');
      }
      r = job.abort.signal.aborted ? { ok: false, log: '취소됨' } : await runMelt();
    }
    job.clock.postStartedAt = Date.now();
    let ok = r.ok && !job.abort.signal.aborted;
    // 출력 검증(ffprobe 다시 읽기)은 최종 이름을 붙이기 전에 임시 파일로(D-088) — 최종 이름의 파일은 검증이 끝난 뒤에만 생긴다.
    // 규격 불일치와 검사 오류는 완료가 아니다. 측정 불가 항목만 있으면 보고서에 경고를 남긴다.
    let verify = null, verifyError = null;
    if (ok) {
      job.phase = 'verify';
      try { verify = await verifyExport(temp, preset, { ffprobe: FFPROBE, expectedFrames: project.total }); } catch (e) { verifyError = e; }
      job.phase = undefined;
      mark('verify');
    }
    if (job.abort.signal.aborted) ok = false;
    if (ok && (verifyError || !verify || verify.fails > 0 || (!verify.ok && !verify.unknown))) {
      ok = false;
      job.verify = verify || { ok: false, error: verifyError?.message || '검증 결과 없음' };
      const rejected = path.join(outDir, '검증실패-' + stamp + '.mxf');
      r.log = (r.log || '') + '\n' + (verifyError?.message || '출력 규격 불일치');
      try {
        const inputs = protectedMedia(project);
        const failurePath = reportOf(rejected), draft = stageName(failurePath);
        const plan = planOutputs([rejected, failurePath], inputs);
        try {
          const failure = {
            tool: 'DISTILL', no_generation: true, finished_at: new Date().toISOString(),
            status: verifyError || !verify ? 'verification_error' : 'preset_mismatch',
            output: { path: rejected, size: fs.statSync(temp).size }, target, preset, verification: job.verify,
          };
          fs.writeFileSync(draft, JSON.stringify(failure, null, 2) + '\n', { flag: 'wx' });
          publishOutputs(plan, [[draft, failurePath], [temp, rejected]], inputs, job.abort.signal);
        } finally { fs.rmSync(draft, { force: true }); }
        job.rejected = rejected;
        job.reportPath = failurePath;
        r.log += ' · 기존 파일 유지 · 확인용 파일 ' + rejected;
      } catch (e) { r.log += ' · ' + e.message; }
    }
    if (!ok) fs.rmSync(temp, { force: true });
    job.seconds = (Date.now() - job.startedAt) / 1000;
    if (ok) {
      // 보고서: 위 검증 결과. 출력 SHA-256(16GB면 40초 남짓)은 뒤에서 계산해 보고서에 채운다(D-168) — 끝났다고 보이면 바로 끝
      job.phase = 'report';
      try {
        job.reportPath = reportOf(target);
        const fastUsed = job.fast?.used;
        const report = {
          tool: `DISTILL — ${{ restore: '복구 결과 출력', range: '타임라인 구간 출력' }[project.origin] || '타임라인 출력'}`, finished_at: new Date().toISOString(), no_generation: true,
          note: '방송사 송출 규격 미확정 · 수신/인제스트 시스템 미검증. 아래 값은 이 파일을 ffprobe로 다시 읽어 프리셋과 대조한 결과입니다.',
          output: { path: target, size: fs.statSync(temp).size, sha256: null, sha256_status: '계산 중', seconds: job.seconds },
          preset: { ...preset, desc: describePreset(preset), melt_args: presetArgs(preset), ...(fastUsed ? { ffmpeg_video_args: ffmpegVideoArgs(preset) } : { finalize_args: finalizeArgs(preset, 'melt.mxf', 'out.mxf').slice(4, -1) }) },
          // 렌더러(D-168): ffmpeg = 원본을 ffmpeg가 직접 해독·인코드(음성은 melt) · melt = 예전 방식(melt 인코드 → ffmpeg 마무리)
          renderer: { ...job.fast, used: fastUsed ? 'ffmpeg' : 'melt', ...(job.fast_timings_ms && { fast_timings_ms: job.fast_timings_ms }) },
          not_reproduced: ['SMPTE 436M ANC 데이터 트랙(레퍼런스는 빈 트랙) — 만들지 않음'],
          status: verify.unknown ? 'unmeasured' : 'verified',
          verification: verify,
          timeline: { mlt: project.path, frames: project.total, from_sequence: !!project.fromSequence, origin: project.origin || 'timeline', ...(project.range && { range: project.range }), clips: project.clipList || null },
          // 단계별 시간(D-088): 인코드 · 마무리(melt 길만) · 검증(최종 이름 붙이기 전 임시 파일) · 이름 바꾸기
          timings_ms: job.timings_ms, temp_files: job.temp,
        };
        const draft = stageName(job.reportPath);
        try {
          fs.writeFileSync(draft, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
          publishOutputs(outputPlan, [[draft, job.reportPath], [temp, target]], protectedMedia(project), job.abort.signal);
          mark('move');
        } finally { fs.rmSync(draft, { force: true }); }
        job.verify = { ok: verify.ok, fails: verify.fails, unknown: verify.unknown, checks: verify.checks };
        job.sha256 = 'pending';
        try { hashLater(job, target, job.reportPath); } catch (e) { job.sha256 = e.message; }
      } catch (e) {
        ok = false;
        r.log = (r.log || '') + '\n저장 실패: ' + e.message;
        fs.rmSync(temp, { force: true });
        job.verify = { ok: false, error: e.message };
      }
      job.phase = undefined;
    }
    job.finished = true;
    job.ok = ok;
    job.percent = ok ? 100 : job.percent;
    if (ok) speeds.set(speedKind, { encode: job.timings_ms.encode / project.total, post: (Date.now() - job.clock.postStartedAt) / project.total });
    if (!ok) job.log = String(r.log || '').slice(-3000);
    job.proc = undefined;
  })().catch((e) => { Object.assign(job, { finished: true, ok: false, phase: undefined, proc: undefined, log: e.message }); }); // 뜻밖의 파일 오류로 '출력 중'에 멈춰 있지 않게
  return { job, done };
}

// 출력 경로 상태(내보내기 화면 요약): 폴더가 있는지 · 남은 공간 · 같은 이름 파일 · 작업 폴더와 같은 드라이브인지. 읽기만 한다(만들거나 쓰지 않음)
function pathStatus(p, file) {
  if (typeof p !== 'string' || !p.trim()) return { error: '경로가 비어 있습니다.' };
  if (!path.isAbsolute(p)) return { error: '전체 경로(드라이브부터)를 입력하세요.' };
  const target = path.resolve(p), dir = file ? path.dirname(target) : target;
  let dirExists = false;
  try { dirExists = fs.statSync(dir).isDirectory(); } catch {}
  let free = null;
  try { const s = fs.statfsSync(dirExists ? dir : path.parse(dir).root); free = s.bavail * s.bsize; } catch {}
  return { path: target, dir, dir_exists: dirExists, exists: file ? fs.existsSync(target) : undefined, free_bytes: free, same_volume_as_work: path.parse(dir).root.toLowerCase() === path.parse(DATA_DIR).root.toLowerCase() };
}

// ------------------------------------------------------------------ HTTP
const MIME ={ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8' };

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    req.on('error', reject);
    let s = '';
    req.setEncoding('utf8');
    req.on('data', (d) => (s += d));
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch {
        reject(new Error('요청 형식이 올바르지 않습니다.'));
      }
    });
  });
}
function sendFileRange(req, res, file, type) {
  if (!file || !fs.existsSync(file)) return send(res, 404, { error: 'not found' });
  const size = fs.statSync(file).size;
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Number(range[2]) : size - 1;
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
    pipeFile(res, fs.createReadStream(file, { start, end }));
  } else {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
    pipeFile(res, fs.createReadStream(file));
  }
}
// 복구 화면(/restore): engine/을 호출하는 API
// 화면의 '종료'(작업 저장/초기화 뒤): 응답을 보낸 다음 서버를 끈다
// 편집 화면 작업의 저장본(D-165): 바뀔 때마다 화면이 보낸다 — 컴퓨터가 꺼져도 남고, '저장 안 하고 종료'면 비운다
const workStore = createWorkStore(path.join(DATA_DIR, 'work-session.json'));
const restoreApi = createRestoreService({ workDir: DATA_DIR, protectedMedia: libraryFiles, speeds, getShot: liveShot, onExit: () => setTimeout(() => shutdown('종료'), 100), onWork: (save, work) => {
  if (!save) workStore.clear();
  else if (work && !workStore.save(work)) throw new Error('서버에 더 최근의 편집이 있어 저장하지 못했습니다. 현재 작업을 확인하세요.');
} });

// 편집 타임라인의 앞뒤 흔들림 찾기(D-142). 화면이 구간을 기다리는 동안은 쉰다
const edgeShake = createEdgeShakeService({ getShot: liveShot, shotDir, quiet: () => screenQuiet(5000) });
// 싱크/스케치 판정(D-157, 'SYNC/SK 모음')
const clipKind = createClipKindService({ getShot: liveShot, shotDir, ffmpeg: FFMPEG });
// CH5 이후 채널에 소리가 있는지(D-162, 타임라인 음성 줄)
const channelSound = createChannelSoundService({ getShot: liveShot, shotDir, ffmpeg: FFMPEG });
// 타임라인 음성 줄의 파형(D-163)
const channelWave = createWaveService({ getShot: liveShot, shotDir, ffmpeg: FFMPEG });
// 타임라인 클립의 연결 상태(D-163): 끊긴 원본이 다시 보이면 저절로 잇는다
const sourceLinks = createSourceLinks({
  getLib: () => state.lib,
  addDir: (dir, keys) => loadSources([dir], true, keys),
  addFiles: (paths) => loadFiles(paths),
  places: () => [...(settings.sources || []), settings.contentsDir],
  onMoved: () => { settings.sources = state.lib.sources.map((s) => s.dir); saveSettings(settings); },
});
async function checkLinks(body) {
  const r = await sourceLinks.check({ shots: Array.isArray(body.shots) ? body.shots.filter((s) => typeof s?.key === 'string') : [], bare: Array.isArray(body.bare) ? body.bare.filter((b) => typeof b?.name === 'string' && b.frames > 0 && !/[\\/:]/.test(b.name)) : [], restored: Array.isArray(body.restored) ? body.restored.filter((f) => typeof f === 'string' && path.isAbsolute(f)) : [] });
  return { shots: r.shots, restored: r.restored, ...(r.changed && { card: summary() }) };
}

const exportView = () => { const j = state.exportJob; return j && { ...j, proc: undefined, abort: undefined, clock: undefined, remaining_ms: j.finished ? null : exportRemaining(j.clock) }; };
const batchView = () => {
  const b = exportBatch.view();
  if (!b || b.finished || b.phase === 'prepare') return b;
  const j = state.exportJob, on = j && !j.finished && j.origin === 'range'
    ? { elapsed_ms: Date.now() - j.startedAt, remaining_ms: exportRemaining(j.clock), per_frame_ms: j.clock.eta.perFrame(), overhead_ms: overheadMs(j.clock, j.startedAt) } : null;
  return { ...b, remaining_ms: batchRemaining(b.items, on) };
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    // 다른 웹사이트·DNS 재바인딩에서 온 요청 거부(D-150)
    const denied = rejectReason(req.headers, req.method, p);
    if (denied) return send(res, 403, { error: denied, code: 'FORBIDDEN_ORIGIN' });
    // 앱 창 연결(D-152): 화면이 열어 두는 연결. 앱 모드에서 모두 끊기고 5초 지나면 창이 닫힌 것 — 서버도 끝낸다
    if (p === '/api/window' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`retry: 1000\ndata: ${JSON.stringify({ app: APP_MODE })}\n\n`);
      const detach = windowWatch.attach();
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); detach(); });
      return;
    }
    if (await restoreApi(req, res, url)) return;
    // 빈 불러오기 폴더 트리: 드라이브·바로 가기 / 폴더 한 단계
    if (p === '/api/folders/roots' && req.method === 'GET') return send(res, 200, listRoots({ recent: settings.sources || [] }));
    if (p === '/api/folders/drives' && req.method === 'GET') return send(res, 200, { letters: driveLetters() });
    if (p === '/api/folders/list' && req.method === 'GET') return send(res, 200, listDir(url.searchParams.get('dir') || ''));
    if (p === '/api/file-dialog' && req.method === 'POST') {
      const body = await readBody(req);
      if (!['media', 'project'].includes(body.kind)) return send(res, 400, { error: '파일 종류가 올바르지 않습니다.' });
      if (body.multiple) return send(res, 200, { paths: await pickLocalFiles(body.kind) });
      return send(res, 200, { path: await pickLocalFile(body.kind) });
    }
    // 내보내기 저장 폴더 선택(Windows 폴더 선택창). 고른 값은 화면이 /api/settings outDir로 저장 — 바꿀 때까지 유지
    if (p === '/api/folder-dialog' && req.method === 'POST') {
      const body = await readBody(req);
      return send(res, 200, { path: await pickLocalFolder(typeof body.start === 'string' && body.start ? body.start : settings.outDir) });
    }
    // 한 화면(EDIUS식 배치): / 와 /restore 모두 같은 화면
    if (req.method === 'GET' && (p === '/' || p === '/restore' || p.startsWith('/static/'))) {
      const file = path.join(HERE, 'public', p === '/' || p === '/restore' ? 'index.html' : p.slice('/static/'.length));
      if (!file.startsWith(path.join(HERE, 'public'))) return send(res, 403, { error: 'forbidden' });
      return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
    }
    if (p === '/api/work.js' && req.method === 'GET') return send(res, 200, workStore.script(), MIME['.js']);
    if (p === '/api/work' && req.method === 'POST') return send(res, 200, { ok: workStore.save(await readBody(req)) });
    if (p === '/api/state') {
      return send(res, 200, {
        settings,
        card: summary(),
        job: state.job,
        project: state.project,
        exportJob: exportView(),
        exportBatch: batchView(),
        engine: { shotcutDir: SHOTCUT_DIR, ok: fs.existsSync(MELT) },
        rules: RULES,
        voice: voiceStatus(),
      });
    }
    if (p === '/api/progress') {
      return send(res, 200, {
        job: state.job,
        exportJob: exportView(),
        exportBatch: batchView(),
        analysis: state.job && !state.job.finished ? state.analysis : undefined,
        voice: voiceStatus(),
      });
    }
    // 소스 불러오기: { dir, append } — append=true면 기존 목록에 추가
    if ((p === '/api/sources' || p === '/api/card') && req.method === 'POST') {
      const body = await readBody(req);
      return send(res, 200, await loadSources([body.dir || settings.contentsDir], !!body.append, Array.isArray(body.only) && body.only.length ? body.only.map(String) : null));
    }
    if (p === '/api/files' && req.method === 'POST') return send(res, 200, await loadFiles((await readBody(req)).paths));
    if (p === '/api/analyze' && req.method === 'POST') {
      if (!state.lib) throw new Error('먼저 소스를 불러오세요.');
      if (state.job && !state.job.finished) throw new Error('이미 분석 중입니다.');
      const body = await readBody(req);
      // 기본: 아직 분석하지 않은 샷만 (force=true면 전체 다시)
      const ids = body.names?.length ? body.names : state.lib.shots.filter((s) => body.force || !state.analysis[s.id]?.done).map((s) => s.id);
      runAnalysis(ids);
      return send(res, 200, { started: ids.length });
    }
    if (p === '/api/arrange' && req.method === 'POST') return send(res, 200, await arrange(await readBody(req)));
    if (p === '/api/sequence/build' && req.method === 'POST') return send(res, 200, await buildSequence(await readBody(req)));
    if (p === '/api/sequence/clip-kind' && req.method === 'POST') return send(res, 200, await clipKind.kindOf(String((await readBody(req)).name)));
    if (p === '/api/sequence/channel-sound' && req.method === 'POST') return send(res, 200, await channelSound.soundOf(String((await readBody(req)).name)));
    if (p === '/api/sequence/links' && req.method === 'POST') return send(res, 200, await checkLinks(await readBody(req)));
    if (p === '/api/sequence/waveform' && req.method === 'POST') return send(res, 200, await channelWave.waveOf(await readBody(req)));
    if (p.startsWith('/api/sequence/edge-shake/') && req.method === 'POST') { const r = await edgeShake.route(p, await readBody(req)); if (r) return send(res, 200, r); }
    if (p === '/api/sequence/restored' && req.method === 'POST') return send(res, 200, await linkRestoredClip(await readBody(req)));
    // 파일로 연 복구 작업의 원본 → 그 파일 하나로 된 빈 샷 이름들(타임라인 클립에 넣을 대상 찾기)
    if (p === '/api/sequence/shots-for-file' && req.method === 'POST') return send(res, 200, { names: shotsForSource(state.lib?.shots || [], (await readBody(req)).file).map((s) => s.id) });
    if (p === '/api/open-project' && req.method === 'POST') {
      if (!state.project) throw new Error('타임라인이 없습니다.');
      launchShotcut(state.project.path);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/preview' && req.method === 'POST') {
      const body = await readBody(req);
      const shot = liveShot(body.name);
      if (!shot) throw new Error('샷이 없습니다.');
      const kind = state.analysis[shot.id]?.isSync ? 'sync' : 'sketch';
      const { mltPath } = await shotForTimeline(shot, kind, { noise: false });
      launchShotcut(mltPath);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/export' && req.method === 'POST') return send(res, 200, await startExport(await readBody(req)));
    if (p === '/api/export/batch' && req.method === 'POST') return send(res, 200, await exportBatch.start(await readBody(req)));
    if (p === '/api/path-status' && req.method === 'POST') {
      const b = await readBody(req);
      const status = pathStatus(b.path, !!b.file);
      if (b.planMxf && !status.error) {
        const plan = preflightExport(b.path, { overwrite: true });
        status.approval = outputApproval(plan);
        status.existing = plan.filter((p) => p.stamp).map((p) => p.file);
      }
      return send(res, 200, status);
    }
    if (p === '/api/presets' && req.method === 'GET') return send(res, 200, await presetsView());
    if (p === '/api/presets/save' && req.method === 'POST') return send(res, 200, await savePreset(await readBody(req)));
    if (p === '/api/presets/delete' && req.method === 'POST') {
      const id = String((await readBody(req)).id || '');
      if (id === DEFAULT_PRESET.id) throw new Error('기본 프리셋은 지울 수 없습니다.');
      settings.presets = (settings.presets || []).filter((x) => x.id !== id);
      if (settings.presetId === id) settings.presetId = DEFAULT_PRESET.id;
      saveSettings(settings);
      return send(res, 200, await presetsView());
    }
    if (p === '/api/presets/select' && req.method === 'POST') {
      const id = String((await readBody(req)).id || '');
      if (!presetById(id)) throw new Error('없는 프리셋입니다.');
      settings.presetId = id;
      saveSettings(settings);
      return send(res, 200, await presetsView());
    }
    if (p === '/api/export/cancel' && req.method === 'POST') {
      const { requestId } = await readBody(req);
      if (requestId && state.exportJob?.requestId !== requestId) return send(res, 200, { ok: false });
      if (!requestId) exportBatch.cancel();
      state.exportJob?.proc?.kill();
      state.exportJob?.abort?.abort();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      for (const k of ['phrases', 'phrase', 'dateOn', 'outDir', 'hdrStrength', 'voiceAmount', 'cameraName']) if (k in body) settings[k] = body[k];
      saveSettings(settings);
      return send(res, 200, settings);
    }
    if (p === '/api/reveal' && req.method === 'POST') {
      const body = await readBody(req);
      const target = body.path && fs.existsSync(body.path) ? body.path : settings.outDir;
      spawn('explorer.exe', [fs.statSync(target).isDirectory() ? target : `/select,${target}`], { detached: true, windowsHide: false }).unref(); // 탐색기 창은 보여야 함
      return send(res, 200, { ok: true });
    }
    // 음성 비교 듣기: /api/audio/<샷>?kind=orig|restored  (restored = CH1에 들어갈 복구 음성)
    const audio = p.match(/^\/api\/audio\/([A-Za-z0-9]+)$/);
    if (audio && state.lib) {
      const shot = liveShot(audio[1]);
      if (!shot) return send(res, 404, { error: 'not found' });
      await prepareFileAudio(shot, shotDir(shot), FFMPEG);
      const a = state.analysis[shot.id];
      const chs = voiceChannelsFor(shot, a);
      let file;
      if (url.searchParams.get('kind') === 'restored') {
        if (!voice.available()) return send(res, 404, { error: 'DeepFilterNet 없음' });
        file = await voiceBus(shot, a, settings.voiceAmount, true);
      } else {
        file = await originalPreview(shot, chs[0] ?? 0);
      }
      if (!file) return send(res, 500, { error: '음성 준비 실패' });
      return sendFileRange(req, res, file, 'audio/wav');
    }
    if (p === '/api/browse' && req.method === 'POST') return send(res, 200, await browseFolder((await readBody(req)).dir));
    // 소스 브라우저 썸네일: /api/browse/thumb?dir=…&id=… (빈과 같은 캐시 — 샷 key 기준)
    if (p === '/api/browse/thumb' && req.method === 'GET') {
      const shot = browseCache.get(path.resolve(url.searchParams.get('dir') || '.'))?.lib.shot(url.searchParams.get('id') || '');
      const f = shot && (await thumbnail(shot));
      return sendFileRange(req, res, f, f?.toLowerCase().endsWith('.bmp') ? 'image/bmp' : 'image/jpeg');
    }
    const icon = p.match(/^\/api\/icon\/([A-Za-z0-9]+)$/);
    if (icon && state.lib) {
      const shot = liveShot(icon[1]);
      const f = shot && (await thumbnail(shot));
      return sendFileRange(req, res, f, f?.toLowerCase().endsWith('.bmp') ? 'image/bmp' : 'image/jpeg');
    }
    // 복구 결과가 연결된 클립의 재생(표시 전용 프록시 규칙은 원본과 같다). ?shot=<샷> = 음성만 복구한 결과: 영상은 그 샷 프록시, 음성은 복구 파일
    const rproxy = p.match(/^\/api\/restored-proxy\/([0-9a-f]{16})$/);
    if (rproxy) {
      const f = restoredFiles[rproxy[1]], audioOnly = url.searchParams.get('shot');
      const shot = audioOnly ? liveShot(audioOnly) : null;
      const delay = Number(url.searchParams.get('delay') || 0); // 음성만 구간 결과의 늦출 표본 수(D-119)
      if (!(Number.isInteger(delay) && delay >= 0 && delay < 48000 * 86400 * 4)) return send(res, 400, { error: 'delay가 올바르지 않습니다.' });
      const pair = monitorPair(url), of = pair && !audioOnly ? liveShot(url.searchParams.get('of')) : null;
      const disp = f && fs.existsSync(f) && (!pair || shot || of) && (audioOnly ? shot && restoredPreview(shot, f, false, rproxy[1], delay, pair) : restoredPreview(of, f, true, rproxy[1], 0, pair));
      return await serveProxy(req, res, disp || null, path.join(DATA_DIR, 'preview'), { ffmpeg: FFMPEG, ffprobe: FFPROBE });
    }
    const proxy = p.match(/^\/api\/proxy\/([A-Za-z0-9]+)$/);
    // 브라우저가 못 여는 형식(ProRes·10bit 4:2:2 등)이면 미리보기용 H.264를 만들어 보낸다(표시 전용)
    if (proxy && state.lib) {
      const shot = monitorShot(liveShot(proxy[1]), url.searchParams.get('src') === 'orig', monitorPair(url));
      res.once('close', hashGate.hold()); // 재생할 것을 만드는 동안 원본 확인·미리 준비는 쉰다(D-132)
      return await serveProxy(req, res, shot, path.join(DATA_DIR, 'preview'), { ffmpeg: FFMPEG, ffprobe: FFPROBE });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (res.headersSent) return res.destroy(); // 보내던 중에 원본이 사라졌다(카드를 뺌, D-163)
    send(res, e.code === 'EXISTS' ? 409 : 400, { error: e.message, code: e.code, target: e.target, approval: e.approval });
  }
});

// 화면 열기: 앱 모드면 독립된 창(이 앱 전용 Edge 프로필), 아니면(또는 Edge·Chrome이 없으면) 기본 브라우저 탭
let appWindow = null;
const openTab = (url) => spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); // cmd 터미널은 숨김(브라우저는 뜸)
// keep = 서버가 곧 끝나도 창은 남긴다(이미 떠 있는 서버의 창). Node는 Windows에서 자식 프로세스를 자기 작업 개체에 넣어
// 서버가 끝나면 함께 끝내므로, 그때만 떼어서(detached) 연다. 평소에는 함께 끝나는 편이 맞다(서버가 죽으면 창도 닫힘)
function openScreen(url, { keep = false } = {}) {
  const browser = APP_MODE ? findBrowser() : null;
  if (!browser) {
    if (APP_MODE) console.error('Edge·Chrome을 찾지 못해 기본 브라우저로 엽니다(창을 닫아도 서버는 계속 돕니다).');
    return openTab(url);
  }
  appWindow = spawn(browser, appWindowArgs(url, path.join(DATA_DIR, 'window')), { stdio: 'ignore', detached: keep, windowsHide: false });
  if (keep) appWindow.unref();
  appWindow.on('error', (e) => { console.error(`앱 창을 열지 못했습니다(${e.message}) — 기본 브라우저로 엽니다.`); openTab(url); });
  console.log(`앱 창: ${browser}`);
}
// 창을 닫으면(앱 모드): 출력 중이면 멈추고, 미리보기 작업자(ffmpeg)를 닫고 끝낸다.
// 저장 여부는 닫기 전에 화면이 묻는다(D-165). 묻지 못하고 꺼지면 타임라인은 마지막 모습 그대로 남는다
let closing = false;
async function shutdown(reason) {
  if (closing) return;
  closing = true;
  console.log(`${reason} — 서버를 끝냅니다.`);
  exportBatch.cancel();
  if (state.exportJob && !state.exportJob.finished) { try { state.exportJob.abort?.abort(); state.exportJob.proc?.kill(); } catch {} }
  await Promise.race([restoreApi.close().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
  process.exit(0);
}
const windowWatch = createWindowWatch({ graceMs: 5000, onClosed: () => { if (APP_MODE) shutdown('앱 창이 닫혔습니다'); } });
process.on('exit', () => { try { appWindow?.kill(); } catch {} });

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}/`;
  if (PORT !== PORT_FIRST) console.log(`포트 ${PORT_FIRST}를 다른 프로그램이 쓰고 있어 ${PORT}로 열었습니다.`);
  console.log(`DISTILL: ${url}`);
  console.log(`엔진: ${SHOTCUT_DIR}`);
  if (EMBEDDED) console.log(`NRS_READY http://127.0.0.1:${PORT}/`);
  else if (!argv.includes('--no-open')) openScreen(url);
});
// 포트를 누가 쓰는지: 이 앱이면(/api/state에 engine) 이미 실행 중 — 그 화면을 연다. 다른 프로그램이면 다음 포트
async function isThisApp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(1500) });
    return 'engine' in (await r.json());
  } catch { return false; }
}
server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE') {
    if (!EMBEDDED && await isThisApp(PORT)) {
      if (!argv.includes('--no-open')) openScreen(`http://localhost:${PORT}/`, { keep: true });
      console.log(`이미 실행 중입니다: http://localhost:${PORT}/`);
      // 앱 모드: 방금 연 창은 이미 떠 있는 서버의 창이다 — 닫지 않고 코드 3으로 알린다(실행 파일이 그 창이 닫힐 때까지 기다림)
      if (APP_MODE && appWindow) { appWindow = null; process.exit(3); }
      process.exit(0);
    }
    if (!PORT_FIXED && PORT < PORT_FIRST + 10) { PORT += 1; server.listen(PORT, '127.0.0.1'); return; }
    console.error(`포트 ${PORT}를 다른 프로그램이 쓰고 있습니다. --port 또는 NRS_PORT로 다른 포트를 지정하세요.`);
    process.exit(1);
  }
  throw e;
});
