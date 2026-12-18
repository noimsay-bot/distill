// 편집 타임라인 클립의 원본이 지금 연결되어 있는지(D-163). 화면이 2초마다 묻고, 끊긴 클립은 붉게·이어진 클립은 푸르게 그린다.
// 끊겼던 원본(카드를 빼거나 바꿈, 리더기를 다시 꽂음, 프로그램을 다시 켬)이 보이면 저절로 다시 잇는다:
//   빈에 없는 클립 = 등록해 둔 자리(dir·파일 경로)나 다른 드라이브 글자의 같은 자리에서 찾아 빈에 넣고,
//   빈에 있는데 드라이브 글자가 바뀐 클립 = 경로만 새 글자로 옮긴다.
// 같은 원본인지는 이름만으로 정하지 않는다 — P2는 클립 이름·길이·촬영 시각, 일반 파일은 크기까지 같아야 한다.
// 일반 파일은 등록한 내용 지문도 확인한다. 원본에는 쓰지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { driveLetters } from './folder_tree.mjs';
import { shotHome, sourceReplaced, mediaIdentity } from './library.mjs';
import { P2Card } from './p2.mjs';

// 일반 파일 샷의 key(file:<경로>:<크기>[,…]) → [{ file, size }]
export const filesOfKey = (key) => [...String(key).replace(/^file:/, '').matchAll(/(.+?):(\d+)(?:,(?=[A-Za-z]:[\\/]|[\\/])|$)/g)].map((m) => ({ file: m[1], size: Number(m[2]) }));
const isFileKey = (key) => String(key).startsWith('file:');
// 드라이브 글자만 다른 일반 파일은 같은 원본으로 본다(외장 드라이브 글자가 바뀐 뒤에도 내보내기 목록의 구간이 그대로 듣게)
const noLetter = (key) => (isFileKey(key) ? `file:${filesOfKey(key).map((f) => `${f.file.replace(/^[A-Za-z]:/, '').toLowerCase()}:${f.size}`).join(',')}` : key);
export const sameShotKey = (a, b) => a === b || (isFileKey(a) && isFileKey(b) && noLetter(a) === noLetter(b));

// 드라이브가 둘 다 연결된 경우 정확한 경로가 우선이다. 다른 글자는 지문이 일치하는 유일한 후보만 허용한다.
export function resolveShot(shots, ref) {
  const exact = shots.find((s) => s.key === ref.key);
  if (exact) return !ref.identity || ref.identity === exact.identity ? exact : null;
  if (!ref.identity || !isFileKey(ref.key)) return null;
  const hits = shots.filter((s) => sameShotKey(s.key, ref.key) && ref.identity === s.identity);
  return hits.length === 1 ? hits[0] : null;
}

const onLetter = (p, letter) => (p && /^[A-Za-z]:/.test(p) ? letter + p.slice(1) : p);

// 샷의 모든 경로를 다른 드라이브 글자로(같은 원본인 것을 확인한 뒤에만 부른다)
export function moveShot(shot, letter) {
  const mv = (p) => onLetter(p, letter), home = shotHome(shot), under = (p) => (p && path.resolve(p).toLowerCase().startsWith(path.resolve(home).toLowerCase()) ? mv(p) : p);
  for (const v of shot.video) v.file = mv(v.file);
  // 일반 파일의 채널 입력은 작업 폴더에 꺼내 둔 WAV라 옮기지 않는다
  for (const c of shot.channels) c.inputs = c.inputs.map(under);
  shot.proxy = under(shot.proxy);
  if (shot.partProxies) shot.partProxies = shot.partProxies.map(under);
  shot.icon = under(shot.icon);
  if (shot.files) shot.files = shot.files.map(mv);
  if (isFileKey(shot.key)) shot.key = `file:${filesOfKey(shot.key).map((f) => `${mv(f.file)}:${f.size}`).join(',')}`;
}

// known = 전에 쓰던 폴더들(이름표 없는 옛 클립을 찾을 자리)
// getLib() → 지금 빈(없으면 null), addDir(dir, keys) / addFiles(paths) → 빈에 등록, onMoved() → 경로가 바뀐 뒤 저장
export function createSourceLinks({ getLib, addDir, addFiles, onMoved = () => {}, places: known = () => [], letters = driveLetters, stat = fs.promises.stat }) {

  const cards = new Map(); // CONTENTS → { stamp, card | null }
  const failed = new Map(); // 등록에 실패한 것 → 다시 해 볼 시각
  const sizeOf = async (f) => { try { const s = await stat(f); return s.isFile() ? s.size : null; } catch { return null; } };

  async function connected(shot) {
    const want = isFileKey(shot.key) ? filesOfKey(shot.key) : shot.video.map((v) => ({ file: v.file }));
    if (!want.length) return false;
    for (const w of want) { const n = await sizeOf(w.file); if (n == null || (w.size != null && n !== w.size)) return false; }
    return !sourceReplaced(shot); // 같은 자리에 다른 카드를 꽂았으면 끊긴 것이다
  }
  // 카드 목록은 CLIP 폴더가 바뀌었을 때만 다시 읽는다
  async function cardAt(contents, name) {
    if ((await sizeOf(path.join(contents, 'CLIP', `${name}.XML`))) == null) return null;
    try {
      const s = await stat(path.join(contents, 'CLIP')), stamp = `${s.mtimeMs}|${s.birthtimeMs}`, hit = cards.get(contents);
      if (hit?.stamp === stamp && hit.card.shot(name)) return hit.card;
      const card = new P2Card(contents).load();
      cards.set(contents, { stamp, card });
      return card;
    } catch { return null; }
  }
  const sameP2 = (s, ref) => !!s && s.frames === ref.frames && (!ref.start || s.shootStart === ref.start);
  const places = (dir) => [dir, ...letters().filter((l) => /^[A-Za-z]:/.test(dir) && l !== dir[0].toUpperCase()).map((l) => onLetter(dir, l))];
  async function findP2(ref, dir) {
    for (const d of places(dir)) { const card = await cardAt(d, ref.name), s = card?.shot(ref.name); if (sameP2(s, ref) && (await sizeOf(card.videoPath(s.parts[0].name))) != null) return { dir: d, key: `p2:${card.id}:${s.name}` }; }
    return null;
  }
  async function findFiles(ref) {
    const list = filesOfKey(ref.key);
    if (!list.length) return null;
    const matches = [];
    for (const d of places(list[0].file)) {
      const exact = d === list[0].file;
      if (!exact && !ref.identity) continue;
      const files = list.map((f) => exact ? f.file : onLetter(f.file, d[0]));
      if (!(await Promise.all(files.map(sizeOf))).every((n, i) => n === list[i].size)) continue;
      try { if (ref.identity && mediaIdentity(files) !== ref.identity) continue; } catch { continue; }
      if (exact) return files;
      matches.push(files);
    }
    return matches.length === 1 ? matches[0] : null;
  }

  // 이름표 없는 옛 클립(D-165): 이름과 길이가 같은 것이 한 곳에만 있을 때만 그것으로 본다
  async function findBare({ name, frames }) {
    const dirs = [...new Map([...known().filter(Boolean), ...letters().map((l) => `${l[0]}:\\`)].flatMap((d) => [d, path.join(d, 'CONTENTS')]).map((d) => [path.resolve(d).toLowerCase(), path.resolve(d)])).values()];
    const hits = new Map();
    for (const d of dirs) {
      const card = await cardAt(d, name), s = card?.shot(name);
      if (s?.frames === frames && (await sizeOf(card.videoPath(s.parts[0].name))) != null) { const key = `p2:${card.id}:${s.name}`; if (!hits.has(key)) hits.set(key, { dir: d, key }); }
    }
    return hits.size === 1 ? [...hits.values()][0] : null;
  }

  async function run({ shots = [], bare = [], restored = [] }) {
    const out = {}, toAdd = new Map(), later = [];
    let changed = false;
    const lib = getLib();
    for (const ref of shots) {
      const shot = lib?.shots.find((s) => s.key === ref.key);
      if (shot && ref.identity && ref.identity !== shot.identity) { out[ref.key] = { ok: false }; continue; }
      if (shot) {
        let ok = await connected(shot);
        if (!ok) {
          const home = shotHome(shot), p2 = shot.source === 'p2';
          const at = p2 ? await findP2({ name: path.basename(shot.video[0].file, path.extname(shot.video[0].file)), frames: shot.frames, start: shot.shootStart }, home) : await findFiles({ key: shot.key, identity: shot.identity });
          const letter = at && (p2 ? at.dir : at[0])[0].toUpperCase();
          if (letter && letter !== home[0].toUpperCase()) {
            // 같은 카드의 다른 클립도 함께 옮긴다(빈에서 눌렀을 때도 이어지게)
            for (const s of p2 ? lib.shots.filter((x) => x.source === 'p2' && shotHome(x).toLowerCase() === home.toLowerCase()) : [shot]) moveShot(s, letter);
            for (const s of lib.sources) if (s.dir.toLowerCase() === home.toLowerCase()) s.dir = onLetter(s.dir, letter);
            changed = true;
            onMoved();
            ok = await connected(shot);
          }
        }
        out[ref.key] = { ok, key: shot.key, name: shot.id };
        continue;
      }
      out[ref.key] = { ok: false };
      if ((failed.get(ref.key) || 0) > Date.now()) continue;
      if (isFileKey(ref.key)) {
        const files = await findFiles(ref);
        if (files) later.push([ref, () => addFiles(files), (s) => s === resolveShot(getLib().shots, ref)]);
      }
      else if (ref.dir) {
        const name = String(ref.key).split(':')[2], at = await findP2({ name, frames: ref.frames, start: ref.start }, ref.dir);
        if (at) { if (!toAdd.has(at.dir)) toAdd.set(at.dir, []); toAdd.get(at.dir).push([ref, at.key]); }
      }
    }
    const tried = new Map();
    for (const b of bare) {
      const id = `bare:${b.name}:${b.frames}`;
      if ((failed.get(id) || 0) > Date.now()) continue;
      const at = await findBare(b);
      failed.set(id, Date.now() + 30000); // 찾아서 넣으면 화면이 이름표를 적어 다음부터는 묻지 않는다
      if (at) tried.set(at.key, at.dir);
    }
    for (const [key, dir] of tried) { if (!toAdd.has(dir)) toAdd.set(dir, []); toAdd.get(dir).push([{ key }, key]); }
    for (const [dir, list] of toAdd) later.push([null, () => addDir(dir, [...new Set(list.map(([, k]) => k))]), null, list]); // 카드마다 한 번에
    for (const [ref, add, match, list] of later) {
      const refs = list || [[ref, null]];
      try { await add(); changed = true; } catch { /* 아래에서 못 찾은 것으로 남는다 */ }
      for (const [r, key] of refs) {
        const s = getLib()?.shots.find((x) => (key ? x.key === key : match(x)));
        if (s) out[r.key] = { ok: await connected(s), key: s.key, name: s.id }; else failed.set(r.key, Date.now() + 30000);
      }
    }
    const rest = {};
    for (const f of new Set(restored)) rest[f] = (await sizeOf(f)) != null;
    return { shots: out, restored: rest, changed };
  }
  let chain = Promise.resolve(); // 한 번에 하나(같은 카드를 두 번 등록하지 않게)
  return { check: (body) => { const p = chain.then(() => run(body)); chain = p.catch(() => {}); return p; } };
}
