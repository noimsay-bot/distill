// 클립 앞뒤 흔들림 찾기(D-142): 판정(이동 값 배열), 실제 해독·측정(시험 전용 합성 무늬 영상), 서버 작업(작업자·캐시)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { EDGE_DEFAULTS, TIMELINE_FPS, analyzeEdges, classifyEdge, edgeOptions, proposeEdgeTrims } from '../engine/edge_shake.mjs';
import { sha256File } from '../engine/hash.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { createEdgeShakeService } from '../app/lib/edge_shake_api.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-edge-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const R = TIMELINE_FPS;
const still = (n) => Array.from({ length: n }, () => [0, 0, 0, 0]);
// 지그재그 흔들림(320폭 화소): 방향이 매 프레임 바뀐다
const jitter = (n, a = 8) => Array.from({ length: n }, (_, i) => [(i % 2 ? -a : a) + (i % 3), (i % 3 ? a / 2 : -a / 2), 0, 0]);
// 한 방향 등속(팬)
const pan = (n, v = 4) => Array.from({ length: n }, () => [v, 0, 0, 0]);

test('EDGE-1 판정: 고요하면 제안 없음, 가장자리 흔들림은 고요해지는 곳까지', () => {
  assert.equal(classifyEdge(still(90), R, 0), null);
  const head = [...jitter(24), ...still(66)];
  const r = classifyEdge(head, R, 0);
  assert.equal(r.kind, 'shake');
  assert.equal(r.propose, true);
  assert.equal(r.cut, 24 + EDGE_DEFAULTS.marginFrames, '흔들린 24쌍 + 여유 1');
  // 0.2초 뒤에 시작한 움직임은 녹화 흔들림이 아니다(가운데 팬 등)
  assert.equal(classifyEdge([...still(10), ...jitter(20), ...still(60)], R, 0), null);
});

test('EDGE-2 팬·카메라 움직임 가르기: 부드러운 움직임은 짧을 때만, 길면 팬으로 알리기만', () => {
  const long = classifyEdge([...pan(60), ...still(30)], R, 0);
  assert.equal(long.kind, 'pan');
  assert.equal(long.propose, false);
  const short = classifyEdge([...pan(12), ...still(78)], R, 0);
  assert.equal(short.kind, 'move');
  assert.equal(short.propose, true);
  assert.equal(short.cut, 13);
  // 끝에서 빨라지는 카메라 내림(뒤 구간은 끝에서 안쪽으로 → 느려지는 순서)
  const lower = [[0, 19, 0, 0], [0, 15, 0, 0], [0, 11, 0, 0], [0, 7, 0, 0], [0, 4, 0, 0], ...still(80)];
  const t = classifyEdge(lower, R, 0);
  assert.equal(t.kind, 'move');
  assert.ok(t.propose);
  // 줌·고요: 화면 이동이 없으면 움직임이 아니다(크기 성분은 세지 않음)
  assert.equal(classifyEdge(still(60), R, 0.01), null);
});

test('EDGE-3 정합 실패(번짐)는 흔들림, 최대 길이를 넘으면 자르고 "더 길 수 있음"', () => {
  const f = classifyEdge([[0, 0, 0, 1], [0, 0, 0, 1], [3, 0, 0, 0], ...still(60)], R, 0);
  assert.equal(f.kind, 'shake');
  assert.equal(f.fails, 2);
  const capped = classifyEdge(jitter(90), R, 0, edgeOptions({ maxCutSec: 1 }));
  assert.equal(capped.longer, true);
  assert.equal(capped.cut, Math.round(R) + 1);
  assert.equal(capped.kind, 'shake');
  // 손에 든 촬영의 고른 떨림: 문턱이 클립의 고요한 수준을 따라 올라가 잘라 내지 않는다
  const hand = Array.from({ length: 90 }, (_, i) => [(i % 2 ? -1 : 1) * 2, 1, 0, 0]);
  assert.equal(classifyEdge(hand, R, 0.8), null);
});

test('EDGE-4 제안(타임라인 프레임): 짧아지는 클립 표시, 클립 전체가 흔들리면 제안하지 않음, 59.94는 반으로', () => {
  const a = { rate: R, head: [...jitter(20), ...still(60)], tail: [...jitter(10), ...still(70)] };
  const p = proposeEdgeTrims(a, 100);
  assert.equal(p.head.frames, 21);
  assert.equal(p.tail.frames, 11);
  assert.equal(p.remain, 68);
  assert.equal(p.short, true, '68프레임 < 3초');
  assert.equal(proposeEdgeTrims(a, 300).short, false);
  assert.equal(proposeEdgeTrims(a, 100, { minRemainSec: 2 }).short, false);
  // 앞·뒤 흔들림을 합치면 클립보다 길다(앞 21 + 뒤 21 ≥ 40)
  const all = proposeEdgeTrims({ rate: R, head: [...jitter(20), ...still(20)], tail: [...jitter(20), ...still(20)] }, 40);
  assert.equal(all.head, null);
  assert.ok(all.note.all);
  const f60 = proposeEdgeTrims({ rate: 2 * R, head: [...jitter(40), ...still(120)], tail: still(160) }, 300);
  assert.equal(f60.head.frames, Math.ceil((41 * R) / (2 * R)), '59.94 측정 41장 = 타임라인 21프레임');
  assert.equal(f60.tail, null);
  assert.throws(() => edgeOptions({ sensitivity: 0 }), /sensitivity/);
});

// 시험 전용 합성 영상: 고정 무늬(잡음을 흐린 것)를 잘라 보는 창을 옮겨 카메라 움직임을 흉내 낸다 — 실제 취재 원본에는 쓰지 않는다.
// 0~23 흔들림(매 프레임 방향이 바뀜), 91~150 가운데 팬, 226~239 끝에서 빨라지는 아래 움직임(카메라 내림)
async function synth(file, frames = 240) {
  const X = "if(lt(n,24),320+14*sin(n*2.1),if(lt(n,91),320,if(lt(n,151),320+3*(n-90),500)))";
  const Y = "if(lt(n,24),180+9*sin(n*1.7+1),if(lt(n,226),180,180+min(170,0.9*(n-225)*(n-225))))";
  const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'nullsrc=s=1280x720:r=30000/1001:d=0.04',
    '-vf', `geq=lum='128+100*sin(X*0.07)*sin(Y*0.05)+60*(random(1)-0.5)':cb=128:cr=128,gblur=sigma=1.2,loop=loop=-1:size=1:start=0,trim=end_frame=${frames},crop=640:360:x='${X}':y='${Y}',setsar=1`,
    '-r', '30000/1001', '-c:v', 'ffv1', '-pix_fmt', 'yuv420p', file]);
  assert.equal(r.code, 0, r.stderr);
}

test('EDGE-5 실제 해독·측정: 앞 흔들림·끝 카메라 내림을 찾고 가운데 팬은 건드리지 않음, 원본 그대로', async () => {
  const file = path.join(dir, 'synth.mkv');
  await synth(file);
  const before = await sha256File(file);
  const a = await analyzeEdges([{ file, frames: 240 }]);
  assert.equal(a.source, 'original');
  assert.equal(a.whole, false);
  assert.ok(Math.abs(a.head.length - 89) <= 1 && Math.abs(a.tail.length - 89) <= 1, `${a.head.length}/${a.tail.length}`);
  const p = proposeEdgeTrims(a, 240);
  assert.ok(p.head, '앞 제안');
  assert.equal(p.head.kind, 'shake');
  assert.ok(Math.abs(p.head.frames - 25) <= 2, `앞 ${p.head.frames}`);
  assert.ok(p.tail, '뒤 제안');
  assert.ok(Math.abs(p.tail.frames - 15) <= 3, `뒤 ${p.tail.frames}`);
  assert.equal(p.short, false);
  assert.equal(await sha256File(file), before, '원본 SHA-256 그대로');
  // 6.5초보다 짧으면 한 번에 다 푼다. 프록시는 프레임 수가 같을 때만 쓰고, 다르면 원본
  const short = path.join(dir, 'short.mkv'), proxyOk = path.join(dir, 'short_proxy.mp4'), proxyBad = path.join(dir, 'short_bad.mp4');
  await synth(short, 120);
  const sc = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', short, '-vf', 'scale=320:180', '-c:v', 'libx264', '-crf', '12', '-g', '60', proxyOk]);
  assert.equal(sc.code, 0, sc.stderr);
  const bad = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', short, '-frames:v', '100', '-c:v', 'libx264', '-crf', '12', proxyBad]);
  assert.equal(bad.code, 0, bad.stderr);
  const viaProxy = await analyzeEdges([{ file: short, frames: 120 }], { proxies: [proxyOk] });
  assert.equal(viaProxy.source, 'proxy');
  assert.equal(viaProxy.whole, true);
  assert.equal(viaProxy.head.length, 119);
  assert.ok(Math.abs(proposeEdgeTrims(viaProxy, 120).head.frames - 25) <= 2);
  assert.equal((await analyzeEdges([{ file: short, frames: 120 }], { proxies: [proxyBad] })).source, 'original');
});

test('EDGE-6 서버 작업: 작업자에서 재고, 샷 폴더에 남기고, 파일이 바뀌면 다시 잰다', async () => {
  const file = path.join(dir, 'svc.mkv');
  await synth(file, 240);
  const shot = { id: 'S1', key: 'file:svc', source: 'file', frames: 240, video: [{ file, frames: 240 }], proxy: file };
  const work = path.join(dir, 'work');
  const svc = createEdgeShakeService({ getShot: (n) => (n === 'S1' ? shot : null), shotDir: () => work });
  let v = svc.start(['S1', 'nope']);
  assert.equal(v.job.total, 1);
  assert.deepEqual(v.results.S1, { pending: true });
  assert.equal(v.results.nope, undefined);
  // 혼자 돌리면 3초쯤, 전체 시험을 병렬로 돌릴 때는 60초를 넘기기도 해서(D-150) 넉넉히 4분
  for (let k = 0; k < 2400 && !v.job.finished; k++) { await new Promise((r) => setTimeout(r, 100)); v = svc.view(['S1']); }
  assert.equal(v.job.finished, true);
  assert.ok(v.results.S1.head && v.results.S1.tail, JSON.stringify(v.results.S1));
  assert.ok(fs.existsSync(path.join(work, 'edge_shake.json')));
  // 다시 찾기: 남긴 측정을 쓴다(잴 것 0). 민감도만 바꾸면 다시 읽지 않고 제안만 달라진다
  const again = svc.start(['S1'], { sensitivity: 5 });
  assert.equal(again.job.total, 0);
  assert.equal(again.options.sensitivity, 5);
  // 새 서비스(앱을 다시 켠 것)도 파일에서 읽는다
  const svc2 = createEdgeShakeService({ getShot: () => shot, shotDir: () => work });
  assert.ok(svc2.view(['S1']).results.S1.head);
  // 원본 파일 시각이 바뀌면 남긴 측정은 쓰지 않는다
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(file, t, t);
  assert.deepEqual(svc2.view(['S1']).results.S1, { missing: true });
  // 취소
  const run2 = svc2.start(['S1']);
  assert.equal(run2.job.total, 1);
  svc2.cancel();
  let w = svc2.view(['S1']);
  for (let k = 0; k < 300 && !w.job.finished; k++) { await new Promise((r) => setTimeout(r, 100)); w = svc2.view(['S1']); }
  assert.equal(w.job.finished, true);
});
