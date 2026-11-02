// 격리 빌드한 FilmCraft GUI(실험 사본)를 --control 채널로 조작하는 클라이언트. 앱 데이터는 work/fcdata/<tag>로 격리.
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { FC_GUI_BUILT, isolatedEnv } from './fc_mcp.mjs';

// 사전 점검(Codex 재검토 S3): 바닐라 FilmCraft는 시작할 때마다 GitHub에 업데이트를 묻는다(소스에 끄는 스위치 없음).
// apply_aprime.sh 5번 패치로 빌드한 실행 파일만 FILMCRAFT_NO_UPDATE_CHECK를 읽는다 — 실행 파일에 그 이름이 없으면 띄우지 않는다.
// 그런 사본이 아직 없어 이전 측정처럼 띄워야 하면 allowUpdateCheck: true로 명시하고, 결과에 그 사실을 남긴다.
export function updateCheckDisabled(exe) {
  try { return fs.readFileSync(exe).includes(Buffer.from('FILMCRAFT_NO_UPDATE_CHECK')); } catch { return false; }
}
// 로그에서 실제 합성 경로와 외부 확인 흔적을 읽는다(Codex 재검토 S2). 업데이트 확인은 실패할 때만 로그가 남는다.
export function backendFromLog(log) {
  const cpu = /switching to the CPU compositor|compositing on the CPU/.test(log);
  return {
    graphics: /graphics mode (\w+) chosen/.exec(log)?.[1] ?? null,
    compositor: cpu ? 'cpu_fallback' : 'not_reported',
    init_error: /FXC D3DCompile[^\n]*/.exec(log)?.[0]?.slice(0, 200) ?? null,
    update_check_logged: /update check/i.test(log),
  };
}

export async function launchGui({ tag = 'gui', port = 47390, aprimeToken = '', exe = FC_GUI_BUILT, extraArgs = [], allowUpdateCheck = false } = {}) {
  const noUpdate = updateCheckDisabled(exe);
  if (!noUpdate && !allowUpdateCheck) throw Object.assign(new Error(`${exe}: 자동 업데이트 확인을 끌 수 없는 빌드(apply_aprime.sh 5번 패치 필요). 외부 요청을 감수하려면 allowUpdateCheck`), { code: 'UPDATE_CHECK_NOT_DISABLED' });
  const token = crypto.randomBytes(32).toString('hex');
  const env = isolatedEnv(tag, { FILMCRAFT_CONTROL_TOKEN: token, APRIME_TOKEN: aprimeToken, FILMCRAFT_NO_UPDATE_CHECK: '1' });
  const t0 = performance.now();
  const p = spawn(exe, ['--control', String(port), '--empty', '--no-recover', '--data-dir', `${env.LOCALAPPDATA}\\filmcraft-data`, ...extraArgs], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  let log = '';
  p.stdout.on('data', (d) => (log = (log + d).slice(-8000)));
  p.stderr.on('data', (d) => (log = (log + d).slice(-8000)));
  const c = new Control(port, token);
  for (let i = 0; i < 600; i++) {
    try { await c.connect(); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    if (p.exitCode != null) throw new Error(`GUI 종료 ${p.exitCode}: ${log}`);
  }
  return { p, c, startup_ms: Math.round(performance.now() - t0), log: () => log, update_check_disabled: noUpdate };
}

export class Control {
  constructor(port, token) { this.port = port; this.token = token; this.seq = 0; this.waiters = new Map(); this.acc = ''; }
  connect() {
    return new Promise((resolve, reject) => {
      const s = net.connect(this.port, '127.0.0.1');
      s.once('connect', () => { this.s = s; resolve(this); });
      s.once('error', reject);
      s.on('data', (d) => {
        this.acc += d;
        let i;
        while ((i = this.acc.indexOf('\n')) >= 0) {
          const line = this.acc.slice(0, i); this.acc = this.acc.slice(i + 1);
          const m = JSON.parse(line);
          const w = this.waiters.get(m.id); this.waiters.delete(m.id); w?.(m);
        }
      });
    });
  }
  call(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiters.set(id, (m) => (m.ok ? resolve(m.result) : reject(new Error(`${method}: ${m.error}`))));
      this.s.write(JSON.stringify({ id, token: this.token, method, params }) + '\n');
    });
  }
  exec(command, params = {}) { return this.call('engine.execute', { command, params }); }
  close() { this.s?.destroy(); }
}

// 화면(Program 모니터)이 원하는 프레임을 실제로 보여줄 때까지 기다린다(perf.stats.monitor: frame vs playheadFrame)
export async function waitMonitor(c, frame, { timeoutMs = 60000, pollMs = 10 } = {}) {
  const t0 = performance.now();
  for (;;) {
    const st = await c.call('perf.stats');
    const m = st.monitor || {};
    if (m.frame === frame && (m.revision == null || m.projectRevision == null || m.revision >= m.projectRevision)) return { ms: Math.round(performance.now() - t0), monitor: m };
    if (performance.now() - t0 > timeoutMs) return { ms: null, timeout: true, monitor: m };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
