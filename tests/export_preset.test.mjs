// 출력 프리셋(M4): 기본값 = 실제 인제스트 정제본 형식(D-031), 사용자 프리셋 검사, 설치된 ffmpeg 지원 확인,
// 실제 melt 출력 → 마무리(모노 트랙·타임코드) → ffprobe 검증 보고서(프리셋·프레임 수·길이·싱크 대조)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULT_PRESET, checkSupported, describePreset, ffmpegCaps, finalizeMxf, isXdcam422, presetArgs, validatePreset, verifyExport } from '../app/lib/export_preset.mjs';
import { buildProject, exportXdcam, XDCAM_ARGS } from '../app/lib/project.mjs';
import { shotXml } from '../app/lib/shotxml.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { requireTool, run } from '../engine/tools.mjs';

let ctx, tools;
before(async () => {
  ctx = await makeContext();
  tools = { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') };
});
after(() => ctx && cleanupContext(ctx));

const user = (o = {}) => ({ name: '시험 4:2:0 35M', video_bitrate_mbps: 35, gop: 15, b_frames: 2, scan: 'progressive', pix_fmt: 'yuv420p', audio_codec: 'pcm_s24le', ...o });

test('PRESET 기본 프리셋 = 인제스트 정제본 형식, 사용자 프리셋 검사', async () => {
  assert.deepEqual(presetArgs(DEFAULT_PRESET), XDCAM_ARGS, '기본 프리셋이 project.mjs XDCAM_ARGS와 다름');
  // 실제 인제스트 정제본(EDIUS) 분석값: GOP 15, B 2, VBV 17825792bit, 모노 트랙 2개, 드롭프레임 TC
  assert.ok(XDCAM_ARGS.includes('g=15') && XDCAM_ARGS.includes('bf=2') && XDCAM_ARGS.includes('bufsize=17825792'));
  assert.equal(DEFAULT_PRESET.audio_layout, 'mono_tracks');
  assert.equal(DEFAULT_PRESET.drop_frame, true);
  assert.match(describePreset(DEFAULT_PRESET), /모노 트랙 2개 · TC 00:00:00;00 · XDCAM HD422/);
  // 예전에 저장한 사용자 프리셋(트랙 구성·TC 없음)은 예전 출력과 같게 스테레오·논드롭
  assert.equal(validatePreset(user()).audio_layout, 'stereo');
  assert.equal(validatePreset(user()).drop_frame, false);
  assert.ok(isXdcam422(DEFAULT_PRESET));
  const p = validatePreset(user());
  assert.equal(p.builtin, false);
  assert.ok(!isXdcam422(p));
  const args = presetArgs(p);
  assert.ok(!args.some((a) => a.startsWith('vtag=')), 'XDCAM이 아닌 조합에 XDCAM 식별자를 붙임');
  assert.ok(args.includes('progressive=1') && args.includes('vb=35M') && args.includes('g=15') && args.includes('acodec=pcm_s24le'));
  assert.ok(presetArgs(validatePreset(user({ scan: 'bff', pix_fmt: 'yuv422p' }))).includes('top_field_first=0'));
  assert.match(describePreset(p), /35Mbps.*4:2:0.*GOP 15.*프로그레시브.*PCM 24bit/);
  const code = (o) => { try { validatePreset(user(o)); return 'OK'; } catch (e) { return e.code; } };
  for (const o of [{ name: '' }, { video_bitrate_mbps: 5 }, { video_bitrate_mbps: 81 }, { gop: 0 }, { b_frames: 3 }, { gop: 2, b_frames: 2 }, { scan: 'x' }, { pix_fmt: 'yuv444p' }, { audio_codec: 'aac' }, { audio_channels: 4 }, { sample_rate: 44100 }, { audio_layout: 'x' }, { drop_frame: 'yes' }]) assert.equal(code(o), 'BAD_PRESET', JSON.stringify(o));
  const caps = await ffmpegCaps(tools.ffmpeg);
  assert.ok(caps.mpeg2video && caps.mxf && caps.pix_fmts.includes('yuv422p'), JSON.stringify(caps));
  checkSupported(p, caps);
  assert.throws(() => checkSupported({ ...p, pix_fmt: 'yuv444p' }, caps), (e) => e.code === 'PRESET_UNSUPPORTED');
});

// 샷 하나(합성 영상 2초 = 60프레임, 음성 2채널) → 타임라인 MLT
function timeline(dir) {
  const frames = 60;
  const shot = { id: 's1', label: 'S1', frames, video: [{ file: ctx.files.video422, frames }], channels: [{ role: 'voice', inputs: [ctx.files.noisy] }, { role: 'ambient', inputs: [ctx.files.noisy] }] };
  fs.mkdirSync(dir, { recursive: true });
  const shotMlt = path.join(dir, 's1.mlt');
  fs.writeFileSync(shotMlt, shotXml(shot, { voiceFile: null, voiceChannels: [0], ambientChannels: [1] }));
  const r = buildProject([{ shot: { ...shot, name: 's1' }, kind: 'sync', mltPath: shotMlt, range: [0, 49] }], {});
  const mlt = path.join(dir, 'seq.mlt');
  fs.writeFileSync(mlt, r.xml);
  return { mlt, total: r.total };
}

test('PRESET-export 실제 melt 출력 → 검증 보고서: 기본·사용자 프리셋 통과, 다른 기대값은 실패로', async (t) => {
  const { mlt, total } = timeline(path.join(ctx.dir, 'tl'));
  assert.equal(total, 50);
  const before = await sha256File(ctx.files.video422);
  for (const p of [DEFAULT_PRESET, validatePreset(user())]) {
    const enc = path.join(ctx.dir, `${p.id}.melt.mxf`), out = path.join(ctx.dir, `${p.id}.mxf`);
    const r = await exportXdcam(mlt, enc, null, { args: presetArgs(p) });
    assert.equal(r.ok, true, r.log.slice(-800));
    await finalizeMxf(enc, out, p, { ffmpeg: tools.ffmpeg });
    // 마무리는 영상을 다시 인코드하지 않고(MPEG-2 스트림 동일), 오디오 샘플도 그대로(스테레오 L/R = 모노 트랙 1/2)
    const es = async (f, map, extra = []) => (await run(tools.ffmpeg, ['-v', 'error', '-i', f, '-map', map, ...extra, '-f', map.includes(':v') ? 'mpeg2video' : 's16le', ...(map.includes(':v') ? ['-c', 'copy'] : ['-c:a', 'pcm_s16le']), '-'], { binary: true })).stdout;
    assert.ok((await es(enc, '0:v:0')).equals(await es(out, '0:v:0')), '마무리에서 영상이 바뀜');
    if (p.audio_layout === 'mono_tracks') {
      assert.ok((await es(enc, '0:a:0', ['-af', 'pan=mono|c0=c1'])).equals(await es(out, '0:a:1')), 'CH2 샘플이 바뀜');
      assert.ok((await es(enc, '0:a:0', ['-af', 'pan=mono|c0=c0'])).equals(await es(out, '0:a:0')), 'CH1 샘플이 바뀜');
    }
    const v = await verifyExport(out, p, { ffprobe: tools.ffprobe, expectedFrames: total });
    const bad = v.checks.filter((c) => c.status !== 'ok');
    assert.equal(v.ok, true, JSON.stringify(bad));
    t.diagnostic(`${p.id}: ${v.checks.map((c) => `${c.key}=${c.actual}`).join(' ')}`);
    // 기대 프레임 수·다른 프리셋과 대조하면 실패로 나온다(보고서가 실제로 대조함)
    const wrong = await verifyExport(out, { ...p, pix_fmt: p.pix_fmt === 'yuv422p' ? 'yuv420p' : 'yuv422p', gop: p.gop + 1 }, { ffprobe: tools.ffprobe, expectedFrames: total + 1 }); // 1프레임 차이는 길이 허용 범위 안이라 프레임 수만 실패
    assert.deepEqual(wrong.checks.filter((c) => c.status === 'fail').map((c) => c.key).sort(), ['frames', 'gop', 'pix_fmt'].sort());
    assert.equal(wrong.ok, false);
  }
  assert.equal(await sha256File(ctx.files.video422), before, '원본이 바뀜');
});

test('PRESET-verify 읽을 수 없는 파일은 VERIFY_FAILED', async () => {
  await assert.rejects(verifyExport(ctx.files.garbage, DEFAULT_PRESET, { ffprobe: tools.ffprobe, expectedFrames: 1 }), (e) => e.code === 'VERIFY_FAILED');
  void run;
});

test('PRESET-mkv 영상 효과 복구 결과(.mkv FFV1)를 타임라인에 넣어 MXF 출력 → 검증 통과, 원본 그대로', async () => {
  const { linkRestored, reportPathFor, restoredShot } = await import('../app/lib/restored_clip.mjs');
  const { basePlan } = await import('../app/lib/shotxml.mjs');
  const { addSource, createProject } = await import('../engine/project_store.mjs');
  const { renderProject } = await import('../engine/render.mjs');
  const src = ctx.files.video422, before = await sha256File(src);
  // 복구 화면과 같은 엔진 렌더: 영상 노이즈 감소 → 무손실 .mkv(FFV1), 음성은 원본 스트림 복사
  const proj = createProject('mkv');
  await addSource(proj, src);
  const dn = proj.clips[0].filters.find((f) => f.id === 'video_denoise');
  Object.assign(dn, { enabled: true, params: { ...dn.params, strength: 40, temporal_radius: 1 } });
  const mkv = path.join(ctx.dir, 'dn_restored.mkv');
  await renderProject(proj, mkv, { reportPath: reportPathFor(mkv) });
  const pk = async (f) => parseInt((await run(tools.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', f])).stdout, 10);
  const frames = await pk(src);
  const shot = { id: 'cam1', label: 'CAM1', source: 'file', hasAudio: true, frames, video: [{ file: src, frames }], channels: [{ role: 'mixed', inputs: [] }] };
  const link = await linkRestored(shot, mkv, { ffprobe: tools.ffprobe, restoreSrcDir: path.join(ctx.dir, 'none') });
  assert.deepEqual(link.effects, ['video_denoise']);
  const rs = await restoredShot(shot, link, path.join(ctx.dir, 'cam1'), tools);
  fs.mkdirSync(rs.mltDir, { recursive: true });
  const shotMlt = path.join(rs.mltDir, 'cam1.mlt');
  fs.writeFileSync(shotMlt, shotXml(rs, basePlan(rs, null)));
  const r = buildProject([{ shot: { ...rs, name: 'cam1_r' }, kind: 'sync', mltPath: shotMlt, range: [5, frames - 6] }], {});
  const mlt = path.join(ctx.dir, 'mkv_seq.mlt');
  fs.writeFileSync(mlt, r.xml);
  assert.ok(fs.readFileSync(shotMlt, 'utf8').includes(mkv.replace(/\\/g, '/')), '복구 .mkv가 타임라인에 없음');
  const out = path.join(ctx.dir, 'mkv_out.mxf');
  const ex = await exportXdcam(mlt, out + '.melt.mxf', null, { args: presetArgs(DEFAULT_PRESET) });
  assert.equal(ex.ok, true, ex.log.slice(-800));
  await finalizeMxf(out + '.melt.mxf', out, DEFAULT_PRESET, { ffmpeg: tools.ffmpeg });
  const v = await verifyExport(out, DEFAULT_PRESET, { ffprobe: tools.ffprobe, expectedFrames: r.total });
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter((c) => c.status !== 'ok')));
  assert.equal(r.total, frames - 10);
  assert.equal(await sha256File(src), before, '원본이 바뀜');
});
