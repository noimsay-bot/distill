// 자동 점검 항목 (DEVELOPMENT_SPEC §7.1 T-01~T-14). self-test와 node:test가 같은 코드를 쓴다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { measureLagSamples, processAudio } from './audio.mjs';
import { makeFixtures, SR } from './fixtures.mjs';
import { sha256File } from './hash.mjs';
import { inspect } from './media_io.mjs';
import { decodePcm } from './pcm.mjs';
import { addSource, createProject, loadProject, saveProject, validateProject } from './project_store.mjs';
import { exposureWarnings, makeTone, maskShapeAt, newExposureStats, pixelFormat, planesOf, processFrame, rasterizeMask, resolveTransfer, validateMask } from './exposure.mjs';
import { previewAudio } from './preview.mjs';
import { requireTool, run } from './tools.mjs';
import { applyKey, suggestKey, validateKey } from './colorkey.mjs';
import { denoiseFrame, newDenoiseStats } from './denoise.mjs';
import { measureLoudness } from './loudness.mjs';
import { alignedNoise, autoAudio, autoDenoise, autoExposure, autoWb, madSigma } from './auto.mjs';
import { computeScopes } from './scopes.mjs';
import { decodeFrame, decodeFrames, newChainStats, processChainFrame, videoChainSetup } from './video_render.mjs';
import { applyWbStep, neutralFromRgb, newWbStats, resolveColor, sampleLinearRgb, WB_MATRICES, wbGains } from './whitebalance.mjs';
import { renderProject } from './render.mjs';
import { auditRepository } from './safety.mjs';
import { EngineError, findTool } from './tools.mjs';

export async function makeContext() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-test-'));
  const fx = await makeFixtures(path.join(dir, 'fixtures'));
  settleFiles(Object.values(fx.files));
  return { dir, ...fx };
}
// 시험 원본을 '기록이 끝난 파일'로(내용 변경 시각 1시간 전) — 방금 쓴 파일은 출력 재사용이 상태 지문을 믿지 않고 렌더한다(D-093)
export function settleFiles(files) {
  const t = new Date(Date.now() - 3600e3);
  for (const f of files) fs.utimesSync(f, t, t);
}
// Windows: 방금 끝난 ffmpeg·작업자가 파일을 잠깐 쥐고 있으면 EPERM/EBUSY — 전체 시험 부하에서 정리만 실패하던 것(2026-11-02)
export const cleanupContext = (ctx) => fs.rmSync(ctx.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

async function projectFor(ctx, file, mutate) {
  const p = createProject('test');
  await addSource(p, file);
  mutate?.(p);
  const pf = path.join(ctx.dir, `p_${Math.random().toString(36).slice(2)}.json`);
  saveProject(p, pf);
  return { p: loadProject(pf), pf };
}
const rms = (x, a = 0, b = x.length) => {
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
};
const db = (v) => 20 * Math.log10(v + 1e-12);
const seg = (sec) => Math.round(sec * SR);
// 영상 전체를 원래 픽셀 형식 그대로 프레임별 Buffer로
async function decodeAllFrames(file, v) {
  const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-nostdin', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', v.pix_fmt, 'pipe:1'], { binary: true });
  const frames = [];
  for (let o = 0; o + f.frameSize <= r.stdout.length; o += f.frameSize) frames.push(r.stdout.subarray(o, o + f.frameSize));
  return frames;
}
function enableAudio(p, params) {
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  f.enabled = true;
  Object.assign(f.params, params);
}

export const CHECKS = [
  {
    id: 'M0-tools',
    name: 'ffmpeg/ffprobe 탐지',
    run: async () => {
      assert.ok(findTool('ffmpeg'), 'ffmpeg 없음');
      assert.ok(findTool('ffprobe'), 'ffprobe 없음');
      return { ffmpeg: findTool('ffmpeg') };
    },
  },
  {
    id: 'M0-inspect',
    name: '메타데이터 검사(분수 FPS·필드·색공간·오디오)',
    run: async (ctx) => {
      const v = await inspect(ctx.files.video);
      assert.equal(v.video[0].fps_num, 30000);
      assert.equal(v.video[0].fps_den, 1001);
      assert.equal(v.audio[0].sample_rate, 48000);
      const a = await inspect(ctx.files.stereo);
      assert.equal(a.audio[0].channels, 2);
      return { video_fps: `${v.video[0].fps_num}/${v.video[0].fps_den}`, field_order: v.video[0].field_order, warnings: v.warnings.map((w) => w.code) };
    },
  },
  {
    id: 'T-08',
    name: '프로젝트 저장·재열기 round-trip',
    run: async (ctx) => {
      const p = createProject('roundtrip');
      await addSource(p, ctx.files.noisy);
      enableAudio(p, { strength: 37, highpass_hz: 80, eq: [{ freq_hz: 3000, gain_db: 2, q: 1 }], bypass_ranges: [{ start_sec: 2, end_sec: 3 }] });
      p.masks.push({ id: 'm1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.4, rx: 0.1, ry: 0.15 }] });
      const pf = path.join(ctx.dir, 'rt.json');
      saveProject(p, pf);
      const q = loadProject(pf);
      assert.deepEqual(q.clips, p.clips);
      assert.deepEqual(q.masks, p.masks);
      assert.equal(q.sources[0].sha256, await sha256File(ctx.files.noisy));
      assert.notEqual(q.sources[0].sha256, '<actual hash at import>');
      return { sha256: q.sources[0].sha256.slice(0, 16) + '…' };
    },
  },
  {
    id: 'F-01-defaults',
    name: '모든 효과 기본 OFF',
    run: async (ctx) => {
      const p = createProject('d');
      await addSource(p, ctx.files.noisy);
      for (const f of p.clips[0].filters) assert.equal(f.enabled, false, `${f.id} 기본값이 켜져 있음`);
      const ap = p.clips[0].filters.find((f) => f.id === 'audio_restore').params;
      assert.equal(ap.strength, 0);
      assert.equal(ap.algorithm, 'nrs-spectral-attenuation-2');
      return { filters: p.clips[0].filters.map((f) => f.id) };
    },
  },
  {
    id: 'T-01',
    name: '효과 OFF 렌더 = 원본 신호 동일 + 원본 해시 불변',
    run: async (ctx) => {
      const { p, pf } = await projectFor(ctx, ctx.files.noisy);
      const before = await sha256File(ctx.files.noisy);
      const out = path.join(ctx.dir, 'bypass.wav');
      const rep = await renderProject(p, out);
      const a = await decodePcm(ctx.files.noisy), b = await decodePcm(out);
      assert.equal(a.channels[0].length, b.channels[0].length);
      let maxDiff = 0;
      for (let i = 0; i < a.channels[0].length; i++) maxDiff = Math.max(maxDiff, Math.abs(a.channels[0][i] - b.channels[0][i]));
      assert.equal(maxDiff, 0, `신호 차이 ${maxDiff}`);
      assert.equal(await sha256File(ctx.files.noisy), before);
      assert.ok(rep.sources[0].unchanged);
      // 효과를 켜도 강도 0·필터 없음이면 바이패스(0% = 원음과 동일)
      enableAudio(p, { strength: 0 });
      const out2 = path.join(ctx.dir, 'zero.wav');
      await renderProject(p, out2);
      const c = await decodePcm(out2);
      assert.deepEqual(Array.from(c.channels[0].subarray(0, 4800)), Array.from(a.channels[0].subarray(0, 4800)));
      return { max_sample_diff: maxDiff, pipeline: rep.pipeline, project: path.basename(pf) };
    },
  },
  {
    id: 'T-02',
    name: '무음 입력 → 새 신호 생성 없음',
    run: async (ctx) => {
      const { channels } = await decodePcm(ctx.files.silent);
      const r = processAudio(channels, SR, { strength: 100, highpass_hz: 80, notch_hz: 60, notch_harmonics: 3, wet: 100 });
      const peak = r.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      assert.equal(peak, 0, `무음에서 신호 발생: ${peak}`);
      // 말 사이 쉼(원본 잡음만 있는 구간)에서도 출력이 입력보다 커지지 않는다
      const n = await decodePcm(ctx.files.noise);
      const rn = processAudio(n.channels, SR, { strength: 100 });
      assert.ok(rms(rn.channels[0]) <= rms(n.channels[0]) * 1.0001);
      return { silent_peak: peak, noise_only_out_db: db(rms(rn.channels[0])).toFixed(1), noise_only_in_db: db(rms(n.channels[0])).toFixed(1), max_gain: r.stats.max_gain ?? 'n/a' };
    },
  },
  {
    id: 'T-03',
    name: '지속 잡음 감소(설정값에 따라) + 음성 보존',
    run: async (ctx) => {
      const noisy = (await decodePcm(ctx.files.noisy)).channels[0];
      const clean = (await decodePcm(ctx.files.clean)).channels[0];
      const noise = (await decodePcm(ctx.files.noise)).channels[0];
      const sylls = ctx.syllables;
      const speechIdx = [], gapIdx = [];
      // 음절 안(음성)과 쉼(잡음만) 구간 표본
      for (const [a, b] of sylls) speechIdx.push([seg(a + 0.03), seg(b - 0.03)]);
      for (let i = 0; i < sylls.length - 1; i++) if (sylls[i + 1][0] - sylls[i][1] > 0.12) gapIdx.push([seg(sylls[i][1] + 0.03), seg(sylls[i + 1][0] - 0.03)]);
      const level = (x, ranges) => db(Math.sqrt(ranges.reduce((s, [a, b]) => s + rms(x, a, b) ** 2 * (b - a), 0) / ranges.reduce((s, [a, b]) => s + (b - a), 0)));
      const results = {};
      for (const strength of [30, 60, 100]) {
        for (const mode of ['profile', 'auto']) {
          const params = { strength, highpass_hz: 80, notch_hz: 60, notch_harmonics: 2, ...(mode === 'profile' ? { noise_profile: { start_sec: ctx.noiseOnly[0], end_sec: ctx.noiseOnly[1] } } : {}) };
          const y = processAudio([noisy], SR, params).channels[0];
          // 잔여 잡음 = 출력 − (같은 하이패스·노치를 거친) 깨끗한 음성. IIR 필터 자체의 음성 변화는 잡음으로 세지 않는다.
          const cref = processAudio([clean], SR, { ...params, strength: 0, noise_profile: null }).channels[0];
          const resid = Float32Array.from(y, (v, i) => v - cref[i]);
          results[`${mode}_${strength}`] = {
            gap_noise_db: level(y, gapIdx).toFixed(1),
            speech_level_db: level(y, speechIdx).toFixed(1),
            residual_vs_clean_db: db(rms(resid)).toFixed(1),
          };
        }
      }
      const inGap = level(noisy, gapIdx), inSpeech = level(noisy, speechIdx), cleanSpeech = level(clean, speechIdx);
      results.input = { gap_noise_db: inGap.toFixed(1), speech_level_db: inSpeech.toFixed(1), residual_vs_clean_db: db(rms(noise)).toFixed(1), clean_speech_db: cleanSpeech.toFixed(1) };
      // 강도가 높을수록 쉼 구간 잡음이 줄어야 한다
      const g = (k) => Number(results[k].gap_noise_db);
      assert.ok(g('profile_30') < inGap - 3, '강도 30에서 잡음 감소 부족');
      assert.ok(g('profile_60') < g('profile_30'), '강도 60이 30보다 더 줄여야 함');
      assert.ok(g('profile_100') < g('profile_60'), '강도 100이 60보다 더 줄여야 함');
      assert.ok(g('auto_100') < inGap - 6, '자동 추정 모드 잡음 감소 부족');
      // 음성 레벨은 크게 깎이지 않아야 한다(3dB 이내)
      assert.ok(Number(results.profile_100.speech_level_db) > cleanSpeech - 3, '음성이 과도하게 감쇠됨');
      // 깨끗한 음성에 더 가까워져야 한다
      assert.ok(Number(results.profile_60.residual_vs_clean_db) < db(rms(noise)) - 6, '원음 근접도 개선 부족(6dB 미만)');
      return results;
    },
  },
  {
    id: 'T-03b',
    name: '원음 혼합(wet/dry)·구간 바이패스·제거 성분',
    run: async (ctx) => {
      const x = (await decodePcm(ctx.files.noisy)).channels[0];
      const full = processAudio([x], SR, { strength: 80, wet: 100 }).channels[0];
      const half = processAudio([x], SR, { strength: 80, wet: 50 }).channels[0];
      for (let i = 10000; i < 10010; i++) assert.ok(Math.abs(half[i] - (0.5 * full[i] + 0.5 * x[i])) < 1e-5, 'wet 50% 혼합 불일치');
      const bp = processAudio([x], SR, { strength: 80, bypass_ranges: [{ start_sec: 4, end_sec: 5 }] }).channels[0];
      for (let i = seg(4.1); i < seg(4.9); i += 997) assert.equal(bp[i], x[i], '바이패스 구간이 원음과 다름');
      return { wet50_ok: true, bypass_ok: true };
    },
  },
  {
    id: 'T-03c',
    name: '하이패스 + 원음 혼합: 위상 상쇄 없음(영위상 필터)',
    run: async () => {
      // 예전(최소 위상 IIR)에는 하이패스 70Hz + wet 60%에서 80Hz가 −12dB까지 상쇄됐다
      const out = {};
      for (const f of [60, 80, 100, 150]) {
        const x = Float32Array.from({ length: SR * 3 }, (_, i) => Math.sin((2 * Math.PI * f * i) / SR));
        const peak = (v) => v.subarray(SR, 2 * SR).reduce((m, s) => Math.max(m, Math.abs(s)), 0);
        const h = peak(processAudio([x], SR, { highpass_hz: 70, wet: 100 }).channels[0]);
        const w = peak(processAudio([x], SR, { highpass_hz: 70, wet: 60 }).channels[0]);
        const ideal = 0.6 * h + 0.4;
        assert.ok(Math.abs(db(w) - db(ideal)) < 0.05, `${f}Hz: wet60 ${db(w).toFixed(2)}dB, 기대 ${db(ideal).toFixed(2)}dB`);
        out[`${f}Hz_db`] = db(w).toFixed(2);
      }
      // 설정 주파수에서 −3dB
      const x = Float32Array.from({ length: SR * 3 }, (_, i) => Math.sin((2 * Math.PI * 70 * i) / SR));
      const at = db(processAudio([x], SR, { highpass_hz: 70 }).channels[0].subarray(SR, 2 * SR).reduce((m, s) => Math.max(m, Math.abs(s)), 0));
      assert.ok(Math.abs(at + 3.01) < 0.2, `70Hz 하이패스 차단점 ${at.toFixed(2)}dB`);
      return { ...out, cutoff_db: at.toFixed(2) };
    },
  },
  {
    id: 'T-03v2',
    name: 'nrs-spectral-attenuation-2: 증폭 없음·무음 유지·잡음 감소·음성 보존·클립 끝까지 처리',
    run: async (ctx) => {
      const V2 = { algorithm: 'nrs-spectral-attenuation-2' };
      const { channels } = await decodePcm(ctx.files.silent);
      const s = processAudio(channels, SR, { ...V2, strength: 100, wet: 100 });
      assert.equal(s.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0), 0, '무음에서 신호 발생');
      const n = (await decodePcm(ctx.files.noise)).channels[0];
      const rn = processAudio([n], SR, { ...V2, strength: 100 });
      assert.ok(rms(rn.channels[0]) <= rms(n) * 1.0001, '잡음만 있는 입력이 커짐');
      assert.ok(rn.stats.max_gain <= 1, `이득 ${rn.stats.max_gain}`);

      const noisy = (await decodePcm(ctx.files.noisy)).channels[0];
      const clean = (await decodePcm(ctx.files.clean)).channels[0];
      const sylls = ctx.syllables;
      const speechIdx = sylls.map(([a, b]) => [seg(a + 0.03), seg(b - 0.03)]);
      const gapIdx = [];
      for (let i = 0; i < sylls.length - 1; i++) if (sylls[i + 1][0] - sylls[i][1] > 0.12) gapIdx.push([seg(sylls[i][1] + 0.03), seg(sylls[i + 1][0] - 0.03)]);
      const level = (x, ranges) => db(Math.sqrt(ranges.reduce((t, [a, b]) => t + rms(x, a, b) ** 2 * (b - a), 0) / ranges.reduce((t, [a, b]) => t + (b - a), 0)));
      const sisdr = (r, e) => {
        let d = 0, rr = 0;
        for (let i = 0; i < r.length; i++) { d += r[i] * e[i]; rr += r[i] * r[i]; }
        let t = 0, q = 0;
        for (let i = 0; i < r.length; i++) { const v = (d / rr) * r[i]; t += v * v; q += (e[i] - v) ** 2; }
        return 10 * Math.log10(t / q);
      };
      const inGap = level(noisy, gapIdx), cleanSpeech = level(clean, speechIdx);
      const res = {};
      for (const mode of ['profile', 'auto']) {
        const np = mode === 'profile' ? { noise_profile: { start_sec: ctx.noiseOnly[0], end_sec: ctx.noiseOnly[1] } } : {};
        const g = {};
        for (const strength of [30, 60, 100]) {
          const y = processAudio([noisy], SR, { ...V2, strength, ...np }).channels[0];
          g[strength] = level(y, gapIdx);
          res[`${mode}_${strength}`] = { gap_noise_db: g[strength].toFixed(1), speech_level_db: level(y, speechIdx).toFixed(1), si_sdr: sisdr(clean, y).toFixed(2) };
          assert.ok(level(y, speechIdx) > cleanSpeech - 3, `${mode} ${strength}: 음성 과도 감쇠`);
        }
        assert.ok(g[30] < inGap - 3 && g[60] < g[30] && g[100] < g[60], `${mode}: 강도에 따른 잡음 감소가 단조롭지 않음`);
      }
      // 자동 추정 모드에서 v2는 v1보다 원음에 가까워야 한다(v1은 클립 앞뒤 0 채움 때문에 처음·끝을 거의 처리하지 못함)
      const v1 = sisdr(clean, processAudio([noisy], SR, { strength: 60 }).channels[0]);
      assert.ok(Number(res.auto_60.si_sdr) > v1 + 1, `자동 모드 v2 ${res.auto_60.si_sdr} vs v1 ${v1.toFixed(2)}`);
      // 처음 잡음 구간(0.2~1.3초)도 줄어야 한다
      const ya = processAudio([noisy], SR, { ...V2, strength: 60 }).channels[0];
      const head = [[seg(0.2), seg(1.3)]];
      assert.ok(level(ya, head) < level(noisy, head) - 6, `클립 앞 잡음 감소 ${(level(noisy, head) - level(ya, head)).toFixed(1)}dB`);
      // 지연 0
      const lag = measureLagSamples(noisy, ya, 960);
      assert.equal(lag, 0, `지연 ${lag} 샘플`);
      return { input_gap_db: inGap.toFixed(1), clean_speech_db: cleanSpeech.toFixed(1), v1_auto60_si_sdr: v1.toFixed(2), head_reduction_db: (level(noisy, head) - level(ya, head)).toFixed(1), ...res };
    },
  },
  {
    id: 'T-04',
    name: '립싱크: 처리 결과 지연 0 샘플 + 영상 결합',
    run: async (ctx) => {
      const x = (await decodePcm(ctx.files.noisy)).channels[0];
      const y = processAudio([x], SR, { strength: 70, highpass_hz: 100, notch_hz: 60, notch_harmonics: 2, eq: [{ freq_hz: 2500, gain_db: 3, q: 1 }] }).channels[0];
      const lag = measureLagSamples(x, y, 960);
      assert.ok(Math.abs(lag) <= 48, `지연 ${lag} 샘플`); // 1ms 이내(1프레임 = 1601샘플)
      // 영상과 결합 렌더: 영상 스트림 복사, 프레임 수·길이 유지
      const { p } = await projectFor(ctx, ctx.files.video, (pp) => enableAudio(pp, { strength: 60, highpass_hz: 80 }));
      const out = path.join(ctx.dir, 'restored.mov');
      const rep = await renderProject(p, out);
      const vi = await inspect(ctx.files.video), vo = await inspect(out);
      assert.equal(vo.video[0].codec, vi.video[0].codec);
      assert.ok(Math.abs(vo.duration - vi.duration) < 0.05, `길이 차 ${vo.duration - vi.duration}`);
      const ya = (await decodePcm(out)).channels[0];
      const xa = (await decodePcm(ctx.files.video)).channels[0];
      const lag2 = measureLagSamples(xa, ya, 1601);
      assert.ok(Math.abs(lag2) <= 1601, `영상 결합 후 지연 ${lag2} 샘플`);
      return { dsp_lag_samples: lag, muxed_lag_samples: lag2, frame_samples: 1601, pipeline: rep.pipeline };
    },
  },
  {
    id: 'T-07',
    name: '영상 프레임 수·순서 유지',
    run: async (ctx) => {
      const { p } = await projectFor(ctx, ctx.files.video, (pp) => enableAudio(pp, { strength: 50 }));
      const out = path.join(ctx.dir, 'frames.mov');
      await renderProject(p, out);
      const count = async (f) => {
        const r = await import('./tools.mjs').then((m) => m.run(m.requireTool('ffprobe'), ['-v', 'error', '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', f]));
        return parseInt(r.stdout.trim(), 10);
      };
      const a = await count(ctx.files.video), b = await count(out);
      assert.ok(Number.isInteger(a) && a > 0, `프레임 수를 읽지 못함: ${a}`);
      assert.equal(b, a);
      // 영상 패킷이 바이트 단위로 같은지(스트림 복사)
      const h = async (f) => (await import('./tools.mjs').then((m) => m.run(m.requireTool('ffmpeg'), ['-v', 'error', '-i', f, '-map', '0:v', '-c', 'copy', '-f', 'md5', '-']))).stdout.trim();
      assert.equal(await h(out), await h(ctx.files.video));
      return { frames: a };
    },
  },
  {
    id: 'T-09',
    name: '렌더 취소 → 부분 파일 없음',
    run: async (ctx) => {
      const { p } = await projectFor(ctx, ctx.files.noisy, (pp) => enableAudio(pp, { strength: 50 }));
      const out = path.join(ctx.dir, 'cancel.wav');
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(renderProject(p, out, { signal: ac.signal }), (e) => e.code === 'CANCELLED' && e.exitCode === 130);
      assert.ok(!fs.existsSync(out), '취소했는데 출력 파일이 있음');
      const leftovers = fs.readdirSync(ctx.dir).filter((f) => f.includes('.part'));
      assert.equal(leftovers.length, 0, `임시 파일 남음: ${leftovers}`);
      return { output_exists: false };
    },
  },
  {
    id: 'T-11',
    name: '출력=원본 거부, 원본 변경 감지',
    run: async (ctx) => {
      const copy = path.join(ctx.dir, 'mutable.wav');
      fs.copyFileSync(ctx.files.noisy, copy);
      const { p } = await projectFor(ctx, copy);
      await assert.rejects(renderProject(p, copy, { overwrite: true }), (e) => e.code === 'OUTPUT_IS_SOURCE');
      fs.appendFileSync(copy, Buffer.from([0]));
      const v = await validateProject(p);
      assert.equal(v.ok, false);
      await assert.rejects(renderProject(p, path.join(ctx.dir, 'x.wav')), (e) => e.code === 'MEDIA_MISMATCH' && e.exitCode === 4);
      return { refused_same_path: true, detected_change: v.issues.map((i) => i.code) };
    },
  },
  {
    id: 'T-14',
    name: '지원하지 않는 입력 → 명시적 오류(종료 코드 3)',
    run: async (ctx) => {
      await assert.rejects(inspect(ctx.files.garbage), (e) => e instanceof EngineError && e.exitCode === 3);
      const p = createProject('x');
      await assert.rejects(addSource(p, ctx.files.garbage), (e) => e.exitCode === 3);
      return { rejected: true };
    },
  },
  {
    id: 'M1-preview',
    name: '미리듣기 A/B: 효과 OFF = 원음 동일, 결과 + 제거 성분 = 원음',
    run: async (ctx) => {
      const { p } = await projectFor(ctx, ctx.files.noisy);
      const off = await previewAudio(p, { start: 1, duration: 4, outDir: path.join(ctx.dir, 'pv_off') });
      const o = await decodePcm(off.files.orig), q = await decodePcm(off.files.processed), r = await decodePcm(off.files.removed);
      assert.equal(o.channels[0].length, 4 * SR);
      assert.ok(o.channels[0].every((v, i) => v === q.channels[0][i]), '효과 OFF인데 결과가 원음과 다름');
      assert.ok(r.channels[0].every((v) => v === 0), '효과 OFF인데 제거된 성분이 있음');
      // 원본 구간과 샘플 단위로 같은지(구간 디코드 위치 확인)
      const full = await decodePcm(ctx.files.noisy);
      assert.ok(o.channels[0].every((v, i) => v === full.channels[0][SR + i]), '미리듣기 구간 위치가 원본과 다름');

      enableAudio(p, { strength: 60, highpass_hz: 80, noise_profile: { start_sec: ctx.noiseOnly[0], end_sec: ctx.noiseOnly[1] } });
      const on = await previewAudio(p, { start: 0, duration: 5, outDir: path.join(ctx.dir, 'pv_on') });
      const o2 = await decodePcm(on.files.orig), q2 = await decodePcm(on.files.processed), r2 = await decodePcm(on.files.removed);
      let maxErr = 0;
      for (let i = 0; i < o2.channels[0].length; i++) maxErr = Math.max(maxErr, Math.abs(q2.channels[0][i] + r2.channels[0][i] - o2.channels[0][i]));
      assert.ok(maxErr < 1e-6, `결과 + 제거 성분 ≠ 원음 (오차 ${maxErr})`);
      assert.ok(on.stats.max_gain <= 1, '이득이 1을 넘음');
      assert.ok(rms(q2.channels[0], seg(0.2), seg(1.3)) < rms(o2.channels[0], seg(0.2), seg(1.3)), '잡음 구간이 줄지 않음');
      assert.equal(on.peaks.orig.length, on.peaks.processed.length);
      // 잡음 샘플이 미리듣기 구간 밖이면 둘을 포함해 처리한 뒤 잘라 낸다 → 같은 잡음 프로파일로 처리한 결과와 같아야 한다
      // far의 처리 구간 = 잡음 샘플 시작 − 여유 0.1초(preview.mjs NP_PAD_SEC) ~ 7초 + 뒤 문맥 2초(SPLICE_CTX_SEC, D-131). 같은 구간을 직접 처리한 것과 비교한다
      const far = await previewAudio(p, { start: 3, duration: 4, outDir: path.join(ctx.dir, 'pv_far') });
      const ds = ctx.noiseOnly[0] - 0.1, i0 = Math.round(ds * SR), i1 = Math.min(full.channels[0].length, 9 * SR);
      const wide = processAudio(full.channels.map((x) => x.slice(i0, i1)), SR, p.clips[0].filters.find((x) => x.id === 'audio_restore').params, { clipStartSec: i0 / SR });
      const fq = await decodePcm(far.files.processed);
      assert.equal(fq.channels[0].length, 4 * SR);
      let farErr = 0;
      for (let i = 0; i < fq.channels[0].length; i++) farErr = Math.max(farErr, Math.abs(fq.channels[0][i] - wide.channels[0][3 * SR - i0 + i]));
      assert.ok(farErr < 1e-6, `구간 밖 잡음 샘플 미리듣기 결과가 다름(${farErr})`);
      return { off_identical: true, sum_error: maxErr, noise_gap_db: [db(rms(o2.channels[0], seg(0.2), seg(1.3))).toFixed(1), db(rms(q2.channels[0], seg(0.2), seg(1.3))).toFixed(1)] };
    },
  },
  {
    id: 'M2-math',
    name: '노출 곡선: 검정은 검정, 단조 증가, 중립 = 항등, 클리핑 경고',
    run: async () => {
      // 단조·f(0)=0
      for (const p of [{ ev: 2, shadows: 100, midtones: 100, contrast: 100 }, { ev: -2, shadows: -100, midtones: -100, contrast: -50 }]) {
        const t = makeTone(p);
        assert.equal(t(0), 0, '검정이 바뀜');
        let prev = -1;
        for (let y = 0; y <= 1.0001; y += 0.001) {
          const v = t(y);
          assert.ok(v >= prev - 1e-12, `단조 아님 y=${y}`);
          prev = v;
        }
      }
      // 합성 프레임(10bit 4:2:2): 검정 블록·흰 블록·회색 블록
      const f = pixelFormat('yuv422p10le', 64, 32, 'tv');
      const buf = Buffer.alloc(f.frameSize);
      const pl = planesOf(buf, f);
      for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) pl.y[y * 64 + x] = x < 20 ? 64 : x < 40 ? 940 : 400; // 검정 / 흰색 / 회색
      pl.u.fill(512);
      pl.v.fill(600);
      const all = { x0: 0, y0: 0, w: 64, h: 32, a: new Float32Array(64 * 32).fill(1) };
      const st = newExposureStats();
      const out = processFrame(buf, f, all, { ev: 2, shadows: 100, midtones: 50 }, st);
      const po = planesOf(out, f);
      assert.equal(po.y[0], 64, '완전 검정에서 값이 생김(디테일 생성)');
      assert.equal(po.y[30], 940, '흰색(클리핑)이 바뀜');
      assert.ok(po.y[50] > 400, '회색이 밝아지지 않음');
      assert.equal(po.u[0], 512, '무채색 크로마가 바뀜');
      const codes = exposureWarnings(st).map((w) => w.code);
      assert.ok(codes.includes('SHADOW_CRUSHED') && codes.includes('SOURCE_HIGHLIGHT_CLIPPED'), `경고 없음: ${codes}`);
      // 마스크 alpha 0 → 원본 그대로
      const none = { x0: 0, y0: 0, w: 64, h: 32, a: new Float32Array(64 * 32) };
      assert.ok(processFrame(buf, f, none, { ev: 2 }, newExposureStats()).equals(buf));
      // 전송 특성: HDR 거부, 미기재는 사용자 지정 필요
      assert.throws(() => resolveTransfer({ color_transfer: 'smpte2084' }, {}), (e) => e.code === 'HDR_UNSUPPORTED');
      assert.throws(() => resolveTransfer({ color_transfer: null }, {}), (e) => e.code === 'COLOR_ASSUMPTION_REQUIRED');
      assert.equal(resolveTransfer({ color_transfer: null }, { assume_transfer: 'bt709' }).assumed, true);
      assert.throws(() => pixelFormat('rgb24', 8, 8), (e) => e.code === 'PIXFMT_UNSUPPORTED');
      return { black: po.y[0], white: po.y[30], gray: `${400}→${po.y[50]}`, warnings: codes };
    },
  },
  {
    id: 'M2-mask',
    name: '마스크: 타원·다각형 feather, 키프레임 보간',
    run: async () => {
      const W = 200, H = 100;
      const e = rasterizeMask('ellipse', { cx: 0.5, cy: 0.5, rx: 0.1, ry: 0.2 }, W, H, { feather: 10 });
      const at = (m, x, y) => (x < m.x0 || y < m.y0 || x >= m.x0 + m.w || y >= m.y0 + m.h ? 0 : m.a[(y - m.y0) * m.w + (x - m.x0)]);
      assert.equal(at(e, 100, 50), 1);
      assert.equal(at(e, 150, 50), 0);
      const edge = at(e, 120, 50); // 경계(반지름 20px) 근처 = 중간값
      assert.ok(edge > 0.2 && edge < 0.8, `feather 경계값 ${edge}`);
      const poly = rasterizeMask('polygon', { points: [[0.1, 0.1], [0.4, 0.1], [0.4, 0.9], [0.1, 0.9]] }, W, H, { feather: 0, expand: 5 });
      assert.equal(at(poly, 50, 50), 1);
      assert.equal(at(poly, 83, 50), 1, 'expand 5px 안쪽');
      assert.equal(at(poly, 90, 50), 0);
      const mask = { id: 'm', type: 'ellipse', keyframes: [{ frame: 10, cx: 0.2, cy: 0.5, rx: 0.1, ry: 0.1, angle: 0 }, { frame: 20, cx: 0.6, cy: 0.5, rx: 0.2, ry: 0.1, angle: 0 }] };
      validateMask(mask);
      assert.equal(maskShapeAt(mask, 0).cx, 0.2, '첫 키프레임 앞은 유지');
      assert.ok(Math.abs(maskShapeAt(mask, 15).cx - 0.4) < 1e-9);
      assert.ok(Math.abs(maskShapeAt(mask, 15).rx - 0.15) < 1e-9);
      assert.equal(maskShapeAt(mask, 99).cx, 0.6, '마지막 키프레임 뒤는 유지');
      assert.throws(() => validateMask({ id: 'p', type: 'polygon', keyframes: [{ frame: 0, points: [[0, 0], [1, 0], [1, 1]] }, { frame: 5, points: [[0, 0], [1, 0], [1, 1], [0, 1]] }] }), (er) => er.code === 'BAD_MASK');
      return { ellipse_edge_alpha: edge.toFixed(2), interp_cx_15: maskShapeAt(mask, 15).cx };
    },
  },
  {
    id: 'T-05/T-07v',
    name: '마스크 노출 렌더: 마스크 밖 비트 동일, 움직이는 마스크, 프레임 수·순서·필드 순서',
    run: async (ctx) => {
      const results = {};
      for (const [name, file, extra] of [['420_8bit', ctx.files.video, { assume_transfer: 'bt709' }], ['422_10bit_tff', ctx.files.video422, {}]]) {
        const { p } = await projectFor(ctx, file, (pp) => {
          pp.masks.push({ id: 'face', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.3, cy: 0.5, rx: 0.12, ry: 0.25, angle: 0 }, { frame: 40, cx: 0.7, cy: 0.5, rx: 0.12, ry: 0.25, angle: 0 }] });
          const f = pp.clips[0].filters.find((x) => x.id === 'masked_exposure');
          f.enabled = true;
          f.mask_id = 'face';
          Object.assign(f.params, { ev: 1, shadows: 20, feather: 8, ...extra });
        });
        const hashBefore = p.sources[0].sha256;
        const out = path.join(ctx.dir, `exp_${name}.mkv`);
        const rep = await renderProject(p, out, {});
        assert.ok(rep.sources[0].unchanged);
        assert.equal(await sha256File(file), hashBefore);
        const vin = (await inspect(file)).video[0], vout = rep.output.video[0];
        assert.equal(vout.pix_fmt, vin.pix_fmt, '픽셀 형식이 바뀜');
        assert.deepEqual(rep.frame_check.interlace_output, rep.frame_check.interlace_source, '인터레이스/필드 순서가 바뀜');
        assert.equal(rep.frame_check.output, rep.frame_check.decoded);
        const A = await decodeAllFrames(file, vin), B = await decodeAllFrames(out, vout);
        assert.equal(B.length, A.length, '프레임 수 다름');
        const f = pixelFormat(vin.pix_fmt, vin.width, vin.height, vin.color_range);
        const mask = p.masks[0];
        let changedInside = 0, outsideDiff = 0, lumaOutsideChecked = 0;
        const centers = [];
        for (let n = 0; n < A.length; n++) {
          const m = rasterizeMask('ellipse', maskShapeAt(mask, n), f.width, f.height, { feather: 8 });
          const pa = planesOf(A[n], f), pb = planesOf(B[n], f);
          let sx = 0, cnt = 0;
          for (let y = 0; y < f.height; y++) {
            for (let x = 0; x < f.width; x++) {
              const inBox = x >= m.x0 && y >= m.y0 && x < m.x0 + m.w && y < m.y0 + m.h;
              const al = inBox ? m.a[(y - m.y0) * m.w + (x - m.x0)] : 0;
              const i = y * f.width + x;
              if (al === 0) {
                lumaOutsideChecked++;
                if (pa.y[i] !== pb.y[i]) outsideDiff++;
              } else if (al === 1 && pb.y[i] !== pa.y[i]) {
                changedInside++;
                sx += x;
                cnt++;
              }
            }
          }
          if (n === 0 || n === 40) centers.push(sx / Math.max(1, cnt) / f.width);
        }
        assert.equal(outsideDiff, 0, `마스크 밖 픽셀 ${outsideDiff}개가 바뀜`);
        assert.ok(changedInside > 0, '마스크 안이 바뀌지 않음');
        assert.ok(centers[0] < 0.4 && centers[1] > 0.6, `마스크가 키프레임대로 움직이지 않음: ${centers}`);
        results[name] = { frames: B.length, pix_fmt: vout.pix_fmt, interlace: rep.frame_check.interlace_output, transfer: vout.color_transfer, outside_checked: lumaOutsideChecked, outside_diff: outsideDiff, changed_inside: changedInside, centers: centers.map((c) => c.toFixed(2)) };
      }
      return results;
    },
  },
  {
    id: 'M2-guards',
    name: '노출 렌더 거부: 전송 특성 미기재, .mkv 외 출력, 마스크 없음',
    run: async (ctx) => {
      const { p } = await projectFor(ctx, ctx.files.video, (pp) => {
        pp.masks.push({ id: 'm', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.5, cy: 0.5, rx: 0.1, ry: 0.1, angle: 0 }] });
        const f = pp.clips[0].filters.find((x) => x.id === 'masked_exposure');
        Object.assign(f, { enabled: true, mask_id: 'm' });
        f.params.ev = 1;
      });
      await assert.rejects(renderProject(p, path.join(ctx.dir, 'g1.mkv')), (e) => e.code === 'COLOR_ASSUMPTION_REQUIRED' && e.exitCode === 3);
      p.clips[0].filters.find((x) => x.id === 'masked_exposure').params.assume_transfer = 'bt709';
      await assert.rejects(renderProject(p, path.join(ctx.dir, 'g2.mov')), (e) => e.code === 'UNSUPPORTED_OUTPUT');
      p.clips[0].filters.find((x) => x.id === 'masked_exposure').mask_id = 'nope';
      await assert.rejects(renderProject(p, path.join(ctx.dir, 'g3.mkv')), (e) => e.code === 'BAD_MASK');
      assert.ok(!fs.readdirSync(ctx.dir).some((n) => /^g\d/.test(n) || n.includes('.part')), '거부했는데 파일이 남음');
      // 단일 프레임 디코드가 순차 디코드와 같은 프레임인지(미리보기 위치 정확도)
      const v = (await inspect(ctx.files.video)).video[0];
      const all = await decodeAllFrames(ctx.files.video, v);
      for (const n of [0, 1, 37, all.length - 1]) assert.ok((await decodeFrame(ctx.files.video, v, n)).buf.equals(all[n]), `프레임 ${n} 위치 다름`);
      return { refused: ['COLOR_ASSUMPTION_REQUIRED', 'UNSUPPORTED_OUTPUT', 'BAD_MASK'], seek_frames_ok: [0, 1, 37, all.length - 1] };
    },
  },
  {
    id: 'M3-wb',
    name: '화이트밸런스: 회색 지점 → 무채색, 두 영역 독립, 마스크 밖·검정 불변',
    run: async () => {
      const color = { matrix: 'bt709', ...WB_MATRICES.bt709 };
      // 이득: 중립이면 1, 선형 휘도 보존
      const g0 = wbGains(0, 0, color);
      assert.ok(Math.abs(g0.r - 1) < 1e-12 && Math.abs(g0.g - 1) < 1e-12 && Math.abs(g0.b - 1) < 1e-12);
      const g1 = wbGains(60, -30, color).linear;
      assert.ok(Math.abs(color.kr * g1.r + (1 - color.kr - color.kb) * g1.g + color.kb * g1.b - 1) < 1e-12, '휘도 보존 안 됨');
      // 64×32 4:2:2 10bit: 왼쪽 = 주황빛 회색, 가운데 8px = 검정, 오른쪽 = 푸른빛 회색
      const f = pixelFormat('yuv422p10le', 64, 32, 'tv');
      const buf = Buffer.alloc(f.frameSize);
      const pl = planesOf(buf, f);
      const enc = (R, G, B) => {
        const Y = color.kr * R + (1 - color.kr - color.kb) * G + color.kb * B;
        return [Math.round(Y * f.yScale + f.yBlack), Math.round(((B - Y) / (2 * (1 - color.kb))) * f.cScale + f.cZero), Math.round(((R - Y) / (2 * (1 - color.kr))) * f.cScale + f.cZero)];
      };
      const warm = enc(0.58, 0.5, 0.42), cool = enc(0.44, 0.5, 0.58), black = enc(0, 0, 0);
      for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) pl.y[y * 64 + x] = (x < 28 ? warm : x < 36 ? black : cool)[0];
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
        const c = x < 14 ? warm : x < 18 ? black : cool;
        pl.u[y * 32 + x] = c[1];
        pl.v[y * 32 + x] = c[2];
      }
      const sL = neutralFromRgb(sampleLinearRgb(pl, f, color, 10, 16, 3)), sR = neutralFromRgb(sampleLinearRgb(pl, f, color, 50, 16, 3));
      assert.ok(!sL.clamped && !sR.clamped, '제안값이 범위를 넘음');
      assert.ok(sL.temperature < 0 && sR.temperature > 0, `제안 방향 오류 ${sL.temperature}, ${sR.temperature}`);
      const maskL = rasterizeMask('polygon', { points: [[0, 0], [28 / 64, 0], [28 / 64, 1], [0, 1]] }, 64, 32, {});
      const maskR = rasterizeMask('polygon', { points: [[36 / 64, 0], [1, 0], [1, 1], [36 / 64, 1]] }, 64, 32, {});
      let cur = buf;
      for (const [s, m] of [[sL, maskL], [sR, maskR]]) {
        const out = Buffer.from(cur);
        applyWbStep(planesOf(cur, f), planesOf(out, f), f, color, { temperature: s.temperature, tint: s.tint, mix: 100 }, m, newWbStats());
        cur = out;
      }
      const po = planesOf(cur, f);
      const chromaErr = (ci) => Math.max(Math.abs(po.u[16 * 32 + ci] - f.cZero), Math.abs(po.v[16 * 32 + ci] - f.cZero));
      assert.ok(chromaErr(5) <= 3 && chromaErr(26) <= 3, `무채색이 안 됨: ${chromaErr(5)}, ${chromaErr(26)}`);
      // 가운데 검정(두 마스크 밖) 비트 동일
      for (let y = 0; y < 32; y++) for (let x = 28; x < 36; x++) assert.equal(po.y[y * 64 + x], pl.y[y * 64 + x]);
      for (let y = 0; y < 32; y++) for (let x = 14; x < 18; x++) assert.equal(po.u[y * 32 + x], pl.u[y * 32 + x]);
      // 전역 WB에서도 검정은 검정
      const outG = Buffer.from(buf);
      applyWbStep(planesOf(buf, f), planesOf(outG, f), f, color, { temperature: 80, tint: 40, mix: 100 }, null, newWbStats());
      assert.equal(planesOf(outG, f).y[16 * 64 + 30], black[0]);
      assert.throws(() => resolveColor({ color_space: null, color_transfer: null }, {}), (e) => e.code === 'COLOR_ASSUMPTION_REQUIRED');
      assert.equal(resolveColor({ color_space: null, color_transfer: null }, { assume_color: 'bt709' }).assumed, true);
      return { suggest_left: sL, suggest_right: sR, residual_chroma: [chromaErr(5), chromaErr(26)] };
    },
  },
  {
    id: 'M3-denoise',
    name: '노이즈 감소: 정지 영역 감소, 움직임 잔상 없음, 장면 전환, 이웃 값 범위, 필드 분리',
    run: async () => {
      const f = pixelFormat('yuv422p10le', 64, 48, 'tv');
      let seed = 3;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
      const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
      // 프레임 0~5: 회색 512 + 잡음 σ8, 밝은 사각형(900)이 프레임마다 8px 이동. 프레임 6~: 장면 전환(300)
      const frames = [];
      for (let t = 0; t < 9; t++) {
        const b = Buffer.alloc(f.frameSize), p = planesOf(b, f);
        const base = t < 6 ? 512 : 300;
        for (let y = 0; y < 48; y++) for (let x = 0; x < 64; x++) {
          const inSq = t < 6 && y >= 10 && y < 22 && x >= 4 + 8 * t && x < 14 + 8 * t;
          p.y[y * 64 + x] = Math.round((inSq ? 900 : base) + 8 * gauss());
        }
        for (let i = 0; i < p.u.length; i++) { p.u[i] = Math.round(512 + 6 * gauss()); p.v[i] = Math.round(512 + 6 * gauss()); }
        frames.push(b);
      }
      const params = { strength: 100, chroma: 100, spatial: 50, temporal_radius: 2, mix: 100 };
      const st = newDenoiseStats();
      const std = (arr, idxs) => { const m = idxs.reduce((s, i) => s + arr[i], 0) / idxs.length; return Math.sqrt(idxs.reduce((s, i) => s + (arr[i] - m) ** 2, 0) / idxs.length); };
      const staticIdx = [];
      for (let y = 30; y < 46; y++) for (let x = 2; x < 62; x++) staticIdx.push(y * 64 + x);
      const t = 3;
      const out = denoiseFrame(frames.slice(t - 2, t + 3), 2, f, params, {}, st);
      const po = planesOf(out, f), pi = planesOf(frames[t], f);
      const before = std(pi.y, staticIdx), after = std(po.y, staticIdx);
      assert.ok(after < before * 0.6, `정지 영역 잡음 감소 부족 ${before.toFixed(1)} → ${after.toFixed(1)}`);
      // 사각형(현재 위치)은 밝은 그대로, 이전 위치(잔상 자리)는 배경 그대로
      let sqMin = Infinity, trailMax = 0;
      for (let y = 12; y < 20; y++) {
        for (let x = 4 + 8 * t + 2; x < 14 + 8 * t - 2; x++) sqMin = Math.min(sqMin, po.y[y * 64 + x]);
        for (let x = 4 + 8 * (t - 1) + 1; x < 4 + 8 * t - 1; x++) trailMax = Math.max(trailMax, po.y[y * 64 + x]);
      }
      assert.ok(sqMin > 850, `움직이는 물체가 흐려짐(${sqMin})`);
      assert.ok(trailMax < 600, `잔상 생김(${trailMax})`);
      // 볼록 결합: 출력은 사용한 프레임들의 같은·이웃 위치 값 범위 안
      const used = frames.slice(t - 2, t + 3).map((b) => planesOf(b, f).y);
      for (let y = 1; y < 47; y++) for (let x = 1; x < 63; x++) {
        let lo = Infinity, hi = -Infinity;
        for (const q of used) for (const j of [y * 64 + x, y * 64 + x - 1, y * 64 + x + 1, (y - 1) * 64 + x, (y + 1) * 64 + x]) { lo = Math.min(lo, q[j]); hi = Math.max(hi, q[j]); }
        const v = po.y[y * 64 + x];
        assert.ok(v >= lo && v <= hi, `범위 밖 값 (${x},${y}) ${v} ∉ [${lo},${hi}]`);
      }
      // 장면 전환: 프레임 5(전환 직전)는 300 장면을 섞지 않음, 6은 512 장면을 섞지 않음
      const st2 = newDenoiseStats();
      const o5 = planesOf(denoiseFrame(frames.slice(3, 8), 2, f, params, {}, st2), f), o6 = planesOf(denoiseFrame(frames.slice(4, 9), 2, f, params, {}, st2), f);
      const mean = (p) => staticIdx.reduce((s, i) => s + p.y[i], 0) / staticIdx.length;
      assert.ok(Math.abs(mean(o5) - 512) < 3 && Math.abs(mean(o6) - 300) < 3, `장면 전환 섞임 ${mean(o5)}, ${mean(o6)}`);
      assert.ok(st2.neighbors_cut >= 2);
      // 필드 분리: 짝수 줄 500, 홀수 줄 520 → 인터레이스면 공간 필터가 두 필드를 섞지 않음
      const fb = Buffer.alloc(f.frameSize), fp = planesOf(fb, f);
      for (let y = 0; y < 48; y++) for (let x = 0; x < 64; x++) fp.y[y * 64 + x] = y % 2 ? 520 : 500;
      fp.u.fill(512); fp.v.fill(512);
      const sp = { strength: 100, chroma: 0, spatial: 100, temporal_radius: 0, mix: 100 };
      assert.ok(denoiseFrame([fb], 0, f, sp, { interlaced: true }).equals(fb), '인터레이스인데 필드가 섞임');
      assert.ok(!denoiseFrame([fb], 0, f, sp, { interlaced: false }).equals(fb), '프로그레시브 공간 필터가 동작하지 않음');
      return { static_std: [before.toFixed(1), after.toFixed(1)], moving_min: sqMin, trail_max: trailMax, scene_cut_excluded: st2.neighbors_cut };
    },
  },
  {
    id: 'M3-render',
    name: '노이즈+WB+노출 렌더: 미리보기 = 렌더(바이트 동일), 프레임 수·필드 유지, 원본 불변',
    run: async (ctx) => {
      const file = ctx.files.video422;
      const { p } = await projectFor(ctx, file, (pp) => {
        pp.masks.push({ id: 'wb1', type: 'ellipse', keyframes: [{ frame: 0, cx: 0.3, cy: 0.5, rx: 0.15, ry: 0.3, angle: 0 }] });
        const fx = (id) => pp.clips[0].filters.find((x) => x.id === id);
        Object.assign(fx('video_denoise'), { enabled: true, params: { strength: 60, chroma: 60, spatial: 30, temporal_radius: 2, mix: 100 } });
        Object.assign(fx('white_balance'), { enabled: true, params: { temperature: 10, tint: 0, assume_color: null, regions: [{ mask_id: 'wb1', temperature: -40, tint: 10, feather: 6, expand: 0, mix: 100 }] } });
      });
      const out = path.join(ctx.dir, 'm3.mkv');
      const rep = await renderProject(p, out, {});
      assert.ok(rep.sources[0].unchanged);
      assert.equal(rep.frame_check.output, rep.frame_check.decoded);
      assert.deepEqual(rep.frame_check.interlace_output, rep.frame_check.interlace_source);
      assert.ok(rep.pipeline.some((s) => s.startsWith('nrs-temporal-spatial-1')) && rep.pipeline.filter((s) => s.startsWith('nrs-white-balance-1')).length === 2);
      // 같은 엔진 함수로 프레임 0, 1, 30, 마지막을 따로 처리한 결과 = 렌더 결과
      const info = await inspect(file);
      const v = info.video[0];
      const outFrames = await decodeAllFrames(out, rep.output.video[0]);
      const chain = await videoChainSetup(p, p.clips[0], info, { strict: true });
      for (const n of [0, 1, 30, outFrames.length - 1]) {
        const start = Math.max(0, n - 2);
        const { frames } = await decodeFrames(file, v, start, n - start + 3);
        const mine = processChainFrame(chain, frames, n - start, n, newChainStats(chain));
        assert.ok(mine.equals(outFrames[n]), `프레임 ${n}: 미리보기 처리와 렌더 결과가 다름`);
      }
      // 스레드 없이 렌더한 결과와 프레임 단위로 같아야 한다(병렬 처리가 결과를 바꾸지 않음)
      const prev = process.env.NRS_THREADS;
      process.env.NRS_THREADS = '1';
      const out1 = path.join(ctx.dir, 'm3_single.mkv');
      try {
        await renderProject(p, out1, {});
      } finally {
        if (prev === undefined) delete process.env.NRS_THREADS;
        else process.env.NRS_THREADS = prev;
      }
      const single = await decodeAllFrames(out1, rep.output.video[0]);
      assert.equal(single.length, outFrames.length);
      single.forEach((b, i) => assert.ok(b.equals(outFrames[i]), `프레임 ${i}: 병렬 렌더와 단일 렌더가 다름`));
      return { frames: rep.frame_check.output, interlace: rep.frame_check.interlace_output, parallel_equals_single: true, pipeline: rep.pipeline.slice(1, -2) };
    },
  },
  {
    id: 'CH-select',
    name: '음성 복구 채널 선택: 고른 채널만 처리, 나머지 샘플 동일',
    run: async (ctx) => {
      const { p } = await projectFor(ctx, ctx.files.stereo, (pp) => enableAudio(pp, { strength: 60, highpass_hz: 80, channels: [0] }));
      const out = path.join(ctx.dir, 'ch_sel.wav');
      await renderProject(p, out, {});
      const a = await decodePcm(ctx.files.stereo), b = await decodePcm(out);
      assert.ok(b.channels[1].every((v, i) => Math.abs(v - a.channels[1][i]) < 1e-6), '고르지 않은 채널이 바뀜');
      assert.ok(b.channels[0].some((v, i) => Math.abs(v - a.channels[0][i]) > 1e-4), '고른 채널이 처리되지 않음');
      assert.throws(() => processAudio(a.channels, SR, { strength: 10, channels: ['x'] }), (e) => e.code === 'BAD_PARAM');
      return { processed: [1], untouched: [2] };
    },
  },
  {
    id: 'AUTO',
    name: '자동 복구 제안: 음성(잡음 구간·SNR), 노이즈(σ 추정), WB(색 치우침 방향), 노출(어두운 얼굴 → +EV)',
    run: async (ctx) => {
      const { p } = await projectFor(ctx, ctx.files.noisy);
      const au = await autoAudio(p.sources[0]);
      const np = au.params.noise_profile;
      assert.ok(np.start_sec >= ctx.noiseOnly[0] - 0.15 && np.end_sec <= ctx.noiseOnly[1] + 0.25, `잡음 구간이 말소리에 걸림 ${np.start_sec}~${np.end_sec}`);
      assert.ok(au.params.strength >= 20 && au.params.strength <= 85);
      // 영상: 4:2:2 10bit 시험 영상(색 표기 있음)
      const { p: pv } = await projectFor(ctx, ctx.files.video422);
      const info = await inspect(ctx.files.video422);
      const dn = await autoDenoise(pv, info, 5);
      // 노이즈 v2 자동(D-080): 잡음이 없는 합성 영상이면 제안 없음(예전: 최소 강도 10)
      if (dn.params) assert.ok(dn.params.strength >= 0 && dn.params.strength <= 100);
      else assert.ok(dn.warnings.some((w) => ['LOW_NOISE', 'DN_NO_EVIDENCE'].includes(w.code)), JSON.stringify(dn));
      const wb = await autoWb(pv, info, 5, {});
      assert.ok(Number.isFinite(wb.params.temperature));
      const ex = await autoExposure(pv, info, 5, {});
      assert.ok(ex.proposed_mask && Number.isFinite(ex.params.ev));
      // 합성: 따뜻한 회색 프레임 → 색온도 음수(차갑게), 잡음 σ8 코드값 → 휘도 강도 약 46
      const f = pixelFormat('yuv422p10le', 64, 48, 'tv');
      let seed = 12345; // mulberry32
      const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let r = Math.imul(seed ^ (seed >>> 15), 1 | seed); r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r; return ((r ^ (r >>> 14)) >>> 0) / 4294967296; };
      const g = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
      const sigmaPct = (() => {
        const a = Buffer.alloc(f.frameSize), b = Buffer.alloc(f.frameSize), pa = planesOf(a, f), pb = planesOf(b, f);
        for (let i = 0; i < pa.y.length; i++) { pa.y[i] = Math.round(500 + 8 * g()); pb.y[i] = Math.round(500 + 8 * g()); }
        // 정렬 추정(D-080)도 같은 잡음을 같게 잰다(평평한 화면: 모든 블록이 0 움직임)
        const al = alignedNoise(a, b, f).sy * f.yScale;
        assert.ok(Math.abs(al - 8) < 0.8, `정렬 잡음 추정 ${al}`);
        return madSigma(pa.y, pb.y, 1);
      })();
      assert.ok(Math.abs(sigmaPct - 8) < 0.6, `MAD 잡음 추정 ${sigmaPct}`);
      return { audio: { noise_profile: np, strength: au.params.strength, snr_db: au.measured.snr_db }, denoise: dn.params ?? dn.explain, wb: wb.params, expo_ev: ex.params.ev, mad_sigma_codes: Math.round(sigmaPct * 10) / 10 };
    },
  },
  {
    id: 'FC-loudness',
    name: '라우드니스 BS.1770-4: EBU Tech 3341 사례 1·2·3·5, 무음',
    run: async () => {
      const sr = 48000;
      const sine = (dbv, sec) => Float32Array.from({ length: Math.round(sr * sec) }, (_, i) => 10 ** (dbv / 20) * Math.sin((2 * Math.PI * 1000 * i) / sr));
      const cat = (...p) => { const o = new Float32Array(p.reduce((s, q) => s + q.length, 0)); let k = 0; for (const q of p) { o.set(q, k); k += q.length; } return o; };
      const st = (x) => measureLoudness([x, x], sr);
      const c1 = st(sine(-23, 20)), c2 = st(sine(-33, 20)), c3 = st(cat(sine(-36, 10), sine(-23, 60), sine(-36, 10))), c5 = st(cat(sine(-26, 20), sine(-20, 20.1), sine(-26, 20)));
      for (const [name, r, want] of [['1', c1, -23], ['2', c2, -33], ['3', c3, -23], ['5', c5, -23]]) assert.ok(Math.abs(r.integrated_lufs - want) <= 0.1, `사례 ${name}: ${r.integrated_lufs} ≠ ${want}`);
      assert.ok(Math.abs(c1.true_peak_dbtp - -23) <= 0.2, `트루 피크 ${c1.true_peak_dbtp}`);
      assert.equal(measureLoudness([new Float32Array(sr * 3)], sr).integrated_lufs, null);
      return { case1: c1.integrated_lufs, case2: c2.integrated_lufs, case3: c3.integrated_lufs, case5: c5.integrated_lufs, true_peak: c1.true_peak_dbtp };
    },
  },
  {
    id: 'FC-scopes',
    name: '스코프: Y\'CbCr에서 직접(행렬 가정 없음) — 회색은 벡터스코프 중심, 램프 파형, 범위 밖 표시',
    run: async () => {
      const f = pixelFormat('yuv422p10le', 64, 32, 'tv');
      const buf = Buffer.alloc(f.frameSize), p = planesOf(buf, f);
      for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) p.y[y * 64 + x] = Math.round(f.yBlack + (x / 63) * f.yScale);
      p.u.fill(512); p.v.fill(512);
      const sc = computeScopes(buf, f);
      for (const k of ['waveform', 'parade', 'vectorscope', 'histogram']) assert.equal(sc[k].toString('latin1', 1, 4), 'PNG', `${k} PNG 아님`);
      assert.ok(Math.abs(sc.summary.luma_mean_pct - 50) < 1, `평균 휘도 ${sc.summary.luma_mean_pct}`);
      assert.equal(sc.summary.chroma_mean, 0, '무채색인데 채도가 있음');
      // 초흑색(Y' < 16) 일부
      for (let x = 0; x < 8; x++) p.y[x] = 0;
      assert.ok(computeScopes(buf, f).summary.below_black_pct > 0);
      return sc.summary;
    },
  },
  {
    id: 'FC-colorkey',
    name: '색상 범위 키: 마스크 안에서 고른 색만 보정, 나머지·마스크 밖 비트 동일',
    run: async () => {
      // 왼쪽 반 = 주황(피부 비슷), 오른쪽 반 = 파랑, 마스크는 화면 전체
      const f = pixelFormat('yuv422p10le', 64, 32, 'tv');
      const buf = Buffer.alloc(f.frameSize), p = planesOf(buf, f);
      for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) p.y[y * 64 + x] = 500;
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) { p.u[y * 32 + x] = x < 16 ? 430 : 640; p.v[y * 32 + x] = x < 16 ? 600 : 470; }
      const k = suggestKey(buf, f, 10, 16);
      assert.ok(k.enabled && k.hue > 90 && k.hue < 180, `주황 색상 각 ${k.hue}`);
      const all = rasterizeMask('polygon', { points: [[0, 0], [1, 0], [1, 1], [0, 1]] }, 64, 32, {});
      const keyed = applyKey(all, buf, f, k);
      assert.ok(keyed.a[16 * 64 + 10] > 0.99 && keyed.a[16 * 64 + 50] === 0, `키 값 ${keyed.a[16 * 64 + 10]}, ${keyed.a[16 * 64 + 50]}`);
      const out = processFrame(buf, f, keyed, { ev: 1 }, newExposureStats());
      const po = planesOf(out, f);
      assert.ok(po.y[16 * 64 + 10] > 500, '고른 색이 밝아지지 않음');
      for (let y = 0; y < 32; y++) for (let x = 34; x < 64; x++) assert.equal(po.y[y * 64 + x], 500, '고르지 않은 색이 바뀜');
      assert.throws(() => validateKey({ hue: 400 }), (e) => e.code === 'BAD_PARAM');
      return { key: { hue: k.hue, sat_min: k.sat_min, luma: [k.luma_min, k.luma_max] }, selected_alpha: keyed.a[16 * 64 + 10], other_alpha: keyed.a[16 * 64 + 50] };
    },
  },
  {
    id: 'T-12/T-13',
    name: '네트워크·생성형 코드 정적 감사',
    run: async () => {
      const r = auditRepository();
      assert.ok(r.ok, JSON.stringify(r.findings, null, 1));
      return { findings: r.findings.length };
    },
  },
];
