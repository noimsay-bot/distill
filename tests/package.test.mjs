// 휴대용 배포본(M5, D-058): 넣는 파일·빼는 파일, 실행기, manifest 해시, 바뀐 파일 감지. 실제 Shotcut 폴더(수백 MB) 대신 작은 가짜 폴더로
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { APP_EXE, buildPackage, FALLBACK_BAT, findCsc, findShotcut, launcherText, parseArgs, verifyPackage } from '../tools/package.mjs';

let dir, fakeShotcut, fakeNode;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nrs-pkg-t-'));
  fakeShotcut = path.join(dir, 'Shotcut');
  fs.mkdirSync(path.join(fakeShotcut, 'lib', 'mlt'), { recursive: true });
  for (const f of ['ffmpeg.exe', 'ffprobe.exe', 'melt.exe', 'COPYING.txt', 'lib/mlt/plugin.dll']) fs.writeFileSync(path.join(fakeShotcut, f), `fake ${f}`);
  fakeNode = path.join(dir, 'node.exe');
  fs.writeFileSync(fakeNode, 'fake node');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('PKG 인수·Shotcut 찾기·실행기', () => {
  assert.equal(parseArgs(['--verify', '--out', 'x']).verify, true);
  assert.throws(() => parseArgs(['--bogus']), /알 수 없는 인수/);
  assert.equal(parseArgs([]).exe, true);
  assert.equal(parseArgs(['--no-exe']).exe, false);
  assert.equal(findShotcut(fakeShotcut), path.resolve(fakeShotcut));
  const bat = launcherText();
  assert.ok(bat.includes('\r\n') && !/[^\r]\n/.test(bat), '.bat 줄바꿈은 CRLF');
  for (const s of ['SHOTCUT_DIR=%ROOT%runtime\\shotcut', 'NRS_FFMPEG=', 'NRS_FFPROBE=', '"%ROOT%runtime\\node.exe" server.mjs']) assert.ok(bat.includes(s), s);
});

test('PKG 배포본: 코드·도구·안내·manifest, 연구용 exe 제외, 해시 일치 → 파일이 바뀌면 거부', async (t) => {
  const out = path.join(dir, 'dist');
  const exe = process.platform === 'win32' && !!findCsc();
  const { dest, manifest } = await buildPackage({ out, shotcut: fakeShotcut, node: fakeNode, name: 'T', exe });
  assert.equal(dest, path.join(out, 'T'));
  assert.equal(fs.readdirSync(out).length, 1, '임시 폴더가 남음');
  const has = (f) => fs.existsSync(path.join(dest, f));
  // D-152: 실행 파일(독립된 앱 창, 아이콘 포함)과 문제 해결용 .bat
  if (exe) {
    const pe = fs.readFileSync(path.join(dest, APP_EXE));
    assert.equal(pe.subarray(0, 2).toString(), 'MZ', '실행 파일(PE)이 아님');
    assert.ok(pe.includes(Buffer.from('server.mjs --app', 'utf16le')), '서버를 앱 모드로 띄워야 함');
    assert.ok(manifest.files.some((x) => x.path === APP_EXE), 'manifest에 실행 파일');
    assert.ok(!fs.existsSync(path.join(dest, 'NewsEditor.build.exe')), '컴파일 중간 파일이 남음');
  } else t.diagnostic('csc.exe 없음 — 실행 파일 확인 건너뜀');
  assert.match(fs.readFileSync(path.join(dest, '배포본_안내.txt'), 'utf8'), /뉴스 편집기\.exe/);
  for (const f of [FALLBACK_BAT, 'app/public/icon.ico', 'app/public/icon.svg', '배포본_안내.txt', 'package-manifest.json', 'THIRD_PARTY_NOTICES.md', 'app/server.mjs', 'app/public/index.html', 'engine/render.mjs', 'cli/restoration-cli.mjs', 'runtime/node.exe', 'runtime/shotcut/melt.exe', 'runtime/shotcut/COPYING.txt', 'runtime/shotcut/lib/mlt/plugin.dll']) assert.ok(has(f), f);
  assert.ok(!manifest.files.some((f) => /^app\/bin\/.*\.exe$/i.test(f.path)), '연구용 DeepFilterNet이 들어감');
  assert.ok(!manifest.files.some((f) => /^(tests|test-media|docs|p2-render|p2-test)\//.test(f.path)), '시험·문서·사내 영상이 들어감');
  assert.equal(manifest.no_generation_audit.findings, 0);
  assert.match(manifest.git_commit, /^[0-9a-f]{12}$/);
  for (const f of manifest.files.slice(0, 20)) assert.match(f.sha256, /^[0-9a-f]{64}$/);
  // 같은 이름으로 다시 만들면 덮어쓰지 않는다
  await assert.rejects(buildPackage({ out, shotcut: fakeShotcut, node: fakeNode, name: 'T', exe: false }), /이미 있습니다/);
  // 복사한 뒤 파일이 바뀌면 확인에서 거부(서버를 띄우기 전에)
  fs.appendFileSync(path.join(dest, 'engine', 'render.mjs'), '\n// changed\n');
  await assert.rejects(verifyPackage(dest), /manifest와 다릅니다: engine\/render\.mjs/);
});
