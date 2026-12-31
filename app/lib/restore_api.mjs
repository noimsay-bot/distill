// 복구 화면(public/restore.html)용 API — 모든 처리는 engine/을 그대로 호출한다(CLI와 같은 코드, DEVELOPMENT_SPEC F-01).
// 상태: 열린 프로젝트 1개(메모리) + 저장 경로 + 렌더 작업 1개.
//
//   GET  /api/restore/state                       현재 프로젝트·저장 경로·작업 상태
//   POST /api/restore/inspect  {path}             미디어 정보(ffprobe)
//   POST /api/restore/new      {path, name}       새 프로젝트(원본 SHA-256 계산)
//   POST /api/restore/new-shot {name, range?: {in, out}}  range = 타임라인에서 자른 샷 프레임 [in, out) — 열 수 있으면 그 구간만(D-178)
//                              {name}             빈(P2·카메라 폴더)의 샷으로 새 프로젝트(작업용 묶음 파일 + 원본 출처 SHA-256)
//   POST /api/restore/open     {file}             프로젝트 열기 + 원본 확인(SHA-256)
//   POST /api/restore/validate                    원본 확인(SHA-256)
//   POST /api/restore/save     {file?}            저장(임시 파일 → 원자적 이동)
//   POST /api/restore/filter   {id, enabled, params}  효과 설정(음성·인물 노출·화이트밸런스·영상 노이즈)
//   POST /api/restore/mask     {id, type, keyframes} | {id, remove:true}  마스크 설정(face1 = 인물 노출, wb1/wb2 = WB 영역)
//   POST /api/restore/neutral  {frame, x, y}      회색 지점 → 화이트밸런스 값 제안
//   POST /api/restore/preview  {start, duration}  미리듣기 3종 생성 + 파형
//   GET  /api/restore/audio/(orig|processed|removed)  — preview를 inline으로 부르면 파일 없이 응답에 표본이 함께 온다(sendPcm)
//   GET  /api/restore/video                       원본 영상 재생용(브라우저가 못 여는 형식이면 표시 전용 H.264 프록시)
//   POST /api/restore/frame    {frame}            프레임 1장 원본/보정 미리보기(지속 작업자·캐시, D-085)
//   POST /api/restore/pv-build {start_frame, end_frame, max_width}  재생용 보정 미리보기 영상(작업 구간, 렌더와 같은 영상 효과 체인, D-094)
//   GET  /api/restore/pv-video?k=<key>             그 영상(H.264, 표시 전용, 음성 없음)
//   POST /api/restore/scope    {src, kind}        마지막 프레임의 스코프 하나(보일 때만 계산)
//   GET  /api/restore/perf                        미리보기 캐시·작업자 계측
//   POST /api/restore/timestamps                 VFR 프레임별 재생 시각(파일 시작 기준 초)
//   GET  /api/restore/image/(orig|orig_geom|processed|matte|<orig|processed>_<waveform|parade|vectorscope|histogram>)  orig_geom = 흔들림 보정과 같은 기하 변환만 한 원본(분할 비교용)
//   POST /api/restore/auto     {tool, frame, channels?}  자동 복구 값 제안(audio | stems | expo | dn | wb)
//   POST /api/restore/colorkey {frame, x, y}     고른 지점 색 → 색상 범위 키 제안
//   POST /api/restore/overview                    타임라인용 전체 음성 파형 + 썸네일(표시 전용)
//   GET  /api/restore/thumb/<n>
//   POST /api/restore/render   {output, removed?, overwrite?, range?: {in, out}}  range = 원본 프레임 [in, out)만 렌더(D-107)
//                              {intermediate: true, range?}  정제본 출력용 복구 결과(D-148): 출력 경로는 서버가 작업 폴더에 정한다
//   POST /api/restore/cancel
//
// 작업 목록(여러 파일을 불러와 누적, 파일마다 자기 복구 설정을 가진다 — 화면에서는 프로젝트 파일 대신 이것을 쓴다):
//   POST /api/restore/add      {paths}            파일 여러 개를 목록에 더한다(이미 있으면 건너뜀). 처음 더한 파일을 연다
//   POST /api/restore/select   {index}            목록의 다른 파일로 전환(SHA-256 다시 계산하지 않음)
//   POST /api/restore/remove   {index}            목록에서 파일 하나 빼기(원본·렌더 결과는 그대로)
//   POST /api/restore/session/save               작업 목록 전체 저장 → 다음 실행 때 이어서
//   POST /api/restore/exit     {save, work, force} 저장(save=true) 또는 초기화(저장본 삭제) 뒤 서버 종료. work = 편집 화면 작업(D-165), force = 렌더 중이면 멈추고
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CHANNEL_KEYS, isAudioActive, needsFullContext, validateAudioParams } from '../../engine/audio.mjs';
import { validateExposureParams, validateMask } from '../../engine/exposure.mjs';
import { inspect, inspectSource, videoTimestamps } from '../../engine/media_io.mjs';
import { createAudioPreviewClient } from '../../engine/preview.mjs';
import { addSource, createProject, loadProject, saveProject, validateProject } from '../../engine/project_store.mjs';
import { planOutputs } from '../../engine/output_guard.mjs';
import { renderProjectIsolated, reusableRender } from '../../engine/render.mjs';
import { DFN_VERSION, verifyDeepFilter } from '../../engine/separation.mjs';
import { EngineError, requireTool } from '../../engine/tools.mjs';
import { createEta, exportRemaining } from './eta.mjs';
import { holdSegs, screenBusy, screenQuiet } from './proxy_segments.mjs';
import { holdDisk } from './disk_turn.mjs';
import { cutRange, hashGate, originSha, sha256WithProgress, shotWorkingSource, warmP2Audio } from './restore_source.mjs';
import { autoAudio, autoDenoise, autoExposure, autoStems, autoWb } from '../../engine/auto.mjs';
import { autoDefects } from '../../engine/substitute.mjs';
import { autoSpeakers } from '../../engine/speakers.mjs';
import { autoBursts } from '../../engine/bursts.mjs';
import { buildOverview } from '../../engine/overview.mjs';
import { stabPlan, measureWbReference, suggestColorKey, suggestNeutral } from '../../engine/video_render.mjs';
import { createFramePreviewClient } from '../../engine/frame_client.mjs';
import { validateDenoiseParams } from '../../engine/denoise.mjs';
import { validateWbParams } from '../../engine/whitebalance.mjs';
import { STAB_ANALYSIS_VERSION, analyzeShake, planStabilization, suggestStab, validateStabParams } from '../../engine/stabilize.mjs';
import { decodeFrame, displaySize, frameInterlace, isVideoChainActive } from '../../engine/video_render.mjs';
import { autoFaceMask, detectHeads, faceDetectorAvailable, headTap } from '../../engine/face.mjs';
import { isStabV2, maskTopFn, planStabilizationV2 } from '../../engine/stabilize_v2.mjs';
import { magicWand } from '../../engine/wand.mjs';
import { browserPlayable, serveProxy } from './browser_proxy.mjs';
import { capCacheSoon } from './cache_cap.mjs';
import { CHAIN_PREVIEW_VERSION, chainPreviewDisplayFilter, renderChainPreviewIsolated } from '../../engine/chain_preview.mjs';

// 새로 여는 복구 프로젝트의 원본 추가: 음성 복구 '처리할 채널'을 비워 둔다(D-128 — 사용자가 채널을 고르기 전에는
// 어느 채널에도 적용하지 않음 = 원본 그대로). 엔진 규칙은 channels 없음 = 모든 채널이므로, 예전에 저장한 프로젝트는 그대로 둔다
async function addFreshSource(proj, file, known) {
  const added = await addSource(proj, file, known);
  proj.clips.at(-1).filters.find((f) => f.id === 'audio_restore').params.channels = [];
  return added;
}
const IMPLEMENTED = new Set(['audio_restore', 'masked_exposure', 'white_balance', 'video_denoise', 'stabilize']);
const VIDEO_FILTERS = new Set(['masked_exposure', 'white_balance', 'video_denoise', 'stabilize']);
// 모노 설정도 채널별 설정과 같은 항목을 받는다. 예전 공통 substitute는 해제만 허용한다.
const AUDIO_KEYS = ['algorithm', 'channels', 'channel_params', ...CHANNEL_KEYS];
const EXPOSURE_KEYS = ['algorithm', 'ev', 'shadows', 'midtones', 'contrast', 'saturation', 'feather', 'expand', 'mix', 'relight', 'skin_mask', 'shading', 'highlight', 'target_pct', 'max_ev', 'assume_transfer', 'region_mode', 'region_frame', 'reference_frame', 'adaptation_sec'];
const MASK_IDS = new Set(['face1', 'wb1', 'wb2', 'head1']); // head1: 흔들림 헤드룸 보호 영역(D-077)
// 효과별로 화면에서 바꿀 수 있는 값과 검사
const PARAM_RULES = {
  audio_restore: [AUDIO_KEYS, validateAudioParams],
  masked_exposure: [EXPOSURE_KEYS, validateExposureParams],
  white_balance: [['algorithm', 'temperature', 'tint', 'assume_color', 'regions', 'reference', 'look', 'strength', 'person'], validateWbParams],
  video_denoise: [['algorithm', 'strength', 'chroma', 'spatial', 'temporal_radius', 'mix'], validateDenoiseParams],
  stabilize: [['algorithm', 'mode', 'smoothing', 'max_crop', 'vertical', 'exclude_ranges', 'headroom_protect', 'auto_intent', 'heads_absent'], validateStabParams],
};

function readJson(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('error', reject);
    req.on('data', (d) => (s += d));
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch {
        reject(new EngineError('BAD_JSON', '요청 형식이 올바르지 않습니다.', 2));
      }
    });
  });
}
// 미리듣기 결과와 표본을 한 응답으로(D-133): [JSON 길이 u32 LE][JSON, 4바이트 단위로 빈칸 채움][채널별 float32 — orig 전부, processed는 원음과 다른 채널만]
// 설명의 planes = [{ kind, channel }…] 순서대로, 길이는 모두 samples
function sendPcm(res, { pcm, ...preview }) {
  const list = ['orig', 'processed'].flatMap((kind) => pcm[kind].map((x, channel) => ({ kind, channel, x })).filter((p) => p.x));
  let head = Buffer.from(JSON.stringify({ preview, planes: list.map(({ kind, channel }) => ({ kind, channel })) }));
  head = Buffer.concat([head, Buffer.alloc((4 - (head.length % 4)) % 4, 0x20)]);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(head.length);
  const body = [len, head, ...list.map((p) => Buffer.from(p.x.buffer, p.x.byteOffset, p.x.byteLength))];
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.reduce((n, b) => n + b.length, 0), 'Cache-Control': 'no-store' });
  for (const b of body) res.write(b);
  res.end();
}
function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function sendWav(req, res, file) {
  if (!fs.existsSync(file)) return sendJson(res, 404, { error: '미리듣기를 먼저 만드세요.', code: 'NO_PREVIEW' });
  res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}
// 영상 파일 보내기(브라우저 탐색용 Range 지원)
function sendRange(req, res, file, type) {
  const size = fs.statSync(file).size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (!m) {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
    return fs.createReadStream(file).pipe(res);
  }
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  if (!(start <= end) || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
  res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
  fs.createReadStream(file, { start, end }).pipe(res);
}
const absPath = (p, what) => {
  if (typeof p !== 'string' || !p.trim()) throw new EngineError('BAD_PARAM', `${what} 경로를 입력하세요.`, 2);
  const s = p.trim().replace(/^"(.*)"$/, '$1');
  if (!path.isAbsolute(s)) throw new EngineError('BAD_PARAM', `${what}는 전체 경로(예: D:\\취재\\a.mxf)로 입력하세요.`, 2);
  return path.resolve(s);
};

// 미리듣기 파형(약 140KB)·타임라인 개요(약 100KB)는 바꾸는 경로에서만 보낸다. 다른 응답(스크럽 중 프레임마다 등)에서는 빼서
// 매번 수백 KB를 만들고 해석하지 않게 한다 — 화면은 빠진 값을 이전 값 그대로 둔다.
// 진행률 확인 같은 반복 조회는 /api/restore/state?light=1
// 흔들림 분석 기록(프레임마다 값 — 35분이면 8MB)은 프레임을 옮길 때마다 보내지 않는다(D-131). 화면은 분석이 있는지만 쓴다
const slimProject = (proj) => proj && { ...proj, clips: proj.clips.map((c) => ({ ...c, filters: c.filters.map((x) => (x.params?.analysis?.motion ? { ...x, params: { ...x.params, analysis: { ...x.params.analysis, motion: undefined, heads: undefined, cut_kind: undefined } } } : x)) })) };
const FULL_VIEW = new Set(['/api/restore/state', '/api/restore/preview', '/api/restore/overview', '/api/restore/new', '/api/restore/new-shot', '/api/restore/open', '/api/restore/add', '/api/restore/select', '/api/restore/remove', '/api/restore/exit']);

// 샷의 카메라 프록시(한 파일, 브라우저가 바로 재생, 원본과 길이 같음)
async function displayProxy(shot, info) {
  const p = shot.proxy;
  if (!p || (shot.partProxies && shot.partProxies.length > 1) || !fs.existsSync(p) || shot.video.some((v) => path.resolve(v.file) === path.resolve(p))) return null;
  try {
    const pi = await inspect(p);
    const ok = pi.video[0] && ['h264'].includes(pi.video[0].codec) && Math.abs((pi.duration || 0) - (info.duration || 0)) <= 0.5;
    return ok ? p : null;
  } catch { return null; }
}

// 원본별 캐시 이름: 열 때 정한 key(D-054, 해시를 미룬 원본), 없으면(예전 저장본) SHA-256 앞 16자
const srcKey = (s) => s.key || s.sha256.slice(0, 16);

// getShot(name): 빈의 샷(라이브러리 내부 구조) 또는 null
export function createRestoreService({ workDir, protectedMedia = () => [], getShot = () => null, onExit = () => {}, onWork = () => {}, speeds = { get: () => null, set: () => {} } }) {
  const st = { info: null, project: null, file: null, dirty: false, validation: null, preview: null, frame: null, job: null, abort: null, stabJob: null, stabAbort: null, faceJob: null, faceAbort: null };
  // 작업 목록: 항목마다 {project, info, file, dirty, validation}. ws.active 항목이 지금 화면에 열린 파일이다.
  const ws = { items: [], active: -1, dirty: false, saved_at: null };
  const openFiles = () => ws.items.flatMap(({ project, file }) => [
    file, ...project.sources.flatMap((s) => [s.path, s.audio?.path, ...(s.origin || []).map((o) => o.path)]),
  ]).filter(Boolean);
  const sessionFile = path.join(workDir, 'restore-session.json');
  const previewDir = path.join(workDir, 'restore-preview');
  const frameDir = path.join(workDir, 'restore-frame');
  // 정지 프레임 미리보기: 메인 스레드 밖 작업자 하나 + 원본 프레임·분석·결과 캐시(D-085). 그림은 메모리에만(디스크에 쓰지 않음)
  const framePv = createFramePreviewClient();
  // 미리듣기: 지속 작업자 하나(음성 시간축·원본 PCM·처리 결과 재사용, D-087)
  const audioPv = createAudioPreviewClient();
  // 이어 듣기의 다음 창은 둘째 작업자에서 — 지금 들을 창과 동시에 만들고, 옮겼을 때 다음 창 처리가 새 자리를 막지 않는다(D-131)
  const audioNext = createAudioPreviewClient({ budgetBytes: 128 * 1048576 });
  let audioMain = Promise.resolve(), nextAsked = 0, mainAsked = null;
  let frameImages = null, frameScopes = {}, frameKey = null, lastFrameTimings = null; // frameKey: 마지막 프레임의 작업자 결과 키(스코프 대상 확인)
  let frameTiming = null;
  const requireProject = () => {
    if (!st.project) throw new EngineError('NO_PROJECT', '먼저 파일을 열거나 프로젝트를 여세요.', 2);
    return st.project;
  };
  const workspaceView = () => ({ active: ws.active, dirty: ws.dirty, saved_at: ws.saved_at, items: ws.items.map((it) => ({ path: it.project.sources[0].path, name: it.project.project_name, effects: it.project.clips[0].filters.filter((x) => x.enabled).map((x) => x.id) })) });
  // 학습형 음성 분리 엔진(연구용, D-073): 있는지·검증한 배포본인지 한 번 확인해 화면에 알린다(없으면 분리를 켜도 미리듣기·렌더가 거부)
  const sepCap = { available: false, checking: true, message: '확인 중' };
  verifyDeepFilter().then((v) => Object.assign(sepCap, { available: true, checking: false, message: `${DFN_VERSION} · SHA-256 ${v.sha256.slice(0, 12)}… 확인` }), (e) => Object.assign(sepCap, { available: false, checking: false, code: e.code, message: e.message }));
  // 예상 남은 시간(D-160): 영상 처리·인코드 단계에서 잰 속도. 그 앞(원본 확인·음성 처리)은 끝날 때를 잴 수 없어 null.
  // mxf_ms = 이어질 MXF 인코드(화면의 'MXF 파일' 출력)를 지난번 속도로 어림한 값
  const jobView = (j) => {
    if (!j) return j;
    const mxf = speeds.get('restore'), n = j.clock?.frames;
    return { ...j, clock: undefined, remaining_ms: j.finished || !j.clock?.eta ? null : exportRemaining(j.clock), mxf_ms: mxf && n ? n * (mxf.encode + mxf.post) : null };
  };
  // 목록에서 A → B → A로 돌아와도 예전 분석을 적용하지 않는다. 저장 파일에는 넣지 않는다.
  let clipEpoch = 0, audioRevision = 0, videoRevision = 0;
  const checkVideoTarget = (body) => {
    if ((body.clipEpoch != null && body.clipEpoch !== clipEpoch) ||
        (body.videoRevision != null && body.videoRevision !== videoRevision))
      throw new EngineError('STALE', '클립이나 영상 설정이 바뀌어 요청을 적용하지 않았습니다.', 2);
  };
  const checkAudioTarget = ({ clipEpoch: epoch, audioRevision: rev }) => {
    if ((epoch != null && epoch !== clipEpoch) || (rev != null && rev !== audioRevision))
      throw new EngineError('STALE', '클립이나 음성 설정이 바뀌어 이전 요청을 적용하지 않았습니다.', 2);
  };
  const view = () => ({ clipEpoch, audioRevision, videoRevision, capabilities: { separation: sepCap }, opening: st.opening || null, workspace: workspaceView(), hashing: hashView(st.project), info: st.info, project: st.project, file: st.file, dirty: st.dirty, validation: st.validation, job: jobView(st.job), pv: st.pv && { ...st.pv, file: undefined }, stabJob: st.stabJob, faceJob: st.faceJob, preview: st.preview && { ...st.preview, files: undefined }, frame: st.frame && { ...st.frame, files: undefined }, overview: st.overview && { ...st.overview, thumbs: st.overview.thumbs.map((t) => ({ index: t.index, time: t.time })) } });
  const overviewDir = path.join(workDir, 'restore-overview');
  // 같은 원본의 개요는 한 번만 만들고 나눠 쓴다(D-131): 화면을 다시 열거나 파일을 오가면 요청이 겹쳐, 14GB 파일 전체를 읽는 일이 2~3벌 동시에 돌았다
  const overviews = new Map(); // srcKey → Promise(개요)
  function overviewOf(proj, info) {
    const k = srcKey(proj.sources[0]);
    if (!overviews.has(k)) overviews.set(k, buildOverview(proj.sources[0], info, srcDir(overviewDir, proj), { turn: async () => { await hashGate.turn(); await screenQuiet(); } }).catch((e) => { overviews.delete(k); throw e; }));
    return overviews.get(k).then((o) => { if (o.thumbs.every((t) => fs.existsSync(t.file))) return o; overviews.delete(k); return overviewOf(proj, info); });
  }
  // 파일을 빠르게 바꾸면 이전 파일의 미리보기가 아직 쓰는 중일 수 있다(Windows EPERM) — 지우기는 최선만, 결과는 다음 생성이 덮어쓴다
  const rmQuiet = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 }); } catch {} };
  const srcDir = (dir, proj) => path.join(dir, srcKey(proj.sources[0])); // 파일마다 따로 써서 빠른 전환 때 섞이지 않게

  // ---- 원본 SHA-256 확인을 열기 뒤로(D-054) ----
  // 열기는 해시를 기다리지 않고 바로 화면을 보이고, 해시는 뒤에서 읽는다(P2 카드 초당 약 90MB — 2분 클립이면 10초 넘게 걸렸다).
  // 렌더·흔들림 분석·저장·종료 저장은 확인이 끝날 때까지 기다리고, 실패하거나 그사이 원본이 바뀌었으면 거부한다(fail closed).
  // 확인 전에는 sources[0].sha256 = null(자리표시자 없음). 캐시 폴더·표시 영상 이름은 해시 대신 key(열 때 경로·크기·시각)로 정해 확인 뒤에도 그대로.
  const hashJobs = new Map(); // project → { progress, done, error, promise }
  const hashView = (proj) => { const j = proj && hashJobs.get(proj); return j ? { progress: j.progress, done: j.done, error: j.error } : null; };
  const setValidation = (proj, v) => {
    const val = { ...v, checked_at: new Date().toISOString() };
    if (st.project === proj) st.validation = val;
    const it = ws.items.find((x) => x.project === proj);
    if (it) it.validation = val;
  };
  // work(onFraction) → 끝나면 프로젝트에 값을 채우는 Promise. 끝나면 확인 결과(validation)를 바꾼다
  function startHashJob(proj, work) {
    const job = { progress: 0, done: false, error: null };
    job.promise = work((f) => (job.progress = f)).then(
      (v) => { job.done = true; job.progress = 1; setValidation(proj, v || { ok: true, issues: [] }); if (!v || v.ok) hashJobs.delete(proj); else job.error = { code: v.issues[0].code, message: v.issues[0].message }; },
      (e) => { job.done = true; job.error = { code: e.code || 'HASH_FAILED', message: e.message }; setValidation(proj, { ok: false, issues: [{ code: job.error.code, source_id: proj.sources[0].id, message: `원본 SHA-256 확인 실패: ${e.message}` }] }); });
    hashJobs.set(proj, job);
    return job;
  }
  async function ensureHashed(proj) {
    const job = hashJobs.get(proj);
    if (!job) return;
    await hashGate.urgent(job.promise);
    if (job.error) throw new EngineError(job.error.code, `원본 확인(SHA-256)이 통과하지 않아 진행할 수 없습니다: ${job.error.message}`, 4);
  }
  const ensureAllHashed = () => hashGate.urgent(Promise.all(ws.items.map((it) => hashJobs.get(it.project)?.promise)));
  // 새로 연 원본의 해시가 끝났을 때: 그사이 원본 크기·수정 시각이 바뀌지 않았는지 보고 값을 채운다
  const stillSame = (s) => { try { const x = fs.statSync(s.path); return x.size === s.size && Math.round(x.mtimeMs) === Math.round(s.mtime_ms); } catch { return false; } };
  function deferSourceHash(proj, src, work) {
    return startHashJob(proj, async (onF) => {
      const delay = Number(process.env.NRS_TEST_HASH_DELAY_MS) || 0; // 시험 전용: 확인이 늦게 끝나는 경우를 재현
      if (delay) await new Promise((r) => setTimeout(r, delay));
      const r = await work(onF);
      if (!stillSame(src)) return { ok: false, issues: [{ code: 'SOURCE_CHANGED', source_id: src.id, message: `원본 확인 중에 원본이 바뀌었습니다: ${src.path}` }] };
      if (r.sha256) src.sha256 = r.sha256;
      if (r.origin) src.origin = r.origin;
      proj.history.push({ at: new Date().toISOString(), action: 'source_hashed', source_id: src.id, sha256: src.sha256, deferred: true });
      return { ok: true, issues: [] };
    });
  }
  const statKeyOf = (file) => { const x = fs.statSync(file); return crypto.createHash('sha256').update(`${path.resolve(file)}|${x.size}|${Math.round(x.mtimeMs)}`).digest('hex').slice(0, 16); };
  const resetPreview = () => {
    clipEpoch++;
    audioRevision = videoRevision = 0;
    st.overview = null; // 개요(파형·썸네일)는 파일 항목에 기억해 두므로 지우지 않는다
    st.preview = null;
    st.frame = null;
    frameImages = null; frameScopes = {}; frameKey = null;
    audioPv.cancel();
    audioNext.cancel(); nextAsked++;
    st.previewNext = null;
    resetPv();
    framePv.reset().catch(() => {}); // 이전 파일의 진행 중 미리보기·디코더(ffmpeg)를 끊는다(캐시는 상한 안에서 그대로 — 원본 식별 키가 달라 섞이지 않음)
    rmQuiet(previewDir);
    rmQuiet(frameDir);
  };
  // ---- 재생용 보정 미리보기 영상(D-094) ----
  // 작업 구간 + 영상 효과·마스크 + 원본 + 표시 폭이 같으면 같은 영상(key). 다르면 이전 만들기를 끊고 새로 만든다.
  // 만드는 동안·실패 시 화면은 원본을 보정본처럼 보이지 않는다(상태만 표시). 원본·프로젝트·렌더 결과에는 쓰지 않는다
  const pvDir = path.join(workDir, 'restore-pv');
  // 길이 제한 없음(D-112): 작업 구간을 약 5초 조각으로 나눠, 화면이 재생·찾는 위치의 조각부터 한 작업자에서 이어 만든다(한 번에 최대 PV_BATCH 조각 —
  // 보지 않는 먼 곳까지 계산하지 않게). 다 만든 조각은 효과가 같으면 다시 쓰고, 화면은 조각을 MediaSource로 이어 붙인다(seg_player.js).
  // 아직 없는 조각을 달라고 하면 그 조각부터 다시 만든다(진행 중이던 만들기는 끊고, 끝난 조각은 그대로).
  const PV_SEG_SEC = 5, PV_BATCH = 6;
  let pvRun = null; // { pv(화면에 보내는 상태), snapshot, dir, N, ready: Set, waiters: Map(조각 → [{resolve, reject}]), builder, prepared }
  function resetPv() {
    const run = pvRun;
    pvRun = null;
    st.pv = null;
    if (run) { run.builder?.ac.abort(); for (const ws of run.waiters.values()) for (const w of ws) w.reject(new EngineError('STALE', '보정 영상이 바뀌었습니다.', 2)); run.waiters.clear(); }
  }
  const pvSegFile = (run, i) => path.join(run.dir, `${run.pv.key}_${i}.mp4`);
  function pvBuild(run, from) {
    const { pv, N } = run;
    let to = from + 1;
    while (to < pv.segs && to < from + PV_BATCH && !run.ready.has(to)) to++;
    run.builder?.ac.abort();
    const b = { ac: new AbortController(), from, to, next: from };
    run.builder = b;
    pv.status = 'building'; pv.building = [from, to]; pv.making = from;
    const start = pv.start_frame + from * N, count = Math.min(pv.count, to * N) - from * N;
    (async () => {
      await run.prepared;
      if (b.ac.signal.aborted) throw new EngineError('CANCELLED', '취소했습니다.', 130);
      return renderChainPreviewIsolated(run.snapshot, {
        start, count, output: path.join(run.dir, `${pv.key}_`), maxWidth: pv.width, signal: b.ac.signal, segFrames: N, segIndex: from,
        onProgress: (x) => { if (run.builder === b) pv.seg_progress = Math.max(0, Math.min(0.99, (x * count - (b.next - from) * N) / N)); },
        onSegment: (i) => {
          if (pvRun !== run) return;
          // 같은 원본의 예전 효과 조각은 지운다(지금 효과 것만 남김)
          if (!run.ready.size) for (const n of fs.readdirSync(run.dir)) if (!n.startsWith(`${pv.key}_`)) { try { fs.rmSync(path.join(run.dir, n), { force: true }); } catch {} }
          run.ready.add(i); b.next = i + 1; if (run.builder === b) { pv.seg_progress = 0; pv.making = i + 1 < b.to ? i + 1 : null; }
          pv.built = [...run.ready].sort((x, y) => x - y); pv.progress = pv.built.length / pv.segs;
          for (const w of run.waiters.get(i) || []) w.resolve(pvSegFile(run, i));
          run.waiters.delete(i);
        },
      });
    })().then(() => {
      if (pvRun !== run || run.builder !== b) return;
      run.builder = null; pv.status = 'ready'; pv.building = null; pv.making = null;
      const left = [...run.waiters.keys()].filter((i) => !run.ready.has(i)).sort((x, y) => x - y); // 그사이 다른 곳을 기다리는 요청
      if (left.length) pvBuild(run, left[0]);
    }, (e) => {
      if (pvRun !== run || run.builder !== b || e.code === 'CANCELLED') return;
      run.builder = null;
      Object.assign(pv, { status: 'failed', building: null, making: null, error: { code: e.code || 'INTERNAL', message: e.message } });
      for (const ws of run.waiters.values()) for (const w of ws) w.reject(e);
      run.waiters.clear();
    });
  }
  // 조각 i가 필요하다: 있으면 그대로, 만드는 중인 범위(아직 안 지난 쪽)면 기다림, 아니면 거기서부터 새로 만든다
  function pvWant(run, i) {
    if (run.ready.has(i) || run.pv.status === 'failed') return;
    const b = run.builder;
    if (b && b.next <= i && i < b.to) return;
    pvBuild(run, i);
  }
  function pvSegment(run, i, req) {
    if (run.ready.has(i)) return Promise.resolve(pvSegFile(run, i));
    if (run.pv.status === 'failed') return Promise.reject(new EngineError(run.pv.error?.code || 'PREVIEW_FAILED', run.pv.error?.message || '보정 영상을 만들지 못했습니다.', 5));
    return new Promise((resolve, reject) => {
      const w = { resolve, reject };
      if (!run.waiters.has(i)) run.waiters.set(i, []);
      run.waiters.get(i).push(w);
      // 화면이 기다리기를 그만두면(연결 끊김) 목록에서 뺀다 — 아무도 안 보는 조각을 만들러 가지 않게
      req.on('close', () => { const ws = run.waiters.get(i); if (!ws) return; const k = ws.indexOf(w); if (k >= 0) ws.splice(k, 1); if (!ws.length) run.waiters.delete(i); });
      pvWant(run, i);
    });
  }
  function startPv(proj, body) {
    const clip = proj.clips[0], v = st.info?.video[0];
    if (!v) throw new EngineError('NO_VIDEO', '영상이 있는 원본을 먼저 여세요.', 2);
    const total = clip.out_frame_exclusive ?? 0;
    const a = Math.max(0, Math.floor(Number(body.start_frame) || 0));
    const b = Math.min(total, Math.floor(Number(body.end_frame) || 0)); // 끝 프레임 제외
    if (!(b > a)) throw new EngineError('BAD_PARAM', '보정 미리보기 구간이 비어 있습니다(작업 구간 I~O를 확인하세요).', 2);
    const width = Math.max(320, Math.min(1920, Math.round(Number(body.max_width) || 960)));
    const N = Math.max(1, Math.round((PV_SEG_SEC * v.fps_num) / v.fps_den));
    const segs = Math.ceil((b - a) / N);
    const at = Math.min(segs - 1, Math.max(0, Math.floor(((Number(body.at_frame) || a) - a) / N))); // 화면 위치의 조각부터
    const video = clip.filters.filter((x) => VIDEO_FILTERS.has(x.id));
    const key = crypto.createHash('sha256').update(JSON.stringify({ v: CHAIN_PREVIEW_VERSION, seg: N, src: srcKey(proj.sources[0]), sha: proj.sources[0].sha256, video, masks: proj.masks, a, b, width })).digest('hex').slice(0, 20);
    if (pvRun?.pv.key === key && pvRun.pv.status !== 'failed') { pvWant(pvRun, at); return; } // 같은 영상 — 화면 위치의 조각만 챙긴다
    resetPv();
    const pv = { key, status: 'building', progress: 0, seg_progress: 0, start_frame: a, count: b - a, fps_num: v.fps_num, fps_den: v.fps_den, width, seg_frames: N, segs, built: [], building: null, making: null, started_at: Date.now(), error: null };
    const run = { pv, N, snapshot: structuredClone(proj), dir: srcDir(pvDir, proj), ready: new Set(), waiters: new Map(), builder: null };
    fs.mkdirSync(run.dir, { recursive: true });
    capCacheSoon(pvDir, [run.dir]); // 보정 조각 디스크 상한(D-114) — 지금 원본 것은 지우지 않음
    for (let i = 0; i < segs; i++) if (fs.existsSync(pvSegFile(run, i))) run.ready.add(i); // 같은 효과로 예전에 만든 조각
    pv.built = [...run.ready]; pv.progress = pv.built.length / segs;
    run.prepared = (async () => {
      await ensureHashed(proj); // 흔들림 분석은 확인된 원본 SHA-256에 묶여 있다
      run.snapshot.sources.forEach((s, i) => { s.sha256 = proj.sources[i].sha256; });
    })();
    run.prepared.catch(() => {});
    pvRun = run; st.pv = pv;
    if (run.ready.size === segs) { pv.status = 'ready'; return; }
    let from = at;
    while (run.ready.has(from) && from < segs - 1) from++; // 화면 위치 조각이 이미 있으면 그다음 없는 조각부터
    if (run.ready.has(from)) from = [...Array(segs).keys()].find((i) => !run.ready.has(i));
    pvBuild(run, from);
  }
  // 처리하는 동안 다른 파일로 바뀌었으면 그 결과는 버린다
  const stillActive = (proj) => { if (st.project !== proj) throw new EngineError('STALE', '다른 파일로 바뀌어 이전 요청을 버렸습니다.', 2); };
  // 지금 열린 파일의 상태를 목록 항목에 되돌려 둔다(전환·저장 전에)
  const stash = () => { const it = ws.items[ws.active]; if (it) Object.assign(it, { project: st.project, info: st.info, file: st.file, dirty: st.dirty, validation: st.validation, overview: st.overview }); };
  // 방금 st에 연 파일을 목록에 더하고 활성으로
  const pushActive = () => { ws.items.push({}); ws.active = ws.items.length - 1; stash(); ws.dirty = true; };
  const sameSource = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  async function activate(i) {
    const it = ws.items[i];
    if (!it) throw new EngineError('BAD_PARAM', '목록에 없는 파일입니다.', 2);
    if (i === ws.active) return;
    stash();
    resetStabJob();
    // 저장본에서 이어 온 항목은 처음 열 때 미디어 정보를 읽고 원본이 저장 당시와 같은지(SHA-256) 확인한다
    // 크기·시각은 바로, SHA-256 비교는 뒤에서(D-054 — 렌더 전에는 끝날 때까지 기다린다)
    if (!it.info) {
      it.info = await inspectSource(it.project.sources[0]).catch(() => null);
      const quick = await validateProject(it.project, { deep: false });
      it.validation = { ...quick, ok: false, pending: quick.ok, checked_at: new Date().toISOString() };
      if (quick.ok) startHashJob(it.project, (onF) => validateProject(it.project, { deep: true, hash: (f) => sha256WithProgress(f, onF) }));
    }
    ws.active = i;
    Object.assign(st, { project: it.project, info: it.info, file: it.file ?? null, dirty: !!it.dirty, validation: it.validation });
    resetPreview();
    if (it.overview?.thumbs.every((t) => fs.existsSync(t.file))) st.overview = it.overview;
  }
  function saveSession() {
    stash();
    const tmp = `${sessionFile}.part${process.pid}`;
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, saved_at: new Date().toISOString(), active: ws.active, items: ws.items.map((it) => ({ project: it.project, file: it.file ?? null })) }));
    fs.renameSync(tmp, sessionFile); // 원자적 교체: 저장 도중 꺼져도 이전 저장본이 남는다
    ws.saved_at = new Date().toISOString();
    ws.dirty = false;
    for (const it of ws.items) it.dirty = false;
    st.dirty = false;
  }
  function discardSession() {
    fs.rmSync(sessionFile, { force: true });
    resetStabJob();
    ws.items = []; ws.active = -1; ws.dirty = false; ws.saved_at = null;
    Object.assign(st, { info: null, project: null, file: null, dirty: false, validation: null });
    resetPreview();
  }
  // 시작할 때 저장본이 있으면 목록을 되살린다(미디어 정보·원본 확인은 그 파일을 열 때)
  let restoring = null;
  try {
    const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    ws.items = saved.items.map((x) => ({ project: x.project, file: x.file, info: null, dirty: false, validation: null }));
    ws.saved_at = saved.saved_at;
    const want = Math.min(Math.max(0, saved.active), ws.items.length - 1);
    // 아래쪽 도우미(resetStabJob 등)가 정의된 뒤에 돌도록 한 박자 미룬다
    if (want >= 0) restoring = Promise.resolve().then(() => activate(want)).catch(() => {});
  } catch {}
  const exposureFilter = (proj) => proj.clips[0].filters.find((x) => x.id === 'masked_exposure');
  const resetStabJob = () => { st.stabAbort?.abort(); st.stabAbort = null; st.stabJob = null; st.faceAbort?.abort(); st.faceAbort = null; st.faceJob = null; };
  function startStabAnalysis() {
    const proj = requireProject(), src = proj.sources[0], v = st.info?.video[0];
    if (!v) throw new EngineError('NO_VIDEO', '원본에 영상이 없습니다.', 3);
    if (v.rotation) throw new EngineError('STAB_UNSUPPORTED', '회전 메타데이터가 있는 영상은 흔들림 보정을 지원하지 않습니다.', 3);
    if (st.stabJob && !st.stabJob.finished) return st.stabJob;
    const ac = new AbortController();
    const job = { progress: 0, finished: false, started_at: Date.now() };
    st.stabAbort = ac;
    st.stabJob = job;
    (async () => {
      let tap = null, hashError = null;
      const stop = new AbortController(); // 취소되거나 원본 확인이 통과하지 않으면 분석을 멈춘다
      ac.signal.addEventListener('abort', () => stop.abort(), { once: true });
      // 화면이 기다리는 동안은 쉬되, 계속 바쁘면 5초마다 1초는 돈다
      let busyFrom = 0;
      const hold = () => {
        if (!screenBusy()) { busyFrom = 0; return null; }
        busyFrom ||= Date.now();
        const t = Date.now() - busyFrom;
        if (t > 6000) busyFrom = 0;
        return t > 5000 ? null : new Promise((r) => setTimeout(r, 100));
      };
      try {
        // 원본 SHA-256 확인과 함께 돈다(D-133 — 예전에는 확인이 끝나야 시작했다). 확인이 앞서 읽은 부분은 디스크를 다시 읽지 않는다.
        // 결과를 적는 것은 확인이 통과한 뒤다
        const hashed = ensureHashed(proj);
        hashed.catch((e) => { hashError = e; stop.abort(); });
        const il = await frameInterlace(src.path);
        if (ac.signal.aborted || st.project !== proj) return;
        if (il.interlaced && /yuv420/.test(v.pix_fmt) && v.height % 4 !== 0) throw new EngineError('STAB_PIXEL_FORMAT', '인터레이스 4:2:0 영상은 높이가 4의 배수일 때만 흔들림 보정을 지원합니다.', 3); // D-059
        const totalFrames = proj.clips[0].out_frame_exclusive;
        if (faceDetectorAvailable()) tap = headTap(v, { totalFrames });
        const a = await analyzeShake(src.path, v, { interlaced: il.interlaced, tff: il.top_field_first, signal: stop.signal, tap: tap?.args, background: true, hold,
          totalFrames, onProgress: (x) => (job.progress = 0.8 * x) });
        if (ac.signal.aborted || st.project !== proj) return;
        // 헤드룸 보호(D-077): 얼굴 위치(모든 사람)도 함께 찾아 둔다. Windows가 아니거나 실패하면 heads 없음 → 계획은 '확인 불가'로 보수적으로
        if (tap) {
          try { a.heads = await detectHeads(src.path, v, { totalFrames, tap, signal: stop.signal, onProgress: (x) => (job.progress = 0.8 + 0.2 * x) }); }
          catch (e) { if (stop.signal.aborted) throw e; a.heads_error = e.message; }
        }
        await hashed; // 분석 결과에 원본 SHA-256을 적는다 — 확인이 끝난 뒤에
        if (ac.signal.aborted || st.project !== proj) return;
        a.source_sha256 = src.sha256;
        const filter = proj.clips[0].filters.find((x) => x.id === 'stabilize');
        filter.params.analysis = a;
        st.dirty = true;
        job.finished = true; job.ok = true; job.progress = 1;
      } catch (x) {
        const e = hashError || x;
        job.finished = true; job.ok = false; job.error = { code: ac.signal.aborted ? 'CANCELLED' : (e.code || 'STAB_ANALYSIS_FAILED'), message: ac.signal.aborted ? '분석을 취소했습니다.' : e.message };
      } finally {
        tap?.close();
      }
    })();
    return job;
  }

  // 얼굴 자동 마스크: 원본 전체에서 얼굴을 찾아 추적한 타원 키프레임을 제안한다(적용은 화면에서)
  function startFaceTrack(frame, point) {
    const proj = requireProject(), src = proj.sources[0], v = st.info?.video[0];
    if (!v) throw new EngineError('NO_VIDEO', '원본에 영상이 없습니다.', 3);
    if (st.faceJob && !st.faceJob.finished) return st.faceJob;
    const ac = new AbortController();
    const job = { progress: 0, finished: false, started_at: Date.now(), frame };
    st.faceAbort = ac;
    st.faceJob = job;
    (async () => {
      try {
        const r = await autoFaceMask(src.path, v, { ref: frame, point, totalFrames: proj.clips[0].out_frame_exclusive, signal: ac.signal, onProgress: (x) => (job.progress = x) });
        if (ac.signal.aborted || st.project !== proj) return;
        Object.assign(job, { finished: true, ok: true, progress: 1, result: r });
      } catch (e) {
        Object.assign(job, { finished: true, ok: false, error: { code: ac.signal.aborted ? 'CANCELLED' : (e.code || 'FACE_FAILED'), message: ac.signal.aborted ? '얼굴 찾기를 취소했습니다.' : e.message } });
      }
    })();
    return job;
  }

  async function route(p, req, res) {
    if (p === '/api/restore/state' && req.method === 'GET') { await restoring; return view(); }
    if (req.method !== 'POST') return undefined;
    const body = await readJson(req);
    switch (p) {
      case '/api/restore/timestamps': {
        const proj = requireProject();
        if (!st.info) throw new EngineError('SOURCE_MISSING', '원본 미디어를 읽을 수 없습니다.', 4);
        if (frameTiming?.project !== proj) {
          const origin = st.info.start_time || 0;
          frameTiming = { project: proj, times: st.info.video[0]?.vfr
            ? videoTimestamps(proj.sources[0].path).then((pts) => pts.map((t) => t - origin))
            : Promise.resolve(null) };
        }
        return { source_sha256: proj.sources[0].sha256, source_key: srcKey(proj.sources[0]), frame_times: await frameTiming.times };
      }
      case '/api/restore/inspect':
        return { info: await inspect(absPath(body.path, '미디어 파일')) };
      case '/api/restore/new': {
        stash();
        const proj = createProject(String(body.name || '').trim() || path.basename(absPath(body.path, '미디어 파일')).replace(/\.[^.]+$/, ''));
        const src = await addFreshSource(proj, absPath(body.path, '미디어 파일'));
        resetStabJob();
        Object.assign(st, { info: await inspect(src.path), project: proj, file: null, dirty: true, validation: { ok: true, issues: [], checked_at: new Date().toISOString() } });
        resetPreview();
        pushActive();
        return { ...view(), warnings: src.warnings };
      }
      case '/api/restore/add': {
        // 여러 파일을 한 번에 목록에 더한다. 원본마다 SHA-256을 계산하므로 차례로 처리한다.
        const paths = (Array.isArray(body.paths) ? body.paths : []).map((x) => absPath(x, '미디어 파일'));
        if (!paths.length) throw new EngineError('BAD_PARAM', '더할 파일을 고르세요.', 2);
        let first = -1;
        const failed = [];
        for (const file of paths) {
          if (ws.items.some((it) => sameSource(it.project.sources[0].path, file))) continue;
          try {
            const proj = createProject(path.basename(file).replace(/\.[^.]+$/, ''));
            const src = await addFreshSource(proj, file, { hashPending: true });
            src.key = statKeyOf(file);
            ws.items.push({ project: proj, info: await inspect(file), file: null, dirty: true, validation: { ok: false, pending: true, issues: [], checked_at: new Date().toISOString() } });
            deferSourceHash(proj, src, (onF) => originSha(file, onF).then((sha256) => ({ sha256 }))); // 목록에 넣은 뒤에 — 끝난 결과가 그 항목에 적히게
            ws.dirty = true;
            if (first < 0) first = ws.items.length - 1;
          } catch (e) {
            failed.push({ path: file, message: e.message });
          }
        }
        if (first < 0) first = ws.items.findIndex((it) => sameSource(it.project.sources[0].path, paths[0]));
        if (first >= 0) await activate(first);
        return { ...view(), failed };
      }
      case '/api/restore/select': {
        await activate(Number(body.index));
        return view();
      }
      case '/api/restore/remove': {
        // 목록에서만 뺀다(원본·렌더 결과 파일은 그대로). 열린 파일을 빼면 같은 자리(없으면 앞) 파일을 연다
        const i = Number(body.index);
        if (!Number.isInteger(i) || !ws.items[i]) throw new EngineError('BAD_PARAM', '목록에 없는 파일입니다.', 2);
        if (i === ws.active && st.job && !st.job.finished) throw new EngineError('BUSY', '렌더가 끝난 뒤 빼세요.', 2);
        if (i !== ws.active) {
          stash();
          ws.items.splice(i, 1);
          if (i < ws.active) ws.active--;
        } else {
          resetStabJob();
          ws.items.splice(i, 1);
          ws.active = -1;
          Object.assign(st, { info: null, project: null, file: null, dirty: false, validation: null });
          resetPreview();
          if (ws.items.length) await activate(Math.min(i, ws.items.length - 1));
        }
        ws.dirty = true;
        return view();
      }
      case '/api/restore/session/save': {
        await ensureAllHashed(); // 저장본에는 확인된 해시만(확인 전 null을 저장하지 않는다)
        saveSession();
        return view();
      }
      case '/api/restore/exit': {
        if (st.job && !st.job.finished) {
          if (!body.force) throw new EngineError('BUSY', '렌더가 끝난 뒤 종료하세요.', 2);
          st.abort?.abort();
          for (let i = 0; i < 100 && !st.job.finished; i++) await new Promise((r) => setTimeout(r, 100)); // 만들던 파일을 치울 때까지
        }
        if (body.save) { await ensureAllHashed(); saveSession(); } else discardSession();
        onWork(!!body.save, body.work);
        await framePv.close(); // 미리보기 작업자와 그 디코더(ffmpeg)를 닫는다
        await Promise.all([audioPv.close(), audioNext.close()]);
        res.on('finish', () => onExit());
        return { ok: true, saved: !!body.save };
      }
      case '/api/restore/warm-shot': {
        // 편집 화면에서 고른 클립을 복구로 열 준비(P2 음성 합치기)를 뒤에서(D-132). 실패해도 열 때 다시 한다
        const shot = getShot(String(body.name || ''));
        if (shot) warmP2Audio(shot, path.join(workDir, 'restore-src'), { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') }).catch(() => {});
        return { ok: !!shot };
      }
      case '/api/restore/new-shot': {
        const shot = getShot(String(body.name || ''));
        if (!shot) throw new EngineError('NO_SHOT', '빈에 그 샷이 없습니다. 카드나 폴더를 먼저 불러오세요.', 2);
        // 이미 복구 목록에 있는 샷이면 새로 만들지 않고 그 항목을 연다(설정 유지)
        // 구간으로 연 항목은 지금 자른 구간을 다 담을 때만 같은 작업이다. 구간이 똑같은 것 → 담는 것 → 전체를 연 것 순서
        const cut = await cutRange(shot, body.range), want = cut || { in: 0, out: shot.frames };
        const same = (s) => (shot.key ? s.shot_key === shot.key : s.shot === shot.id);
        const pick = (fn) => ws.items.findIndex((it) => { const s = it.project.sources[0]; return same(s) && fn(s.cut); });
        const open = [(c) => c && c.in === want.in && c.out === want.out, (c) => c && c.in <= want.in && want.out <= c.out, (c) => !c].map(pick).find((i) => i >= 0) ?? -1;
        if (open >= 0) { await activate(open); return { ...view(), reopened: true, working_copy: st.project.sources[0].working_copy }; }
        stash();
        // 여는 동안 진행 상황(화면이 /api/restore/state?light=1로 읽어 원본 화면에 보인다 — 큰 P2 클립은 수십 초)
        // 이 요청 자신의 진행 정보에만 쓴다 — 여는 요청이 두 개 겹치면 먼저 끝난 쪽이 st.opening을 지운 뒤에도
        // 다른 쪽 ffmpeg 진행 알림이 와서 null에 쓰다 서버가 꺼졌다(실제로 일어남)
        const opening = { name: shot.label || shot.id, seconds: shot.seconds ?? null, phase: '준비 중', progress: 0 };
        st.opening = opening;
        let wc, info;
        let relayHash = () => {}, lastHash = 0;
        const releaseDisk = holdDisk(); // 파형 등 뒤에서 통째로 읽는 일도 쉰다(D-178)
        const release = hashGate.hold(); // 여는 동안(음성 채널 합치기)에는 원본 확인이 같은 카드를 읽지 않게 — 리더기에서 여는 데 3초면 될 일이 15~27초 걸렸다(D-132)
        // P2 한 조각 클립은 카드 원본을 그대로 쓴다 — 음성을 합치는 동안 영상 정보를 미리 읽어 둔다(결과는 아래에서 캐시로)
        if (shot.source === 'p2' && shot.video.length === 1) for (const f of [inspect(shot.video[0].file), frameInterlace(shot.video[0].file), displayProxy(shot, { duration: 0 })]) f.catch(() => {});
        try {
          wc = await shotWorkingSource(shot, path.join(workDir, 'restore-src'), { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') }, (phase, progress) => Object.assign(opening, { phase, progress }),
            { deferHash: true, onHash: (f) => { lastHash = f; relayHash(f); }, cut });
          Object.assign(opening, { phase: '미디어 정보 읽는 중', progress: 1 });
          info = await inspectSource({ path: wc.file, audio: wc.audio }); // P2: 영상 = 카드 원본 MXF, 음성 = 채널 합친 작업용 WAV
        } finally { release(); releaseDisk(); if (st.opening === opening) st.opening = null; }
        // 같은 파일의 여러 구간이 목록·출력 이름에서 구별되게 시작 시각(시분초)을 붙인다
        const at = cut && Math.floor((cut.in * 1001) / 30000), hms = cut && [at / 3600, (at / 60) % 60, at % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join('');
        const proj = createProject(cut ? `${(shot.label || shot.id).replace(/\.[^.\\]+$/, '')}_구간${hms}` : shot.label || shot.id);
        const src = await addFreshSource(proj, wc.file, { info, sha256: wc.sha256, audio: wc.audio, hashPending: !wc.sha256 });
        src.origin = wc.origin;
        src.key = statKeyOf(wc.file);
        src.working_copy = wc.wrapped || wc.audio ? { note: wc.note, shot: shot.id } : null;
        src.shot = shot.id; // 복구 결과를 편집 타임라인의 이 샷 클립에 다시 넣을 때 쓴다
        if (cut) src.cut = cut; // 이 작업의 프레임 0 = 샷 프레임 cut.in(D-178)
        if (shot.key) src.shot_key = shot.key; // 같은 샷을 다시 열 때 찾는다
        // 화면 표시용: 카메라가 만든 저해상도 프록시(P2 PROXY·고프로 LRV 등, 소리 포함)가 있으면 그것을 바로 튼다 — 원본을 다시 변환하지 않는다.
        // 길이가 원본과 0.5초 넘게 다르면 쓰지 않는다(위치가 어긋남). 처리·렌더에는 쓰지 않는다(표시 전용)
        const disp = await displayProxy(shot, info);
        if (disp) src.display_proxy = disp;
        proj.history.push({ at: new Date().toISOString(), action: 'from_shot', shot: shot.id, wrapped: wc.wrapped, origin: wc.origin.length });
        resetStabJob();
        Object.assign(st, { info, project: proj, file: null, dirty: true, validation: { ok: false, pending: true, issues: [], checked_at: new Date().toISOString() } });
        resetPreview();
        pushActive();
        deferSourceHash(proj, src, (onF) => { relayHash = onF; onF(lastHash); return wc.hashing; }); // 목록에 넣은 뒤에 — 끝난 결과가 그 항목에 적히게
        return { ...view(), warnings: src.warnings, working_copy: src.working_copy };
      }
      case '/api/restore/open': {
        const file = absPath(body.file, '프로젝트 파일');
        const proj = loadProject(file);
        const v = await validateProject(proj, { deep: true });
        // 원본이 없으면 미디어 정보 없이 연다(검증 결과에 SOURCE_MISSING)
        const info = await inspectSource(proj.sources[0]).catch(() => null);
        stash();
        resetStabJob();
        Object.assign(st, { info, project: proj, file, dirty: false, validation: { ...v, checked_at: new Date().toISOString() } });
        resetPreview();
        pushActive();
        return view();
      }
      case '/api/restore/validate': {
        const proj = requireProject();
        await ensureHashed(proj).catch(() => {}); // 실패는 아래 검증 결과에 나온다
        const v = await validateProject(proj, { deep: true });
        st.validation = { ...v, checked_at: new Date().toISOString() };
        return view();
      }
      case '/api/restore/save': {
        const proj = requireProject();
        const file = body.file ? absPath(body.file, '프로젝트 파일') : st.file;
        if (!file) throw new EngineError('BAD_PARAM', '저장할 프로젝트 파일 경로를 입력하세요.', 2);
        if (!file.toLowerCase().endsWith('.json')) throw new EngineError('BAD_PARAM', '프로젝트 파일 확장자는 .json이어야 합니다.', 2);
        await ensureHashed(proj);
        if (st.project !== proj) throw new EngineError('STALE', '다른 클립이 열려 저장을 중지했습니다.', 2);
        st.file = saveProject(proj, file, [...protectedMedia(), ...openFiles().filter(f => f !== st.file)]);
        st.dirty = false;
        return view();
      }
      case '/api/restore/filter': {
        const proj = requireProject();
        if (body.id === 'audio_restore') checkAudioTarget(body);
        else checkVideoTarget(body);
        const f = proj.clips[0].filters.find((x) => x.id === body.id);
        if (!f) throw new EngineError('BAD_PARAM', `알 수 없는 효과: ${body.id}`, 2);
        if (body.enabled && !IMPLEMENTED.has(f.id)) throw new EngineError('NOT_IMPLEMENTED', `효과 '${f.id}'는 아직 구현되지 않았습니다.`, 2);
        if (body.enabled && VIDEO_FILTERS.has(f.id) && !proj.sources[0].metadata.has_video) throw new EngineError('NO_VIDEO', '원본에 영상이 없어 이 효과를 쓸 수 없습니다.', 3);
        if (body.enabled && f.id === 'stabilize' && f.params.analysis?.version !== STAB_ANALYSIS_VERSION) throw new EngineError('STAB_ANALYSIS_REQUIRED', '흔들림 분석을 다시 실행하세요.', 2);
        const params = { ...f.params };
        if (body.params) {
          const [keys, validate] = PARAM_RULES[f.id] || [[], () => {}];
          if (f.id === 'audio_restore' && body.params.substitute != null)
            throw new EngineError('BAD_PARAM', '예전 채널 대체 설정은 해제만 할 수 있습니다.', 2);
          for (const k of keys) if (k in body.params) params[k] = body.params[k];
          validate(params);
        }
        if (f.id === 'masked_exposure' && params.reference_frame != null && params.reference_frame >= proj.clips[0].out_frame_exclusive) throw new EngineError('BAD_PARAM', '노출 기준 프레임이 원본 범위를 벗어났습니다.', 2);
        if (f.id === 'masked_exposure' && params.region_frame != null && params.region_frame >= proj.clips[0].out_frame_exclusive) throw new EngineError('BAD_PARAM', '영역 기준 프레임이 원본 범위를 벗어났습니다.', 2);
        f.params = params;
        if ('enabled' in body) f.enabled = !!body.enabled;
        if (f.id === 'audio_restore') audioRevision++;
        else videoRevision++;
        proj.history.push({ at: new Date().toISOString(), action: 'set_filter', filter: f.id, enabled: f.enabled });
        st.dirty = true;
        return view();
      }
      case '/api/restore/mask': {
        // 마스크: face1 = 인물 노출, wb1/wb2 = 화이트밸런스 영역 1/2
        const proj = requireProject();
        const id = body.id || 'face1';
        if (!MASK_IDS.has(id)) throw new EngineError('BAD_PARAM', `알 수 없는 마스크: ${id}`, 2);
        // 검증을 먼저 해서 잘못된 요청이 기존 마스크를 지우지 않게 한다
        let mask = null;
        if (!body.remove) {
          mask = { id, type: body.type, keyframes: body.keyframes, ...(Array.isArray(body.lost_ranges) && body.lost_ranges.length && { lost_ranges: body.lost_ranges }) };
          validateMask(mask);
          mask.keyframes = [...mask.keyframes].sort((a, b) => a.frame - b.frame);
        }
        proj.masks = proj.masks.filter((m) => m.id !== id);
        if (mask) proj.masks.push(mask);
        if (id === 'face1') {
          const ex = exposureFilter(proj);
          ex.mask_id = mask ? id : null;
          if (mask && ex.params.region_mode === 'fixed' && Number.isInteger(body.reference_frame) && mask.keyframes.some((k) => k.frame === body.reference_frame)) { ex.params.reference_frame = body.reference_frame; ex.params.region_frame = body.reference_frame; }
        }
        else {
          // 화이트밸런스 영역은 마스크와 함께 생기고 함께 없어진다
          const wb = proj.clips[0].filters.find((x) => x.id === 'white_balance');
          const regions = (wb.params.regions || []).filter((r) => r.mask_id !== id);
          if (mask) regions.push((wb.params.regions || []).find((r) => r.mask_id === id) || { mask_id: id, temperature: 0, tint: 0, feather: 20, expand: 0, mix: 100 });
          wb.params = { ...wb.params, regions: regions.sort((a, b) => a.mask_id.localeCompare(b.mask_id)) };
        }
        proj.history.push({ at: new Date().toISOString(), action: body.remove ? 'remove_mask' : 'set_mask', mask_id: id });
        st.dirty = true;
        return view();
      }
      case '/api/restore/frame': {
        const proj = requireProject();
        if (!st.info) throw new EngineError('SOURCE_MISSING', '원본 미디어를 읽을 수 없습니다.', 4);
        // 같은 파일에 쓰므로 미리보기 요청은 한 번에 하나씩
        // max_width: 화면 칸 폭(기기 픽셀) — 그림만 그 크기로 줄인다(D-056). 없으면 원본 크기
        // wb_try(D-078): 화이트밸런스 제안을 저장하지 않고 이 프레임에만 미리 적용해 본다(프로젝트 사본, 원래 값·활성 상태는 그대로)
        let pv = proj;
        if (body.wb_try && typeof body.wb_try === 'object') {
          pv = structuredClone(proj);
          const wf = pv.clips[0].filters.find((x) => x.id === 'white_balance');
          wf.params = { ...wf.params, ...body.wb_try };
          validateWbParams(wf.params);
          wf.enabled = true;
        }
        const n = Number(body.frame);
        if (!Number.isInteger(n)) throw new EngineError('BAD_PARAM', '프레임 번호가 올바르지 않습니다.', 2);
        const t0 = performance.now();
        const { images, key, ...r } = await framePv.frame(pv, n, { info: st.info, matte: ['face1', 'wb1', 'wb2'].includes(body.matte) ? body.matte : null, maxWidth: Number(body.max_width) || null });
        stillActive(proj);
        frameImages = Object.fromEntries(Object.entries(images).map(([k, b]) => [k, Buffer.from(b.buffer, b.byteOffset, b.byteLength)]));
        frameScopes = {};
        frameKey = key;
        lastFrameTimings = { ...r.timings_ms, wall: Math.round(performance.now() - t0), cache: r.cache };
        st.frame = { ...r, made_at: Date.now(), wb_try: pv !== proj };
        return view();
      }
      case '/api/restore/pv-build': {
        startPv(requireProject(), body);
        return { pv: st.pv && { ...st.pv, file: undefined } };
      }
      case '/api/restore/scope': {
        // 화면이 스코프 탭을 볼 때만: 마지막 프레임의 원본/처리 스코프(원본 쪽은 효과가 바뀌어도 재사용)
        // 요청한 파일·프레임을 잡아 두고, 계산이 끝난 뒤에도 그대로일 때만 게시한다(파일 전환·새 프레임·초기화면 STALE — 지금 화면의 스코프를 덮지 않음)
        const proj = requireProject(), fr = st.frame;
        if (!fr) throw new EngineError('NO_FRAME', '프레임 미리보기를 먼저 만드세요.', 2);
        const src = body.src === 'orig' ? 'orig' : 'processed', kind = ['waveform', 'parade', 'vectorscope', 'histogram'].includes(body.kind) ? body.kind : 'waveform';
        const r = await framePv.scope(src, kind, frameKey);
        if (st.project !== proj || st.frame !== fr) throw new EngineError('STALE', '다른 파일·프레임으로 바뀌어 이전 스코프 요청을 버렸습니다.', 2);
        frameScopes[`${src}_${kind}`] = Buffer.from(r.png.buffer, r.png.byteOffset, r.png.byteLength);
        return { summary: r.summary, src, kind, made_at: fr.made_at };
      }
      case '/api/restore/wb/measure': {
        // 기준 카드(D-078): 상자 아래 원본 픽셀 측정 → 제안(저장하지 않음)
        const proj = requireProject();
        if (!st.info) throw new EngineError('SOURCE_MISSING', '원본 미디어를 읽을 수 없습니다.', 4);
        const box = Array.isArray(body.box) ? body.box.map(Number) : null;
        if (!box || box.length !== 4 || !box.every(Number.isFinite)) throw new EngineError('BAD_PARAM', '기준 카드 상자(box)가 필요합니다.', 2);
        return { measurement: await measureWbReference(proj, Math.max(0, Math.round(Number(body.frame) || 0)), box, { info: st.info, target: ['global', 'wb1', 'wb2', 'person'].includes(body.target) ? body.target : 'global' }) };
      }
      case '/api/restore/neutral': {
        // 회색 지점 클릭 → 화이트밸런스 값 제안(적용은 화면에서 사용자가 한다)
        const proj = requireProject();
        if (!st.info) throw new EngineError('SOURCE_MISSING', '원본 미디어를 읽을 수 없습니다.', 4);
        return { suggestion: await suggestNeutral(proj, Number(body.frame) || 0, Number(body.x), Number(body.y), { info: st.info }) };
      }
      case '/api/restore/auto': {
        // 자동 복구 값 제안(측정만, 적용은 화면에서): tool = audio | expo | dn | wb
        const proj = requireProject();
        const audioTarget = ['audio', 'stems', 'bursts', 'speakers'].includes(body.tool) ? { clipEpoch, audioRevision } : null;
        if (audioTarget) checkAudioTarget(body);
        else checkVideoTarget(body);
        if (!st.info) throw new EngineError('SOURCE_MISSING', '원본 미디어를 읽을 수 없습니다.', 4);
        const n = Math.max(0, Math.round(Number(body.frame) || 0));
        const fx = (id) => proj.clips[0].filters.find((x) => x.id === id);
        let r;
        if (body.tool === 'audio') r = await autoAudio(proj.sources[0], { channels: Array.isArray(body.channels) ? body.channels : null, current: fx('audio_restore').params });
        // 소리 나누기(D-145): 고른 채널 하나를 학습형 분리로 나눠 몫을 재고 시작 크기를 제안(적용은 화면에서)
        else if (body.tool === 'stems') r = await autoStems(proj.sources[0], { channel: Math.max(0, Math.round(Number(body.channel) || 0)) });
        // 결함 구간 대체(D-123)·낮출 목소리(D-124) 제안: 구간만 돌려주고 적용은 화면에서(편집자가 고친 뒤)
        else if (body.tool === 'defects') r = await autoDefects(proj.sources[0], { channel: Number(body.channel), from: Number(body.from_channel) });
        else if (body.tool === 'speakers') r = await autoSpeakers(proj.sources[0], { channel: Number(body.channel) });
        // 잡소리 구간 후보(D-140): 이 채널만 보고 구간만 돌려준다. 마찰음도 섞여 있어 편집자가 들어 보고 지운다
        else if (body.tool === 'bursts') r = await autoBursts(proj.sources[0], { channel: Number(body.channel), minRiseDb: Number.isFinite(Number(body.min_rise_db)) ? Math.min(40, Math.max(10, Number(body.min_rise_db))) : 30 });
        else if (body.tool === 'expo') r = await autoExposure(proj, st.info, n, { mask: proj.masks.find((m) => m.id === 'face1') || null, transferParams: fx('masked_exposure').params });
        else if (body.tool === 'dn') r = await autoDenoise(proj, st.info, n, { exposure: fx('masked_exposure'), mask: proj.masks.find((m) => m.id === fx('masked_exposure').mask_id) || null });
        else if (body.tool === 'wb') r = await autoWb(proj, st.info, n, fx('white_balance').params);
        else if (body.tool === 'stab') {
          const a = fx('stabilize').params.analysis;
          if (a?.version !== STAB_ANALYSIS_VERSION) return { analysis_started: true, job: startStabAnalysis() };
          const sg = suggestStab(a);
          // 자동 제안(D-096): v4, 헤드룸 보호는 기본 꺼짐 — 사용자가 켜 둔 경우만 유지
          sg.params = { algorithm: 'nrs-stabilize-4', headroom_protect: fx('stabilize').params.headroom_protect === true && fx('stabilize').params.algorithm === 'nrs-stabilize-4', auto_intent: true, ...sg.params };
          r = { ...sg, explain: `원본 이동량에서 평활 시간과 최대 크롭을 제안했습니다.${sg.params.vertical >= 80 ? ' 위아래 흔들림이 더 커서(어깨에 메고 걷기) 세로 보정을 강화합니다.' : ''} 결과 프레임과 가장자리를 확인하세요.`,
            warnings: sg.measured.crop_capped ? [{ code: 'STAB_CROP_CAPPED', message: `흔들림을 다 잡으려면 크롭 ${sg.measured.needed_crop_pct}%가 필요하지만 자동 제안은 10%까지만 합니다. 의도한 큰 움직임(틸트·패닝)이 있는 클립일 수 있습니다 — 필요하면 최대 크롭을 직접 올리세요.` }] : [] };
        }
        else throw new EngineError('BAD_PARAM', '알 수 없는 도구입니다.', 2);
        if (audioTarget) checkAudioTarget(audioTarget);
        return { suggestion: r };
      }
      case '/api/restore/face/start': {
        const n = Math.max(0, Math.round(Number(body.frame) || 0));
        const pt = Number.isFinite(body.x) && Number.isFinite(body.y) ? [Math.min(1, Math.max(0, body.x)), Math.min(1, Math.max(0, body.y))] : null;
        return { job: startFaceTrack(n, pt) };
      }
      case '/api/restore/face/cancel':
        st.faceAbort?.abort();
        if (st.faceJob && !st.faceJob.finished) Object.assign(st.faceJob, { finished: true, ok: false, error: { code: 'CANCELLED', message: '얼굴 찾기를 취소했습니다.' } });
        return view();
      case '/api/restore/wand': {
        // 마법봉: 클릭 지점과 비슷한 색의 이어진 영역 → 다각형 제안(적용은 화면에서)
        const proj = requireProject(), v = st.info?.video[0];
        if (!v) throw new EngineError('NO_VIDEO', '원본에 영상이 없습니다.', 3);
        const { buf, f } = await decodeFrame(proj.sources[0].path, v, Math.max(0, Math.round(Number(body.frame) || 0)));
        return { suggestion: magicWand(buf, f, Number(body.x), Number(body.y), { tolerance: Number(body.tolerance ?? 30), points: Number.isInteger(body.points) ? body.points : 48 }) };
      }
      case '/api/restore/stab/analyze':
        return { job: startStabAnalysis() };
      case '/api/restore/stab/plan': {
        const f = requireProject().clips[0].filters.find((x) => x.id === 'stabilize');
        const a = f.params.analysis;
        if (a?.version !== STAB_ANALYSIS_VERSION) throw new EngineError('STAB_ANALYSIS_REQUIRED', '흔들림 분석을 다시 실행하세요.', 2);
        const plan = stabPlan(a, f.params, requireProject().masks.find((m) => m.id === 'head1'), a.width, a.height);
        let x = 0, y = 0;
        const stride = Math.max(1, Math.ceil(a.motion.length / 300));
        const points = [];
        for (let i = 0; i < a.motion.length; i++) {
          if (a.motion[i][4]) { x = 0; y = 0; }
          else { x += a.motion[i][0]; y += a.motion[i][1]; }
          if (i % stride === 0 || i === a.motion.length - 1 || a.motion[i][4]) points.push([i, x, y, x - plan.corr[i][0], y - plan.corr[i][1], a.motion[i][4]]);
        }
        return { crop_pct: plan.crop_pct, zoom: plan.zoom, units: plan.units, segments: plan.segments, points, algorithm: plan.algorithm || 'nrs-stabilize-1', excluded: plan.excluded || null, headroom: plan.headroom || null, heads_error: a.heads_error || null };
      }
      case '/api/restore/stab/cancel':
        st.stabAbort?.abort();
        if (st.stabJob && !st.stabJob.finished) Object.assign(st.stabJob, { finished: true, ok: false, error: { code: 'CANCELLED', message: '분석을 취소했습니다.' } });
        return view();
      case '/api/restore/colorkey': {
        // 지점 클릭 → 색상 범위 키 값 제안(적용은 화면에서 사용자가 한다)
        const proj = requireProject();
        if (!st.info) throw new EngineError('SOURCE_MISSING', '원본 미디어를 읽을 수 없습니다.', 4);
        return { suggestion: await suggestColorKey(proj, Number(body.frame) || 0, Number(body.x), Number(body.y), { info: st.info }) };
      }
      case '/api/restore/overview': {
        const proj = requireProject();
        if (!st.info) throw new EngineError('SOURCE_MISSING', '원본 미디어를 읽을 수 없습니다.', 4);
        if (!st.overview) { const o = await overviewOf(proj, st.info); stillActive(proj); st.overview = o; }
        return view();
      }
      case '/api/restore/preview': {
        const proj = requireProject();
        res.once('close', holdSegs({ first: !!body.now })); // 보정음이 먼저 — 먼 재생 구간 미리 만들기는 쉰다(D-132)
        const af = proj.clips[0].filters.find((f) => f.id === 'audio_restore');
        const whole = isAudioActive(af) && needsFullContext(af.params || {}); // 클립 전체를 처리해 잘라 쓰는 설정: 한 번 한 처리를 다시 쓰므로 끊지 않고 같은 작업자를 쓴다
        const opts = { start: Number(body.start) || 0, duration: Number(body.duration) || 10, ...(body.quick && { spanMax: 30 }), ...([false, 'match'].includes(body.measure) && { measure: body.measure }), inline: !!body.inline };
        // 응답에 실은 표본은 서버에 남기지 않는다
        const keep = ({ pcm, ...r }) => ({ ...r, made_at: Date.now() });
        if (body.next) {
          // 다음 창: 지금 듣는 미리듣기(st.preview)는 그대로 두고 따로 둔다
          const my = ++nextAsked;
          if (!whole) audioNext.cancel();
          // 옮긴 자리의 첫 창이 끝나면 바로 이어서(D-133). 함께 만들면 첫 보정음은 빨라지지 않으면서 CPU가 꽉 차 재생 중인 영상이 멈췄다
          for (const t = Date.now(); body.after && mainAsked !== body.after && Date.now() - t < 1000;) await new Promise((r) => setTimeout(r, 10)); // 첫 창 요청과 거의 함께 온다 — 먼저 도착해도 그 뒤에 서게
          if (whole || body.after) await audioMain;
          if (my !== nextAsked) throw new EngineError('SUPERSEDED', '더 새 요청이 있어 이전 다음 창은 만들지 않았습니다.', 2);
          const r = await (whole ? audioPv : audioNext).preview(proj, { ...opts, outDir: path.join(srcDir(previewDir, proj), 'next') });
          stillActive(proj);
          st.previewNext = keep(r);
          return r.pcm ? { ...st.previewNext, pcm: r.pcm } : { preview: { ...st.previewNext, files: undefined } };
        }
        st.preview = null; // 미리듣기만 새로 — 타임라인 개요·프레임은 그대로 둔다
        if (body.now && !whole) audioPv.cancel(); // 화면이 다른 곳으로 옮김: 예전 자리의 미리듣기를 기다리지 않는다(D-131)
        const job = audioPv.preview(proj, { ...opts, outDir: srcDir(previewDir, proj) });
        audioMain = job.catch(() => {});
        mainAsked = body.seq;
        const r = await job;
        stillActive(proj);
        st.preview = keep(r);
        return r.pcm ? { ...st.preview, pcm: r.pcm } : view();
      }
      case '/api/restore/render': {
        const proj = requireProject();
        checkVideoTarget(body);
        checkAudioTarget(body);
        if (st.job && !st.job.finished) throw new EngineError('BUSY', '이미 렌더 중입니다.', 2);
        // 정제본 출력용(D-148): 복구 결과는 앱 작업 폴더에 두고(사용자 폴더에는 정제본 MXF만), 편집 타임라인에 넣는 것과 같은 형식으로 만든다 —
        // 영상 효과 있음 → 무손실 .mkv(FFV1), 영상 효과 없이 구간만 → 음성 .wav(영상은 원본 그대로 씀), 그 밖 → .mov(영상 스트림 복사).
        // 이름에 설정·구간의 해시를 넣는다: 같은 설정이면 같은 파일(다시 렌더하지 않음), 다르면 다른 파일(이미 타임라인에 넣은 예전 결과를 덮어쓰지 않음)
        let output;
        if (body.intermediate === true) {
          const c = proj.clips[0], src = proj.sources[0];
          const hasVideo = !!src.metadata?.has_video;
          if (!isVideoChainActive(c) && !isAudioActive(c.filters.find((f) => f.id === 'audio_restore')))
            throw new EngineError('NOTHING_TO_RESTORE', '켠 복구 효과가 없어 원본과 같은 결과입니다. 원본 그대로 내보내려면 편집 타임라인에서 출력하세요.', 2);
          const ext = !hasVideo ? '.wav' : isVideoChainActive(c) ? '.mkv' : body.range != null ? '.wav' : '.mov';
          const tag = crypto.createHash('sha256').update(JSON.stringify({ filters: c.filters, range: body.range ?? null })).digest('hex').slice(0, 12);
          const base = String(proj.project_name || 'restored').replace(/[\\/:*?"<>|]/g, '').replace(/\.[^.]+$/, '').slice(0, 80) || 'restored';
          output = path.join(workDir, 'restore-out', srcKey(src), `${base}_${tag}${ext}`);
          fs.mkdirSync(path.dirname(output), { recursive: true });
          body.removed = false;
          body.overwrite = true; // 앱 작업 폴더의 우리 파일(같은 이름 = 같은 설정)
        } else output = absPath(body.output, '출력 파일');
        const ext = path.extname(output);
        const reportPath = output.slice(0, output.length - ext.length) + '.restoration_report.json';
        const removedOutput = body.removed ? output.slice(0, output.length - ext.length) + '.removed.wav' : undefined;
        const ac = new AbortController();
        // 렌더 중 화면에서 설정을 바꿔도 이 렌더에는 영향이 없도록 복사본으로 렌더한다
        const snapshot = structuredClone(proj);
        const outputPlan = planOutputs([output, removedOutput, reportPath], openFiles(), true);
        // 원래 클립 범위: 구간 렌더의 음성 문맥(잡음 샘플·전체 문맥 처리)은 이 클립 전체 렌더와 같게(D-115)
        let contextClip = null;
        // 작업 구간만(D-107): 원본 프레임 [in, out). 엔진이 시간축(고정 간격·0초 시작)과 범위를 다시 확인한다
        if (body.range != null) {
          const total = snapshot.clips[0].out_frame_exclusive;
          const { in: a, out: b } = body.range;
          if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || (total != null && b > total)) throw new EngineError('BAD_RANGE', `렌더 구간(${a}~${b})이 올바르지 않습니다.`, 2);
          contextClip = { in_frame: snapshot.clips[0].in_frame ?? 0, out_frame_exclusive: total };
          Object.assign(snapshot.clips[0], { in_frame: a, out_frame_exclusive: b });
        }
        st.abort = ac;
        const pending = hashJobs.get(proj);
        st.job = { jobId: body.jobId, output, reportPath, removedOutput, progress: 0, started_at: Date.now(), finished: false, phase: pending && !pending.done ? 'hashing' : null };
        const job = st.job;
        const span = snapshot.clips[0], frames = (span.out_frame_exclusive || 0) - (span.in_frame || 0);
        job.clock = { frames: frames > 0 ? frames : null };
        const onProgress = (f) => { job.progress = f; job.clock.eta?.update(f * job.clock.eta.total); };
        const onStage = (s) => {
          job.stage = s;
          if (s === 'encode') Object.assign(job.clock, { eta: createEta({ total: job.clock.frames || 1 }), postPerFrame: job.clock.frames ? speeds.get('render')?.post : 0, postLikeEncode: true });
          else if (job.clock.eta && !job.clock.postStartedAt) { job.clock.postPerFrame ??= job.clock.eta.perFrame(); job.clock.postStartedAt = Date.now(); }
        };
        // 원본 확인(D-054)이 아직이면 끝날 때까지 기다린 뒤 확인된 해시를 복사본에 옮겨 렌더한다
        (async () => {
          if (pending) {
            await ensureHashed(proj);
            snapshot.sources.forEach((s, i) => { s.sha256 = proj.sources[i].sha256; s.origin = proj.sources[i].origin; });
            job.phase = null;
          }
          if (ac.signal.aborted) throw new EngineError('CANCELLED', '렌더를 취소했습니다.', 130);
          // 같은 원본·같은 설정으로 이미 만든 결과(보고서 의존성 + 지금 원본 SHA-256 + 출력 SHA-256 일치)면 다시 렌더하지 않는다(D-089, D-090).
          // 의존성은 같은데 지금 원본이 바뀌었거나 없으면 MEDIA_MISMATCH로 실패(기존 출력은 그대로 — 지우지도 완성본으로 보이지도 않는다)
          job.stage = 'reuse_check';
          const prior = await reusableRender(snapshot, output, reportPath, { removedOutput, signal: ac.signal });
          if (ac.signal.aborted) throw new EngineError('CANCELLED', '렌더를 취소했습니다.', 130);
          if (prior) { job.stage = 'reused'; return prior; }
          return renderProjectIsolated(snapshot, output, { outputPlan, protectedFiles: [...protectedMedia(), ...openFiles()], reportPath, removedOutput, overwrite: !!body.overwrite, contextClip, signal: ac.signal, onProgress, onStage });
        })()
          .then((report) => {
            const c = job.clock;
            if (c.frames && c.postStartedAt) speeds.set('render', { post: (Date.now() - c.postStartedAt) / c.frames });
            return report;
          })
          .then((report) => Object.assign(job, { finished: true, ok: true, progress: 1, report }))
          .catch((e) => Object.assign(job, { finished: true, ok: false, error: { code: e.code || 'INTERNAL', message: e.message } }));
        return view();
      }
      case '/api/restore/cancel':
        if (!body.jobId || body.jobId === st.job?.jobId) st.abort?.abort();
        return view();
    }
    return undefined;
  }

  // 처리했으면 true, 이 서비스의 경로가 아니면 false. handle.close(): 미리보기 작업자 종료(시험·종료)
  const handle = async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/api/restore/')) return false;
    if (/^\/api\/restore\/(preview|frame|video|pv)/.test(p)) res.once('close', hashGate.hold()); // 사용자가 보고 듣는 것을 만드는 동안 원본 확인 읽기는 쉰다(D-131)
    const thumb = p.match(/^\/api\/restore\/thumb\/(\d+)$/);
    if (thumb) {
      // key = 화면이 그리는 원본. 그새 다른 파일로 바뀌었으면 그 파일 그림을 대신 주지 않는다(D-163)
      const want = url.searchParams.get('key');
      const t = want && want !== srcKey(st.project?.sources[0] || { key: '-' }) ? null : st.overview?.thumbs.find((x) => x.index === Number(thumb[1]));
      if (!t || !fs.existsSync(t.file)) sendJson(res, 404, { error: '썸네일이 없습니다.', code: 'NO_THUMB' });
      else {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
        fs.createReadStream(t.file).pipe(res);
      }
      return true;
    }
    const image = p.match(/^\/api\/restore\/image\/(orig|orig_geom|processed|matte|(?:orig|processed)_(?:waveform|parade|vectorscope|histogram))$/);
    if (image) {
      const buf = frameImages?.[image[1]] || frameScopes[image[1]];
      if (!buf) sendJson(res, 404, { error: '프레임 미리보기를 먼저 만드세요.', code: 'NO_FRAME' });
      else {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        res.end(buf);
      }
      return true;
    }
    if (p === '/api/restore/perf' && req.method === 'GET') {
      sendJson(res, 200, { frame: lastFrameTimings, preview: await framePv.stats().catch((e) => ({ error: e.message })), audio: await audioPv.stats() });
      return true;
    }
    if (p === '/api/restore/stab-live') {
      // 재생하면서 화면이 바로 그리는 흔들림 보정 값(D-131): 프레임마다 Float32 네 개. 영상 조각을 만들지 않으므로 어디로 옮겨도 기다리지 않는다
      try {
        const proj = requireProject();
        if (!st.info) throw new EngineError('SOURCE_MISSING', '원본 미디어를 읽을 수 없습니다.', 4);
        const r = await framePv.stab(proj, st.info);
        stillActive(proj);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': r.corr.byteLength, 'Cache-Control': 'no-store', 'X-Stab': JSON.stringify({ frames: r.frames, zoom: r.zoom, width: r.width, height: r.height }) });
        res.end(Buffer.from(r.corr.buffer));
      } catch (err) { sendJson(res, 409, { error: err.message, code: err.code || 'INTERNAL' }); }
      return true;
    }
    if (p === '/api/restore/pv-video') {
      // 조각 재생(D-112): seg=info → 조각 안내, seg=v&i=번호 → 그 조각(아직 없으면 만들 때까지 기다림). 한 파일 재생은 없다
      const run = pvRun, pv = run?.pv;
      const none = () => sendJson(res, 404, { error: '보정 미리보기 영상이 없습니다.', code: 'NO_PV' });
      if (!pv || pv.key !== url.searchParams.get('k')) { none(); return true; }
      const seg = url.searchParams.get('seg');
      if (seg === 'info') { sendJson(res, 200, { mode: 'seg', seg_frames: run.N, fps_num: pv.fps_num, fps_den: pv.fps_den, segs: pv.segs, duration: (pv.count * pv.fps_den) / pv.fps_num, audio: null }); return true; }
      const i = Number(url.searchParams.get('i'));
      if (seg !== 'v' || !Number.isInteger(i) || i < 0 || i >= pv.segs) { sendJson(res, 400, { error: '조각 번호가 올바르지 않습니다.', code: 'BAD_PARAM' }); return true; }
      let file;
      try { file = await pvSegment(run, i, req); } catch (e) { if (!res.headersSent && !res.destroyed) sendJson(res, e.code === 'STALE' ? 404 : 500, { error: e.message, code: e.code || 'PREVIEW_FAILED' }); return true; }
      if (res.destroyed) return true;
      if (pvRun !== run) { none(); return true; }
      sendRange(req, res, file, 'video/mp4');
      return true;
    }
    const audio = p.match(/^\/api\/restore\/audio\/(orig|processed|removed)$/);
    if (audio) {
      const pv = url.searchParams.has('next') ? st.previewNext : st.preview;
      if (!pv?.files) sendJson(res, 404, { error: '미리듣기를 먼저 만드세요.', code: 'NO_PREVIEW' });
      else sendWav(req, res, pv.files[audio[1]]);
      return true;
    }
    if (p === '/api/restore/video') {
      const src = st.project?.sources[0];
      if (!src || !st.info?.video.length) sendJson(res, 404, { error: '영상이 있는 원본을 먼저 여세요.', code: 'NO_VIDEO' });
      else {
        // 복구 A/B는 양쪽 모두 같은 고화질 원본·색 범위·첫 기록 필드로 표시한다.
        // 카메라 프록시는 같은 길이여도 색/대비가 다를 수 있어 보정 효과의 기준으로 쓰지 않는다(D-097).
        const v = st.info.video[0];
        if (v.hdr) {
          sendJson(res, 400, { code: 'HDR_UNSUPPORTED', error: 'HDR 원본은 복구 비교용 SDR 재생 변환을 지원하지 않습니다. 임의로 톤매핑하지 않습니다.' });
          return true;
        }
        const il = await frameInterlace(src.path);
        const size = displaySize(v.width, v.height, 1280);
        // 표시 변환이 아무것도 바꾸지 않는 원본(브라우저 재생 H.264 8bit 4:2:0 · progressive · limited range · 1280폭 이하)은
        // 다시 인코딩하지 않고 원본 그대로 보낸다(D-100). 예전에는 8분 1280×720 MP4도 처음부터 CRF 15로 다시 만들어 바로 재생되지 않았다.
        // 같은 원본·같은 색 범위·같은 크기이므로 D-097의 같은 기준 비교는 그대로다
        const identity = !il.interlaced && !size.scaled && v.color_range !== 'pc' && !v.pix_fmt?.startsWith('yuvj') && await browserPlayable(requireTool('ffprobe'), src.path);
        const displayFilter = identity ? undefined : chainPreviewDisplayFilter(v, il, size);
        // 채널을 섞지 않는다(D-141): CH1 → 왼쪽, CH2 → 오른쪽. 예전에는 -ac 2로 네 채널을 섞어, 보정음이 준비되기 전 처음 재생할 때
        // 고르지 않은 채널(앞 마이크 등)까지 들렸다. 화면이 지금 고른 채널 한쪽만 듣고, CH3 이상이면 보정음이 준비될 때까지 소리를 끈다
        const nch = st.info.audio?.[0]?.channels || 0;
        // 1·2채널은 -ac 2가 섞지 않으므로(그대로·양쪽 복사) 바꾸지 않는다 — 원본 바이트 그대로 보내기(D-100)도 그대로
        const audioFilter = nch > 2 ? 'pan=stereo|c0=c0|c1=c1' : undefined;
        await serveProxy(req, res, { id: `restore_${srcKey(src)}`, proxy: src.path, audio: src.audio?.path, displayFilter, audioFilter }, path.join(workDir, 'restore-video'), { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') });
      }
      return true;
    }
    try {
      const out = await route(p, req, res);
      if (st.dirty) ws.dirty = true; // 열린 파일의 설정이 바뀌면 작업 목록도 저장 안 됨
      if (out?.pcm) sendPcm(res, out);
      else if (out === undefined) sendJson(res, 404, { error: 'not found' });
      else sendJson(res, 200, out?.workspace && (!FULL_VIEW.has(p) || url.searchParams.has('light')) ? { ...out, project: slimProject(out.project), preview: undefined, overview: undefined } : out);
    } catch (e) {
      sendJson(res, 400, { error: e.message, code: e.code || 'INTERNAL', detail: e.detail });
    }
    return true;
  };
  handle.openFiles = openFiles;
  handle.close = () => Promise.all([framePv.close(), audioPv.close(), audioNext.close()]);
  return handle;
}
