// 흔들림 보간·노출 정확도·마법봉·얼굴 추적 (D-026)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTone, pixelFormat, planesOf, processFrame, newExposureStats, TRANSFER_CURVES } from '../engine/exposure.mjs';
import { warpFrame } from '../engine/stabilize.mjs';
import { magicWand, resampleContour } from '../engine/wand.mjs';
import { boxToEllipse, detectFaces, detectionGamma, faceDetectorAvailable, smoothTrack, trackFace } from '../engine/face.mjs';

const area = (pts) => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(a) / 2;
};

test('흔들림 보간: 원본 이웃 범위를 넘지 않고, 반 픽셀 이동에서 4px 주기 디테일 60% 이상 유지', () => {
  const f = pixelFormat('yuv444p', 256, 64, 'pc');
  const b = Buffer.alloc(f.frameSize, 128);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 256; x++) b[y * 256 + x] = Math.round(128 + 100 * Math.sin((2 * Math.PI * x) / 4) + (x % 7 === 0 ? 20 : 0));
  const o = warpFrame(b, f, { zoom: 1, corr: [[0.5, 0.3, 0, 0]] }, 0);
  let lo = 255, hi = 0, olo = 255, ohi = 0, over = 0;
  for (let y = 4; y < 60; y++) for (let x = 4; x < 252; x++) {
    const v = o[y * 256 + x];
    // 출력 위치(x+0.5, y+0.3)를 둘러싼 원본 2×2
    const n = [b[y * 256 + x], b[y * 256 + x + 1], b[(y + 1) * 256 + x], b[(y + 1) * 256 + x + 1]];
    if (v < Math.min(...n) || v > Math.max(...n)) over++;
    lo = Math.min(lo, b[y * 256 + x]); hi = Math.max(hi, b[y * 256 + x]); olo = Math.min(olo, v); ohi = Math.max(ohi, v);
  }
  assert.equal(over, 0, `이웃 범위를 벗어난 픽셀 ${over}개`);
  let amp = 0;
  for (let x = 40; x < 216; x++) amp = Math.max(amp, Math.abs(o[32 * 256 + x] - 128 - (x % 7 === 0 ? 20 : 0) * 0));
  const keep = (ohi - olo) / (hi - lo);
  assert.ok(keep >= 0.6, `진폭 유지 ${(keep * 100).toFixed(0)}%`);
  // 보정 0 + 확대 1 = 원본 그대로
  assert.equal(warpFrame(b, f, { zoom: 1, corr: [[0, 0, 0, 0]] }, 0), b);
});

test('노출: 정확한 전송 곡선(BT.709 RGB 참값 근접) + 밝힌 결과가 R\'G\'B\' 범위 안', () => {
  const { oetf, inv } = TRANSFER_CURVES.bt709;
  const KR = 0.2126, KB = 0.0722, KG = 1 - KR - KB;
  const f = pixelFormat('yuv444p10le', 4, 1, 'tv');
  const skins = [[0.55, 0.40, 0.33], [0.30, 0.20, 0.16], [0.12, 0.08, 0.06], [0.85, 0.70, 0.62]];
  const buf = Buffer.alloc(f.frameSize);
  const pl = planesOf(buf, f);
  skins.forEach(([r, g, b], i) => {
    const y = KR * r + KG * g + KB * b;
    pl.y[i] = Math.round(y * f.yScale + f.yBlack);
    pl.u[i] = Math.round(((b - y) / (2 * (1 - KB))) * f.cScale + f.cZero);
    pl.v[i] = Math.round(((r - y) / (2 * (1 - KR))) * f.cScale + f.cZero);
  });
  const all = { x0: 0, y0: 0, w: 4, h: 1, a: new Float32Array(4).fill(1) };
  const out = planesOf(processFrame(buf, f, all, { ev: 1 }, newExposureStats(), { transfer: 'bt709', colorSpace: 'bt709' }), f);
  skins.forEach((c, i) => {
    const y = (out.y[i] - f.yBlack) / f.yScale, cb = (out.u[i] - f.cZero) / f.cScale, cr = (out.v[i] - f.cZero) / f.cScale;
    const r = y + 2 * (1 - KR) * cr, b = y + 2 * (1 - KB) * cb, g = (y - KR * r - KB * b) / KG;
    for (const ch of [r, g, b]) assert.ok(ch >= -0.004 && ch <= 1.004, `피부 ${i}: R'G'B' 범위 밖 ${[r, g, b].map((v) => v.toFixed(3))}`);
    if (i < 3) {
      const truth = c.map((v) => oetf(inv(v) * 2));
      const err = Math.max(Math.abs(r - truth[0]), Math.abs(g - truth[1]), Math.abs(b - truth[2]));
      assert.ok(err < 0.02, `피부 ${i}: 참값 오차 ${err.toFixed(3)}`);
    }
  });
  // 검정은 검정, EV 0은 항등
  assert.equal(makeTone({ ev: 2 })(0), 0);
  assert.equal(makeTone({ ev: 0 })(0.37), 0.37);
  // 암부 선형 구간: Y' 0.03에서 EV +1 → 정확히 0.06(선형 구간이라 2배). 예전 거듭제곱 근사는 0.041
  assert.ok(Math.abs(makeTone({ ev: 1 })(0.03) - 0.06) < 1e-9);
});

function synthFrame() {
  const f = pixelFormat('yuv420p', 960, 540, 'tv');
  const buf = Buffer.alloc(f.frameSize);
  const p = planesOf(buf, f);
  for (let y = 0; y < 540; y++) for (let x = 0; x < 960; x++) {
    const inE = ((x - 300) / 125) ** 2 + ((y - 250) / 165) ** 2 <= 1;
    const inU = x > 600 && x < 850 && y > 150 && y < 400 && !(x > 675 && x < 775 && y < 325);
    p.y[y * 960 + x] = inE ? 90 + 8 * Math.sin(x / 5) : inU ? 60 : 180 + (30 * x) / 960;
  }
  p.u.fill(128); p.v.fill(128);
  return { f, buf };
}

test('마법봉: 클릭한 영역의 면적·오목한 모양, 허용 범위가 작으면 좁게, 점 개수·시작점 일정', () => {
  const { f, buf } = synthFrame();
  const e = magicWand(buf, f, 300 / 960, 250 / 540, { tolerance: 30, points: 48 });
  const ratio = (area(e.points) * 960 * 540) / (Math.PI * 125 * 165);
  assert.ok(ratio > 0.93 && ratio < 1.05, `타원 면적 비 ${ratio.toFixed(3)}`);
  assert.equal(e.points.length, 48);
  const u = magicWand(buf, f, 625 / 960, 275 / 540, { tolerance: 20, points: 64 });
  const ur = (area(u.points) * 960 * 540) / (250 * 250 - 100 * 175);
  assert.ok(ur > 0.88 && ur < 1.05, `U자 면적 비 ${ur.toFixed(3)}`);
  // 결이 있는 영역에서 허용 범위를 낮추면 더 좁게
  const small = (() => { try { return area(magicWand(buf, f, 300 / 960, 250 / 540, { tolerance: 5 }).points); } catch { return 0; } })();
  assert.ok(small < area(e.points) * 0.5);
  // 같은 모양을 옮기면 시작점도 같은 자리(오른쪽)에서 시작 → 키프레임 보간이 비틀리지 않음
  const sq = (ox) => { const pts = []; for (let i = 0; i < 40; i++) pts.push([ox + i, 0]); for (let i = 0; i < 40; i++) pts.push([ox + 40, i]); for (let i = 40; i > 0; i--) pts.push([ox + i, 40]); for (let i = 40; i > 0; i--) pts.push([ox, i]); return pts; };
  const a = resampleContour(sq(0), 16), b = resampleContour(sq(100), 16);
  a.forEach((p, i) => assert.ok(Math.abs(b[i][0] - 100 - p[0]) < 1e-6 && Math.abs(b[i][1] - p[1]) < 1e-6));
  assert.throws(() => magicWand(buf, f, 1.5, 0.5), (er) => er.code === 'BAD_PARAM');
});

test('얼굴 추적: 클릭한 얼굴을 따라가고, 놓치면 마지막 위치 유지 + 다른 얼굴로 옮겨 붙지 않음', () => {
  // 두 사람: A는 오른쪽으로 이동, B는 고정. 프레임 30~45에서 A 검출 실패
  const samples = [];
  for (let n = 0; n <= 90; n += 5) {
    const boxes = [{ x: 600, y: 100, w: 120, h: 120 }];
    if (n < 30 || n > 45) boxes.push({ x: 100 + n * 2, y: 120, w: 100, h: 100 });
    samples.push({ n, boxes });
  }
  const t = trackFace(samples, 0, [150, 170]);
  assert.ok(t);
  const sm = smoothTrack(t.track);
  assert.ok(sm.every((s) => s.box.x < 450), '다른 얼굴(B)로 옮겨 붙음');
  const lost = sm.filter((s) => !s.hit).map((s) => s.n);
  assert.deepEqual(lost, [30, 35, 40, 45]);
  const at25 = sm.find((s) => s.n === 25).box.x, at35 = sm.find((s) => s.n === 35).box.x;
  assert.equal(at35, at25, '유실 구간에서 마지막 위치를 유지하지 않음');
  assert.ok(sm.find((s) => s.n === 90).box.x > 250, '유실 뒤 다시 따라가지 않음');
  // 클릭 없으면 가장 큰 얼굴(B)
  assert.ok(trackFace(samples, 0, null).track[0].box.x === 600);
  // 얼굴이 하나도 없으면 null
  assert.equal(trackFace([{ n: 0, boxes: [] }], 0, null), null);
  const e = boxToEllipse({ x: 100, y: 100, w: 100, h: 100 }, 1000, 500);
  assert.ok(e.cx === 0.15 && e.ry > e.rx * 0.5 && e.cy < 0.31);
});

test('검출용 밝기 보정: 어두운 화면만 밝히고 밝은 화면은 그대로', () => {
  const dark = new Uint8Array(1000).fill(30), bright = new Uint8Array(1000).fill(150);
  assert.ok(detectionGamma(dark)[0] > 80);
  assert.equal(detectionGamma(bright), bright);
});

test('Windows 얼굴 검출기 실행: 얼굴 없는 프레임 → 0개(검출기가 실제로 결과를 냄)', { skip: !faceDetectorAvailable() }, async () => {
  const w = 640, h = 360;
  const r = await detectFaces([new Uint8Array(w * h).fill(128), Uint8Array.from({ length: w * h }, (_, i) => (i * 13) & 255)], w, h);
  assert.deepEqual(r, [[], []]);
});

test('얼굴 자동 마스크 전체 경로: 얼굴 없는 영상 → FACE_NOT_FOUND(빈 결과를 마스크로 내지 않음)', { skip: !faceDetectorAvailable() }, async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const { requireTool, run } = await import('../engine/tools.mjs');
  const { inspect } = await import('../engine/media_io.mjs');
  const { autoFaceMask } = await import('../engine/face.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-face-t-'));
  try {
    const file = path.join(dir, 'noface.mkv');
    const r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2', '-c:v', 'ffv1', file]);
    assert.equal(r.code, 0);
    const v = (await inspect(file)).video[0];
    let progress = 0;
    await assert.rejects(autoFaceMask(file, v, { totalFrames: 60, onProgress: (x) => (progress = x) }), (e) => e.code === 'FACE_NOT_FOUND');
    assert.ok(progress >= 0.99, `진행률 ${progress}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
