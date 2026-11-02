// 방송 출력 채널 내용·타이밍·배치 검사(Codex 재검토 S5). export_bridge.mjs는 첫 음성만 현장음으로 양쪽에 넣는 smoke test라
// 원본 두 음성이 각자 자리로 나가는지는 보지 못했다. 여기서는 두 트랙에 **서로 다른 신호**가 든 원본을 기존 앱 배치 규칙
// (shotXml: 음성 → CH1, 현장음 → CH2)으로 내보내고, 트랙마다 내용과 시각을 원본과 대조한다.
// - 채널 분리: 내장 음성 스트림을 스트림별 WAV로 꺼낸다(표본 그대로 pcm_s24le, 섞거나 만들지 않음) — P2 채널별 파일과 같은 모양.
// - A 내용·배치: 합성 P2형(stream0 440Hz, stream1 880Hz) → 출력 트랙별 440/880Hz 진폭. 기존 smoke 출력도 같은 방법으로 잰다.
// - B 타이밍: 동기 시험 파일에 둘째 트랙(같은 삐를 500ms 늦게)을 붙인 대조 원본 → in 20~out 299 출력에서 번쩍임 대비 트랙별 삐 시각.
// 출력은 out/export_route/(.gitignore). 기존 out/export/ 결과는 읽기만 한다. 사용: node export_route_check.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { videoTimestamps } from '../../../engine/media_io.mjs';
import { sha256File } from '../../../engine/hash.mjs';
import { shotXml } from '../../../app/lib/shotxml.mjs';
import { exportXdcam } from '../../../app/lib/project.mjs';
import { DEFAULT_PRESET, presetArgs, finalizeMxf, verifyExport } from '../../../app/lib/export_preset.mjs';
import { requireTool } from '../../../engine/tools.mjs';
import { audioEvents, videoEvents } from './avsync_pts.mjs';

const MEDIA = path.resolve(import.meta.dirname, '..', 'media');
const SYN = path.join(MEDIA, 'synth_avci_1080i_422p10.mxf'), AV = path.join(MEDIA, 'avsync_720p_flash_beep.mov');
const OUT = path.join(import.meta.dirname, 'out', 'export_route');
fs.mkdirSync(OUT, { recursive: true });

const run = (tool, args) => new Promise((resolve, reject) => {
  const p = spawn(requireTool(tool), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = []; let err = '';
  p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => (err += d));
  p.on('close', (c) => (c === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${tool}: ${err.slice(-300)}`))));
});

// 트랙 k의 처음 1초(48kHz f32)에서 주파수 성분 진폭(Goertzel)
async function tones(file, k, freqs = [440, 880]) {
  const pcm = await run('ffmpeg', ['-v', 'error', '-i', file, '-map', `0:a:${k}`, '-t', '1', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1']);
  const n = pcm.length / 4, x = new Float32Array(pcm.buffer, pcm.byteOffset, n);
  return Object.fromEntries(freqs.map((f) => {
    const w = (2 * Math.PI * f) / 48000; let re = 0, im = 0;
    for (let i = 0; i < n; i++) { re += x[i] * Math.cos(w * i); im -= x[i] * Math.sin(w * i); }
    return [f, +((2 * Math.hypot(re, im)) / n).toFixed(7)];
  }));
}

async function exportShot(name, video, wavs, inF, outF) {
  const frames = (await videoTimestamps(video)).length;
  const shot = { id: name, label: name, source: 'file', frames, video: [{ file: video, frames }], channels: [{ role: 'voice', inputs: [wavs[0]] }, { role: 'ambient', inputs: [wavs[1]] }] };
  const plan = { voiceFile: null, voiceChannels: [0], ambientChannels: [1] }; // 앱 규칙: 음성 → CH1, 현장음 → CH2
  const mlt = path.join(OUT, `${name}.mlt`), enc = path.join(OUT, `${name}.melt.mxf`), fin = path.join(OUT, `${name}.final.mxf`);
  fs.writeFileSync(mlt, shotXml(shot, plan));
  const r = await exportXdcam(mlt, enc, () => {}, { in: inF, out: outF, args: presetArgs(DEFAULT_PRESET) });
  if (!r.ok) throw new Error(`${name} 출력 실패: ${r.log.slice(-400)}`);
  await finalizeMxf(enc, fin, DEFAULT_PRESET, { ffmpeg: requireTool('ffmpeg') });
  fs.rmSync(enc, { force: true });
  const verify = await verifyExport(fin, DEFAULT_PRESET, { ffprobe: requireTool('ffprobe'), expectedFrames: outF - inF + 1 });
  return { file: fin, verify_ok: verify.ok, verify_fails: verify.fails };
}

// 내장 음성 스트림 k → WAV(표본 그대로)
async function splitWav(src, k, name) {
  const o = path.join(OUT, `${name}.a${k}.wav`);
  await run('ffmpeg', ['-v', 'error', '-y', '-i', src, '-map', `0:a:${k}`, '-c:a', 'pcm_s24le', o]);
  return o;
}

const hashes = { [SYN]: await sha256File(SYN), [AV]: await sha256File(AV) };
const res = { at: new Date().toISOString(), rule: 'shotXml voiceChannels=[0] → CH1, ambientChannels=[1] → CH2' };

// A — 내용·배치(서로 다른 주파수)
{
  const wavs = [await splitWav(SYN, 0, 'synth'), await splitWav(SYN, 1, 'synth')];
  const ex = await exportShot('synth_route', SYN, wavs, 30, 89);
  const src = [await tones(SYN, 0), await tones(SYN, 1)], out = [await tones(ex.file, 0), await tones(ex.file, 1)];
  const smokeFile = path.join(import.meta.dirname, 'out', 'export', 'aprime.final.mxf');
  const smoke = fs.existsSync(smokeFile) ? [await tones(smokeFile, 0), await tones(smokeFile, 1)] : null;
  const db = (a, b) => +(20 * Math.log10(a / b)).toFixed(3);
  const want = [440, 880], other = [880, 440];
  const tracks = [0, 1].map((k) => ({ track: k + 1, expect_hz: want[k], gain_db: db(out[k][want[k]], src[k][want[k]]), leak_db: db(Math.max(out[k][other[k]], 1e-9), src[k][want[k]]) }));
  res.A = { export: ex, src, out, smoke_existing: smoke, tracks, ok: ex.verify_ok && tracks.every((t) => Math.abs(t.gain_db) <= 0.1 && t.leak_db <= -60) };
}

// B — 타이밍(둘째 트랙은 같은 삐를 500ms 늦게). in 20(0.667초) ~ out 299: 걸쳐 잘리는 삐가 없는 구간
{
  const fixture = path.join(OUT, 'avsync_2trk.mov');
  await run('ffmpeg', ['-v', 'error', '-y', '-i', AV, '-filter_complex', '[0:a:0]asplit=2[a][b];[b]adelay=500:all=1,atrim=end=10[c]', '-map', '0:v:0', '-map', '[a]', '-map', '[c]', '-c:v', 'copy', '-c:a', 'pcm_s24le', fixture]);
  const wavs = [await splitWav(fixture, 0, 'avsync2'), await splitWav(fixture, 1, 'avsync2')];
  const ex = await exportShot('avsync_route', fixture, wavs, 20, 299);
  const v = await videoEvents(ex.file);
  const expectMs = [0, 500], tracks = [];
  for (const k of [0, 1]) {
    const a = await audioEvents(ex.file, k);
    const used = new Set();
    const offs = v.times_ms.map((t) => {
      let best = -1;
      for (let j = 0; j < a.times_ms.length; j++) if (!used.has(j) && Math.abs(a.times_ms[j] - t - expectMs[k]) < 50 && (best < 0 || Math.abs(a.times_ms[j] - t - expectMs[k]) < Math.abs(a.times_ms[best] - t - expectMs[k]))) best = j;
      if (best < 0) return null;
      used.add(best); return +(a.times_ms[best] - t - expectMs[k]).toFixed(3);
    });
    const got = offs.filter((x) => x != null);
    tracks.push({ track: k + 1, expect_offset_ms: expectMs[k], flashes: v.times_ms.length, beeps: a.times_ms.length, error_ms: offs, max_abs_error_ms: got.length ? Math.max(...got.map(Math.abs)) : null, audio_gaps: a.gaps, start_s: a.start_s });
  }
  res.B = { export: ex, video: { frames: v.frames, start_s: v.start_s, flashes: v.times_ms.length }, tracks, ok: ex.verify_ok && v.times_ms.length === 9 && tracks.every((t) => t.beeps === 9 && t.error_ms.every((x) => x != null) && t.max_abs_error_ms <= 1 && !t.audio_gaps.length) };
}

res.sources_unchanged = (await sha256File(SYN)) === hashes[SYN] && (await sha256File(AV)) === hashes[AV];
res.ok = res.A.ok && res.B.ok && res.sources_unchanged;
fs.writeFileSync(path.join(OUT, 'export_route.json'), JSON.stringify(res, null, 1));
console.log(JSON.stringify({ A: { tracks: res.A.tracks, smoke: res.A.smoke_existing, ok: res.A.ok }, B: { tracks: res.B.tracks.map(({ error_ms, ...t }) => t), ok: res.B.ok }, sources_unchanged: res.sources_unchanged }, null, 1));
process.exitCode = res.ok ? 0 : 1;
