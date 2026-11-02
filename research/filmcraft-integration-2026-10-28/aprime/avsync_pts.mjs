// A/V 동기 판정 2판(Codex 재검토 S1): 영상·음성 사건을 **컨테이너 공통 시간축**(디코드 프레임 PTS)에 놓고 잰다.
// 1판(avsync_check.mjs)은 두 스트림을 각각 0부터 센 인덱스로 시각을 만들어, 시작 PTS 차이·중간 공백·편집 목록을 보지 못했다
// (+120ms 지연 대조 파일도 0.02ms로 보고). 1판은 결과 재현용으로 바꾸지 않고 남긴다.
// - 영상: ffprobe 디코드 프레임 best_effort_timestamp + 같은 순서로 디코드한 회색 평면(-fps_mode passthrough, 복제·누락 없음).
// - 음성: ffprobe 디코드 프레임 PTS·표본 수(표본률은 스트림 값) + 같은 순서로 디코드한 원래 표본률 f32. 표본 i의 시각 = 그 표본이 든 프레임 PTS + 프레임 안 위치/표본률.
// - 두 디코드의 개수가 ffprobe와 다르면 판정하지 않고 실패(조용한 추정 금지).
// - 합격(gate): 번쩍임·삐 개수 같음, 모두 짝지음, |삐−번쩍임| ≤ tol, 음성 PTS 공백/겹침 없음.
//   --ref <원본>을 주면 같은 사건 순서마다 (출력 차이 − 원본 차이)도 tol 안이어야 한다(원본 대비 변화량).
// 시험 패턴: media/avsync_720p_flash_beep.mov(1.001초마다 흰 번쩍임 1프레임 + 같은 시각 삐). 출력 장치 실측이 아니다(파일 검증).
// 사용: node avsync_pts.mjs <file> [--ref <원본>] [--tol-ms 1]
import { spawn } from 'node:child_process';
import { requireTool } from '../../../engine/tools.mjs';

const run = (tool, args) => new Promise((resolve, reject) => {
  const p = spawn(requireTool(tool), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = []; let err = '';
  p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => (err += d));
  p.on('close', (c) => (c === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${tool}: ${err.slice(-300)}`))));
});

const fail = (code, msg) => Object.assign(new Error(msg), { code });

// 디코드 프레임의 정수 PTS × 스트림 time_base(소수 6자리 문자열 반올림을 피한다)
async function frameTimes(file, sel, entries) {
  const txt = String(await run('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', `stream=time_base,sample_rate:frame=best_effort_timestamp,${entries}`, '-of', 'json', file]));
  const j = JSON.parse(txt), st = j.streams?.[0] ?? {};
  const [tn, td] = String(st.time_base || '0/1').split('/').map(Number);
  const frames = (j.frames ?? []).map((f) => ({ ...f, t: f.best_effort_timestamp == null ? NaN : (Number(f.best_effort_timestamp) * tn) / td }));
  return { frames, rate: Number(st.sample_rate) || null, tick: td ? tn / td : 0 };
}

export async function videoEvents(file) {
  const { frames: fr } = await frameTimes(file, 'v:0', 'pict_type');
  const pts = fr.map((f) => f.t);
  if (pts.some((t) => !Number.isFinite(t))) throw fail('NO_PTS', '영상 프레임 PTS 없음');
  const W = 32, H = 18;
  const vid = await run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-vf', `scale=${W}:${H}`, '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1']);
  const n = vid.length / (W * H);
  if (n !== pts.length) throw fail('COUNT_MISMATCH', `영상 디코드 ${n}장 ≠ ffprobe ${pts.length}장`);
  const flashes = [];
  for (let i = 0; i < n; i++) {
    let s = 0; for (let k = 0; k < W * H; k++) s += vid[i * W * H + k];
    if (s / (W * H) > 128 && (!flashes.length || i - flashes.at(-1) > 5)) flashes.push(i);
  }
  const steps = pts.slice(1).map((t, i) => t - pts[i]).sort((a, b) => a - b);
  const step = steps[steps.length >> 1] ?? 0;
  const jumps = []; // 프레임 간격이 중앙값의 1.5배를 넘는 곳(누락·공백)
  for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > step * 1.5) jumps.push({ at_s: +pts[i - 1].toFixed(6), gap_ms: +((pts[i] - pts[i - 1]) * 1000).toFixed(3) });
  return { frames: n, start_s: pts[0] ?? null, step_ms: +(step * 1000).toFixed(4), jumps, times_ms: flashes.map((i) => pts[i] * 1000) };
}

export async function audioEvents(file, stream = 0) {
  const { frames: fr, rate, tick } = await frameTimes(file, `a:${stream}`, 'nb_samples');
  if (!fr.length || !rate) throw fail('NO_AUDIO', '음성 스트림 없음');
  const frames = fr.map((f) => ({ t: f.t, n: Number(f.nb_samples) }));
  if (frames.some((f) => !Number.isFinite(f.t))) throw fail('NO_PTS', '음성 프레임 PTS 없음');
  // 원래 표본률 그대로(-ar 없음), 채널만 평균. 표본을 끼우거나 빼지 않는다.
  const pcm = await run('ffmpeg', ['-v', 'error', '-i', file, '-map', `0:a:${stream}`, '-ac', '1', '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1']);
  const ns = pcm.length / 4, expected = frames.reduce((s, f) => s + f.n, 0);
  if (ns !== expected) throw fail('COUNT_MISMATCH', `음성 디코드 ${ns}표본 ≠ ffprobe 프레임 합 ${expected}표본`);
  const cum = []; let c = 0; for (const f of frames) { cum.push(c); c += f.n; }
  // 표본은 이어진다고 보고 구간 시작 PTS + 누적 표본/표본률로 시각을 만든다. 프레임 PTS가 그 예상에서
  // 컨테이너 시각 단위(MKV는 1ms)보다 더 벗어날 때만 공백/겹침으로 보고 새 구간을 시작한다(반올림 흔들림은 공백이 아님).
  const thr = Math.max(0.5e-3, tick);
  const segs = [{ k: 0, t: frames[0].t, cum: 0 }], gaps = [];
  for (let k = 1; k < frames.length; k++) {
    const s = segs.at(-1), want = s.t + (cum[k] - s.cum) / rate, d = frames[k].t - want;
    if (Math.abs(d) > thr) { gaps.push({ at_s: +frames[k].t.toFixed(6), ms: +(d * 1000).toFixed(3) }); segs.push({ k, t: frames[k].t, cum: cum[k] }); } // +공백 / −겹침
  }
  const timeOf = (i) => { let lo = 0, hi = segs.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (segs[m].cum <= i) lo = m; else hi = m - 1; } return segs[lo].t + (i - segs[lo].cum) / rate; };
  const win = Math.round(rate / 1000), beeps = []; // 1ms 창
  let last = -1e12;
  for (let s = 0; s + win <= ns; s += win) {
    let e = 0; for (let k = 0; k < win; k++) { const x = pcm.readFloatLE((s + k) * 4); e += x * x; }
    if (Math.sqrt(e / win) > 2000 / 32768 && s - last > rate * 0.5) {
      let o = s; while (o < s + win && Math.abs(pcm.readFloatLE(o * 4)) < 1000 / 32768) o++; // 창 안 첫 큰 표본
      beeps.push(o); last = s;
    }
  }
  return { rate, samples: ns, start_s: frames[0].t, pts_tick_ms: +(tick * 1000).toFixed(4), gaps, times_ms: beeps.map((i) => timeOf(i) * 1000) };
}

// 번쩍임마다 가장 가까운 삐(±400ms 안)를 짝짓는다. 한 삐는 한 번만 쓴다.
function pair(ft, bt) {
  const used = new Set(), pairs = [];
  for (const t of ft) {
    let best = -1;
    for (let j = 0; j < bt.length; j++) if (!used.has(j) && Math.abs(bt[j] - t) < 400 && (best < 0 || Math.abs(bt[j] - t) < Math.abs(bt[best] - t))) best = j;
    if (best >= 0) { used.add(best); pairs.push({ flash_ms: +t.toFixed(3), offset_ms: +(bt[best] - t).toFixed(3) }); } else pairs.push({ flash_ms: +t.toFixed(3), offset_ms: null });
  }
  return { pairs, unpaired_beeps: bt.length - used.size };
}

export async function avsyncPts(file, { ref = null, tolMs = 1 } = {}) {
  const res = { file, tol_ms: tolMs };
  try {
    const [v, a] = [await videoEvents(file), await audioEvents(file)];
    const { pairs, unpaired_beeps } = pair(v.times_ms, a.times_ms);
    const off = pairs.map((p) => p.offset_ms).filter((x) => x != null);
    const sorted = [...off].sort((x, y) => x - y);
    // 긴 구간 드리프트: 사건 시각에 대한 차이의 기울기(ms/분)
    let slope = null;
    if (off.length >= 3) {
      const xs = pairs.filter((p) => p.offset_ms != null).map((p) => p.flash_ms / 60000), ys = off;
      const mx = xs.reduce((s, x) => s + x, 0) / xs.length, my = ys.reduce((s, y) => s + y, 0) / ys.length;
      const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
      slope = sxx ? +(xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / sxx).toFixed(3) : null;
    }
    Object.assign(res, {
      video: { frames: v.frames, start_s: v.start_s, step_ms: v.step_ms, jumps: v.jumps },
      audio: { rate: a.rate, samples: a.samples, start_s: a.start_s, pts_tick_ms: a.pts_tick_ms, gaps: a.gaps },
      start_diff_ms: +((a.start_s - v.start_s) * 1000).toFixed(3),
      flashes: v.times_ms.length, beeps: a.times_ms.length, unpaired_beeps, pairs,
      median_ms: sorted.length ? sorted[sorted.length >> 1] : null,
      max_abs_ms: off.length ? Math.max(...off.map(Math.abs)) : null,
      drift_ms_per_min: slope,
    });
    const why = [];
    if (!v.times_ms.length) why.push('번쩍임 없음');
    if (v.times_ms.length !== a.times_ms.length) why.push(`사건 개수 다름(번쩍임 ${v.times_ms.length}/삐 ${a.times_ms.length})`);
    if (off.length !== pairs.length || unpaired_beeps) why.push('짝 없는 사건');
    if (res.max_abs_ms != null && res.max_abs_ms > tolMs) why.push(`차이 ${res.max_abs_ms}ms > ${tolMs}ms`);
    if (a.gaps.length) why.push(`음성 PTS 공백/겹침 ${a.gaps.length}곳`);
    if (v.jumps.length) why.push(`영상 프레임 간격 튐 ${v.jumps.length}곳`);
    if (ref) {
      const r = await avsyncPts(ref, { tolMs });
      res.ref = { file: ref, pass: r.pass, flashes: r.flashes, beeps: r.beeps, start_diff_ms: r.start_diff_ms, max_abs_ms: r.max_abs_ms, error: r.error };
      if (r.error) why.push(`원본 판정 불가: ${r.error}`);
      else {
        if (r.flashes !== res.flashes || r.beeps !== res.beeps) why.push(`원본 대비 사건 개수 다름(원본 ${r.flashes}/${r.beeps})`);
        const n = Math.min(r.pairs.length, pairs.length);
        res.delta_vs_ref_ms = Array.from({ length: n }, (_, i) => (pairs[i].offset_ms == null || r.pairs[i].offset_ms == null ? null : +(pairs[i].offset_ms - r.pairs[i].offset_ms).toFixed(3)));
        const dmax = Math.max(0, ...res.delta_vs_ref_ms.filter((x) => x != null).map(Math.abs));
        res.max_abs_delta_vs_ref_ms = +dmax.toFixed(3);
        if (dmax > tolMs) why.push(`원본 대비 변화 ${res.max_abs_delta_vs_ref_ms}ms > ${tolMs}ms`);
      }
    }
    res.pass = why.length === 0;
    res.fail_reasons = why;
  } catch (e) {
    res.pass = false; res.error = `${e.code || 'ERROR'}: ${e.message}`; res.fail_reasons = [res.error];
  }
  return res;
}

if (process.argv[1] === import.meta.filename) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : null; };
  const ref = opt('--ref'), tol = opt('--tol-ms');
  const r = await avsyncPts(args[0], { ref, tolMs: tol ? Number(tol) : 1 });
  console.log(JSON.stringify(r));
  process.exitCode = r.pass ? 0 : 1;
}
