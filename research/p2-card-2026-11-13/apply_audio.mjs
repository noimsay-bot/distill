// 앱(시험 서버)의 0001P4 복구 작업에 CH2 추천 음성 설정(자동 제안 + 톤 맞추기 — 기준 = 같은 작업용 음성의 CH1)을 넣는다.
// 화면에서 '음성 복구'를 CH2에만 켜고 톤 맞추기 기준을 CH1로 고른 것과 같다. 사용: node … --port 4341
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--port');
const BASE = `http://127.0.0.1:${i > 0 ? process.argv[i + 1] : 4341}`;
const post = async (p, b) => { const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); const j = await r.json(); if (r.status !== 200) throw new Error(`${p}: ${j.error}`); return j; };
const r = JSON.parse(fs.readFileSync(path.join(HERE, 'result-0001P4-audio.json'), 'utf8'));
const vi = process.argv.indexOf("--variant"), VAR = vi > 0 ? process.argv[vi + 1] : "v2_auto_match";
const { match, algorithm, ...cp } = r.variants[VAR].params;
let s = await post('/api/restore/select', { index: 0 });
if (s.project.sources[0].path.toUpperCase().indexOf('0001P4') < 0) throw new Error('0001P4가 아닙니다');
const ref = s.project.sources[0].audio.path; // 작업용 4채널 음성 — CH1 = 슈어
s = await post('/api/restore/filter', { id: 'audio_restore', enabled: true, params: { algorithm, channels: [1], channel_params: [{}, { ...cp, match: { ref_path: ref, ref_channel: 0, amount: 100, level: match?.level ?? true } }, {}, {}] } });
const f = s.project.clips[0].filters.find((x) => x.id === 'audio_restore');
console.log(f.enabled, JSON.stringify(f.params).slice(0, 500));
