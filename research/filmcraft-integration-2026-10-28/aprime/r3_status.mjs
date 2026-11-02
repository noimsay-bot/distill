// 검토 R3 재현: 0.6.0 설치본 MCP — P2형 합성 원본 열기 → export 전 media.status → 프레임 export → export 뒤 media.status.
// export 그림은 out/r3/ 아래(PNG는 .gitignore). 응답에 읽기 불가 표시가 있는지, 상태가 언제 바뀌는지 기록한다.
import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from '../../../engine/hash.mjs';
import { Mcp, FC_INSTALLED, isolatedEnv } from './fc_mcp.mjs';
const exe = process.argv[2] || FC_INSTALLED;
const src = path.join(import.meta.dirname, '..', 'media', 'synth_avci_1080i_422p10.mxf');
const OUT = path.join(import.meta.dirname, 'out', 'r3'); fs.mkdirSync(OUT, { recursive: true });
const res = { exe, started: new Date().toISOString(), sha_before: await sha256File(src) };
const fc = new Mcp(exe, isolatedEnv('r3'));
res.server = (await fc.init()).serverInfo;
const step = async (name, id, params) => { try { res[name] = { ok: true, r: await fc.cmd(id, params) }; } catch (e) { res[name] = { ok: false, error: e.message.slice(0, 600) }; } };
await step('open', 'mediaBrowser.openInSource', { path: src });
await step('status_before', 'media.status', {});
await step('export', 'file.exportFrame', { path: path.join(OUT, `export_${path.basename(exe, '.exe')}.png`), target: 'source', format: 'png', depth: 16, time: 0 });
await step('status_after', 'media.status', {});
await step('inspect', 'source.inspect', {});
await fc.close();
res.sha_after = await sha256File(src);
res.source_unchanged = res.sha_before === res.sha_after;
fs.writeFileSync(path.join(OUT, `r3_${path.basename(exe, '.exe')}_${path.dirname(exe).includes('Program') ? 'installed' : 'built'}.json`), JSON.stringify(res, null, 1));
console.log(JSON.stringify(res).slice(0, 3000));
