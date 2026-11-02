// 정식 GUI 결과 재분류(Codex 재검토 S2·S3). 기존 out/gui/*.json은 읽기만 하고 out/gui_reclass.json에 분류를 따로 쓴다.
// - 합성 backend: 로그에 "switching to the CPU compositor"/"compositing on the CPU"가 있으면 cpu_fallback(DX12 표시 + CPU 합성).
// - 외부 통신: "update check"가 있으면 자동 업데이트 확인 시도. 결과 JSON의 로그 꼬리(8000자)는 잘릴 수 있어 격리 데이터 폴더의
//   전체 로그 파일(filmcraft.log)도 함께 본다. 둘 다 없으면 'unknown'(없다고 단정하지 않음).
// 사용: node reclassify_gui.mjs
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.join(import.meta.dirname, 'out', 'gui');
const rows = [];
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json')).sort()) {
  const j = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  const tail = j.gui_log_tail || '';
  // 같은 tag의 회차는 같은 데이터 폴더를 쓰고 로그가 filmcraft.log → .1 → .2로 밀린다. 첫 줄 시각이 이 회차 시작과
  // 2분 안인 파일만 이 회차의 로그로 쓴다(다른 회차 로그를 잘못 붙이지 않게).
  const logPath = /log file (.+filmcraft\.log)/.exec(tail)?.[1]?.trim();
  let full = null;
  if (logPath) {
    const dir = path.dirname(logPath), started = Date.parse(j.started);
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => /^filmcraft(\.\d+)?\.log$/.test(x)) : []) {
      const t = fs.readFileSync(path.join(dir, name), 'latin1');
      const first = Date.parse(/^(\d{4}-\d\d-\d\dT[\d:.]+Z)/m.exec(t)?.[1] ?? '');
      if (Math.abs(first - started) <= 120000) { full = fs.readFileSync(path.join(dir, name), 'utf8'); break; }
    }
  }
  const text = full ?? tail;
  const cpu = /switching to the CPU compositor|compositing on the CPU/.test(text);
  const upd = text.match(/^.*update check.*$/gim) || [];
  rows.push({
    file: f, tag: j.tag, graphics: j.graphics ?? null,
    log_source: full != null ? 'full_log' : 'json_tail',
    compositor: cpu ? 'cpu_fallback' : (/GPU compositor/.test(text) ? 'gpu?' : 'unknown'),
    gpu_stats_null: j.final_perf ? j.final_perf.gpu == null : null,
    fxc_error: /FXC D3DCompile/.test(text),
    update_check: upd.length ? 'attempted' : (full != null ? 'none_in_full_log' : 'unknown_tail_only'),
    update_lines: upd.slice(0, 3).map((l) => l.trim().slice(0, 200)),
  });
}
const count = (k, v) => rows.filter((r) => r[k] === v).length;
const out = { at: new Date().toISOString(), total: rows.length, cpu_fallback: count('compositor', 'cpu_fallback'), fxc_error: rows.filter((r) => r.fxc_error).length, update_attempted: count('update_check', 'attempted'), update_none_in_full_log: count('update_check', 'none_in_full_log'), update_unknown: count('update_check', 'unknown_tail_only'), full_logs_found: count('log_source', 'full_log'), rows };
fs.writeFileSync(path.join(import.meta.dirname, 'out', 'gui_reclass.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ ...out, rows: undefined }));
