// GUI 반복 측정(out/bench/gui_bench2_*.json) 요약: 조건별 단계 중앙값·범위, 재생·음성·A/V·자원
import fs from 'node:fs';
const f = process.argv[2];
const j = JSON.parse(fs.readFileSync(f, 'utf8'));
const files = fs.readdirSync('out/gui').filter((x) => x.endsWith('.json'));
const med = (a) => { const s = a.filter((x) => typeof x === 'number').sort((x, y) => x - y); return s.length ? s[(s.length - 1) >> 1] + (s.length % 2 ? 0 : (s[s.length >> 1] - s[(s.length - 1) >> 1]) / 2) : null; };
const rng = (a) => { const s = a.filter((x) => typeof x === 'number'); return s.length ? `${Math.min(...s)}–${Math.max(...s)}` : '-'; };
const out = {};
for (const set of j.sets) {
  const tag = set.split('|')[0];
  const runs = files.filter((x) => x.startsWith(tag + '.') && x.includes('2026-10-28T03') || x.startsWith(tag + '.') && x > `${tag}.2026-10-28T03-0`).map((x) => JSON.parse(fs.readFileSync('out/gui/' + x, 'utf8'))).filter((r) => new Date(r.started) >= new Date(j.runs[0] ? '2026-10-28T03:00:00Z' : 0));
  const g = (n, k = (s) => s.v?.ms) => runs.map((r) => { const s = r.steps.find((x) => x.name === n); return s && s.ok ? k(s) : null; });
  const play = runs.map((r) => r.steps.find((x) => x.name === 'play')?.v).filter(Boolean);
  const exp = runs.map((r) => r.steps.find((x) => x.name === 'export_av')?.v?.avsync).filter(Boolean);
  out[tag] = {
    n: runs.length, startup_ms: [med(runs.map((r) => r.startup_ms)), rng(runs.map((r) => r.startup_ms))],
    seek_start: [med(g('seek_start')), rng(g('seek_start'))], seek_mid: [med(g('seek_mid')), rng(g('seek_mid'))], seek_end: [med(g('seek_end')), rng(g('seek_end'))],
    mid_again: [med(g('seek_mid_again')), rng(g('seek_mid_again'))], mid_plus1: [med(g('seek_mid_plus1')), rng(g('seek_mid_plus1'))],
    play_shown: play.map((p) => p.shown), play_dropped: play.map((p) => p.dropped), play_wall: play.map((p) => p.wall_s), audio_underruns: play.map((p) => p.playback.audio?.underruns), audio_minLead: play.map((p) => Math.round(p.playback.audio?.minLeadMs)), decode_p95: play.map((p) => +p.frames.decodeMs.p95.toFixed(1)),
    status: [...new Set(runs.map((r) => r.steps.find((x) => x.name === 'status_after_seeks')?.v?.[0]?.status))],
    avsync_max_ms: exp.map((e) => e.max_abs_ms), avsync_n: exp.map((e) => `${e.flashes}/${e.beeps}`),
    res_ws_mb: runs.map((r) => r.resources_end?.[0]?.ws_mb), res_peak_mb: runs.map((r) => r.resources_end?.[0]?.peak_ws_mb), res_cpu_s: runs.map((r) => r.resources_end?.[0]?.cpu_s),
    display: runs[0]?.display, errors: runs.map((r) => r.error).filter(Boolean), unchanged: runs.every((r) => Object.values(r.sources_unchanged || {}).every(Boolean)),
  };
}
fs.writeFileSync(f.replace('.json', '.summary.json'), JSON.stringify(out, null, 1));
for (const [k, v] of Object.entries(out)) console.log(k, JSON.stringify(v));
