// P2 작업용 묶음 파일·음성 작업 파일 검증: 영상 패킷 수에 더해 음성 채널 수·샘플레이트·길이를 원본 채널과 대조한다.
// amerge는 가장 짧은 입력에서 끝나므로 채널 하나가 짧으면 다른 채널이 잘린다 → 거부(WRAP_MISMATCH), 작업 파일은 남기지 않는다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { shotWorkingSource } from '../app/lib/restore_source.mjs';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { sha256File } from '../engine/hash.mjs';
import { requireTool, run } from '../engine/tools.mjs';

let ctx, tools;
before(async () => {
  ctx = await makeContext();
  tools = { ffmpeg: requireTool('ffmpeg'), ffprobe: requireTool('ffprobe') };
});
after(() => ctx && cleanupContext(ctx));

const packets = async (f) => parseInt((await run(tools.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', f])).stdout, 10);
// P2처럼 영상만 있는 조각 + 채널별 모노 음성. short = { part, ch, sec }: 그 조각의 그 채널만 짧게
async function p2Shot(name, nParts, short, rate = 48000) {
  const dir = path.join(ctx.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const parts = [];
  for (let i = 0; i < nParts; i++) {
    const v = path.join(dir, `V${i}.mxf`);
    await run(tools.ffmpeg, ['-v', 'error', '-y', '-ss', String(i * 0.9), '-t', '0.9', '-i', ctx.files.video422, '-map', '0:v', '-c:v', 'copy', v]);
    const a = [];
    for (const ch of [0, 1]) {
      const f = path.join(dir, `A${i}${ch}.wav`);
      const sec = short && short.part === i && short.ch === ch ? short.sec : 0.9;
      const ar = short?.rate && short.part === i && short.ch === ch ? short.rate : rate;
      await run(tools.ffmpeg, ['-v', 'error', '-y', '-ss', String(i * 0.9), '-t', String(sec), '-i', ctx.files.stereo, '-af', `pan=mono|c0=c${ch}`, '-ar', String(ar), '-c:a', 'pcm_s16le', f]);
      a.push(f);
    }
    parts.push({ v, a, frames: await packets(v) });
  }
  return { id: name, label: name, source: 'p2', frames: parts.reduce((n, p) => n + p.frames, 0), video: parts.map((p) => ({ file: p.v, frames: p.frames })), channels: [0, 1].map((ch) => ({ role: ch ? 'ambient' : 'voice', inputs: parts.map((p) => p.a[ch]) })) };
}
const origin = (shot) => [...shot.video.map((v) => v.file), ...shot.channels.flatMap((c) => c.inputs)];
const leftovers = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.(mov|wav)$/i.test(f)) : []);

test('WRAP-audio 길이가 같은 채널: 묶음 파일·음성 작업 파일 모두 음성 길이 확인을 적는다', async () => {
  const multi = await p2Shot('ok2', 2);
  const one = await p2Shot('ok1', 1);
  const before = await Promise.all([...origin(multi), ...origin(one)].map(sha256File));
  const w = await shotWorkingSource(multi, path.join(ctx.dir, 'work-ok'), tools);
  assert.equal(w.wrapped, true);
  assert.match(w.note, /영상 패킷 \d+ = \d+ · 음성 2채널 \d+샘플 = 원본 채널 길이/);
  const d = await shotWorkingSource(one, path.join(ctx.dir, 'work-ok'), tools);
  assert.equal(d.wrapped, false);
  assert.ok(d.audio?.path, '음성 작업 파일 없음');
  assert.match(d.note, /음성 2채널 \d+샘플 = 원본 채널 길이/);
  assert.deepEqual(await Promise.all([...origin(multi), ...origin(one)].map(sha256File)), before, '원본이 바뀜');
});

test('WRAP-audio 한 채널이 짧으면(잘림) 묶지 않는다 — 여러 조각·한 조각 모두, 작업 파일 남기지 않음', async () => {
  // 두 번째 조각의 현장음(CH2)만 0.3초 짧다 → amerge가 CH1까지 잘라 묶음이 0.6초 짧아진다
  const multi = await p2Shot('short2', 2, { part: 1, ch: 1, sec: 0.6 });
  const dirM = path.join(ctx.dir, 'work-short2');
  await assert.rejects(shotWorkingSource(multi, dirM, tools), (e) => e.code === 'WRAP_MISMATCH' && /음성 길이/.test(e.message) && /ambient/.test(e.message));
  assert.deepEqual(leftovers(dirM), [], '실패한 묶음 파일이 남음');
  const one = await p2Shot('short1', 1, { part: 0, ch: 1, sec: 0.5 });
  const dirO = path.join(ctx.dir, 'work-short1');
  await assert.rejects(shotWorkingSource(one, dirO, tools), (e) => e.code === 'WRAP_MISMATCH' && /음성 길이/.test(e.message));
  assert.deepEqual(leftovers(dirO), [], '실패한 음성 작업 파일이 남음');
  // 1프레임 이내 차이(0.02초)는 허용
  const near = await p2Shot('near1', 1, { part: 0, ch: 1, sec: 0.88 });
  const ok = await shotWorkingSource(near, path.join(ctx.dir, 'work-near'), tools);
  assert.match(ok.note, /원본 채널 길이\(1프레임 이내\)/);
});

// ffmpeg amerge는 샘플레이트가 다른 입력을 오류 없이 다시 샘플링해 버린다(샘플 값이 바뀜) → 헤더 대조로 거부
test('WRAP-audio 샘플레이트가 다른 채널은 묶지 않는다(조용한 리샘플링 거부)', async () => {
  const shot = await p2Shot('rate1', 1, { part: 0, ch: 1, sec: 0.9, rate: 44100 });
  await assert.rejects(shotWorkingSource(shot, path.join(ctx.dir, 'work-rate'), tools), (e) => e.code === 'WRAP_MISMATCH' && e.message.includes('샘플레이트(44100)'));
});
