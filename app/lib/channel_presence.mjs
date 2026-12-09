// 채널 파일에 녹음된 소리가 있는지(D-139) — 편집 타임라인에서 채널을 삭제했을 때 같은 역할의 다른 채널로 대신할지 정하는 데 쓴다.
// 판단은 엔진의 channelPresence(engine/audio.mjs)와 같다. 파일(경로·크기·수정 시각)마다 한 번만 읽고 기억한다. 원본은 읽기만 한다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { channelPresence } from '../../engine/audio.mjs';

const memo = new Map();
const keyOf = (f) => { const st = fs.statSync(f); return `${path.resolve(f)}|${st.size}|${Math.round(st.mtimeMs)}`; };

function decodeMono(ffmpeg, file) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-ac', '1', '-f', 'f32le', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let err = '';
    p.stdout.on('data', (d) => chunks.push(d));
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`음성 채널을 읽지 못했습니다: ${err.trim().slice(0, 200)}`));
      const b = Buffer.concat(chunks);
      resolve(new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4)));
    });
  });
}

// files: 한 채널의 입력(P2 연결 클립이면 조각 여럿) → { empty, reason, … }. 하나라도 소리가 있으면 소리 있음
export async function filesPresence(ffmpeg, files, sr = 48000) {
  const list = (files || []).filter((f) => f && fs.existsSync(f));
  if (!list.length) return { empty: true, reason: 'no_file' };
  let last = null;
  for (const f of list) {
    const k = keyOf(f);
    if (!memo.has(k)) memo.set(k, decodeMono(ffmpeg, f).then((x) => channelPresence(x, sr)).catch((e) => { memo.delete(k); throw e; }));
    last = await memo.get(k);
    if (!last.empty) return last;
  }
  return last;
}

// 채널 삭제로 같은 역할의 다른 채널이 대신 들어가야 할 때만, 그 후보 채널들을 잰다 → 소리가 없는 채널 번호 Set
export async function emptyCandidates(ffmpeg, shot, plan, state) {
  const off = (c) => !!state?.off?.[c];
  const out = new Set();
  const roles = shot.channels.map((c) => c.role);
  for (const role of ['voice', 'ambient']) {
    const list = role === 'voice' ? plan.voiceChannels : plan.ambientChannels;
    if (!list.length || list.some((c) => !off(c))) continue; // 대신할 일이 없다
    for (let c = 0; c < roles.length; c++) {
      if (roles[c] !== role || off(c)) continue;
      const pr = await filesPresence(ffmpeg, shot.channels[c].inputs).catch(() => null);
      if (pr?.empty) out.add(c);
    }
  }
  return out;
}
