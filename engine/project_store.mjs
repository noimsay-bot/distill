// 비파괴 프로젝트 저장소 (DEVELOPMENT_SPEC F-01, §5.4)
// - 원본은 참조만 한다(절대/상대 경로 + SHA-256 + 크기 + 수정시각).
// - 모든 효과는 기본 비활성(enabled:false, 강도 0) — P0 안전 기본값.
// - 저장은 임시 파일 → 원자적 이름 바꾸기. 실패하면 이전 파일이 그대로 남는다.
import fs from 'node:fs';
import path from 'node:path';
import { AUDIO_ALGORITHM_V2 } from './audio.mjs';
import { DENOISE_ALGORITHM_V2 } from './denoise.mjs';
import { EXPOSURE_ALGORITHM_V3 } from './exposure.mjs';
import { STAB_ALGORITHM_V4 } from './stabilize_v2.mjs';
import { sha256File } from './hash.mjs';
import { inspect, videoTimestamps } from './media_io.mjs';
import { WB_ALGORITHM_V3 } from './whitebalance.mjs';
import { EngineError } from './tools.mjs';
import { planOutputs, publishOutputs, stageName } from './output_guard.mjs';
import { ensureDir } from './ensure_dir.mjs';

export const SCHEMA_VERSION = 1;

// 효과 기본값: 모두 OFF / 강도 0 / 원음 혼합 변경 없음
export function defaultFilters() {
  return [
    {
      id: 'audio_restore',
      enabled: false,
      // 새 프로젝트는 v2. algorithm이 없는 예전 프로젝트는 v1로 처리된다(재현성)
      params: { algorithm: AUDIO_ALGORITHM_V2, strength: 0, highpass_hz: 0, notch_hz: 0, notch_harmonics: 0, eq: [], noise_profile: null, wet: 100, attack_ms: 50, release_ms: 300 },
    },
    // 새 프로젝트는 v3(D-076: 원본 기준 마스크·얼굴 중심·명암 보존·하이라이트 보호). algorithm이 없는 예전 프로젝트는 v2(재현성)
    { id: 'masked_exposure', enabled: false, params: { algorithm: EXPOSURE_ALGORITHM_V3, ev: 0.0, shadows: 0, midtones: 0, contrast: 0, saturation: 0, feather: 0, expand: 0, mix: 100, shading: 50, highlight: 50, assume_transfer: null }, mask_id: null },
    { id: 'video_denoise', enabled: false, params: { algorithm: DENOISE_ALGORITHM_V2, strength: 0, chroma: 0, spatial: 0, temporal_radius: 0, mix: 100 } }, // 새 프로젝트 = v2(D-080). algorithm이 없는 예전 프로젝트 = v1
    // 화이트밸런스: 전역(temperature/tint) + 영역별(regions: [{mask_id, temperature, tint, feather, expand, mix}])
    // 새 프로젝트는 v2(정확한 전송 곡선). algorithm이 없는 예전 프로젝트는 v1(재현성, D-050)
    // 새 프로젝트는 v3(D-078 — 현장 색감 보존, 기준 영역 측정, 영역·인물은 잔여만). algorithm이 없는 예전 프로젝트는 v1, v2로 저장된 것은 v2 그대로
    { id: 'white_balance', enabled: false, params: { algorithm: WB_ALGORITHM_V3, temperature: 0, tint: 0, assume_color: null, regions: [] } },
    // 새 프로젝트는 v4(D-096: 헤드룸 보호 = 머리끝이 잘리지 않음, 기본 꺼짐 — 필요할 때 켬). algorithm이 없는 예전 프로젝트는 v1, 저장된 v2·v3는 그대로(재현성)
    { id: 'stabilize', enabled: false, params: { algorithm: STAB_ALGORITHM_V4, mode: 'smooth', smoothing: 1.5, max_crop: 8, headroom_protect: false, auto_intent: true, exclude_ranges: [], analysis: null } },
  ];
}

const nowIso = () => new Date().toISOString();
const sameFile = (a, b) => {
  const na = path.resolve(a), nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
};

export function createProject(name = 'untitled') {
  const t = nowIso();
  return { schema_version: SCHEMA_VERSION, project_name: name, created_at: t, updated_at: t, sources: [], clips: [], masks: [], export: { preset_id: null }, history: [{ at: t, action: 'create' }] };
}

function sourceMetadata(info) {
  const v = info.video[0], a = info.audio[0];
  return {
    container: info.container,
    duration: info.duration,
    timecode: info.timecode,
    has_video: !!v,
    has_audio: !!a,
    fps_num: v?.fps_num ?? null,
    fps_den: v?.fps_den ?? null,
    vfr: v?.vfr ?? null,
    field_order: v?.field_order ?? null,
    width: v?.width ?? null,
    height: v?.height ?? null,
    pix_fmt: v?.pix_fmt ?? null,
    color_transfer: v?.color_transfer ?? null,
    hdr: v?.hdr ?? false,
    sample_rate: a?.sample_rate ?? null,
    audio_channels: info.audio.map((x) => x.channels),
  };
}

// 원본 추가: 실제 SHA-256 계산값을 기록한다(자리표시자 금지 — §5.4)
// known: 호출한 쪽이 이미 읽은 미디어 정보·SHA-256(같은 파일을 다시 통째로 읽지 않게 — 복구 작업용 묶음 파일 등)
export async function addSource(project, file, known = {}) {
  const info = known.info || (await inspect(file));
  // known.hashPending(D-054): 해시를 호출한 쪽이 뒤에서 계산해 채운다(그동안 null — validateProject·렌더는 거부/대기)
  const sha256 = known.sha256 || (known.hashPending ? null : await sha256File(info.path));
  const id = `src${project.sources.length + 1}`;
  const src = { id, path: info.path, sha256, size: info.size, mtime_ms: info.mtime_ms, metadata: sourceMetadata(info), warnings: info.warnings };
  // 음성이 다른 파일이면(P2: 채널을 합친 작업용 WAV) 그 경로·크기·SHA-256. known.info는 영상 + 이 음성을 합친 정보여야 한다
  if (known.audio) src.audio = { path: known.audio.path, sha256: known.audio.sha256, size: fs.statSync(known.audio.path).size };
  project.sources.push(src);
  // 원본 전체를 하나의 클립으로 (in/out은 영상이면 프레임, 음성만 있으면 샘플)
  const m = src.metadata;
  const clip = { id: `clip${project.clips.length + 1}`, source_id: id, filters: defaultFilters() };
  if (m.has_video && m.fps_num && m.fps_den) {
    clip.in_frame = 0;
    // 영상 스트림의 프레임 수를 우선(컨테이너 길이는 음성이 더 길면 1프레임 이상 클 수 있다)
    const v = info.video[0];
    // 프레임 수를 모르면(MKV 등) 실제 프레임 표시 시각 개수로(D-080) — 컨테이너 길이(음성이 더 길면 그 길이)로 계산하면 없는 프레임이 생겼다(재현: 영상 75·음성 3.2초 → 80)
    clip.out_frame_exclusive = v.vfr || !(v.nb_frames || v.duration) ? (await videoTimestamps(info.path)).length : v.nb_frames || Math.round(v.duration * m.fps_num / m.fps_den);
    m.video_frames = clip.out_frame_exclusive; // 원본 전체 구간 판단용(clipRange)
  } else {
    clip.in_sample = 0;
    clip.out_sample_exclusive = Math.round((m.duration || 0) * (m.sample_rate || 48000));
  }
  project.clips.push(clip);
  project.history.push({ at: nowIso(), action: 'add_source', source_id: id, sha256 });
  return src;
}

function checkSchema(p) {
  if (!p || typeof p !== 'object') throw new EngineError('PROJECT_INVALID', '프로젝트 파일 형식이 올바르지 않습니다.', 2);
  if (p.schema_version !== SCHEMA_VERSION) throw new EngineError('PROJECT_SCHEMA', `지원하지 않는 프로젝트 스키마 버전입니다: ${p.schema_version}`, 2);
  for (const k of ['sources', 'clips', 'masks', 'history']) if (!Array.isArray(p[k])) throw new EngineError('PROJECT_INVALID', `프로젝트에 ${k} 항목이 없습니다.`, 2);
  const ids = new Set(p.sources.map((s) => s.id));
  for (const c of p.clips) if (!ids.has(c.source_id)) throw new EngineError('PROJECT_INVALID', `클립 ${c.id}의 원본(${c.source_id})이 없습니다.`, 2);
}

export function saveProject(project, file, protectedFiles = []) {
  checkSchema(project);
  const out = path.resolve(file);
  for (const s of project.sources) if (sameFile(s.path, out)) throw new EngineError('OUTPUT_IS_SOURCE', '프로젝트 파일 경로가 원본 미디어와 같습니다.', 2);
  const inputs = [...protectedFiles, ...project.sources.flatMap(s => [s.path, s.audio?.path, ...(s.origin || []).map(o => o.path)])];
  const plan = planOutputs([out], inputs, true);
  project.updated_at = nowIso();
  // 상대 경로도 함께 기록(프로젝트 폴더를 옮겼을 때 찾기 위해)
  for (const s of project.sources) s.rel_path = path.relative(path.dirname(out), s.path).split(path.sep).join('/');
  project.history.push({ at: project.updated_at, action: 'save' });
  ensureDir(path.dirname(out)); // D:\ 같은 드라이브 맨 위도(D-167)
  const tmp = stageName(out);
  try {
    fs.writeFileSync(tmp, JSON.stringify(project, null, 2) + '\n', { flag: 'wx' });
    publishOutputs(plan, [[tmp, out]], inputs);
  } finally { fs.rmSync(tmp, { force: true }); }
  return out;
}

export function loadProject(file) {
  let p;
  try {
    p = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new EngineError('PROJECT_UNREADABLE', `프로젝트를 읽을 수 없습니다: ${e.message}`, 2);
  }
  checkSchema(p);
  // 새 효과가 추가되기 전 저장한 프로젝트도 비활성 기본값으로 열 수 있게 한다.
  for (const clip of p.clips) for (const filter of defaultFilters())
    if (!clip.filters.some((f) => f.id === filter.id)) clip.filters.push(filter);
  // 절대 경로가 없으면 상대 경로로 찾는다
  for (const s of p.sources) {
    if (!fs.existsSync(s.path) && s.rel_path) {
      const alt = path.resolve(path.dirname(path.resolve(file)), s.rel_path);
      if (fs.existsSync(alt)) s.path = alt;
    }
  }
  return p;
}

// 원본 확인: 없어짐/크기·시각 변경/해시 변경. hash: 파일 SHA-256을 읽는 함수(뒤에서 확인할 때 사용자 조작에 양보하는 읽기)
export async function validateProject(project, { deep = true, hash = sha256File } = {}) {
  checkSchema(project);
  const issues = [];
  for (const s of project.sources) {
    let st;
    try {
      st = fs.statSync(s.path);
    } catch {
      issues.push({ code: 'SOURCE_MISSING', source_id: s.id, message: `원본을 찾을 수 없습니다: ${s.path}` });
      continue;
    }
    if (st.size !== s.size) {
      issues.push({ code: 'SOURCE_CHANGED', source_id: s.id, message: `원본 크기가 바뀌었습니다: ${s.path}` });
      continue;
    }
    if (!s.sha256) {
      // 열 때 해시를 뒤로 미룬 원본(D-054)이 아직 확인되지 않았다 — 기준 값이 없으므로 확인됨으로 보지 않는다(fail closed)
      issues.push({ code: 'SOURCE_UNVERIFIED', source_id: s.id, message: `원본 SHA-256 확인이 아직 끝나지 않았습니다: ${s.path}` });
      continue;
    }
    if (deep) {
      const h = await hash(s.path);
      if (h !== s.sha256) issues.push({ code: 'SOURCE_CHANGED', source_id: s.id, message: `원본 SHA-256이 다릅니다: ${s.path}` });
    }
    if (s.audio) {
      let ast;
      try { ast = fs.statSync(s.audio.path); } catch { issues.push({ code: 'SOURCE_MISSING', source_id: s.id, message: `원본 음성(작업용 파일)을 찾을 수 없습니다: ${s.audio.path}` }); continue; }
      if (ast.size !== s.audio.size || (deep && (await hash(s.audio.path)) !== s.audio.sha256)) issues.push({ code: 'SOURCE_CHANGED', source_id: s.id, message: `원본 음성(작업용 파일)이 바뀌었습니다: ${s.audio.path}` });
    }
  }
  return { ok: issues.length === 0, issues };
}
