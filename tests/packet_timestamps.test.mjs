// 프레임 시각을 디코드 없이 패킷에서(D-116): 헤더에 프레임 수가 없는 인터레이스 MXF(P2 AVC-Intra)도
// 패킷 수 = 길이 × 프레임레이트이고 간격이 한 프레임이면 패킷 시각을 쓴다. 필드마다 패킷·불규칙·길이 불일치는 예전처럼 디코드로.
// 실제 P2 카드 짧은 클립 4개(24~83프레임)에서 디코드 시각과 같음을 따로 대조했다(TEST_REPORT 2026-11-07).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { packetsAreFrames } from '../engine/media_io.mjs';

const FR = '30000/1001', T = 1001 / 30000;
const cfr = (n) => Array.from({ length: n }, (_, i) => Math.round(i * T * 1e6) / 1e6);

test('PKT-1 프레임 수 없는 인터레이스: 패킷 = 프레임일 때만 패킷 시각', () => {
  const s = { field_order: 'tt', r_frame_rate: FR };
  assert.equal(packetsAreFrames(cfr(300), s, String(300 * T)), true, '300패킷 · 10.01초');
  // 필드마다 패킷(수 두 배 · 간격 반) → 디코드
  const fields = Array.from({ length: 600 }, (_, i) => Math.round((i * T) / 2 * 1e6) / 1e6);
  assert.equal(packetsAreFrames(fields, s, String(300 * T)), false);
  // 길이와 수가 안 맞음(음성이 더 긴 파일 등) → 디코드
  assert.equal(packetsAreFrames(cfr(300), s, String(310 * T)), false);
  // 한 곳이 비어 있음(불규칙) → 디코드
  const gap = cfr(301); gap.splice(150, 1);
  assert.equal(packetsAreFrames(gap, s, String(300 * T)), false);
  // 역행·중복 → 디코드
  const dup = cfr(300); dup[10] = dup[9];
  assert.equal(packetsAreFrames(dup, s, String(300 * T)), false);
});

test('PKT-2 예전 규칙은 그대로: 헤더 프레임 수와 같으면, 프레임 수 없는 프로그레시브면 패킷 시각', () => {
  assert.equal(packetsAreFrames(cfr(50), { nb_frames: '50', field_order: 'tt', r_frame_rate: FR }, '99'), true);
  assert.equal(packetsAreFrames(cfr(50), { nb_frames: '51', field_order: 'tt', r_frame_rate: FR }, String(50 * T)), false, '헤더 수가 있으면 그 수만 믿는다');
  assert.equal(packetsAreFrames([0, 0.04, 0.1], { field_order: 'progressive', r_frame_rate: '25/1' }, '1'), true, 'VFR 프로그레시브(판정은 따로)');
  assert.equal(packetsAreFrames([], { field_order: 'progressive' }, '0'), false);
});
