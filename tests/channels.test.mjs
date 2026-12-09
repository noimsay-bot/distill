// 편집 타임라인 채널 상태(음소거·비활성) → 출력 배치, 그리고 출력 MLT에 반영
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyChannelState, shotXml, clipChannels, writeShotMlt } from '../app/lib/shotxml.mjs';

// P2: ch1/ch3 = voice(무선·외부), ch2/ch4 = ambient(ENG 프런트)
const shot = {
  id: 'S1', label: 'S1', frames: 30, source: 'p2',
  video: [{ file: 'C:/v.mxf', frames: 30 }],
  channels: ['voice', 'ambient', 'voice', 'ambient'].map((role, c) => ({ role, inputs: [`C:/a${c}.mxf`] })),
};
const plan = () => ({ voiceFile: null, voiceChannels: [0], ambientChannels: [1] });

test('CH-state 비활성: 같은 역할 채널로 대신, 음소거: 자리 유지·무음', () => {
  let p = plan();
  applyChannelState(shot, p, { off: [true, false, false, false], mute: [false, false, false, false] });
  assert.deepEqual(p.voiceChannels, [2], 'CH1을 끄면 CH3이 음성');
  assert.deepEqual(p.ambientChannels, [1]);

  p = plan();
  applyChannelState(shot, p, { off: [true, true, true, true], mute: [] });
  assert.deepEqual([p.voiceChannels, p.ambientChannels], [[], []], '모두 끄면 소리 없음');

  p = plan();
  applyChannelState(shot, p, { off: [], mute: [true, false, false, false] });
  assert.deepEqual(p.voiceChannels, [0], '음소거는 배치를 바꾸지 않음');
  assert.deepEqual(p.mutedChannels, [0]);
  const xml = shotXml(shot, p);
  const a1 = xml.slice(xml.indexOf('<producer id="a1_0"'), xml.indexOf('</producer>', xml.indexOf('<producer id="a1_0"')));
  assert.match(a1, /name="level">-100\.0000</, '음소거 채널이 무음으로 들어가지 않음');
  const a2 = xml.slice(xml.indexOf('<producer id="a2_0"'), xml.indexOf('</producer>', xml.indexOf('<producer id="a2_0"')));
  assert.doesNotMatch(a2, /-100\.0000/);

  p = plan();
  applyChannelState(shot, p, null);
  assert.deepEqual(p, plan(), '상태가 없으면 그대로');
});

test('CH-clip 클립에서만 뺀 채널(D-143): 트랙 삭제와 같게 배치에서 빼고, 샷 MLT 파일 이름을 달리함', async () => {
  const tracks = { off: [false, false, false, true], mute: [false, true] };
  assert.deepEqual(clipChannels(tracks, undefined), { channels: tracks }, '뺀 채널이 없으면 트랙 상태 그대로');
  assert.deepEqual(clipChannels(null, []), { channels: null });
  const c = clipChannels(tracks, [2, 0, 0, 'x', -1, 99]);
  assert.deepEqual(c.channels.off, [true, false, true, true], '트랙 삭제(CH4) + 클립에서 뺀 CH1·CH3');
  assert.deepEqual(c.channels.mute, tracks.mute, '음소거는 트랙 그대로');
  assert.equal(c.tag, '_x0-2');
  let p = plan();
  applyChannelState(shot, p, clipChannels(null, [0]).channels);
  assert.deepEqual([p.voiceChannels, p.ambientChannels], [[2], [1]], 'CH1을 빼면 CH3이 음성(트랙 ✕와 같음)');
  p = plan();
  applyChannelState(shot, p, clipChannels(null, [0, 2]).channels);
  assert.deepEqual(p.voiceChannels, [], 'CH1·CH3을 모두 빼면 음성 없음');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chclip-'));
  try {
    assert.equal(path.basename(writeShotMlt(shot, plan(), dir)), 'S1.mlt');
    assert.equal(path.basename(writeShotMlt(shot, plan(), dir, c.tag)), 'S1_x0-2.mlt', '같은 샷의 다른 클립과 겹쳐 쓰지 않음');
    assert.equal(path.basename(writeShotMlt(shot, plan(), dir, '../x:y')), 'S1xy.mlt', '이름에 경로 글자는 넣지 않음');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
