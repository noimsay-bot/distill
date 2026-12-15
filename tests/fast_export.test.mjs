// D-168 빠른 출력: ffmpeg가 원본을 직접 해독·인코드(음성은 같은 MLT를 melt가 렌더)해 최종 MXF를 바로 쓴다.
// 카드와 같은 AVC-Intra 50(1440×1080 10bit TFF, 전체 범위 꼬리표)으로 샷을 만들어, 같은 타임라인을 예전 melt 출력과 비교한다:
// 프레임 위치(한 프레임도 밀리지 않음)·그림 차이(작음)·음성(표본까지 같음)·검증(DC 10비트·교차 스캔·TFF)·대체(melt로)·실패·취소.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULT_PRESET, finalizeMxf, presetArgs, validatePreset, verifyExport } from '../app/lib/export_preset.mjs';
import { decoderArgs, fastBlocker, planFast, renderFast, videoFacts, warmVideoFacts } from '../app/lib/fast_export.mjs';
import { MELT } from '../app/lib/paths.mjs';
import { recallProbe } from '../app/lib/probe_memo.mjs';
import { buildProject, exportXdcam } from '../app/lib/project.mjs';
import { shotXml } from '../app/lib/shotxml.mjs';
import { requireTool } from '../engine/tools.mjs';

let dir, ffmpeg, ffprobe;
const ff = (args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true, maxBuffer: 1 << 30 });
const W = 1920, H = 1080, FB = W * H * 2;
const src = {};
const facts = (f) => videoFacts(recallProbe(f));

before(async () => {
  ffmpeg = requireTool('ffmpeg'); ffprobe = requireTool('ffprobe');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-fast-'));
  // 카드처럼 영상 조각 2개(각 60프레임) — 둘째는 첫째의 뒤 이어서. 첫째에만 '전체 범위' 꼬리표(D-138)
  const mkAvci = (name, startFrame, fullTag) => {
    const plain = path.join(dir, `${name}.plain.mxf`), out = path.join(dir, `${name}.mxf`);
    ff(['-f', 'lavfi', '-i', 'testsrc2=size=1440x1080:rate=30000/1001', '-vf', `trim=start_frame=${startFrame}:end_frame=${startFrame + 60},setpts=PTS-STARTPTS,format=yuv420p10le,setfield=tff`, '-c:v', 'libx264', '-x264-params', 'avcintra-class=50:tff=1', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-f', 'mxf', plain]); // 카드처럼 BT.709 표시
    if (!fullTag) return plain;
    ff(['-i', plain, '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', 'h264_metadata=video_full_range_flag=1', '-color_range', 'pc', '-f', 'mxf', out]);
    return out;
  };
  src.v1 = mkAvci('v1', 0, true);
  src.v2 = mkAvci('v2', 60, false);
  // 음성 채널 2개(샷 전체 길이 120프레임 = 4.004초), 서로 다른 소리
  src.a1 = path.join(dir, 'a1.wav'); src.a2 = path.join(dir, 'a2.wav');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4.004', '-c:a', 'pcm_s24le', src.a1]);
  ff(['-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.3:sample_rate=48000:seed=7', '-t', '4.004', '-c:a', 'pcm_s24le', src.a2]);
  await warmVideoFacts(ffprobe, [src.v1, src.v2]);
});
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

// 샷 하나(영상 조각 2개) → 클립 2개 타임라인: [50,69](조각 경계를 넘음) + [100,109]
function timeline(sub, preset = DEFAULT_PRESET) {
  const d = path.join(dir, sub);
  fs.mkdirSync(d, { recursive: true });
  const shot = { id: 's1', label: 'S1', frames: 120, video: [{ file: src.v1, frames: 60 }, { file: src.v2, frames: 60 }], channels: [{ role: 'voice', inputs: [src.a1] }, { role: 'ambient', inputs: [src.a2] }] };
  const shotMlt = path.join(d, 's1.mlt');
  fs.writeFileSync(shotMlt, shotXml(shot, { voiceFile: null, voiceChannels: [0], ambientChannels: [1], limitedVideo: [true, false] }));
  const items = [[50, 69], [100, 109]].map((range, i) => ({ shot: { ...shot, name: 's1' }, kind: 'sync', mltPath: shotMlt, range, label: `S1-${i + 1}` }));
  const r = buildProject(items, {});
  const mlt = path.join(d, 'seq.mlt');
  fs.writeFileSync(mlt, r.xml);
  return { mlt, total: r.total, items, preset };
}
const decodeY = (file) => {
  const raw = ff(['-i', file, '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'yuv422p', '-']);
  const frames = [];
  for (let o = 0; o + FB <= raw.length; o += FB) frames.push(raw.subarray(o, o + W * H)); // 밝기 면만
  return frames;
};
const psnr = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; s += d * d; } const mse = s / a.length; return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse); };
const audio = (file, track) => ff(['-i', file, '-map', `0:a:${track}`, '-f', 's16le', '-']);

test('FAST-1 원본 판정·조각 계획: 카드 AVC-Intra는 빠른 출력, 맞지 않는 원본은 이유와 함께 melt로', () => {
  const f1 = facts(src.v1);
  assert.equal(f1.frames, 60);
  assert.equal(f1.color_range, 'pc', '시험 원본은 카드처럼 전체 범위 꼬리표');
  assert.equal(fastBlocker(f1), null);
  assert.equal(fastBlocker(facts(src.v2)), null);
  const base = { ...f1 };
  assert.match(fastBlocker({ ...base, fps: '25/1' }), /프레임레이트/);
  assert.match(fastBlocker({ ...base, field_order: 'bb' }), /필드 순서/);
  assert.match(fastBlocker({ ...base, width: 1280, height: 720, sar: '1:1' }), /화면 크기/);
  assert.match(fastBlocker({ ...base, codec: 'prores', profile: 'HQ' }), /전체 범위/, 'AVC-Intra가 아닌 전체 범위는 melt로');
  assert.match(fastBlocker({ ...base, pix_fmt: 'yuvj420p' }), /화소 형식/);
  assert.match(fastBlocker({ ...base, color_transfer: 'smpte2084' }), /HDR/);
  assert.match(fastBlocker({ ...base, color_space: 'unknown' }), /색 공간/, '색 공간 표시가 없으면 melt가 짐작해 색을 바꾸므로 melt로');
  assert.match(fastBlocker({ ...base, color_space: null }), /표시 없음/);
  assert.equal(fastBlocker({ ...base, width: 1920, height: 1080, sar: '1:1', pix_fmt: 'yuv422p10le', color_range: 'tv', field_order: 'progressive' }), null);

  const t = timeline('plan');
  const plan = planFast(t.items, DEFAULT_PRESET, facts);
  assert.deepEqual(plan.segments.map(({ file, from, frames }) => [path.basename(file), from, frames]), [['v1.mxf', 50, 10], ['v2.plain.mxf', 0, 10], ['v2.plain.mxf', 40, 10]]);
  assert.equal(plan.total, t.total);
  // 같은 파일에서 바로 이어지는 조각은 하나로
  const joined = planFast([{ ...t.items[0], range: [10, 19] }, { ...t.items[0], range: [20, 29] }], DEFAULT_PRESET, facts);
  assert.deepEqual(joined.segments.map((s) => [s.from, s.frames]), [[10, 20]]);
  // 파일보다 긴 조각·프로그레시브 프리셋·못 읽은 원본 → 이유
  assert.match(planFast([{ shot: { video: [{ file: src.v1, frames: 90 }] }, range: [70, 80] }], DEFAULT_PRESET, facts).reason, /적음/);
  assert.match(planFast(t.items, validatePreset({ name: 'p', video_bitrate_mbps: 35, gop: 15, b_frames: 2, scan: 'progressive', pix_fmt: 'yuv420p', audio_codec: 'pcm_s24le' }), facts).reason, /progressive/);
  assert.match(planFast(t.items, DEFAULT_PRESET, () => null).reason, /형식을 읽지 못함/);
  // 해독기: 앞 키프레임으로 찾아간 뒤 반 프레임 경계로 고른다(-ss의 걸친 프레임 때문에 한 프레임 앞이 나오지 않게)
  const a = decoderArgs({ file: src.v1, from: 50, frames: 10, start_time: 0 }, 'yuv422p');
  assert.ok(!a.includes('-thread_type'), '지정하지 않으면 기본 스레드');
  assert.deepEqual(decoderArgs({ file: src.v1, from: 0, frames: 1, intra: true }, 'yuv422p').slice(6, 10), ['-threads', '4', '-thread_type', 'slice'], 'AVC-Intra는 슬라이스 스레드');
  assert.ok(planFast(t.items, DEFAULT_PRESET, facts).segments.every((s) => s.intra));
  assert.ok(a.includes('-copyts') && a.includes('-noaccurate_seek') && a[a.indexOf('-frames:v') + 1] === '10');
  assert.match(a[a.indexOf('-vf') + 1], /^select=gte\(t\\,1\.651\d+\)\*lt\(t\\,1\.985\d+\),setparams=range=tv,scale=1920:1080:interl=-1:flags=bilinear,format=yuv422p$/);
});

test('FAST-2 같은 타임라인을 melt 출력과 비교: 프레임 위치 같음·그림 차이 작음·음성 표본까지 같음·검증 통과(DC 10비트·교차 스캔)', async () => {
  const t = timeline('cmp');
  const plan = planFast(t.items, DEFAULT_PRESET, facts);
  const fastOut = path.join(dir, 'cmp', 'fast.mxf');
  let lastFrames = 0;
  const r = await renderFast({ ffmpeg, melt: MELT, projectPath: t.mlt, plan, preset: DEFAULT_PRESET, out: fastOut, onProgress: (p, f) => { lastFrames = f; } }).done;
  assert.ok(r.ok, r.log);
  assert.equal(r.frames, t.total);
  assert.equal(lastFrames, t.total, '진행은 해독한 프레임 수');
  const v = await verifyExport(fastOut, DEFAULT_PRESET, { ffprobe, expectedFrames: t.total });
  assert.ok(v.ok, JSON.stringify(v.checks.filter((c) => c.status !== 'ok')));
  const by = Object.fromEntries(v.checks.map((c) => [c.key, c.actual]));
  assert.equal(String(by.dc), '10');
  assert.match(by.alt_scan, /교차/);
  assert.equal(by.tff_flag, 'tff');
  assert.equal(by.atracks, '2×1ch');

  // 예전 길: melt 인코드 → ffmpeg 마무리
  const enc = path.join(dir, 'cmp', 'melt.enc.mxf'), meltOut = path.join(dir, 'cmp', 'melt.mxf');
  const m = await exportXdcam(t.mlt, enc, () => {}, { args: presetArgs(DEFAULT_PRESET) });
  assert.ok(m.ok, m.log);
  await finalizeMxf(enc, meltOut, DEFAULT_PRESET, { ffmpeg });

  // 음성: 두 트랙 모두 표본까지 같다(같은 MLT를 같은 melt가 렌더)
  for (const k of [0, 1]) assert.ok(audio(fastOut, k).equals(audio(meltOut, k)), `음성 트랙 ${k + 1}이 melt 출력과 다름`);
  // 색 표시를 붙이지 않으면 ffmpeg가 색을 바꿔 22dB로 떨어졌다 — 표시·값이 melt와 같은지 이 비교가 지킨다.
  // 영상: 같은 위치 프레임끼리는 아주 가깝고, 한 프레임 밀린 것보다 훨씬 가깝다(조각 경계·클립 경계에서도)
  const A = decodeY(fastOut), B = decodeY(meltOut);
  assert.equal(A.length, t.total);
  assert.equal(B.length, t.total);
  const same = A.map((a, i) => psnr(a, B[i]));
  const min = Math.min(...same);
  for (let i = 1; i < A.length; i++) assert.ok(same[i] > psnr(A[i], B[i - 1]) + 3, `프레임 ${i}: 같은 위치 ${same[i].toFixed(1)}dB가 한 프레임 앞과 구별되지 않음`);
  assert.ok(min > 40, `melt 출력과 밝기 PSNR 최저 ${min.toFixed(1)}dB`);
  // 원본 위치 확인: 첫 프레임 = 원본 50번째, 11번째 = 둘째 조각 0번째, 21번째 = 둘째 조각 40번째
  const ref = (file, n) => ff(['-i', file, '-vf', `select=eq(n\\,${n}),setparams=range=tv,scale=1920:1080:interl=-1:flags=bilinear,format=yuv422p`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv422p', '-']).subarray(0, W * H);
  for (const [i, file, n] of [[0, src.v1, 50], [10, src.v2, 0], [20, src.v2, 40]]) assert.ok(psnr(A[i], ref(file, n)) > 45, `출력 ${i}번째 프레임이 원본 ${path.basename(file)} ${n}번째와 다름`);
  console.log(`melt 대비 밝기 PSNR 최저 ${min.toFixed(1)}dB · 평균 ${(same.reduce((s, x) => s + x, 0) / same.length).toFixed(1)}dB`);
});

test('FAST-3 해독기가 프레임을 모자라게 주면 실패(ok=false)로 돌려준다 — 부르는 쪽이 melt로 다시 한다', async () => {
  const t = timeline('short');
  const plan = { segments: [{ file: src.v2, from: 50, frames: 20, start_time: 0 }], total: 20 }; // 파일에는 10프레임뿐
  const out = path.join(dir, 'short', 'fast.mxf');
  const r = await renderFast({ ffmpeg, melt: MELT, projectPath: t.mlt, plan, preset: DEFAULT_PRESET, out }).done;
  assert.equal(r.ok, false);
  assert.match(r.log, /20프레임을 읽지 못했습니다\(받은 프레임 10/);
});

test('FAST-4 취소하면 모든 프로세스를 멈추고 ok=false', async () => {
  const t = timeline('cancel');
  const plan = planFast(t.items, DEFAULT_PRESET, facts);
  const out = path.join(dir, 'cancel', 'fast.mxf');
  const job = renderFast({ ffmpeg, melt: MELT, projectPath: t.mlt, plan, preset: DEFAULT_PRESET, out, onProgress: () => job.cancel() });
  const t0 = Date.now();
  const r = await job.done;
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 20000);
});

test('FAST-5 shot MLT는 avformat-novalidate(불러올 때 파일을 미리 열지 않음)', () => {
  const xml = shotXml({ id: 's', label: 'S', frames: 60, video: [{ file: src.v1, frames: 60 }], channels: [{ role: 'voice', inputs: [src.a1] }] }, { voiceFile: null, voiceChannels: [0], ambientChannels: [] });
  assert.ok(!/<property name="mlt_service">avformat<\/property>/.test(xml));
  assert.equal((xml.match(/avformat-novalidate/g) || []).length, 2, '영상·음성 producer 모두');
});

test('FAST-6 melt 음성이 시작하지 못하면(타임라인 파일 없음) 멈춰 기다리지 않고 실패', { timeout: 60000 }, async () => {
  const t = timeline('nomlt');
  const plan = planFast(t.items, DEFAULT_PRESET, facts);
  const r = await renderFast({ ffmpeg, melt: MELT, projectPath: path.join(dir, 'nomlt', '없음.mlt'), plan, preset: DEFAULT_PRESET, out: path.join(dir, 'nomlt', 'fast.mxf') }).done;
  assert.equal(r.ok, false);
  assert.match(r.log, /melt/);
});
