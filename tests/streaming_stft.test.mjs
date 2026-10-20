// 흐르는 STFT(D-048): 긴 파일도 클립 전체의 프레임 배열 없이 처리한다. 예전 코드와 출력이 같도록 바꾼 부분을 단순 계산과 대조하고,
// 메모리가 프레임 수만큼 늘지 않는지 따로 실행해 잰다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { overlapAdd, parityMin, streamingMin } from '../engine/audio.mjs';

let seed = 3;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const frames = (n, bins) => Array.from({ length: n }, () => Float32Array.from({ length: bins }, rnd));

test('STREAM 가운데 창 이동 최솟값 = 단순 계산(창 ±d, 반복 호출·끝 고정 포함)', () => {
  for (const [n, d] of [[1, 8], [5, 8], [40, 3], [300, 17]]) {
    const S = frames(n, 7);
    const min = streamingMin(7, d, n, (k) => S[k]);
    // 화면 쓰임처럼 k가 같거나 하나씩 늘어난다(앞뒤 고정 구간은 같은 k를 여러 번)
    const ks = [0, 0, 0, ...Array.from({ length: n }, (_, k) => k), n - 1, n - 1];
    for (const k of ks) {
      const got = Array.from(min(k));
      const want = Array.from({ length: 7 }, (_, b) => Math.min(...S.slice(Math.max(0, k - d), Math.min(n, k + d + 1)).map((v) => v[b])));
      assert.deepEqual(got, want, `n=${n} d=${d} k=${k}`);
    }
  }
});

test('STREAM v1 홀짝 최솟값 = 단순 계산(lo부터 2칸 간격)', () => {
  for (const [n, span] of [[3, 8], [30, 8], [500, 21]]) {
    const S = frames(n, 5);
    const pm = parityMin(5, span, n, (g) => S[g]);
    const out = new Float32Array(5);
    for (let f = 0; f < n; f++) {
      const lo = Math.max(0, f - span), hi = Math.min(n - 1, f + span);
      const want = Array.from({ length: 5 }, (_, b) => { let m = Infinity; for (let g = lo; g <= hi; g += 2) if (S[g][b] < m) m = S[g][b]; return Math.fround(m * 1.5); });
      assert.deepEqual(Array.from(pm(f, out, 1.5)), want, `n=${n} span=${span} f=${f}`);
    }
  }
});

test('STREAM 겹쳐 더하기 = 전체 배열에 더한 것(샘플 동일)', () => {
  const N = 16, H = 4, pad = N, len = 50;
  const nFrames = Math.ceil((len + 2 * pad - N) / H) + 1;
  const win = Float64Array.from({ length: N }, rnd), norm = 0.5;
  const ola = overlapAdd(len, pad, N, H), full = new Float64Array(nFrames * H + N);
  for (let f = 0; f < nFrames; f++) {
    const re = Float64Array.from({ length: N }, () => rnd() - 0.5);
    for (let i = 0; i < N; i++) full[f * H + i] += re[i] * win[i] * norm;
    ola.add(re, win, norm);
  }
  assert.deepEqual(Array.from(ola.finish()), Array.from(Float32Array.from({ length: len }, (_, i) => full[i + pad])));
});

test('STREAM 3분 모노 처리의 추가 메모리가 프레임 배열 크기만큼 늘지 않는다(v1·v2)', (t) => {
  // 예전: 2분 모노에 약 290~400MB 추가(프레임 배열) → 3분이면 약 450~600MB. 지금: 입력 길이 배열 몇 개(3분 35MB씩)
  const code = `
    import { processAudio } from ${JSON.stringify(new URL('../engine/audio.mjs', import.meta.url).href)};
    const sr = 48000, n = 180 * sr; let s = 1; const x = new Float32Array(n);
    for (let i = 0; i < n; i++) { s = (s * 16807) % 2147483647; x[i] = 0.05 * (s / 2147483647 - 0.5) + (i % 96000 < 48000 ? 0.2 * Math.sin(i * 0.03) : 0); }
    const base = process.resourceUsage().maxRSS;
    processAudio([x], sr, { strength: 60, ${'${ALG}'} });
    console.log(Math.round((process.resourceUsage().maxRSS - base) / 1024));`;
  for (const alg of ['', "algorithm: 'nrs-spectral-attenuation-2'"]) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code.replace('${ALG}', alg)], { encoding: 'utf8', timeout: 240000 });
    assert.equal(r.status, 0, r.stderr);
    const extraMB = Number(r.stdout.trim());
    assert.ok(extraMB < 250, `${alg || 'v1'}: 처리 중 추가 메모리 ${extraMB}MB`);
    t.diagnostic(`STREAM-mem ${alg ? 'v2' : 'v1'} +${extraMB}MB`);
  }
});
