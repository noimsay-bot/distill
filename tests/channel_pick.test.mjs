// D-141: 복구 화면 — 고른 채널만 듣기 · 채널 하나 자동 복구 · 큰 옵션/세부 설정
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { requireTool, run } from '../engine/tools.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-chpick-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// 채널마다 크기가 다른 사인파 → 채널별 RMS(dBFS)
async function rmsPerChannel(file) {
  const r = await run(requireTool('ffmpeg'), ['-hide_banner', '-i', file, '-af', 'astats=measure_overall=none:measure_perchannel=RMS_level', '-f', 'null', '-']);
  return [...r.stderr.matchAll(/RMS level dB: (-?[\d.]+|-inf)/g)].map((m) => Number(m[1]));
}

test('복구 원본 재생 영상: 4채널 음성을 섞지 않고 CH1 → 왼쪽, CH2 → 오른쪽(CH3·CH4는 넣지 않음)', async () => {
  const file = path.join(dir, 'four.mov');
  // full range(pc) → 표시 변환이 필요해 서버가 재생 영상을 새로 만든다(채널 배치가 그 단계에서 정해진다)
  const made = await run(requireTool('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=700:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=900:duration=2',
    '-filter_complex', '[1:a]volume=-6dB[a1];[2:a]volume=-30dB[a2];[3:a]volume=0dB[a3];[4:a]volume=-40dB[a4];[a1][a2][a3][a4]amerge=inputs=4[a]',
    '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuvj420p', '-color_range', 'pc', '-c:a', 'pcm_s16le', file]);
  assert.equal(made.code, 0, made.stderr);
  const orig = await rmsPerChannel(file);
  assert.equal(orig.length, 4);
  const { createRestoreService } = await import('../app/lib/restore_api.mjs');
  const handle = createRestoreService({ workDir: path.join(dir, 'api') });
  const server = http.createServer(async (req, res) => { if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const o = await fetch(`${base}/api/restore/new`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file }) });
    assert.equal(o.status, 200);
    assert.equal((await o.json()).info.audio[0].channels, 4);
    const v = await fetch(`${base}/api/restore/video`);
    assert.equal(v.status, 200);
    const out = path.join(dir, 'view.mp4');
    fs.writeFileSync(out, Buffer.from(await v.arrayBuffer()));
    const lr = await rmsPerChannel(out);
    assert.equal(lr.length, 2, '재생 영상은 2채널');
    console.log(`  원본 CH1~4 ${orig.map((x) => x.toFixed(1)).join(' / ')} dB → 재생 영상 L ${lr[0].toFixed(1)} · R ${lr[1].toFixed(1)} dB`);
    assert.ok(Math.abs(lr[0] - orig[0]) < 1, '왼쪽 = CH1 그대로(섞이면 CH3 0dB가 더해진다)');
    assert.ok(Math.abs(lr[1] - orig[1]) < 1, '오른쪽 = CH2 그대로');
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await handle.close();
  }
});

test('복구 화면 구성: 채널 고르기·자동 복구·큰 옵션이 위에, 세부 값은 세부 설정 안에', () => {
  const html = fs.readFileSync(new URL('../app/public/index.html', import.meta.url), 'utf8');
  const at = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
  const adv = at('<details class="advall" id="advAudio">'), end = html.indexOf('</details>', adv);
  for (const id of ['id="chBig"', 'data-auto="audio"', 'id="chOn"', 'id="boStrength"', 'id="boFindBursts"', 'id="ambKeep"']) assert.ok(at(id) < adv, `${id}는 세부 설정 위`);
  for (const id of ['id="aParams"', 'id="aChans"', 'id="sepEngine"', 'id="burstBox"', 'id="eqBox"', 'id="resetAudio"']) { const i = at(id); assert.ok(i > adv && i < end, `${id}는 세부 설정 안`); }
  // 음성 탭 안의 div가 짝이 맞아야 한다 — 닫는 태그가 하나 남아 화면 배치가 깨지고 편집 타임라인 칸이 사라졌었다
  const tab = html.slice(at('<div class="vt on" data-tab="audio">'), at('<div class="vt" data-tab="stab">'));
  assert.equal((tab.match(/<div[\s>]/g) || []).length, (tab.match(/<\/div>/g) || []).length, '음성 탭 div 짝');
  assert.equal((tab.match(/<details[\s>]/g) || []).length, (tab.match(/<\/details>/g) || []).length, '음성 탭 details 짝');
  const js = fs.readFileSync(new URL('../app/public/restore.js', import.meta.url), 'utf8');
  // 자동 복구(음성)는 고른 채널 하나만 잰다 — 다른 채널 값은 그대로
  assert.match(js, /api\('\/api\/restore\/auto', \{ tool: 'audio', frame: F\.frame, channels: \[ch\] \}\)/);
  assert.match(js, /tool: 'bursts', channel: ch/);
  assert.match(js, /cps\[ch\] = \{/);
  // 처음 재생도 고른 채널 한쪽만(CH3 이상은 소리 끔)
  assert.match(js, /liveAudio\.gL\.gain\.value = waveCh === 0 \? 1 : 0/);
  assert.match(js, /liveAudio\.gR\.gain\.value = waveCh === 1 \? 1 : 0/);
});
