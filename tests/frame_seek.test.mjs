import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { inspect } from '../engine/media_io.mjs';
import { sha256File } from '../engine/hash.mjs';
import { requireTool, run } from '../engine/tools.mjs';
import { decodeFrame, decodeFrames } from '../engine/video_render.mjs';
import { DecoderSession } from '../engine/preview_cache.mjs';

test('NTSC CFR MXF·MKV: 임의 프레임·한 장·지속 디코더가 처음부터 센 같은 번호와 일치', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-ntsc-seek-'));
  try {
    const mxf = path.join(dir, 'ntsc.mxf'), mkv = path.join(dir, 'ntsc.mkv');
    let r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=720x480:rate=30000/1001', '-frames:v', '162', '-c:v', 'mpeg2video', '-pix_fmt', 'yuv422p', '-g', '12', '-b:v', '20M', mxf]);
    assert.equal(r.code, 0, r.stderr);
    r = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-i', mxf, '-c', 'copy', mkv]);
    assert.equal(r.code, 0, r.stderr);
    for (const file of [mxf, mkv]) {
      const hash = await sha256File(file), v = (await inspect(file)).video[0];
      assert.equal(v.vfr, false);
      const all = await decodeFrames(file, v, 0, 162);
      assert.equal(all.frames.length, 162);
      for (const n of [1, 2, 7, 15, 29, 30, 59, 61, 89, 139, 159]) {
        assert.ok((await decodeFrame(file, v, n)).buf.equals(all.frames[n]), `${path.extname(file)} single ${n}`);
        const got = (await decodeFrames(file, v, n, 3)).frames;
        const session = new DecoderSession(file, v, all.f, n);
        try {
          for (let k = 0; k < 3; k++) {
            assert.ok(got[k].equals(all.frames[n + k]), `${path.extname(file)} batch ${n + k}`);
            assert.ok((await session.read()).equals(all.frames[n + k]), `${path.extname(file)} session ${n + k}`);
          }
        } finally { session.close(); }
      }
      assert.equal(await sha256File(file), hash);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } // 부하가 크면 끝난 디코더가 파일을 잠깐 더 잡고 있어 EPERM(전체 실행 2번 재현)
});
