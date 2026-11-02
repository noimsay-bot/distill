// 표시 프록시 구간 변환(D-106): 구간 = 정확한 프레임 범위, 원본 프레임과 같은 순서, 음성 첫 표본 위치(여유·AAC 지연),
// 따로 받은 음성, 고정 간격이 아닌 영상은 예전 경로, 대기열(요청 우선·미리 바꾸기), HTTP 안내·구간 응답
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { requireTool } from '../engine/tools.mjs';
import { serveProxy } from '../app/lib/browser_proxy.mjs';
import { AAC_DELAY_SAMPLES, audioStartOf, probeSegSource, requestSeg, segDir, segManifest, segQueueState } from '../app/lib/proxy_segments.mjs';

let dir, ffmpeg, ffprobe, mxf, vonly, wav, vfr;
const SR = 48000;
const ff = (args) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args], { windowsHide: true, maxBuffer: 1 << 30 });

before(() => {
  ffmpeg = requireTool('ffmpeg'); ffprobe = requireTool('ffprobe');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-seg-'));
  mxf = path.join(dir, 'src.mxf'); vonly = path.join(dir, 'vonly.mxf'); wav = path.join(dir, 'aud.wav'); vfr = path.join(dir, 'vfr.mp4');
  // 방송형(브라우저가 못 여는) MPEG-2 4:2:2 인터레이스 + 분홍 잡음 음성(상관으로 위치를 잴 수 있게) 12초
  const v = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30000/1001', '-f', 'lavfi', '-i', `anoisesrc=color=pink:seed=7:sample_rate=${SR}:amplitude=0.3`, '-t', '12'];
  const enc = ['-vf', 'format=yuv422p,setfield=tff', '-flags', '+ildct+ilme', '-c:v', 'mpeg2video', '-b:v', '8M', '-g', '15', '-bf', '2'];
  ff([...v, ...enc, '-c:a', 'pcm_s16le', '-ac', '1', '-f', 'mxf', mxf]);
  ff(['-i', mxf, '-map', '0:v', '-c', 'copy', '-f', 'mxf', vonly]);
  ff(['-i', mxf, '-map', '0:a', '-c', 'copy', wav]);
  // 고정 간격이 아닌 영상(프레임 간격이 바뀜)
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-t', '3', '-vf', "setpts='if(lt(N,30),N/30,1+(N-30)/15)/TB',format=yuv422p", '-fps_mode', 'passthrough', '-c:v', 'libx264', '-g', '10', vfr]);
});
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const gray = (file, extra = []) => ff(['-i', file, ...extra, '-vf', 'scale=80:46:flags=area,format=gray', '-f', 'rawvideo', '-']);
const f32 = (file, extra = []) => { const b = ff(['-i', file, ...extra, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-']); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); };
const mse = (a, ao, b, bo, n) => { let s = 0; for (let i = 0; i < n; i++) { const d = a[ao + i] - b[bo + i]; s += d * d; } return s / n; };
// 상관이 가장 큰 어긋남(표본). x[xo + lag + i] ~ y[yo + i]
function bestLag(x, xo, y, yo, n, range) {
  let best = [0, -2];
  for (let lag = -range; lag <= range; lag++) {
    let c = 0, ex = 0, ey = 0;
    for (let i = 0; i < n; i++) { const a = x[xo + lag + i], b = y[yo + i]; c += a * b; ex += a * a; ey += b * b; }
    const r = c / Math.sqrt(ex * ey);
    if (r > best[1]) best = [lag, r];
  }
  return best;
}

test('SEG-1 안내: 29.97 고정 간격 → 150프레임 구간, 길이·구간 수, 고정 간격이 아니면 null(예전 경로)', async () => {
  const info = await probeSegSource(ffprobe, { proxy: mxf });
  assert.equal(info.segFrames, 150);
  assert.equal(info.frames, 360); // 12초 × 29.97 = 359.6 → 360
  assert.equal(info.segs, 3);
  const m = segManifest(info);
  assert.equal(m.mode, 'seg');
  assert.ok(Math.abs(m.duration - 360 * 1001 / 30000) < 1e-9);
  assert.equal(m.audio.first, 0);
  assert.equal(await probeSegSource(ffprobe, { proxy: vfr }), null);
});

test('SEG-2 구간 영상 = 원본 프레임 [i·N, (i+1)·N) 그대로 순서(첫·가운데·끝), 마지막 구간은 남은 프레임만', async () => {
  const shot = { id: 'seg2', proxy: mxf };
  const info = await probeSegSource(ffprobe, shot);
  const sd = segDir(shot, dir, path.join(dir, 'seg2_x_preview.mp4'));
  const src = gray(mxf); // 원본 전체(80×46 회색)
  const px = 80 * 46;
  assert.equal(src.length / px, 360);
  for (const i of [0, 1, 2]) {
    const base = await requestSeg(ffmpeg, shot, info, sd, i);
    assert.ok(base, `구간 ${i} 실패`);
    const seg = gray(`${base}.v.mp4`);
    const n = seg.length / px, want = Math.min(150, 360 - i * 150);
    assert.equal(n, want, `구간 ${i} 프레임 수`);
    const pts = execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts', '-of', 'csv=p=0', `${base}.v.mp4`], { encoding: 'utf8' }).trim().split(/\s+/).map(Number).sort((a, b) => a - b);
    assert.equal(pts[0], 0, '첫 프레임 시각 0');
    for (const j of [0, Math.floor(n / 2), n - 1]) {
      const k = i * 150 + j;
      const d = [k - 1, k, k + 1].filter((x) => x >= 0 && x < 360).map((x) => [x, mse(seg, j * px, src, x * px, px)]);
      d.sort((a, b) => a[1] - b[1]);
      assert.equal(d[0][0], k, `구간 ${i} ${j}번째 = 원본 ${d[0][0]} (기대 ${k})`);
    }
  }
});

test('SEG-3 음성: 첫 내용 표본 = 안내 식(구간 시작 − 여유) + AAC 지연 1024표본, 표본 단위', async () => {
  for (const [name, shot] of [['같은 파일', { id: 'seg3a', proxy: mxf }], ['따로 받은 음성', { id: 'seg3b', proxy: vonly, audio: wav }]]) {
    const info = await probeSegSource(ffprobe, shot);
    const m = segManifest(info);
    const sd = segDir(shot, dir, path.join(dir, `${shot.id}_x_preview.mp4`));
    const src = f32(wav);
    for (const i of [0, 1]) {
      const base = await requestSeg(ffmpeg, shot, info, sd, i);
      const a = f32(`${base}.a.mp4`);
      const start = audioStartOf(m, i); // 화면 시각 = 원본 음성 시각(이 원본은 둘 다 0에서 시작)
      const at = Math.round(start * SR);
      // 구간 음성 표본 (delay + x) = 원본 표본 (at + x)
      const [lag, r] = bestLag(a, AAC_DELAY_SAMPLES + 4800, src, at + 4800, 9600, 200);
      assert.equal(lag, 0, `${name} 구간 ${i}: 어긋남 ${lag}표본`);
      assert.ok(r > 0.9, `${name} 구간 ${i}: 상관 ${r}`);
      // 길이: 여유 포함 구간 끝까지(원본 끝 넘지 않음)
      const end = Math.min(12, ((i + 1) * 150 * 1001) / 30000 + m.audio.margin);
      assert.ok(Math.abs((a.length - AAC_DELAY_SAMPLES) / SR - (end - start)) < 0.03, `${name} 구간 ${i} 길이 ${(a.length / SR).toFixed(3)}`);
    }
  }
});

test('SEG-4 대기열: 요청 구간 뒤 3개를 미리 바꾸고, 같은 구간을 두 번 만들지 않는다', async () => {
  const shot = { id: 'seg4', proxy: mxf };
  const info = await probeSegSource(ffprobe, shot);
  const sd = segDir(shot, dir, path.join(dir, 'seg4_x_preview.mp4'));
  const [b1, b2] = await Promise.all([requestSeg(ffmpeg, shot, info, sd, 0), requestSeg(ffmpeg, shot, info, sd, 0)]);
  assert.equal(b1, b2);
  // 뒤 구간(1·2)은 미리 바꾸기로 잡혀 있다(도는 중·대기 중·이미 끝남 중 하나). 미리 바꾸기는 낮은 우선순위라
  // CPU가 꽉 차면 끝나기를 기다리지 않는다(포화 부하에서 Windows는 BELOW_NORMAL에 시간을 거의 주지 않음 — 화면 요청은 보통 우선순위)
  const q = segQueueState();
  for (const i of [1, 2]) {
    const sched = [...q.active, ...q.queued].some((j) => j.i === i && j.prio > 0) || fs.existsSync(path.join(sd, `0000${i}.v.mp4`));
    assert.ok(sched, `구간 ${i}을 미리 바꾸기로 잡지 않음: ${JSON.stringify(q)}`);
  }
  // 화면이 그 구간을 요청하면 잡혀 있던 작업을 그대로 쓴다(같은 결과, 두 번 만들지 않음)
  const got = await Promise.all([1, 2, 1, 2].map((i) => requestSeg(ffmpeg, shot, info, sd, i)));
  assert.equal(got[0], got[2]);
  assert.equal(got[1], got[3]);
  assert.ok(fs.existsSync(path.join(sd, '00001.v.mp4')) && fs.existsSync(path.join(sd, '00002.v.mp4')), '뒤 구간이 없음');
  assert.equal(fs.readdirSync(sd).filter((f) => f.includes('.part.')).length, 0);
  // 원본이 바뀌면(수정 시각) 폴더를 비우고 다시
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(mxf, t, t);
  const sd2 = segDir(shot, dir, path.join(dir, 'seg4_x_preview.mp4'));
  assert.equal(sd2, sd);
  assert.ok(!fs.existsSync(path.join(sd, '00000.v.mp4')), '원본이 바뀌었는데 예전 구간이 남음');
});

test('SEG-5 HTTP: ?seg=info 안내, ?seg=v|a 구간 파일, 고정 간격이 아닌 영상·잘못된 번호', async () => {
  const shots = { m: { id: 'seg5', proxy: mxf }, vfr: { id: 'seg5v', proxy: vfr, displayFilter: 'scale=320:180,format=yuv420p' } };
  const cache = path.join(dir, 'http');
  const srv = http.createServer((req, res) => serveProxy(req, res, shots[new URL(req.url, 'http://x').pathname.slice(1)], cache, { ffmpeg, ffprobe }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const info = await (await fetch(`${base}/m?seg=info`)).json();
    assert.equal(info.mode, 'seg');
    assert.equal(info.segs, 3);
    const v = await fetch(`${base}/m?seg=v&i=2`);
    assert.equal(v.status, 200);
    assert.equal(v.headers.get('content-type'), 'video/mp4');
    const buf = Buffer.from(await v.arrayBuffer());
    assert.ok(buf.includes(Buffer.from('avcC')), '영상 구간에 avcC 없음');
    const a = await fetch(`${base}/m?seg=a&i=2`);
    assert.equal(a.headers.get('content-type'), 'audio/mp4');
    assert.ok((await a.arrayBuffer()).byteLength > 1000);
    assert.equal((await fetch(`${base}/m?seg=v&i=3`)).status, 400);
    assert.equal((await (await fetch(`${base}/vfr?seg=info`)).json()).mode, 'file');
  } finally {
    srv.close();
  }
});

test('SEG-6 만드는 중 흘려보내기(D-108): &stream=1 — 다 만들기 전에 첫 조각이 오고, 받은 바이트 = 다 만든 구간 파일, 이미 있는 구간·잘못된 번호', async () => {
  const shots = { m: { id: 'seg6', proxy: mxf } };
  const cache = path.join(dir, 'http6');
  const srv = http.createServer((req, res) => serveProxy(req, res, shots[new URL(req.url, 'http://x').pathname.slice(1)], cache, { ffmpeg, ffprobe }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const t0 = performance.now();
    const r = await fetch(`${base}/m?seg=v&i=1&stream=1`);
    assert.equal(r.status, 200);
    const reader = r.body.getReader();
    const chunks = [];
    let first = null;
    for (;;) {
      const x = await reader.read();
      if (x.done) break;
      if (first == null) first = performance.now() - t0;
      chunks.push(Buffer.from(x.value));
    }
    const total = performance.now() - t0;
    const got = Buffer.concat(chunks);
    const shot = shots.m, info = await probeSegSource(ffprobe, shot);
    // 받은 바이트 = 다 만든 파일(같은 요청을 다시 받으면 파일에서 — 같은 바이트)
    const again = Buffer.from(await (await fetch(`${base}/m?seg=v&i=1`)).arrayBuffer());
    assert.ok(got.equals(again), `흘려받은 ${got.length}B ≠ 파일 ${again.length}B`);
    assert.ok(got.includes(Buffer.from('avcC')));
    console.log(`  첫 조각 ${Math.round(first)}ms / 끝 ${Math.round(total)}ms, 조각 ${chunks.length}개, 구간 ${info.segFrames}프레임`);
    assert.ok(chunks.length > 1, '한 번에 다 옴(흘려보내지 않음)');
    assert.ok(first < total, '첫 조각이 끝보다 먼저 와야 함');
    // 이미 있는 구간도 stream=1로 받으면 같은 바이트
    // (예전 결함: 만드는 중 파일을 못 연 사이에 결과가 나오면 500 — 여러 번 받아 본다)
    for (let k = 0; k < 8; k++) {
      const r2 = await fetch(`${base}/m?seg=v&i=1&stream=1`);
      assert.equal(r2.status, 200);
      assert.ok(Buffer.from(await r2.arrayBuffer()).equals(again));
    }
    assert.equal((await fetch(`${base}/m?seg=v&i=9&stream=1`)).status, 400);
    // 음성도 조각으로(음성만 있는 파일은 frag_keyframe로는 끝에 한 조각이었다 — 0.25초 조각): 새 구간 2를 흘려받아 여러 조각, 바이트 = 파일
    const ra = await fetch(`${base}/m?seg=a&i=2&stream=1`);
    const ar = ra.body.getReader(), ac = [];
    for (;;) { const x = await ar.read(); if (x.done) break; ac.push(Buffer.from(x.value)); }
    const aFile = Buffer.from(await (await fetch(`${base}/m?seg=a&i=2`)).arrayBuffer());
    assert.ok(Buffer.concat(ac).equals(aFile));
    // 구간 2 = 마지막(약 2초 + 앞 여유 0.2초) → 0.25초 조각이면 8개 남짓(예전에는 1개)
    assert.ok((aFile.toString('latin1').match(/moof/g) || []).length >= 6, '음성 조각이 0.25초마다 나뉘지 않음');
  } finally {
    srv.close();
  }
});
