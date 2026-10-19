// 복구 결과를 편집 타임라인 클립에 다시 넣기: 실제 복구 렌더 → 연결 검사 → 타임라인용 샷 사본 → 시퀀스 MLT
// 원본 불변, 바뀐 파일·다른 샷·프레임 수 불일치는 연결하지 않는다(fail closed).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildProject } from '../app/lib/project.mjs';
import { linkRestored, reportPathFor, restoredShot, verifyLink } from '../app/lib/restored_clip.mjs';
import { shotWorkingSource } from '../app/lib/restore_source.mjs';
import { basePlan, shotXml } from '../app/lib/shotxml.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { decodePcm } from '../engine/pcm.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';

let ctx, tools, restoreSrcDir;
before(async () => {
  ctx = await makeContext();
  tools = { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') };
  restoreSrcDir = path.join(ctx.dir, 'work', 'restore-src');
});
after(() => ctx && cleanupContext(ctx));

const packets = async (file) => parseInt((await run(tools.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file])).stdout, 10);
// 복구 화면과 같은 엔진 렌더: 음성 복구만 켜고 영상은 스트림 복사(.mov) + 보고서
async function renderAudioRestore(src, out) {
  const p = createProject('t');
  await addSource(p, src);
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  f.enabled = true;
  f.params = { ...f.params, strength: 50, noise_profile: { start_sec: 0.2, end_sec: 1.3 } };
  await renderProject(p, out, { reportPath: reportPathFor(out) });
  return out;
}

test('RESTORED-file 일반 파일 샷: 연결 → 영상·음성이 복구 결과로, 같은 샷 원본 클립과 함께 시퀀스', async () => {
  const srcBefore = await sha256File(ctx.files.video);
  const frames = await packets(ctx.files.video);
  const shot = { id: 'fileshot', label: 'FILE', source: 'file', hasAudio: true, frames, video: [{ file: ctx.files.video, frames }], channels: [{ role: 'mixed', inputs: [] }] };
  const out = await renderAudioRestore(ctx.files.video, path.join(ctx.dir, 'file_restored.mov'));

  const link = await linkRestored(shot, out, { ffprobe: tools.ffprobe, restoreSrcDir });
  assert.equal(link.has_video, true);
  assert.equal(link.frames, frames);
  assert.equal(link.sha256, await sha256File(out));
  assert.deepEqual(link.effects, ['audio_restore']);

  const rs = await restoredShot(shot, link, path.join(ctx.dir, 'shotdir'), tools);
  assert.equal(rs.video[0].file, out);
  assert.equal(shot.channels[0].inputs.length, 0, '원본 샷 객체가 바뀜');
  // 채널 WAV = 복구 결과 음성 샘플 그대로(모노 원본이라 합치기도 그대로), 길이 = 샷 길이
  const w = await decodePcm(rs.channels[0].inputs[0]), o = await decodePcm(out);
  assert.equal(w.sampleRate, 48000);
  assert.ok(Math.abs(w.channels[0].length - Math.round(frames / (30000 / 1001) * 48000)) <= 1, `길이 ${w.channels[0].length}`);
  const n = Math.min(w.channels[0].length, o.channels[0].length);
  let maxDiff = 0;
  for (let i = 0; i < n; i++) maxDiff = Math.max(maxDiff, Math.abs(w.channels[0][i] - o.channels[0][i]));
  assert.ok(maxDiff < 1e-6, `채널 WAV가 복구 결과와 다름 ${maxDiff}`);

  const xml = shotXml(rs, basePlan(rs, null));
  assert.ok(xml.includes(out.replace(/\\/g, '/')), '복구 영상이 MLT에 없음');
  assert.ok(!xml.includes(ctx.files.video.replace(/\\/g, '/')), '원본 영상이 MLT에 남음');
  // 같은 샷의 원본 클립과 복구 클립이 한 시퀀스에 있어도 producer가 섞이지 않는다
  const r = buildProject([
    { shot: { ...shot, name: 'fileshot' }, kind: 'sync', mltPath: 'C:/x/orig.mlt', range: [0, 29] },
    { shot: { ...rs, name: `fileshot_r${link.sha256.slice(0, 8)}` }, kind: 'sync', mltPath: 'C:/x/restored.mlt', range: [30, 59] },
  ], {});
  assert.equal((r.xml.match(/<producer id="clip_fileshot/g) || []).length, 2);
  assert.equal(await sha256File(ctx.files.video), srcBefore, '원본이 바뀜');
});

test('RESTORED-p2 P2 묶음 샷: 복구 결과 채널 k → 샷 채널, 영상 프레임 수 그대로', async () => {
  const dir = path.join(ctx.dir, 'p2like');
  fs.mkdirSync(dir, { recursive: true });
  const parts = [];
  for (const i of [0, 1]) {
    const v = path.join(dir, `V${i}.mxf`);
    await run(tools.ffmpeg, ['-v', 'error', '-y', '-ss', String(i), '-t', '1', '-i', ctx.files.video422, '-map', '0:v', '-c:v', 'copy', v]);
    const a = [0, 1].map((ch) => path.join(dir, `A${i}${ch}.wav`));
    for (const [ch, f] of a.entries()) await run(tools.ffmpeg, ['-v', 'error', '-y', '-ss', String(i), '-t', '1', '-i', ctx.files.stereo, '-af', `pan=mono|c0=c${ch}`, '-c:a', 'pcm_s16le', f]);
    parts.push({ v, a });
  }
  const video = [];
  for (const p of parts) video.push({ file: p.v, frames: await packets(p.v) });
  const frames = video.reduce((s, v) => s + v.frames, 0);
  const shot = { id: 'p2shot', label: 'P2SHOT', source: 'p2', frames, video, channels: [0, 1].map((ch) => ({ role: ch ? 'ambient' : 'voice', inputs: parts.map((p) => p.a[ch]) })) };
  const before = await Promise.all(shot.channels.flatMap((c) => c.inputs).concat(video.map((v) => v.file)).map(sha256File));

  const wsrc = await shotWorkingSource(shot, restoreSrcDir, tools);
  assert.equal(wsrc.wrapped, true);
  const out = await renderAudioRestore(wsrc.file, path.join(ctx.dir, 'p2_restored.mov'));
  const link = await linkRestored(shot, out, { ffprobe: tools.ffprobe, restoreSrcDir });
  assert.equal(link.frames, frames);
  const rs = await restoredShot(shot, link, path.join(ctx.dir, 'p2dir'), tools);
  assert.equal(rs.video.length, 1);
  assert.equal(rs.video[0].file, out);
  const o = await decodePcm(out);
  for (const ch of [0, 1]) {
    assert.equal(rs.channels[ch].inputs.length, 1);
    const w = await decodePcm(rs.channels[ch].inputs[0]);
    assert.equal(w.channels.length, 1);
    let maxDiff = 0;
    for (let i = 0; i < Math.min(w.channels[0].length, o.channels[ch].length); i++) maxDiff = Math.max(maxDiff, Math.abs(w.channels[0][i] - o.channels[ch][i]));
    assert.ok(maxDiff < 1e-6, `채널 ${ch + 1}이 복구 결과 채널 ${ch + 1}과 다름 ${maxDiff}`);
  }
  // 배치 규칙은 원본과 같다: 음성(CH1) = ch1, 현장음(CH2) = ch2
  const xml = shotXml(rs, { voiceFile: null, voiceChannels: [0], ambientChannels: [1] });
  assert.ok(xml.includes('ch1.wav') && xml.includes('ch2.wav'));
  const after = await Promise.all(shot.channels.flatMap((c) => c.inputs).concat(video.map((v) => v.file)).map(sha256File));
  assert.deepEqual(after, before, '원본이 바뀜');
});

test('RESTORED-reject 보고서 없음·바뀐 파일·다른 샷·프레임 수 불일치·원본 파일은 연결하지 않는다', async () => {
  const frames = await packets(ctx.files.video);
  const shot = { id: 'fileshot', label: 'FILE', source: 'file', hasAudio: true, frames, video: [{ file: ctx.files.video, frames }], channels: [{ role: 'mixed', inputs: [] }] };
  const out = path.join(ctx.dir, 'file_restored.mov'); // 앞 시험의 렌더 결과
  if (!fs.existsSync(out)) await renderAudioRestore(ctx.files.video, out);
  const code = async (s, f) => { try { await linkRestored(s, f, { ffprobe: tools.ffprobe, restoreSrcDir }); return 'OK'; } catch (e) { return e.code; } };

  const noReport = path.join(ctx.dir, 'copy.mov');
  fs.copyFileSync(out, noReport);
  assert.equal(await code(shot, noReport), 'RESTORED_NO_REPORT');
  const changed = path.join(ctx.dir, 'changed.mov');
  fs.copyFileSync(out, changed);
  fs.copyFileSync(reportPathFor(out), reportPathFor(changed));
  fs.appendFileSync(changed, Buffer.from([0]));
  assert.equal(await code(shot, changed), 'RESTORED_CHANGED');
  // 앞부분만 남은 결과(보고서는 그 파일에 맞게): 영상 프레임 수가 원본과 달라 거부
  const short = path.join(ctx.dir, 'short.mov');
  await run(tools.ffmpeg, ['-v', 'error', '-y', '-i', out, '-frames:v', '100', '-map', '0', '-c', 'copy', short]);
  const rep = JSON.parse(fs.readFileSync(reportPathFor(out), 'utf8'));
  rep.output.sha256 = await sha256File(short);
  fs.writeFileSync(reportPathFor(short), JSON.stringify(rep));
  assert.equal(await code(shot, short), 'RESTORED_FRAMES');
  assert.equal(await code({ ...shot, id: 'other', video: [{ file: ctx.files.video422, frames }] }, out), 'RESTORED_OTHER_SHOT');
  assert.equal(await code(shot, ctx.files.video), 'RESTORED_IS_SOURCE');

  // 연결한 뒤 파일이 바뀌면 출력 직전 확인에서 거부
  const later = path.join(ctx.dir, 'later.mov');
  fs.copyFileSync(out, later);
  fs.copyFileSync(reportPathFor(out), reportPathFor(later));
  const link = await linkRestored(shot, later, { ffprobe: tools.ffprobe, restoreSrcDir });
  await verifyLink(link);
  fs.appendFileSync(later, Buffer.from([1]));
  await assert.rejects(verifyLink(link), (e) => e.code === 'RESTORED_CHANGED');
  await assert.rejects(restoredShot(shot, link, path.join(ctx.dir, 'x'), tools), (e) => e.code === 'RESTORED_CHANGED');
});
