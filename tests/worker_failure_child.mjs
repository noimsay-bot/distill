// worker_failure.test.mjs가 별도 프로세스로 띄우는 스크립트(D-051).
// NRS_TEST_FAULT로 영상 처리 작업자를 일부러 실패시킨 뒤, 엔진 직접 렌더와 복구 화면 API 렌더 작업이 오류로 끝나는지 보고한다.
// 마지막에 아무것도 강제로 끝내지 않는다 — 남은 작업자·ffmpeg·타이머·연결이 없어야 이 프로세스가 스스로 끝난다.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRestoreService } from '../app/lib/restore_api.mjs';
import { addSource, createProject } from '../engine/project_store.mjs';
import { renderProject } from '../engine/render.mjs';

const [src, dir] = process.argv.slice(2);
const result = {};

// 1) 엔진 직접 렌더(같은 프로세스에서 ffmpeg를 띄운다)
const p = createProject('fault');
await addSource(p, src);
const dn = p.clips[0].filters.find((f) => f.id === 'video_denoise');
Object.assign(dn, { enabled: true, params: { ...dn.params, strength: 40, temporal_radius: 1 } });
try {
  await renderProject(p, path.join(dir, 'direct.mkv'), {});
  result.direct = { ok: true };
} catch (e) {
  result.direct = { ok: false, code: e.code, message: e.message };
}

// 2) 복구 화면 API 렌더 작업(작업자 스레드에서 렌더)
const handle = createRestoreService({ workDir: path.join(dir, 'work'), getShot: () => null });
const server = http.createServer(async (req, res) => {
  if (!(await handle(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (p, body) => {
  const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
};
await call('/api/restore/new', { path: src });
await call('/api/restore/filter', { id: 'video_denoise', enabled: true, params: { strength: 40, temporal_radius: 1 } });
await call('/api/restore/render', { output: path.join(dir, 'api.mkv') });
for (let i = 0; i < 600 && !result.job; i++) {
  const st = await call('/api/restore/state');
  if (st.job?.finished) result.job = st.job;
  else await new Promise((r) => setTimeout(r, 100));
}
server.closeAllConnections();
server.close();
// 실패한 렌더가 출력·임시 파일을 남기지 않아야 한다(보고서 포함)
result.leftover = fs.readdirSync(dir).filter((f) => f !== 'work');
process.stdout.write(JSON.stringify(result));
