// 노이즈 v2 미리보기 빠르게(D-111): 결과는 바뀌지 않는다.
//  - 블록 정합 재사용: 정합은 원본 휘도 두 장 + 필드 처리로만 정해져, 강도·색·공간·섞기를 바꿔도 같은 정합 → 재사용한 결과 = 새로 계산한 결과
//  - 계산 정리(색 블록 정렬 형식 배열, 3×3·창 평균 밀어 가는 합, 2차 정합 중복 후보 건너뛰기): 바꾸기 전 코드(D-110 커밋)의 출력 해시와 같다
//  - 정지 프레임 미리보기가 값 변경 때 정합을 다시 찾지 않고, 그림은 매번 새로 만드는 previewVideoFrame과 같은 바이트
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { cleanupContext, makeContext } from '../engine/checks.mjs';
import { denoiseFrame, newDenoiseStats } from '../engine/denoise.mjs';
import { pixelFormat } from '../engine/exposure.mjs';
import { createFramePreview } from '../engine/frame_preview.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { previewVideoFrame } from '../engine/video_render.mjs';

const V2 = { algorithm: 'nrs-temporal-spatial-2', strength: 40, chroma: 40, spatial: 20, temporal_radius: 2, mix: 100 };
// 결정적 합성 입력(움직이는 무늬 + 잡음, 프레임 5장)
function synth(pf, W, H) {
  const f = pixelFormat(pf, W, H, 'tv'), deep = f.bps === 2;
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  const len = W * H + 2 * f.cw * f.ch;
  const frames = [0, 1, 2, 3, 4].map((s) => {
    const b = Buffer.alloc(len * (deep ? 2 : 1));
    for (let i = 0; i < len; i++) {
      const x = i % W, y = Math.floor(i / W) % H;
      const v = (deep ? 512 : 128) + (deep ? 160 : 40) * Math.sin((x + 3 * s) / 9) * Math.cos((y + s) / 13) + (rnd() - 0.5) * (deep ? 60 : 15);
      const c = Math.max(0, Math.min(deep ? 1023 : 255, Math.round(v)));
      if (deep) b.writeUInt16LE(c, 2 * i); else b[i] = c;
    }
    return b;
  });
  return { f, frames };
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16);

test('DN-reuse-1 계산 정리 뒤에도 출력 = 바꾸기 전 코드(해시 고정)', () => {
  // 해시는 D-110 커밋(b95fbce)의 engine/denoise.mjs로 만든 값
  for (const [pf, W, H, il, want] of [['yuv422p', 320, 180, true, '329555a3a885849f'], ['yuv420p', 256, 144, false, '441399188781460f'], ['yuv422p10le', 320, 176, false, 'bac89a45713c5ec1']]) {
    const { f, frames } = synth(pf, W, H);
    const out = denoiseFrame(frames, 2, f, V2, { interlaced: il });
    assert.ok(!out.equals(frames[2]), `${pf}: 처리가 일어나야 함`);
    assert.equal(sha(out), want, `${pf} ${il ? '인터레이스' : '프로그레시브'}`);
  }
});

test('DN-reuse-2 블록 정합 재사용 = 새로 계산(강도·색·공간·섞기·반경을 바꿔도)', () => {
  for (const [pf, W, H, il] of [['yuv422p', 320, 180, true], ['yuv420p10le', 200, 120, false]]) {
    const { f, frames } = synth(pf, W, H);
    const memo = new Map();
    let computes = 0, hits = 0;
    const motion = (k, find) => { if (memo.has(k)) hits++; else { computes++; memo.set(k, find()); } return memo.get(k); };
    const variants = [V2, { ...V2, strength: 80, mix: 60 }, { ...V2, chroma: 0, spatial: 0 }, { ...V2, strength: 0, chroma: 90 }, { ...V2, temporal_radius: 1 }];
    for (const p of variants) {
      const s1 = newDenoiseStats(), s2 = newDenoiseStats();
      const a = denoiseFrame(frames, 2, f, p, { interlaced: il, motion }, s1);
      const b = denoiseFrame(frames, 2, f, p, { interlaced: il }, s2);
      assert.ok(a.equals(b), `${pf} ${JSON.stringify(p)}`);
      assert.deepEqual(s1, s2, `${pf}: 통계`);
    }
    assert.equal(computes, 4, '이웃 4장만 한 번씩 정합');
    assert.ok(hits >= 12, `재사용 ${hits}`);
  }
});

let ctx;
before(async () => { ctx = await makeContext(); });
after(() => { if (ctx) cleanupContext(ctx); });

test('DN-reuse-3 정지 프레임 미리보기: 값 바꿀 때 정합 재사용, 그림 = previewVideoFrame', async () => {
  const file = ctx.files.video422; // 10bit 4:2:2 인터레이스
  const info = await inspect(file);
  const p = createProject('dn');
  await addSource(p, file);
  const d = p.clips[0].filters.find((x) => x.id === 'video_denoise');
  d.enabled = true;
  const pv = createFramePreview();
  let i = 0;
  for (const params of [V2, { ...V2, strength: 70 }, { ...V2, chroma: 10, mix: 50 }]) {
    d.params = { ...d.params, ...params };
    const got = await pv.render(p, 4, { info, maxWidth: 200 });
    const want = await previewVideoFrame(p, 4, { outDir: path.join(ctx.dir, `dnref${i}`), info, maxWidth: 200 });
    assert.ok(got.images.processed.equals(fs.readFileSync(want.files.processed)), `처리 PNG ${i}`);
    assert.deepEqual(got.stats, want.stats, `통계 ${i}`);
    if (i === 0) assert.equal(got.cache.motion_computes, 4);
    else { assert.equal(got.cache.motion_computes, 0, `값 변경 ${i}: 정합 다시 안 찾음`); assert.equal(got.cache.motion_hits, 4); }
    i++;
  }
  // 다른 프레임은 새로 정합(원본 프레임 키가 다름)
  const other = await pv.render(p, 6, { info, maxWidth: 200 });
  assert.ok(other.cache.motion_computes > 0);
  pv.reset();
});
