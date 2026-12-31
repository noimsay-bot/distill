// 싱크/스케치 판정(D-157) — 편집 도구줄 'SYNC/SK 모음'이 쓴다.
// 사용자 기준: 촬영 길이가 20초 이상이고 CH1에 음성이 있으면 싱크, 나머지는 모두 스케치.
// 길이는 타임라인에서 자른 길이가 아니라 샷(촬영한 클립)의 길이다 — 싱크를 잘게 나누거나 앞뒤를 잘라도 싱크로 남는다.
// 20초 미만은 소리를 읽지 않는다. 측정만 하며 원본은 읽기만 하고, 잰 값은 샷 작업 폴더에 남긴다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { yieldDisk } from './disk_turn.mjs';

export const SYNC_MIN_SECONDS = 20;
// CH1에 음성이 있는가: 100ms 크기의 95% 분위가 −60dBFS 이상이고, 크기가 1.5dB 이상 변한다(말은 커졌다 작아진다).
// 실제 카드(163샷, 2026-12-13): 20초 이상 샷의 CH1 음성은 −34dB 이상·변화 3.1dB 이상, 마이크를 쓰지 않은 CH1은 −83dB 이하,
// 일정한 전원 험만 든 CH1은 −45dB지만 변화 1.1dB 이하, 마이크를 꽂다 뺀 소리만 있는 CH1은 −67dB였다.
export const VOICE_RULE = { minP95Db: -60, minSpreadDb: 1.5 };
const VERSION = 1;
const SR = 48000, WIN = SR / 10;

export const hasVoice = (m) => !!m && m.p95_db >= VOICE_RULE.minP95Db && m.spread_db >= VOICE_RULE.minSpreadDb;

// 파일의 첫 음성 스트림 첫 채널을 100ms씩 잰다(흘려 읽음 — 긴 파일도 메모리에 쌓지 않는다). 창이 하나도 없으면 null
export function measureLevels(ffmpeg, file) {
  return new Promise((resolve, reject) => {
    // 판정에 쓰는 값은 RMS_level뿐이다. 나머지는 출력을 늘려 yieldDisk가 멈췄을 때 파이프가 곧 차게 한다(D-178 — RMS만 찍으면 멈춘 뒤에도 음성 약 106초 분량을 더 읽었다, 지금은 약 18초)
    const STATS = 'RMS_level+DC_offset+Min_level+Max_level+Min_difference+Max_difference+Mean_difference+RMS_difference+Peak_level+RMS_peak+RMS_trough+Crest_factor+Flat_factor+Peak_count+Zero_crossings';
    // 표본 48,000개/초를 서버로 보내지 않고 같은 100ms RMS를 FFmpeg에서 잰다.
    // s16·48kHz 변환 순서와 마지막 불완전 창 제외는 기존 판정과 같다.
    const filter = `pan=mono|c0=c0,aformat=sample_fmts=s16:sample_rates=${SR},asetnsamples=n=${WIN}:p=0,astats=metadata=1:reset=1:measure_perchannel=${STATS}:measure_overall=Number_of_samples,ametadata=mode=print:file=-`;
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-vn', '-af', filter, '-f', 'null', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const db = [];
    let rest = '', rms = null, err = '';
    const line = (s) => {
      if (s.startsWith('lavfi.astats.1.RMS_level=')) { const v = s.slice(s.indexOf('=') + 1).trim(); rms = v === '-inf' ? -Infinity : Number(v); }
      if (s.startsWith('lavfi.astats.Overall.Number_of_samples=')) {
        if (Number(s.slice(s.indexOf('=') + 1)) === WIN && rms != null && !Number.isNaN(rms)) db.push(Math.max(-200, rms));
        rms = null;
      }
    };
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n'); rest = lines.pop();
      lines.forEach(line);
    });
    yieldDisk(p); // 화면이 기다리는 동안 쉰다(D-178)
    p.stderr.on('data', (d) => { err = (err + d).slice(-3000); });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`CH1 소리를 읽지 못했습니다(${path.basename(file)}): ${err.trim().slice(0, 200)}`));
      if (rest) line(rest);
      if (!db.length) return resolve(null);
      db.sort((a, b) => a - b);
      const q = (f) => db[Math.floor(f * (db.length - 1))];
      resolve({ p95_db: Math.round(q(0.95) * 10) / 10, spread_db: Math.round((q(0.95) - q(0.5)) * 100) / 100 });
    });
  });
}

// getShot(name) → 빈의 샷, shotDir(shot) → 샷 작업 폴더
export function createClipKindService({ getShot, shotDir, ffmpeg, measure = measureLevels }) {
  const running = new Map(); // 샷 key → 재는 중인 Promise(같은 샷을 두 번 재지 않게)
  const stampOf = (f) => { const s = fs.statSync(f); return `${path.resolve(f)}|${s.size}|${Math.round(s.mtimeMs)}`; };

  // 조각마다 잰 값(P2 연결 클립은 여럿). CH1이 없는 샷은 빈 배열
  async function levels(shot) {
    if (!shot.channels.length || shot.hasAudio === false) return [];
    // P2는 채널마다 파일이 따로, 일반 파일은 영상 파일 안 첫 음성 채널
    const files = shot.source === 'p2' ? shot.channels[0].inputs.filter(Boolean) : shot.video.map((v) => v.file);
    const gone = files.find((f) => !fs.existsSync(f));
    // 카드를 뺐는데 '음성 없음'으로 잘못 판정하지 않게
    if (gone) throw new Error(`파일을 찾을 수 없습니다: ${gone}. 카드나 드라이브 연결을 확인하세요.`);
    const stamp = [VERSION, ...files.map(stampOf)].join('#'), cache = path.join(shotDir(shot), 'clip_kind.json');
    try { const j = JSON.parse(fs.readFileSync(cache, 'utf8')); if (j.stamp === stamp) return j.levels; } catch {}
    const out = [];
    for (const f of files) {
      out.push(await measure(ffmpeg, f));
      if (hasVoice(out[out.length - 1])) break; // 한 조각이라도 음성이 있으면 싱크: 나머지를 읽어도 결론은 같다.
    }
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, JSON.stringify({ stamp, levels: out }));
    return out;
  }

  // → { kind: 'sync' | 'sketch', seconds, voice: true | false | null(재지 않음) }
  async function kindOf(name) {
    const shot = getShot(name);
    if (!shot) throw new Error('이 클립의 원본이 지금 빈에 없습니다. 같은 카드·폴더를 불러오세요.');
    if (shot.seconds < SYNC_MIN_SECONDS) return { kind: 'sketch', seconds: shot.seconds, voice: null };
    if (!running.has(shot.key)) running.set(shot.key, levels(shot).finally(() => running.delete(shot.key)));
    const voice = (await running.get(shot.key)).some(hasVoice);
    return { kind: voice ? 'sync' : 'sketch', seconds: shot.seconds, voice };
  }
  return { kindOf };
}
