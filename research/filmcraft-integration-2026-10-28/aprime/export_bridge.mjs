// A′ 7번: FilmCraft 타임라인의 클립(원본 manifest·소스 in/out)을 기존 방송 출력 경로로 넘기는 작은 예.
// 기존 함수만 쓴다(읽기 전용 import): shotXml(MLT XML) → exportXdcam(melt, MPEG-2 4:2:2 인터레이스) → finalizeMxf(트랙·TC) → verifyExport(ffprobe 대조).
// 출력은 out/export/ 아래(.gitignore). 사용자 데이터 폴더·서버 상태를 쓰지 않는다.
// 한계(Codex 재검토 S5): 첫 음성만 현장음으로 넣어 출력 두 트랙이 모두 첫 음성이 된다 — 수동 in/out·첫 음성 복제의 smoke test.
// 원본 채널별 내용·타이밍 보존은 export_route_check.mjs가 따로 검사한다.
// 사용: node export_bridge.mjs <timeline.json>   timeline.json = { clips: [{ manifest, source_in, source_out_inclusive }], from: 'filmcraft'|'manual' }
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from '../../../engine/media_io.mjs';
import { sha256File } from '../../../engine/hash.mjs';
import { shotXml } from '../../../app/lib/shotxml.mjs';
import { exportXdcam } from '../../../app/lib/project.mjs';
import { DEFAULT_PRESET, presetArgs, finalizeMxf, verifyExport } from '../../../app/lib/export_preset.mjs';
import { requireTool } from '../../../engine/tools.mjs';

const tl = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const OUT = path.join(import.meta.dirname, 'out', 'export');
fs.mkdirSync(OUT, { recursive: true });
const res = { input: tl, started: new Date().toISOString(), clips: [] };
const t0 = performance.now();
if (tl.clips.length !== 1) throw new Error('이 작은 예는 클립 1개만 다룬다');
const c = tl.clips[0];
const m = JSON.parse(fs.readFileSync(c.manifest, 'utf8')); // manifest → 원본 경로(사이드카와 같은 파일)
const src = m.path;
const before = await sha256File(src);
const info = await inspect(src), v = info.video[0];
const frames = Math.round((info.duration * v.fps_num) / v.fps_den);
// 기존 shotXml이 받는 샷 모양(일반 파일): 영상 = 원본 파일, 음성 = 원본 파일의 첫 음성(현장음 1채널 배치 — 이 예의 한계)
const shot = { id: 'aprime', label: path.basename(src), source: 'file', frames, video: [{ file: src, frames }], channels: info.audio.length ? [{ role: 'ambient', inputs: [src] }] : [] };
const plan = { voiceFile: null, voiceChannels: [], ambientChannels: info.audio.length ? [0] : [] };
const mlt = path.join(OUT, 'aprime_shot.mlt');
fs.writeFileSync(mlt, shotXml(shot, plan));
const encoded = path.join(OUT, 'aprime.melt.mxf'), temp = path.join(OUT, 'aprime.final.mxf');
const r = await exportXdcam(mlt, encoded, () => {}, { in: c.source_in, out: c.source_out_inclusive, args: presetArgs(DEFAULT_PRESET) });
res.encode = { ok: r.ok, code: r.code, ms: Math.round(performance.now() - t0), log_tail: r.ok ? undefined : r.log.slice(-600) };
if (r.ok) {
  await finalizeMxf(encoded, temp, DEFAULT_PRESET, { ffmpeg: requireTool('ffmpeg') });
  fs.rmSync(encoded, { force: true });
  const expected = c.source_out_inclusive - c.source_in + 1;
  res.verify = await verifyExport(temp, DEFAULT_PRESET, { ffprobe: requireTool('ffprobe'), expectedFrames: expected });
  res.expected_frames = expected;
  const oi = await inspect(temp);
  res.output = { file: temp, bytes: fs.statSync(temp).size, codec: oi.video[0].codec, pix_fmt: oi.video[0].pix_fmt, field_order: oi.video[0].field_order, fps: `${oi.video[0].fps_num}/${oi.video[0].fps_den}`, timecode: oi.timecode, audio: oi.audio.map((a) => `${a.codec} ${a.channels}ch ${a.sample_rate}`), duration: oi.duration };
}
res.ms = Math.round(performance.now() - t0);
res.source_unchanged = (await sha256File(src)) === before;
fs.writeFileSync(path.join(OUT, 'export_bridge.json'), JSON.stringify(res, null, 1));
console.log(JSON.stringify(res, null, 1).slice(0, 4000));
