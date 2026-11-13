// 복구 결과를 편집 타임라인 클립에 다시 넣기: 실제 복구 렌더 → 연결 검사 → 타임라인용 샷 사본 → 시퀀스 MLT
// 원본 불변, 바뀐 파일·다른 샷·프레임 수 불일치는 연결하지 않는다(fail closed).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildProject } from '../app/lib/project.mjs';
import { proxyState } from '../app/lib/browser_proxy.mjs';
import { linkRestored, reportPathFor, restoredPreview, restoredShot, shotsForSource, verifyLink } from '../app/lib/restored_clip.mjs';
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
async function renderAudioRestore(src, out, channels) {
  const p = createProject('t');
  await addSource(p, src);
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  f.enabled = true;
  f.params = { ...f.params, strength: 50, noise_profile: { start_sec: 0.2, end_sec: 1.3 }, ...(channels && { channels }) };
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

// 음성만 복구한 결과(.wav): 편집 모드 재생 = 샷 프록시 영상(다시 인코딩 없이 복사) + 복구 음성, 미리보기 채널 c = 샷 채널 c
test('RESTORED-wav 음성만 복구한 결과: 연결 → 출력은 원본 영상, 재생 프록시는 샷 영상 + 복구 음성', async () => {
  const dir = path.join(ctx.dir, 'p2wav');
  fs.mkdirSync(dir, { recursive: true });
  // 연결 클립(두 조각) → 작업용 묶음 파일로 복구
  const parts = [];
  for (const i of [0, 1]) {
    const v = path.join(dir, `V${i}.mxf`);
    await run(tools.ffmpeg, ['-v', 'error', '-y', '-ss', String(i), '-t', '1', '-i', ctx.files.video422, '-map', '0:v', '-c:v', 'copy', v]);
    const a = [0, 1].map((ch) => path.join(dir, `A${i}${ch}.wav`));
    for (const [ch, af] of a.entries()) await run(tools.ffmpeg, ['-v', 'error', '-y', '-ss', String(i), '-t', '1', '-i', ctx.files.stereo, '-af', `pan=mono|c0=c${ch}`, '-c:a', 'pcm_s16le', af]);
    parts.push({ v, a });
  }
  const v = path.join(dir, 'V.mov'), a = [0, 1].map((ch) => path.join(dir, `A${ch}.wav`)); // 프록시 만들기용 전체 길이
  await run(tools.ffmpeg, ['-v', 'error', '-y', '-t', '2', '-i', ctx.files.video422, '-map', '0:v', '-c:v', 'copy', v]);
  for (const [ch, af] of a.entries()) await run(tools.ffmpeg, ['-v', 'error', '-y', '-t', '2', '-i', ctx.files.stereo, '-af', `pan=mono|c0=c${ch}`, '-c:a', 'pcm_s16le', af]);
  // 카드 프록시처럼 브라우저가 바로 여는 H.264 + AAC 2채널(원래 소리)
  const proxy = path.join(dir, 'PROXY.MP4');
  await run(tools.ffmpeg, ['-v', 'error', '-y', '-i', v, '-i', a[0], '-i', a[1], '-filter_complex', '[1:a][2:a]amerge=inputs=2[a]', '-map', '0:v', '-map', '[a]', '-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-ac', '2', proxy]);
  const video = [];
  for (const p of parts) video.push({ file: p.v, frames: await packets(p.v) });
  const frames = video.reduce((n, x) => n + x.frames, 0);
  const shot = { id: 'p2wav', label: 'P2WAV', source: 'p2', frames, proxy, video, channels: [0, 1].map((ch) => ({ role: ch ? 'ambient' : 'voice', inputs: parts.map((p) => p.a[ch]) })) };
  const origin = [proxy, ...parts.flatMap((p) => [p.v, ...p.a])];
  const before = await Promise.all(origin.map(sha256File));

  const wsrc = await shotWorkingSource(shot, restoreSrcDir, tools);
  const out = await renderAudioRestore(wsrc.file, path.join(dir, 'p2_restored.wav'), [0]); // CH1만 복구, CH2는 원본 샘플 그대로
  const link = await linkRestored(shot, out, { ffprobe: tools.ffprobe, restoreSrcDir });
  assert.equal(link.has_video, false);
  const rs = await restoredShot(shot, link, path.join(ctx.dir, 'p2wavdir'), tools);
  assert.deepEqual(rs.video, shot.video, '출력 영상은 원본 그대로');

  const disp = restoredPreview(shot, out, false, link.sha256.slice(0, 16));
  assert.equal(disp.proxy, proxy);
  assert.equal(disp.audio, out);
  let st = await proxyState(disp, path.join(ctx.dir, 'preview'), tools);
  if (!st.file) st = { file: await st.job };
  assert.ok(st.file && st.file !== proxy, '복구 음성을 넣은 미리보기가 만들어지지 않음');
  const vs = JSON.parse((await run(tools.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,channels', '-of', 'json', st.file])).stdout).streams;
  assert.equal(vs.find((x) => x.codec_type === 'video').codec_name, 'h264');
  assert.equal(vs.find((x) => x.codec_type === 'audio').channels, 2);
  assert.equal(await packets(st.file), await packets(proxy), '영상 프레임 수가 프록시와 다름');

  // 미리보기 CH1은 원래 소리가 아니라 복구 음성에 가깝고, CH2는 원래 소리 그대로(AAC 손실·지연은 맞춰서 잰다)
  const pv = await decodePcm(st.file), ro = await decodePcm(out), og = await decodePcm(a[0]);
  const err = (x, y) => {
    let best = Infinity;
    for (let lag = -2048; lag <= 2048; lag += 1) {
      let e = 0, p = 0;
      for (let i = 4096; i < 48000; i += 4) { const d = x[i + lag] - y[i]; e += d * d; p += y[i] * y[i]; }
      best = Math.min(best, e / p);
    }
    return best;
  };
  const toRestored = err(pv.channels[0], ro.channels[0]), toOrig = err(pv.channels[0], og.channels[0]);
  assert.ok(toRestored < toOrig / 4, `미리보기 CH1이 복구 음성(${toRestored.toFixed(4)})보다 원래 소리(${toOrig.toFixed(4)})에 가까움`);
  const ch2 = err(pv.channels[1], ro.channels[1]);
  assert.ok(ch2 < 0.2 && ch2 < err(pv.channels[1], ro.channels[0]) / 4, `미리보기 CH2가 복구 결과 CH2와 다름(${ch2.toFixed(4)})`);
  // 두 번째 요청은 만든 파일을 그대로 쓴다
  assert.equal((await proxyState(disp, path.join(ctx.dir, 'preview'), tools)).file, st.file);
  assert.deepEqual(await Promise.all(origin.map(sha256File)), before, '원본이 바뀜');
});

// '파일 불러오기'로 연 복구 작업: 원본 파일 하나로 된 빈 샷만 대상(연결 클립·분할 파일·다른 파일은 아님), 그 샷에 연결 검사 통과
test('RESTORED-byfile 파일로 연 작업의 원본 → 같은 파일 한 조각 샷, 연결까지', async () => {
  const frames = await packets(ctx.files.video);
  const one = { id: 'one', source: 'file', frames, video: [{ file: ctx.files.video, frames }], channels: [{ role: 'mixed', inputs: [] }] };
  const split = { id: 'split', source: 'file', frames: frames * 2, video: [{ file: ctx.files.video, frames }, { file: ctx.files.video422, frames }], channels: [] };
  const other = { id: 'other', source: 'file', frames, video: [{ file: ctx.files.video422, frames }], channels: [] };
  const shots = [split, other, one];
  assert.deepEqual(shotsForSource(shots, ctx.files.video).map((s) => s.id), ['one']);
  if (process.platform === 'win32') assert.deepEqual(shotsForSource(shots, ctx.files.video.toUpperCase()).map((s) => s.id), ['one'], '대소문자만 다른 경로');
  assert.deepEqual(shotsForSource(shots, path.join(ctx.dir, 'none.mov')), []);
  assert.deepEqual(shotsForSource(shots, ''), []);
  assert.deepEqual(shotsForSource(shots, undefined), []);
  // 복구 화면 '파일 불러오기'와 같이 원본 파일로 렌더 → 찾은 샷에 연결
  const out = path.join(ctx.dir, 'byfile_restored.mov');
  await renderAudioRestore(ctx.files.video, out);
  const link = await linkRestored(shotsForSource(shots, ctx.files.video)[0], out, { ffprobe: tools.ffprobe, restoreSrcDir });
  assert.equal(link.frames, frames);
  // 같은 결과를 다른 샷에 넣으려 하면 거부(보고서 원본이 그 샷이 아님)
  await assert.rejects(linkRestored(other, out, { ffprobe: tools.ffprobe, restoreSrcDir }), (e) => e.code === 'RESTORED_OTHER_SHOT');
});

test('RESTORED-range 구간 복구 결과(D-109): 구간 프레임 [30,60) 연결 → 사본 = 구간 길이, 클립 위치 −30, 29.97이 아니거나 프레임 수가 다르면 거부', async () => {
  const src = path.join(ctx.dir, 'range_src.mov'), src25 = path.join(ctx.dir, 'range_src25.mov');
  for (const [file, rate] of [[src, '30000/1001'], [src25, '25']])
    assert.equal((await run(tools.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=160x90:rate=${rate}`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'mpeg2video', '-q:v', '3', '-c:a', 'pcm_s16le', file])).code, 0);
  const frames = await packets(src);
  const shot = { id: 'rangeshot', label: 'RANGE', source: 'file', hasAudio: true, frames, video: [{ file: src, frames }], channels: [{ role: 'mixed', inputs: [] }] };
  const before = await sha256File(src);
  const renderRange = async (file, out, a, b) => {
    const p = createProject('r');
    await addSource(p, file);
    Object.assign(p.clips[0].filters.find((x) => x.id === 'video_denoise'), { enabled: true, params: { algorithm: 'nrs-temporal-spatial-2', strength: 30, chroma: 30, spatial: 10, temporal_radius: 1, mix: 100 } });
    Object.assign(p.clips[0], { in_frame: a, out_frame_exclusive: b });
    await renderProject(p, out, { reportPath: reportPathFor(out) });
    return out;
  };
  const out = await renderRange(src, path.join(ctx.dir, 'range_restored.mkv'), 30, 60);
  const link = await linkRestored(shot, out, { ffprobe: tools.ffprobe, restoreSrcDir });
  assert.deepEqual(link.range, { in: 30, out: 60 });
  assert.equal(link.frames, frames, '샷 길이 확인용 frames는 샷 그대로');
  const rs = await restoredShot(shot, link, path.join(ctx.dir, 'rangedir'), tools);
  assert.equal(rs.frames, 30);
  assert.deepEqual(rs.video, [{ file: out, frames: 30 }]);
  const w = await decodePcm(rs.channels[0].inputs[0]);
  assert.ok(Math.abs(w.channels[0].length - Math.round((30 / (30000 / 1001)) * 48000)) <= 1, `음성 길이 ${w.channels[0].length}`);
  // 복구 파일 안의 클립 위치 = 샷 프레임 − 30 (서버 buildSequence와 같은 계산)
  const r = buildProject([{ shot: { ...rs, name: `rangeshot_r${link.sha256.slice(0, 8)}` }, kind: 'sync', mltPath: 'C:/x/r.mlt', range: [35 - 30, 54 - 30] }], {});
  assert.equal(r.total, 20);
  // 보고서 구간만 바꾼(프레임 수가 맞지 않는) 결과·29.97이 아닌 원본은 연결하지 않는다
  const rp = JSON.parse(fs.readFileSync(reportPathFor(out), 'utf8'));
  fs.writeFileSync(reportPathFor(out), JSON.stringify({ ...rp, range_frames: { in: 30, out_exclusive: 70, full: false } }));
  await assert.rejects(linkRestored(shot, out, { ffprobe: tools.ffprobe, restoreSrcDir }), { code: 'RESTORED_FRAMES' });
  fs.writeFileSync(reportPathFor(out), JSON.stringify(rp));
  const f25 = await packets(src25);
  const out25 = await renderRange(src25, path.join(ctx.dir, 'range25.mkv'), 10, 40);
  await assert.rejects(linkRestored({ ...shot, id: 's25', frames: f25, video: [{ file: src25, frames: f25 }] }, out25, { ffprobe: tools.ffprobe, restoreSrcDir }), { code: 'RESTORED_RANGE_FPS' });
  assert.equal(await sha256File(src), before);
});

test('RESTORED-range-audio 음성만 구간 결과(D-119): 영상은 샷 그대로(위치 옮기지 않음), 음성을 구간 첫 표본 자리까지 늦춰 샷 길이로', async () => {
  const src = path.join(ctx.dir, 'range_audio_src.mov');
  assert.equal((await run(tools.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30000/1001', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '3', '-c:v', 'mpeg2video', '-q:v', '3', '-c:a', 'pcm_s16le', src])).code, 0);
  const frames = await packets(src);
  const shot = { id: 'rangeaudio', label: 'RA', source: 'file', hasAudio: true, frames, video: [{ file: src, frames }], channels: [{ role: 'mixed', inputs: [] }], proxy: src };
  const before = await sha256File(src);
  const p = createProject('ra');
  await addSource(p, src);
  const f = p.clips[0].filters.find((x) => x.id === 'audio_restore');
  Object.assign(f, { enabled: true, params: { ...f.params, strength: 50 } });
  Object.assign(p.clips[0], { in_frame: 30, out_frame_exclusive: 60 });
  const out = path.join(ctx.dir, 'range_audio.wav');
  await renderProject(p, out, { reportPath: reportPathFor(out) });
  const link = await linkRestored(shot, out, { ffprobe: tools.ffprobe, restoreSrcDir });
  assert.equal(link.has_video, false);
  assert.deepEqual(link.range, { in: 30, out: 60 });
  assert.equal(link.shift, 0, '영상이 샷 그대로라 위치를 옮기지 않음');
  const rep = JSON.parse(fs.readFileSync(reportPathFor(out), 'utf8'));
  assert.equal(link.audio_delay_samples, Math.round(rep.audio_time.media_start_seconds * 48000));
  assert.ok(Math.abs(link.audio_delay_samples - (30 / (30000 / 1001)) * 48000) <= 1, `늦출 표본 ${link.audio_delay_samples}`);
  const rs = await restoredShot(shot, link, path.join(ctx.dir, 'rangeaudiodir'), tools);
  assert.equal(rs.frames, frames);
  assert.deepEqual(rs.video, shot.video, '영상은 샷 원본');
  const w = (await decodePcm(rs.channels[0].inputs[0])).channels[0], o = (await decodePcm(out)).channels[0];
  assert.ok(Math.abs(w.length - Math.round((frames / (30000 / 1001)) * 48000)) <= 1, `채널 길이 ${w.length}`);
  const d = link.audio_delay_samples;
  assert.ok(w.subarray(0, d).every((x) => x === 0), '구간 앞은 무음');
  let maxDiff = 0;
  for (let i = 0; i < o.length; i++) maxDiff = Math.max(maxDiff, Math.abs(w[d + i] - o[i]));
  assert.ok(maxDiff < 1e-6, `구간 자리의 표본 = 복구 결과 표본 (차 ${maxDiff})`);
  assert.ok(w.subarray(d + o.length).every((x) => x === 0), '구간 뒤는 무음');
  // 출력 위치 = 샷 프레임 그대로(빼지 않음)
  const r = buildProject([{ shot: { ...rs, name: `rangeaudio_r${link.sha256.slice(0, 8)}` }, kind: 'sync', mltPath: 'C:/x/ra.mlt', range: [35, 54] }], {});
  assert.equal(r.total, 20);
  // 미리보기: 샷 프록시 영상 + 늦춘 음성
  const disp = restoredPreview(shot, out, false, link.sha256.slice(0, 16), d);
  assert.equal(disp.proxy, src);
  assert.equal(disp.audioFilter, `adelay=delays=${d}S:all=1`);
  let st = await proxyState(disp, path.join(ctx.dir, 'preview_ra'), tools);
  if (!st.file) st = { file: await st.job };
  const pv = (await decodePcm(st.file)).channels[0];
  const rms = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += pv[i] * pv[i]; return Math.sqrt(s / (b - a)); };
  // 표시 전용 AAC라 표본 비교 대신: 구간 앞(0~0.9초)은 무음, 구간 자리(1.1~1.9초)에는 소리
  assert.ok(rms(0, 43000) < 1e-3, `구간 앞 무음이어야 함 ${rms(0, 43000)}`);
  // (잡음 제거가 일정한 사인을 잡음으로 보고 줄여 작다 — 앞 무음의 20배 넘게)
  assert.ok(rms(53000, 91000) > 20 * Math.max(rms(0, 43000), 1e-4), `구간 자리에 소리 ${rms(53000, 91000)}`);
  // 보고서의 음성 시작이 구간 밖이면 거부
  fs.writeFileSync(reportPathFor(out), JSON.stringify({ ...rep, audio_time: { ...rep.audio_time, media_start_seconds: 0.2 } }));
  await assert.rejects(linkRestored(shot, out, { ffprobe: tools.ffprobe, restoreSrcDir }), { code: 'RESTORED_BAD_REPORT' });
  fs.writeFileSync(reportPathFor(out), JSON.stringify(rep));
  assert.equal(await sha256File(src), before);
});
