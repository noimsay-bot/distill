// 출력 전과 최종 교체 직전에 같은 원본·대상인지 확인한다. 백업은 여러 파일을 묶어서 교체할 때만 필요하다.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EngineError } from './tools.mjs';

const fail = (code, message) => { throw new EngineError(code, message, 2); };
const norm = (f) => process.platform === 'win32' ? f.toLowerCase() : f;
const stat = (f) => fs.statSync(f, { bigint: true, throwIfNoEntry: false });
const stamp = (s) => s ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':') : null;
const id = (s) => s?.ino ? s.dev + ':' + s.ino : null;

function resolved(f) {
  let p = path.resolve(f);
  const tail = [];
  while (!fs.existsSync(p)) {
    const parent = path.dirname(p);
    if (parent === p) return path.resolve(f);
    tail.unshift(path.basename(p));
    p = parent;
  }
  return path.join(fs.realpathSync.native(p), ...tail);
}

export function checkOutputLocation(file) {
  const protect = (p) => {
    if (/^(?:[\\/]{2}[?.][\\/])?e:/i.test(p) || /[\\/]CONTENTS(?:[\\/]|$)/i.test(p))
      fail('PROTECTED_OUTPUT', 'E: 또는 P2 CONTENTS 안에는 저장할 수 없습니다. 다른 저장 위치를 고르세요.');
    for (let d = path.dirname(p); ; d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, 'CONTENTS', 'CLIP')) && fs.existsSync(path.join(d, 'CONTENTS', 'VIDEO')))
        fail('PROTECTED_OUTPUT', 'P2 카드에는 저장할 수 없습니다. 다른 저장 위치를 고르세요.');
      if (path.dirname(d) === d) break;
    }
  };
  protect(path.resolve(file));
  const real = resolved(file);
  protect(real);
  return norm(real);
}

export const stageName = (file) => path.join(path.dirname(file), '.distill-' + randomUUID() + '.part' + path.extname(file));

function inspect(files, inputs) {
  const names = new Set(), ids = new Set();
  const compareIds = files.some((file) => fs.existsSync(file));
  for (const f of new Set(inputs.filter(Boolean))) {
    names.add(norm(path.resolve(f)));
    if (!compareIds) continue;
    const s = stat(f);
    if (s) { names.add(norm(resolved(f))); if (id(s)) ids.add(id(s)); }
  }
  return files.map((file) => {
    const real = checkOutputLocation(file), s = stat(file);
    if (names.has(real) || names.has(norm(file)) || ids.has(id(s))) fail('OUTPUT_IS_SOURCE', '출력이 원본이나 다른 결과 파일과 겹칩니다: ' + file);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() || (s && !s.isFile()))
      fail('PROTECTED_OUTPUT', '일반 파일 경로만 사용할 수 있습니다: ' + file);
    names.add(real);
    if (id(s)) ids.add(id(s));
    return { file, real, stamp: stamp(s) };
  });
}

// 새 이름은 존재하지 않을 때만 만든다. 하드 링크를 지원하지 않는 외장 볼륨에서는 배타적 복사.
function createOnly(src, dest) {
  try { fs.linkSync(src, dest); }
  catch (e) {
    if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EINVAL'].includes(e.code)) throw e;
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
  }
}

export function planOutputs(paths, inputs = [], overwrite = false) {
  const files = paths.filter(Boolean).map((p) => path.resolve(p));
  const before = inspect(files, inputs);
  for (const b of before) if (b.stamp && !overwrite) fail('OUTPUT_EXISTS', '이미 있는 파일입니다: ' + b.file);
  return before;
}

// 보조 파일을 먼저 옮기고 최종 미디어를 마지막에 공개한다. 실패하면 앞서 옮긴 보조 파일을 되돌린다.
export function publishOutputs(plan, entries, inputs = [], signal) {
  const current = inspect(plan.map((x) => x.file), inputs);
  for (const [i, b] of plan.entries()) {
    if (current[i].real !== b.real || current[i].stamp !== b.stamp)
      fail('OUTPUT_CHANGED', '작업 중 대상 파일이 바뀌었습니다. 기존 파일을 유지합니다: ' + b.file);
  }
  const done = [];
  try {
    for (const [i, [tmp, file]] of entries.entries()) {
      if (signal?.aborted) fail('CANCELLED', '출력을 취소했습니다.');
      const b = plan.find((x) => x.file === path.resolve(file));
      if (!b || stamp(stat(b.file)) !== b.stamp) fail('OUTPUT_CHANGED', '출력 경로가 바뀌었습니다: ' + file);
      const backup = b.stamp && i < entries.length - 1 ? stageName(b.file) : null;
      if (backup) createOnly(b.file, backup);
      try {
        if (b.stamp) fs.renameSync(tmp, b.file);
        else createOnly(tmp, b.file);
      } catch (e) {
        if (backup) fs.rmSync(backup, { force: true });
        throw e;
      }
      done.push({ file: b.file, backup });
    }
  } catch (e) {
    for (const { file, backup } of done.reverse()) {
      try { if (backup) fs.renameSync(backup, file); else fs.rmSync(file, { force: true }); }
      catch { e.message += '\n복원 확인 필요: ' + (backup || file); }
    }
    throw e;
  }
  for (const { backup } of done) if (backup) { try { fs.rmSync(backup, { force: true }); } catch {} }
  for (const [tmp] of entries) { try { fs.rmSync(tmp, { force: true }); } catch {} }
}
