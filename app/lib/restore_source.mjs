// 빈(P2 카드·카메라 폴더)의 샷을 복구 엔진이 다룰 수 있는 파일 하나로 묶는다.
// - 영상: 스트림 복사(재인코딩 없음). 연결 클립·분할 파일은 concat 디먹서로 이어 붙인다.
// - P2 음성: 채널별 모노 MXF를 한 스트림의 다채널 PCM으로 합친다(amerge). 원본과 같은 비트 깊이 PCM이라 샘플 값은 그대로다.
// - 원본 파일 목록과 SHA-256은 프로젝트 원본 항목의 origin에 기록한다(묶음 파일은 작업용 사본 — 원본이 아님).
// 일반 카메라 파일이 한 조각이면 묶지 않고 원본 파일을 그대로 쓴다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from '../../engine/hash.mjs';

function run(bin, args) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const concatList = (dir, name, files) => {
  const f = path.join(dir, `${name}.txt`);
  // concat 디먹서 목록: 작은따옴표 이스케이프
  fs.writeFileSync(f, files.map((x) => `file '${x.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  return f;
};
async function countVideoPackets(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]);
  return Number(r.out.trim()) || 0;
}
async function audioCodec(ffprobe, file) {
  const r = await run(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_fmt,bits_per_raw_sample,bits_per_sample', '-of', 'json', file]);
  const s = JSON.parse(r.out || '{}').streams?.[0] || {};
  const bits = Number(s.bits_per_raw_sample || s.bits_per_sample) || 0;
  if (String(s.sample_fmt).startsWith('s32') || bits > 16) return 'pcm_s24le';
  return 'pcm_s16le';
}

// 반환: { file, origin: [{ path, sha256 }], wrapped, note }
export async function shotWorkingSource(shot, workDir, { ffmpeg, ffprobe }) {
  const originFiles = [...shot.video.map((v) => v.file), ...(shot.source === 'p2' ? shot.channels.flatMap((c) => c.inputs) : [])];
  for (const f of originFiles) if (!fs.existsSync(f)) throw Object.assign(new Error(`원본 파일이 없습니다: ${f}`), { code: 'SOURCE_MISSING' });
  const origin = [];
  for (const f of originFiles) origin.push({ path: f, sha256: await sha256File(f) });

  if (shot.source !== 'p2' && shot.video.length === 1) return { file: shot.video[0].file, origin, wrapped: false, note: '원본 파일 그대로' };

  fs.mkdirSync(workDir, { recursive: true });
  const out = path.join(workDir, `${shot.id}.mov`);
  if (fs.existsSync(out)) fs.rmSync(out);
  const tmp = path.join(workDir, `.${shot.id}.part${process.pid}.mov`);
  const args = ['-v', 'error', '-nostdin', '-y'];
  const multi = shot.video.length > 1;
  if (multi) args.push('-f', 'concat', '-safe', '0', '-i', concatList(workDir, `${shot.id}_v`, shot.video.map((v) => v.file)));
  else args.push('-i', shot.video[0].file);
  let note;
  if (shot.source === 'p2') {
    const chans = shot.channels.filter((c) => c.inputs.length);
    chans.forEach((c, i) => {
      if (multi) args.push('-f', 'concat', '-safe', '0', '-i', concatList(workDir, `${shot.id}_a${i}`, c.inputs));
      else args.push('-i', c.inputs[0]);
    });
    const codec = chans.length ? await audioCodec(ffprobe, chans[0].inputs[0]) : null;
    if (chans.length > 1) args.push('-filter_complex', `${chans.map((_, i) => `[${i + 1}:a]`).join('')}amerge=inputs=${chans.length}[a]`, '-map', '0:v', '-map', '[a]', '-c:a', codec);
    else if (chans.length === 1) args.push('-map', '0:v', '-map', '1:a', '-c:a', codec);
    else args.push('-map', '0:v');
    note = `P2 묶음: 영상 ${shot.video.length}조각 스트림 복사 + 음성 ${chans.length}채널(${chans.map((c) => c.role).join('/')})을 한 스트림 ${codec}로`;
  } else {
    args.push('-map', '0');
    note = `분할 파일 ${shot.video.length}개 스트림 복사로 이어 붙임`;
  }
  args.push('-c:v', 'copy', '-map_metadata', '0', tmp);
  if (shot.source !== 'p2') args.splice(args.indexOf('-c:v'), 2, '-c', 'copy');
  const r = await run(ffmpeg, args);
  if (r.code !== 0) {
    fs.rmSync(tmp, { force: true });
    throw Object.assign(new Error(`작업용 묶음 파일을 만들지 못했습니다: ${r.err.trim().slice(-400)}`), { code: 'WRAP_FAILED' });
  }
  // 스트림 복사 검증: 영상 패킷 수 = 원본 조각 패킷 수 합
  let want = 0;
  for (const v of shot.video) want += await countVideoPackets(ffprobe, v.file);
  const got = await countVideoPackets(ffprobe, tmp);
  if (got !== want) {
    fs.rmSync(tmp, { force: true });
    throw Object.assign(new Error(`묶음 파일 영상 패킷 수(${got})가 원본(${want})과 다릅니다.`), { code: 'WRAP_MISMATCH' });
  }
  fs.renameSync(tmp, out);
  return { file: out, origin, wrapped: true, note: `${note} · 영상 패킷 ${got} = ${want}` };
}
