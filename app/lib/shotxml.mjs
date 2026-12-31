// 샷 하나를 MLT XML로 만든다(영상 조각 + 오디오 배치 계획).
//
// 출력 오디오 규칙(JTBC 2채널 인제스트):
//   음성이 있으면  CH1(왼쪽) = 음성(복구 음성 또는 사용 중인 ch1/ch3),  CH2(오른쪽) = 현장음(ch2/ch4)
//   음성이 없으면  CH1·CH2 모두 현장음
//
// plan = {
//   voiceFile: 복구된 음성 WAV(샷 전체 길이) | null,
//   voiceChannels: [채널 번호] — voiceFile이 없을 때 원본으로 쓸 음성 채널,
//   ambientChannels: [채널 번호],
//   limitedVideo: [bool] — 영상 조각마다, 전체 범위 꼬리표를 단 AVC-Intra라 방송 범위로 읽을지(D-138)
// }
//
// MLT 주의(실측): tractor 필터는 mix 이후 적용 → 채널 필터는 producer 안에.
// panner split은 길이 없이 무시 → start 사용. mix 트랜지션은 입력마다 -3dB → volume +3.0103dB 보정.
import fs from 'node:fs';
import path from 'node:path';
import { PROFILE_XML } from './p2.mjs';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const fwd = (p) => path.resolve(p).replace(/\\/g, '/');
const MIX_COMP_DB = 3.0103;

export function shotXml(shot, plan) {
  const out = [];
  out.push('<?xml version="1.0" encoding="utf-8"?>');
  out.push('<mlt LC_NUMERIC="C" version="7.0.0">');
  out.push(PROFILE_XML);
  const tracks = []; // { id, hideAudio }

  const producer = (pid, file, frames, { video = false, pan = null, gainDb = MIX_COMP_DB, note = '', limited = false } = {}) => {
    out.push(`  <producer id="${pid}" in="0" out="${frames - 1}">`);
    out.push(`    <property name="length">${frames}</property>`);
    out.push(`    <property name="resource">${esc(fwd(file))}</property>`);
    // avformat-novalidate(D-168): 불러올 때 파일을 미리 열어 보지 않는다(Shotcut 프로젝트와 같은 방식). 렌더 결과는 같다(실측 바이트 비교).
    // 그냥 avformat이면 melt가 시작하며 모든 조각을 열어 62클립 타임라인이 첫 프레임까지 75초 넘게 걸렸다
    out.push('    <property name="mlt_service">avformat-novalidate</property>');
    // 전체 범위 꼬리표를 단 AVC-Intra(D-138)는 방송 범위로 읽는다 — 꼬리표대로면 melt가 값을 16~235로 눌러 검정이 뜨고 흰색이 낮아진다
    if (limited) out.push('    <property name="force_full_range">0</property>');
    if (video) out.push('    <property name="audio_index">-1</property>');
    else out.push('    <property name="video_index">-1</property>');
    if (note) out.push(`    <property name="news:audio">${note}</property>`);
    if (!video) {
      if (pan != null) {
        out.push('    <filter mlt_service="panner">');
        out.push('      <property name="channel">-1</property>');
        out.push(`      <property name="start">${pan}</property>`);
        out.push('    </filter>');
      }
      out.push('    <filter mlt_service="volume">');
      out.push(`      <property name="level">${gainDb.toFixed(4)}</property>`);
      out.push('    </filter>');
    }
    out.push('  </producer>');
  };
  const playlist = (id, entries, hideAudio = false) => {
    out.push(`  <playlist id="${id}">`, ...entries, '  </playlist>');
    tracks.push({ id, hideAudio });
  };

  // 영상
  playlist(
    'video',
    shot.video.map((p, i) => {
      producer(`video_${i}`, p.file, p.frames, { video: true, limited: !!plan.limitedVideo?.[i] });
      return `    <entry producer="video_${i}" in="0" out="${p.frames - 1}"/>`;
    }),
    true,
  );

  // 원본 채널 트랙 (입력이 영상 조각과 같은 수면 조각별, 아니면 샷 전체 하나)
  // plan.mutedChannels: 음소거 채널 — 자리는 그대로 두고 무음(-100dB)으로 넣는다
  const muted = new Set(plan.mutedChannels || []);
  const channelTrack = (ch, opts) => {
    const inputs = shot.channels[ch]?.inputs || [];
    if (!inputs.length) return;
    if (muted.has(ch)) opts = { ...opts, gainDb: -100 };
    const perPart = inputs.length === shot.video.length;
    playlist(
      `a${ch + 1}`,
      inputs.map((file, i) => {
        const frames = perPart ? shot.video[i].frames : shot.frames;
        const pid = `a${ch + 1}_${i}`;
        producer(pid, file, frames, { ...opts, note: `ch${ch + 1}` });
        return `    <entry producer="${pid}" in="0" out="${frames - 1}"/>`;
      }),
    );
  };

  const hasVoice = !!plan.voiceFile || (plan.voiceChannels || []).length > 0;
  // 음성 → CH1
  if (plan.voiceFile) {
    producer('voice', plan.voiceFile, shot.frames, { pan: 0, note: 'restored-voice' });
    playlist('voice_bus', [`    <entry producer="voice" in="0" out="${shot.frames - 1}"/>`]);
  } else {
    for (const ch of plan.voiceChannels || []) channelTrack(ch, { pan: 0 });
  }
  // 현장음 → CH2 (음성이 없으면 양쪽). 채널이 여럿이면 평균(각 -6dB).
  const amb = plan.ambientChannels || [];
  const ambGain = MIX_COMP_DB - (amb.length > 1 ? 20 * Math.log10(amb.length) : 0);
  for (const ch of amb) channelTrack(ch, { pan: hasVoice ? 1 : null, gainDb: ambGain });

  out.push(`  <tractor id="tractor0" in="0" out="${shot.frames - 1}">`);
  out.push(`    <property name="news:shot">${esc(shot.label)}</property>`);
  for (const t of tracks) out.push(`    <track producer="${t.id}"${t.hideAudio ? ' hide="audio"' : ''}/>`);
  for (let i = 1; i < tracks.length; i++) {
    out.push('    <transition mlt_service="mix">');
    out.push('      <property name="a_track">0</property>');
    out.push(`      <property name="b_track">${i}</property>`);
    out.push('      <property name="sum">1</property>');
    out.push('      <property name="always_active">1</property>');
    out.push('    </transition>');
  }
  out.push('  </tractor>', '</mlt>', '');
  return out.join('\n');
}

// suffix: 같은 샷이라도 채널 배치가 다른 클립(D-143 — 클립에서 뺀 채널)은 다른 파일로
export function writeShotMlt(shot, plan, dir, suffix = '') {
  fs.mkdirSync(dir, { recursive: true });
  const tag = (plan.voiceFile ? '_vi' : '') + String(suffix).replace(/[^A-Za-z0-9_-]/g, '');
  const file = path.join(dir, `${shot.id}${tag}.mlt`);
  fs.writeFileSync(file, shotXml(shot, plan));
  return file;
}

// 클립 하나의 채널 상태(D-143): 트랙 상태(A1~ 음소거·삭제) + 그 클립에서만 뺀 채널(chOff — 트랙 삭제와 같게 배치에서 뺀다).
// 뺀 채널이 있으면 샷 MLT 파일 이름을 달리한다(같은 샷의 다른 클립과 겹쳐 쓰지 않게)
// 옮긴 채널(chMap, D-179)도 이름에 넣는다
export function clipChannels(tracks, chOff, chMap) {
  const map = channelMap(chMap);
  if (map) { const o = clipChannels(tracks, chOff); return { ...o, channels: o.channels || { mute: [], off: [] }, map, tag: `${o.tag || ''}_m${Object.entries(map).map(([to, src]) => `${to}f${src}`).join('-')}` }; }
  const cut = Array.isArray(chOff) ? [...new Set(chOff.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x < 64))].sort((x, y) => x - y) : [];
  if (!cut.length) return { channels: tracks || null };
  const n = Math.max(cut[cut.length - 1] + 1, tracks?.off?.length || 0, tracks?.mute?.length || 0);
  const off = Array.from({ length: n }, (_, c) => !!tracks?.off?.[c] || cut.includes(c));
  return { channels: { mute: tracks?.mute || [], off }, tag: `_x${cut.join('-')}` };
}

// 채널 옮기기 표(D-179) { 자리: 원본 채널 } 확인 — 제자리는 뺀다. 옮긴 것이 없으면 null, 형식이 틀리면 거부(조용히 다른 소리를 내보내지 않는다)
export function channelMap(chMap) {
  if (chMap == null) return null;
  const ok = (x) => Number.isInteger(x) && x >= 0 && x < 64;
  const list = typeof chMap === 'object' && !Array.isArray(chMap) ? Object.entries(chMap).map(([k, v]) => [Number(k), v]) : [[NaN, NaN]];
  if (list.some(([to, src]) => !ok(to) || !ok(src))) throw new Error('음성 채널을 옮긴 정보가 올바르지 않습니다. 타임라인에서 그 채널을 다시 옮기세요.');
  const moved = list.filter(([to, src]) => to !== src).sort((a, b) => a[0] - b[0]);
  return moved.length ? Object.fromEntries(moved) : null;
}
// 옮긴 채널을 반영한 샷 사본: 그 자리의 입력 파일만 바꾸고 역할(음성·현장음)은 자리를 따른다. 표본은 건드리지 않는다
export function mapChannels(shot, map) {
  if (!map) return shot;
  for (const [to, src] of Object.entries(map)) if (!shot.channels[to] || !shot.channels[src]) throw new Error(`${shot.label}에 없는 음성 채널(CH${Math.max(Number(to), src) + 1})로 옮겨져 있습니다. 타임라인에서 되돌리세요.`);
  return { ...shot, channels: shot.channels.map((c, i) => (map[i] === undefined ? c : { ...c, inputs: shot.channels[map[i]].inputs })) };
}

// 구간 내보내기(D-154)의 샷 MLT 꼬리표: 트랙 상태마다 다른 파일 — 트랙 상태가 다른 구간끼리, 출력 중에 화면이 새로 만드는 것과 겹쳐 쓰지 않게.
// 상태가 같으면 이름도 같다(파일이 계속 늘지 않음)
export function rangeTag(tracks) {
  const bits = (a) => (Array.isArray(a) ? a : []).slice(0, 64).map((x) => (x ? 1 : 0)).join('').replace(/0+$/, '') || '0';
  return `_t${bits(tracks?.mute)}-${bits(tracks?.off)}`;
}

// 편집 타임라인의 채널 상태(A1~A4): off = 비활성(배치에서 빼고 같은 역할의 다른 채널로 대신), mute = 음소거(자리는 두고 무음)
// state = { off: [bool…], mute: [bool…] } — 채널 번호는 0부터
// empty: 녹음된 소리가 없는 채널 번호 Set(channel_presence.mjs emptyCandidates, D-139) — 그런 채널은 대신 넣지 않는다
// (마이크가 연결되지 않은 CH3의 쉬익 소리가 음성 자리로 나가던 것). 대신할 채널이 없으면 그 자리는 비운다
export function applyChannelState(shot, plan, state, empty = null) {
  if (!state) return;
  const off = (c) => !!state.off?.[c];
  const roles = shot.channels.map((c) => c.role);
  const had = { voice: plan.voiceChannels.length > 0, ambient: plan.ambientChannels.length > 0 };
  plan.voiceChannels = plan.voiceChannels.filter((c) => !off(c));
  plan.ambientChannels = plan.ambientChannels.filter((c) => !off(c));
  // 쓰던 채널이 모두 꺼졌으면 같은 역할의 켜진 채널로 대신(P2: ch1/ch3 무선·외부 = voice, ch2/ch4 ENG = ambient)
  for (const role of ['voice', 'ambient']) {
    const list = role === 'voice' ? plan.voiceChannels : plan.ambientChannels;
    if (had[role] && !list.length) {
      const alt = roles.findIndex((r, c) => r === role && !off(c) && !empty?.has(c));
      if (alt >= 0) list.push(alt);
    }
  }
  // 채널이 하나뿐인 일반 파일은 채널 0이 꺼지면 소리 없음
  plan.mutedChannels = shot.channels.map((_, c) => c).filter((c) => state.mute?.[c]);
}

// 기본 배치 계획(복구 음성 없이).
// 채널이 하나뿐인 일반 파일('mixed'): 양쪽 현장음. 채널이 여럿이면(P2·여러 채널 파일, D-127) 음성 = 첫 voice 채널(CH1),
// 현장음 = 첫 ambient 채널(CH2) — 끈 채널은 applyChannelState가 같은 역할의 다음 채널(CH3·CH4)로 대신한다.
// 분석 결과(analysis.voiceChannels)가 있으면 그 음성 채널을 쓴다(예전 자동 분석 — 지금 화면에는 없음).
export function basePlan(shot, analysis) {
  const roles = shot.channels.map((c) => c.role);
  if (roles.length === 1 && roles[0] === 'mixed') return { voiceFile: null, voiceChannels: [], ambientChannels: [0] };
  if (!roles.length) return { voiceFile: null, voiceChannels: [], ambientChannels: [] };
  if (!analysis?.voiceChannels) {
    // 입력이 있는 채널을 먼저(P2 카드에 CH3·CH4 파일이 없을 수 있음)
    const first = (role) => { const has = roles.findIndex((r, i) => r === role && shot.channels[i].inputs?.length); return has >= 0 ? has : roles.indexOf(role); };
    const v = first('voice'), a = first('ambient');
    return { voiceFile: null, voiceChannels: v >= 0 ? [v] : [], ambientChannels: a >= 0 ? [a] : [] };
  }
  const voiceCh = (analysis?.voiceChannels || []).filter((c) => roles[c] === 'voice');
  let ambient = roles.map((r, i) => (r === 'ambient' ? i : -1)).filter((i) => i >= 0);
  // ch2와 ch4가 같은 프런트 마이크 복제면 하나만 쓴다
  if (ambient.length > 1 && analysis?.ambientDuplicate !== false) ambient = [ambient[0]];
  return { voiceFile: null, voiceChannels: voiceCh, ambientChannels: ambient };
}
