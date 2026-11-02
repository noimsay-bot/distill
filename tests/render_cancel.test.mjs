// D-099 회귀 시험: 렌더 취소 코드 정규화. VFR 원본은 임시 파일을 만들기 전에 ffprobe로 프레임 시각·음성 시간축을 읽는데,
// 이때 끊기면 child_process의 AbortError(code ABORT_ERR)가 그대로 올라왔다(integration_d080 VFR 취소 실패의 원인).
// 각 단계에서 취소해도 CANCELLED(130)만 나오고 부분·임시 파일이 없어야 한다. 합성 시험 자료(검증 전용)만 쓴다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { sha256File } from '../engine/hash.mjs';
import { inspect } from '../engine/media_io.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';
import { requireTool, run } from '../engine/tools.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-cancel-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const src = { vfr: path.join(dir, 'vfr.mkv'), cfr: path.join(dir, 'cfr.mkv') };

before(async () => {
  const mk = (out, vf) => run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=25:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:duration=2', ...vf, '-c:v', 'ffv1', '-c:a', 'pcm_s16le', out]);
  assert.equal((await mk(src.vfr, ['-vf', "settb=1/1000,setpts='N*40+if(gte(N,20),40,0)'", '-fps_mode', 'passthrough'])).code, 0);
  assert.equal((await mk(src.cfr, [])).code, 0);
  assert.equal((await inspect(src.vfr)).video[0].vfr, true);
  assert.equal((await inspect(src.cfr)).video[0].vfr, false);
});

async function project(file) {
  const p = createProject('cancel');
  await addSource(p, file);
  const fx = (id) => p.clips[0].filters.find((x) => x.id === id);
  Object.assign(fx('audio_restore'), { enabled: true });
  fx('audio_restore').params.highpass_hz = 80;
  Object.assign(fx('video_denoise'), { enabled: true, params: { algorithm: 'nrs-temporal-spatial-2', strength: 40, chroma: 40, spatial: 20, temporal_radius: 1, mix: 100 } });
  return p;
}
const leftovers = (name) => fs.readdirSync(dir).filter((x) => x.includes(name));

for (const kind of ['vfr', 'cfr']) {
  test(`렌더 취소(${kind}): 단계마다 CANCELLED·130, 부분·임시 파일 없음, 원본 SHA-256 그대로`, async () => {
    const before = await sha256File(src[kind]);
    const stages = [];
    // 미리 취소된 신호 + 각 단계 시작 직후 취소(VFR 'inspect' 다음이 ffprobe 프레임 시각 읽기 — 예전 ABORT_ERR 경로)
    for (const at of ['pre', 'inspect', 'audio', 'encode']) {
      const name = `${kind}_${at}`;
      const ac = new AbortController();
      if (at === 'pre') ac.abort();
      const p = await project(src[kind]);
      await assert.rejects(
        renderProject(p, path.join(dir, `${name}.mkv`), { signal: ac.signal, onStage: (s) => { stages.push(`${at}:${s}`); if (s === at) ac.abort(); } }),
        (e) => { assert.equal(e.code, 'CANCELLED', `${at}: ${e.code} ${e.message}`); assert.equal(e.exitCode, 130); return true; },
      );
      assert.deepEqual(leftovers(name), [], `${at}: 남은 파일`);
    }
    // 같은 단계를 실제로 지났는지(취소 지점이 시험 이름과 맞는지)
    for (const at of ['inspect', 'audio', 'encode']) assert.ok(stages.includes(`${at}:${at}`), `${at} 단계에 닿지 않음: ${stages}`);
    assert.equal(await sha256File(src[kind]), before);
    // 취소하지 않으면 같은 프로젝트가 정상 렌더된다(취소 정규화가 정상 실패·성공을 바꾸지 않음)
    const rep = await renderProject(await project(src[kind]), path.join(dir, `${kind}_ok.mkv`));
    assert.ok(fs.existsSync(path.join(dir, `${kind}_ok.mkv`)) && rep.output);
  });
}

test('취소 신호가 없을 때의 실패 코드는 그대로(정규화는 취소에만)', async () => {
  const p = await project(src.cfr);
  await assert.rejects(renderProject(p, src.cfr, { overwrite: true }), { code: 'OUTPUT_IS_SOURCE' });
  const ac = new AbortController();
  await assert.rejects(renderProject(p, path.join(dir, 'x.mp4'), { signal: ac.signal }), { code: 'UNSUPPORTED_OUTPUT' });
});
