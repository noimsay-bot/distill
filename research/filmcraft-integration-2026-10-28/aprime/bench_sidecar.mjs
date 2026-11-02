// A′ 공급자 쪽(사이드카) 한 회차 측정 — FilmCraft 공급자 크레이트가 보낼 요청과 같은 순서·같은 프로토콜.
// (공급자를 넣은 FilmCraft 재빌드가 막혀, FilmCraft 프로세스 대신 Node 클라이언트가 요청한다. 표시 비용은 들어 있지 않다.)
// 단계: 열기 → 처음/중간/끝/중간 다시/중간+1 → 이어 읽기 120프레임 → 음성 1초 → 먼 탐색 30ms 뒤 연결 끊기(취소) → 다음 요청까지.
// 사용: node bench_sidecar.mjs <label> <orig|restored>   → 한 줄 JSON(bench_runner.mjs가 모은다)
import fs from 'node:fs';
import { startSidecar, Conn } from './client.mjs';
import { procs } from './procs.mjs';

const [label, mode = 'orig'] = process.argv.slice(2);
const media = JSON.parse(fs.readFileSync(new URL('./work/media.json', import.meta.url)))[label];
const sc = await startSidecar({}, 0);
let c = await new Conn(sc.port, sc.token).connect();
const steps = [];
const t = () => performance.now();
let t0 = t();
const o = (await c.req({ op: 'open', path: media.file, mode, project: media.project, assume709: media.assume709 })).head;
if (!o.ok) { console.log(JSON.stringify({ label, mode, error: o })); process.exit(1); }
steps.push({ name: 'open', ms: Math.round(t() - t0) });
const N = o.info.frames, mid = N >> 1;
const frame = async (name, n) => { const s = t(); const r = await c.req({ op: 'frame', handle: o.handle, n }); steps.push({ name, ms: +(t() - s).toFixed(1), server: r.head.timing, cached: r.head.cached, bytes: r.body.length, ok: r.head.ok }); };
await frame('first_start', 0);
await frame('seek_mid', mid);
await frame('seek_end', N - 1);
await frame('mid_again', mid);
await frame('mid_plus1', mid + 1);
// 이어 읽기: 재생과 같은 순서(작업자 1개 기준). 효과 ON은 체인 계산 때문에 짧게
const seqN = mode === 'restored' ? 24 : Math.min(120, N - 2);
const s0 = t();
for (let i = 0; i < seqN; i++) { const r = await c.req({ op: 'frame', handle: o.handle, n: 1 + i }); if (!r.head.ok) break; }
const seqMs = t() - s0;
steps.push({ name: 'sequential', ms: Math.round(seqMs), frames: seqN, fps: +((seqN * 1000) / seqMs).toFixed(1) });
if (o.info.audio.length) { const s = t(); const a = await c.req({ op: 'audio', handle: o.handle, stream: 0, start: 0, frames: o.info.audio[0].sample_rate, rate: o.info.audio[0].sample_rate }); steps.push({ name: 'audio_1s', ms: +(t() - s).toFixed(1), bytes: a.body.length }); }
// 취소: 먼 곳(차가운) 요청을 보내고 30ms 뒤 연결을 끊는다(FilmCraft 공급자가 cancelled()를 보면 하는 일) → 새 연결로 다음 요청
c.s.write(JSON.stringify({ token: sc.token, op: 'frame', handle: o.handle, n: Math.floor(N / 3) }) + '\n');
await new Promise((r) => setTimeout(r, 30));
const cs = t(); c.close();
c = await new Conn(sc.port, sc.token).connect();
await c.req({ op: 'hello' });
steps.push({ name: 'cancel_reconnect', ms: +(t() - cs).toFixed(1) });
await frame('after_cancel_near', 2);
const st = (await c.req({ op: 'stats' })).head;
const res = procs([sc.p.pid]);
c.close(); sc.stop();
console.log(JSON.stringify({ label, mode, frames: N, info: { pix_fmt: o.info.pix_fmt, field_order: o.info.field_order, par: o.info.par, tc: o.info.timecode, audio: o.info.audio.length }, steps, sidecar: { counters: st.counters, rss_mb: st.rss_mb }, procs: res }));
setTimeout(() => process.exit(0), 1200).unref();
