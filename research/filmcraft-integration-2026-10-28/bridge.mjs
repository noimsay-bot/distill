// P2 계열(AVC-Intra 1080i 10bit 4:2:2, SAR 4:3, 별도 모노 PCM 2트랙) — FilmCraft가 직접 못 여는 원본을
// 우리 FFmpeg 디코더로 읽어 FilmCraft가 여는 중간 파일(ProRes 422 HQ)로 넘기는 연결 실험(일괄 처리 경로).
// 원본: 로컬에서 만든 합성 시험 파일(실제 P2 카드 E:는 이 PC에 없음 — 실제 P2는 미검증).
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from '../../engine/media_io.mjs';
import { createProject, addSource } from '../../engine/project_store.mjs';
import { sha256File } from '../../engine/hash.mjs';
import { requireTool, run } from '../../engine/tools.mjs';
import { decodeFrames, previewSetup, processChainFrame, frameInterlace } from '../../engine/video_render.mjs';
import { pixelFormat } from '../../engine/exposure.mjs';
import { FcSession, frameTicks, decodePng, rgbToPlanar, comparePlanar } from './fc_session.mjs';

const MEDIA = path.join(import.meta.dirname, 'media');
const src = path.join(MEDIA, 'synth_avci_1080i_422p10.mxf');
const bridge = path.join(MEDIA, 'bridge_full_prores_hq.mov');
const OUT = path.join(import.meta.dirname, 'out', 'p2like_bridge');
fs.mkdirSync(OUT, { recursive: true });
const res = { source: src, bridge };
const save = () => fs.writeFileSync(path.join(OUT, 'bridge.json'), JSON.stringify(res, null, 1));
res.sha256_before = await sha256File(src);

const info = await inspect(src), v = info.video[0];
const f = pixelFormat(v.pix_fmt, v.width, v.height, v.color_range);
res.source_meta = { codec: v.codec_name, w: v.width, h: v.height, pix_fmt: v.pix_fmt, sar: v.sample_aspect_ratio, field_order: v.field_order, il: await frameInterlace(src), tc: info.timecode, audio: info.audio.map((a) => ({ ch: a.channels, rate: a.sample_rate, codec: a.codec_name })) };

// 1) FFmpeg 디코드 → ProRes 422 HQ(10bit 4:2:2, 인터레이스 부호화, 두 PCM 트랙 그대로, 타임코드)
let t0 = performance.now();
let r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', src, '-map', '0:v', '-map', '0:a', '-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le', '-flags', '+ildct+ilme', '-c:a', 'copy', '-timecode', info.timecode || '00:00:00:00', bridge]);
if (r.code) throw new Error(r.stderr);
const bi = await inspect(bridge), bv = bi.video[0];
res.encode = { ms: Math.round(performance.now() - t0), bytes: fs.statSync(bridge).size, source_bytes: fs.statSync(src).size, seconds: info.duration, mb_per_s: +((fs.statSync(bridge).size / 2 ** 20) / info.duration).toFixed(1) };
res.bridge_meta = { codec: bv.codec_name, pix_fmt: bv.pix_fmt, sar: bv.sample_aspect_ratio, field_order: bv.field_order, il: await frameInterlace(bridge), tc: bi.timecode, audio: bi.audio.map((a) => ({ ch: a.channels, rate: a.sample_rate, codec: a.codec_name })), frames: bv.nb_frames };
save();

// 2) 중간 파일 손실(FFmpeg로 둘 다 원래 형식 디코드 — RGB 왕복 없음)
const ref = (await decodeFrames(src, v, 0, 120)).frames;
const viaBridge = (await decodeFrames(bridge, bv, 0, 120)).frames;
res.frames = { source: ref.length, bridge: viaBridge.length };
res.prores_loss = [0, 60, 118].map((n) => ({ n, ...comparePlanar(viaBridge[n], ref[n], f.width, f.height, v.pix_fmt) }));
save();

// 3) FilmCraft: 원본 직접 열기(실패 예상) · 중간 파일 열기 → 지속 세션으로 여러 시각 → 원본 대비
const fc = new FcSession();
await fc.init();
res.fc_open_source = await fc.cmd('mediaBrowser.openInSource', { path: src }).then((x) => ({ ok: true, x }), (e) => ({ ok: false, error: e.message }));
res.fc_export_source = await fc.cmd('file.exportFrame', { path: path.join(OUT, 'x.png'), target: 'source', format: 'png', depth: 16, time: 0 }).then((x) => ({ ok: true, x }), (e) => ({ ok: false, error: e.message }));
t0 = performance.now();
await fc.cmd('mediaBrowser.openInSource', { path: bridge });
res.fc_open_bridge_ms = Math.round(performance.now() - t0);
res.fc_bridge_inspect = await fc.cmd('source.inspect');
const fcFrame = async (n) => {
  const file = path.join(OUT, `fc_${n}.png`);
  const t1 = performance.now();
  await fc.cmd('file.exportFrame', { path: file, target: 'source', format: 'png', depth: 16, time: frameTicks(n, v.fps_num, v.fps_den) });
  const ms = Math.round(performance.now() - t1);
  const buf = rgbToPlanar(decodePng(fs.readFileSync(file)), v.pix_fmt);
  fs.rmSync(file);
  return { buf, ms };
};
res.fc_frames = [];
for (const n of [0, 60, 118, 60]) {
  const { buf, ms } = await fcFrame(n);
  res.fc_frames.push({ n, export_ms: ms, vs_source: comparePlanar(buf, ref[n], f.width, f.height, v.pix_fmt).y, vs_source_prev: n ? comparePlanar(buf, ref[n - 1], f.width, f.height, v.pix_fmt).y.mae : null });
}
res.fc_perf = (await fc.cmd('perf.stats')).decode;
save();

// 4) 우리 복구(WB +20)를 FilmCraft가 디코드한 중간 파일 프레임에 적용 → 원본 직접 처리(현재 경로)와 비교
const project = createProject('p2like');
await addSource(project, src, { info, sha256: res.sha256_before });
const w = project.clips[0].filters.find((x) => x.id === 'white_balance'); w.enabled = true; w.params = { ...w.params, temperature: 20 };
const io = { async frames(start, count) { const o = []; for (let m = start; m < start + count && m < 120; m++) o.push((await fcFrame(m)).buf); return { frames: o, f }; }, async decode(m) { return { buf: (await this.frames(m, 1)).frames[0], f }; }, memo: null };
const rB = await previewSetup(project, 60, { info, io });
const outB = processChainFrame(rB.chain, rB.frames, rB.center, 60, rB.stats);
const rA = await previewSetup(project, 60, { info });
const outA = processChainFrame(rA.chain, rA.frames, rA.center, 60, rA.stats);
res.wb_on_bridge_vs_direct = comparePlanar(outB, outA, f.width, f.height, v.pix_fmt);
res.wb_effect_size = comparePlanar(outA, rA.orig, f.width, f.height, v.pix_fmt);
fc.close();
res.sha256_after = await sha256File(src);
res.source_unchanged = res.sha256_after === res.sha256_before;
save();
console.log(JSON.stringify(res, null, 1));
process.exit(0);
