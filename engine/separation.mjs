// 학습형 음성 분리 실행기(연구용, D-073) — DeepFilterNet3 명령줄 도구(deep-filter.exe v0.5.6)를 로컬에서 실행한다.
// 오프라인: 모델은 실행 파일 안에 들어 있고 네트워크를 쓰지 않는다. 원본은 읽기만 하고 작업 파일은 임시 폴더에 만든 뒤 지운다.
//
// 이 파일은 "DFN 출력 d(채널 하나, 원래 샘플레이트·길이·시간축)"까지만 만든다. 원본에 어떻게 쓰는지(마스크/직접)는 audio.mjs applySeparation.
//
// 기존 연구용 경로(app/lib/voice.mjs)와 다른 점 — 실제 측정(TEST_REPORT 세션 D-073):
//  - 입력: 16비트 모노 변환 대신 원래 샘플레이트면 32비트 부동소수점 그대로. 출력은 도구가 언제나 16비트라 그 양자화만 남는다.
//  - 지연: -D(지연 보정)는 앞 1440샘플(30ms)을 잘라 내고 출력이 그만큼 짧아진다 → 끝 30ms를 잃는다(연구용 경로는 무음으로 채움).
//    여기서는 -D 없이 끝에 0을 덧붙여 돌리고 출력 [1440, 1440 + n)을 쓴다 → 길이·시간축 그대로, 끝 음절까지 처리.
//  - 샘플레이트: 모델은 48kHz만. 다르면 ffmpeg로 48kHz로 바꿔 처리한 뒤 원래 샘플레이트로 되돌리고 보고서에 남긴다(resampled).
//  - 실행 파일 SHA-256을 고정 값과 비교한다. 다르면 쓰지 않는다(fail closed). 없으면 SEPARATION_ENGINE_MISSING — 다른 엔진으로 바꾸지 않는다.
//  - 입력 레벨: 모델은 절대 레벨에 민감하다(실측: RMS −52dBFS 이하 입력 → 출력 전체가 정확히 0, −42dBFS에서도 앞 234ms가 0).
//    카메라 먼 거리 음성은 이 정도로 작다. 그래서 말소리 봉우리 레벨(10ms RMS 95% 분위)을 −20dBFS로 맞추는 이득 하나를 곱해 넣고
//    출력에 그 역수를 곱한다(전체 음량은 그대로, 봉우리는 −6dBFS 이하로 제한 — 16비트 출력 잘림 방지). 이득은 보고서 input_gain_db.
//  - 시작: 앞에 원본 처음 1초를 시간 반전해 붙여(원본 자신의 소리, 결과에서는 잘라 냄) 모델이 0으로 내보내는 첫 프레임과
//    상태 준비를 그 문맥에서 끝낸다. 모델 상태가 길게 남아(실측: 2초 늦게 시작하면 4~8초 뒤에도 −20dB 차이) 미리듣기도
//    렌더와 같은 클립 전체 입력으로 돌린다(같은 입력 → 같은 출력, 캐시).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { channelParams, separationActive, separationChannels } from './audio.mjs';
import { sha256File } from './hash.mjs';
import { decodePcm } from './pcm.mjs';
import { EngineError, requireTool, run } from './tools.mjs';

export const DFN_ENGINE = 'dfn3';
export const DFN_VERSION = 'deep-filter 0.5.6 (DeepFilterNet3 내장 모델)';
export const DFN_SHA256 = '75e11fa16445f560cb6b021521ddb89e89270d13b83089705d98776f58fd7915';
export const DFN_SR = 48000;
export const DFN_DELAY = 1440; // 48kHz 샘플: STFT 960/480 + 모델 앞보기 2프레임 (실측, tests/voice_separation.test.mjs)
const TAIL = DFN_DELAY + 4800; // 끝에 덧붙이는 0 (지연 + 100ms)
const LEAD = DFN_SR; // 앞에 붙이는 원본 시간 반전 문맥(1초)
const TARGET_DB = -20, PEAK_MAX = 0.5;
const PROC_VERSION = 'sep-run-2'; // 실행 방법(패딩·정규화)이 바뀌면 캐시를 다시 만든다

// 말소리 봉우리 레벨을 TARGET_DB로 맞추는 이득(봉우리 PEAK_MAX 이하). 전부 0이면 0
export function dfnInputGain(x, sr) {
  const h = Math.max(1, Math.round(0.01 * sr)), n = Math.floor(x.length / h), lv = [];
  let peak = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; }
  if (!(peak > 0)) return 0;
  for (let f = 0; f < n; f++) { let s = 0; for (let i = f * h; i < (f + 1) * h; i++) s += x[i] * x[i]; if (s > 0) lv.push(10 * Math.log10(s / h)); }
  lv.sort((a, b) => a - b);
  const l95 = lv.length ? lv[Math.floor(0.95 * (lv.length - 1))] : 20 * Math.log10(peak);
  return Math.min(10 ** ((TARGET_DB - l95) / 20), PEAK_MAX / peak);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
// NRS_DEEP_FILTER를 지정하면 그 경로만 본다(없으면 없음 — 다른 곳의 실행 파일로 대신하지 않는다)
export function findDeepFilter() {
  const f = process.env.NRS_DEEP_FILTER || path.join(HERE, '..', 'app', 'bin', process.platform === 'win32' ? 'deep-filter.exe' : 'deep-filter');
  try { return fs.statSync(f).isFile() ? f : null; } catch { return null; }
}

// 실행이 안 되는 이유: 0xC0000135 = 필요한 DLL 없음(이 실행 파일은 Microsoft VCRUNTIME140.dll이 필요하고, Windows에 기본으로 들어 있지 않다 — D-155)
export function deepFilterStartError(code) {
  if ((code >>> 0) === 0xC0000135) return new EngineError('SEPARATION_ENGINE_RUNTIME', '음성 분리 엔진에 필요한 Windows 부품(Microsoft Visual C++ 2015-2022 재배포 패키지 x64)이 이 PC에 없습니다. Microsoft 홈페이지에서 받아 설치한 뒤 앱을 다시 켜세요(사내 PC는 IT 부서에 요청).', 3);
  return new EngineError('SEPARATION_ENGINE_RUNTIME', `음성 분리 엔진을 이 PC에서 실행하지 못했습니다(${code}). 보안 프로그램이 막았는지 확인하세요. 다른 엔진으로 대신 처리하지 않습니다.`, 3);
}
// 실제로 켜지는지(버전 출력) — 파일이 맞아도 DLL이 없거나 보안 프로그램이 막으면 쓸 수 없다
export async function probeDeepFilter(exe) {
  let r;
  try { r = await run(exe, ['--version'], { timeoutMs: 30000 }); } catch (e) { throw deepFilterStartError(e.code || e.message); }
  if (r.code !== 0) throw deepFilterStartError(r.code);
}

let verified = null; // { path, sha256 } — 프로세스마다 한 번 확인
export async function verifyDeepFilter() {
  const exe = findDeepFilter();
  if (!exe) throw new EngineError('SEPARATION_ENGINE_MISSING', '음성 분리 엔진(DeepFilterNet3, deep-filter.exe)이 설치되어 있지 않습니다. 분리를 끄거나 엔진을 설치하세요. 다른 엔진으로 대신 처리하지 않습니다.', 3);
  if (verified?.path === exe) return verified;
  const sha256 = await sha256File(exe);
  if (sha256 !== DFN_SHA256) throw new EngineError('SEPARATION_ENGINE_UNVERIFIED', `음성 분리 엔진 파일이 검증한 배포본과 다릅니다(SHA-256 ${sha256.slice(0, 12)}…). 검증 전 엔진은 쓰지 않습니다.`, 3);
  await probeDeepFilter(exe);
  return (verified = { path: exe, sha256 });
}

// 모노 32비트 부동소수점 WAV
function writeMonoWavF32(file, x, sr) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + x.length * 4, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(3, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(32, 34);
  h.write('data', 36); h.writeUInt32LE(x.length * 4, 40);
  fs.writeFileSync(file, Buffer.concat([h, Buffer.from(x.buffer, x.byteOffset, x.byteLength)]));
}

async function resample(inFile, outFile, sr, signal) {
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-i', inFile, '-af', `aresample=${sr}:filter_size=64`, '-c:a', 'pcm_f32le', outFile], { signal });
  if (r.code !== 0) throw new EngineError('SEPARATION_FAILED', `분리용 샘플레이트 변환 실패: ${r.stderr.slice(-300)}`, 5);
}

export const cacheDir = () => process.env.NRS_SEPARATION_CACHE || path.join(os.tmpdir(), 'nrs-separation-cache');
const CACHE_MAX_BYTES = 2 * 1024 ** 3;
function pruneCache(dir) {
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.f32')).map((f) => { const p = path.join(dir, f), s = fs.statSync(p); return { p, size: s.size, t: s.mtimeMs }; }).sort((a, b) => b.t - a.t);
    let total = 0;
    for (const f of files) { total += f.size; if (total > CACHE_MAX_BYTES) fs.rmSync(f.p, { force: true }); }
  } catch {}
}

// x(채널 하나, sr) → DFN 출력 d(같은 길이·샘플레이트·시간축). 같은 입력은 캐시에서(미리듣기·렌더가 같은 값).
// 반환 { d, info: { engine, version, sha256, resampled, delay_samples_48k, ms, cache } }
export async function dfnSeparate(x, sr, { signal, cache = true } = {}) {
  const tool = await verifyDeepFilter();
  const key = crypto.createHash('sha256').update(`${DFN_SHA256}|${PROC_VERSION}|${sr}|${x.length}|`).update(Buffer.from(x.buffer, x.byteOffset, x.byteLength)).digest('hex').slice(0, 32);
  const dir = cacheDir(), cached = path.join(dir, `${key}.f32`);
  const gain = dfnInputGain(x, sr);
  const info = { engine: DFN_ENGINE, version: DFN_VERSION, sha256: tool.sha256, run: PROC_VERSION, sample_rate: sr, resampled: sr !== DFN_SR ? `${sr}→${DFN_SR}→${sr} Hz (ffmpeg aresample)` : null, delay_samples_48k: DFN_DELAY, lead_context_sec: LEAD / DFN_SR, input_gain_db: gain > 0 ? Math.round(200 * Math.log10(gain)) / 10 : null, output_bits: 16 };
  if (!(gain > 0)) return { d: new Float32Array(x.length), info: { ...info, ms: 0, cache: 'silent-input' } }; // 전부 0 → 0
  if (cache && fs.existsSync(cached) && fs.statSync(cached).size === x.length * 4) {
    const b = fs.readFileSync(cached);
    fs.utimesSync(cached, new Date(), new Date());
    return { d: new Float32Array(b.buffer, b.byteOffset, x.length).slice(), info: { ...info, ms: 0, cache: 'hit' } };
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-sep-'));
  const t0 = performance.now();
  try {
    const inWav = path.join(work, 'in.wav');
    writeMonoWavF32(inWav, Float32Array.from(x, (v) => v * gain), sr);
    let dfnIn = inWav;
    if (sr !== DFN_SR) { dfnIn = path.join(work, 'in48.wav'); await resample(inWav, dfnIn, DFN_SR, signal); }
    // 앞: 처음 1초(짧으면 그만큼)를 시간 반전해 붙인다. 끝: 0을 덧붙인다(지연만큼 늦게 나오는 끝 음절까지 받기 위해)
    const x48 = sr === DFN_SR ? Float32Array.from(x, (v) => v * gain) : (await decodePcm(dfnIn, { signal })).channels[0];
    const n48 = x48.length, lead = Math.min(LEAD, n48 - 1);
    const padded = new Float32Array(lead + n48 + TAIL);
    for (let i = 0; i < lead; i++) padded[i] = x48[lead - i];
    padded.set(x48, lead);
    const src = path.join(work, 'src.wav');
    writeMonoWavF32(src, padded, DFN_SR);
    const outDir = path.join(work, 'out');
    const r = await run(tool.path, ['-a', '100', '-o', outDir, src], { signal }).catch((e) => {
      if (e.name === 'AbortError') throw new EngineError('CANCELLED', '음성 분리를 취소했습니다.', 130);
      throw new EngineError('SEPARATION_FAILED', `음성 분리 엔진 실행 실패: ${e.message}`, 5);
    });
    if (signal?.aborted) throw new EngineError('CANCELLED', '음성 분리를 취소했습니다.', 130);
    const outFile = path.join(outDir, 'src.wav');
    if (r.code !== 0 || !fs.existsSync(outFile)) throw new EngineError('SEPARATION_FAILED', `음성 분리 엔진이 실패했습니다: ${(r.stderr || r.stdout || '').slice(-300)}`, 5);
    const o = (await decodePcm(outFile, { signal })).channels[0];
    // 출력이 덧붙인 입력보다 짧으면(끝 음절을 받지 못함) 길이만 맞추지 않고 실패한다
    if (o.length < lead + DFN_DELAY + n48) throw new EngineError('SEPARATION_FAILED', `음성 분리 출력이 짧습니다(${o.length} < ${lead + DFN_DELAY + n48} 샘플). 끝을 무음으로 채우지 않습니다.`, 5);
    const d48 = o.slice(lead + DFN_DELAY, lead + DFN_DELAY + n48);
    let clipped = 0;
    for (let i = 0; i < d48.length; i++) if (Math.abs(d48[i]) >= 32767 / 32768) clipped++;
    for (let i = 0; i < d48.length; i++) d48[i] /= gain;
    let d = d48;
    if (sr !== DFN_SR) {
      const a = path.join(work, 'd48.wav'), b = path.join(work, 'd.wav');
      writeMonoWavF32(a, d48, DFN_SR);
      await resample(a, b, sr, signal);
      d = (await decodePcm(b, { signal })).channels[0];
      if (Math.abs(d.length - x.length) > Math.ceil(sr / DFN_SR) + 2) throw new EngineError('SEPARATION_FAILED', `샘플레이트를 되돌린 길이가 다릅니다(${d.length} ≠ ${x.length}).`, 5);
      if (d.length !== x.length) { const e = new Float32Array(x.length); e.set(d.subarray(0, x.length)); d = e; } // 변환 반올림 ±1~2샘플만
    }
    for (let i = 0; i < d.length; i++) if (!Number.isFinite(d[i])) throw new EngineError('SEPARATION_FAILED', '음성 분리 출력에 숫자가 아닌 값이 있습니다.', 5);
    const ms = Math.round(performance.now() - t0);
    if (cache) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${cached}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, Buffer.from(d.buffer, d.byteOffset, d.byteLength));
      fs.renameSync(tmp, cached);
      pruneCache(dir);
    }
    return { d, info: { ...info, ms, rtf: Math.round((ms / 1000 / (x.length / sr)) * 1000) / 1000, cache: cache ? 'miss' : 'off', output_clipped_samples: clipped } };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// 분리를 켠 채널마다 엔진을 돌린다 → audioProcessor/processAudio의 separations. channels: Float32Array[] (클립 전체)
export async function prepareSeparation(params, channels, sr, { signal } = {}) {
  const out = [];
  for (const ci of separationChannels(params, channels.length)) {
    // 소리 나누기(D-145)도 같은 엔진 출력(음성 몫)을 쓴다
    const cp = channelParams(params, ci), engine = separationActive(cp) ? cp.separation.engine : DFN_ENGINE;
    if (engine !== DFN_ENGINE) throw new EngineError('BAD_PARAM', `지원하지 않는 분리 엔진입니다: ${engine}`, 2);
    out[ci] = await dfnSeparate(channels[ci], sr, { signal });
  }
  return out;
}
