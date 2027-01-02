---
name: distill-release
description: DISTILL 새 버전 배포 — 버전 올리기, 전체 시험, 설치 파일 제작·확인, 사용자 확인 뒤 GitHub 공개 릴리스, 팀원 링크 확인, 기록. 사용자가 /distill-release로 직접 부를 때만 쓴다.
disable-model-invocation: true
argument-hint: "[새 버전, 예: 0.1.13]"
---

# DISTILL 배포

받은 인수: `$ARGUMENTS` (비어 있으면 마지막 공개판에서 끝자리를 하나 올린다)

사용자에게 보이는 글은 진행 안내까지 모두 한국어로 쓴다. 명령은 저장소 맨 위에서 PowerShell로 실행한다.

## 꼭 지킬 것

1. **공개 전에는 반드시 사용자 확인을 받는다.** 저장소가 공개라 `git push`, 태그, `gh release create/edit/upload`가 모두 공개다. 5단계에서 내용을 보여 주고 답을 받기 전에는 어느 것도 실행하지 않는다.
   - 이 스킬을 부른 것, 처음에 "배포해줘"라고 한 것, 지난 버전 때 받은 승인은 확인이 아니다.
   - 확인받은 뒤 커밋·설치 파일·안내 글이 바뀌면 바뀐 내용으로 다시 확인받는다.
   - 답이 없거나 애매하면 공개하지 않고 멈춘다.
2. 올리는 파일 이름은 항상 `DISTILL-Setup.exe`. 다르면 팀원에게 준 링크가 끊긴다.
3. 시험이 실패하거나 확인하지 못한 것이 있으면 숨기지 않고 5단계에 적는다. 통과시키려고 시험이나 판정 기준을 낮추지 않는다.
4. 켜져 있는 DISTILL을 대신 끄지 않는다. 사용자의 작업 저장(`%LOCALAPPDATA%\NewsEditor`)과 카드(E:)에 쓰지 않는다.
5. 이미 공개한 태그나 파일을 지우거나 덮어쓰지 않는다. 고칠 것이 있으면 새 버전으로 낸다.

## 1. 상태 확인

```powershell
git fetch --tags
git status -sb
gh release list -R noimsay-bot/distill -L 5
git log --oneline "v<마지막 공개판>..HEAD"
```

- 원격보다 뒤처졌으면(다른 PC나 Codex가 올린 커밋) 멈추고 알린다. 갈라졌으면 합치는 방법을 사용자와 정한다.
- 새 버전이 마지막 공개판보다 높고 같은 태그가 없는지 본다.
- 공개할 변경이 없으면 그렇게 알리고 끝낸다.
- 커밋 안 된 변경은 무엇인지 확인한다. 이번 배포에 넣을지 분명하지 않은 제품 코드 변경은 사용자에게 묻는다. 맨 위의 `*.pptx`, `인수인계서_내보내기_Edius_비교.md`, `음성복구_시행착오.md`, `research/…/manifests/`, `.claude/launch.json`은 사용자 파일이니 커밋하지 않는다.
- 사용설명서: 이번 변경이 `DISTILL 사용설명서.pptx`에 들어 있는지 본다. 빠졌으면 설명서를 고칠지 그대로 낼지 묻고, 그대로 내면 릴리스 안내에 빠진 내용을 적는다. PPTX가 PDF보다 새것이면 `powershell -ExecutionPolicy Bypass -File tools/make_manual.ps1`을 실행한다.

## 2. 버전 올리기와 전체 시험

버전이 적힌 곳은 파일 5개, 8곳이다.

| 파일 | 곳 |
|---|---|
| `package.json` | 1 |
| `package-lock.json` | 2 (맨 위 `version`, `packages[""].version`) |
| `tools/launcher/Common.cs` | 1 (`Version`) |
| `tools/launcher/NewsEditor.cs` | 2 (`AssemblyVersion`, `AssemblyFileVersion` — 끝에 `.0`) |
| `tools/launcher/Setup.cs` | 2 (위와 같음) |

```powershell
git grep -nF "<새 버전>" -- package.json package-lock.json tools/launcher   # 8줄이어야 한다
npm.cmd run test:log                                                       # 20~30분
```

- 시험은 백그라운드로 돌린다. `npm test`와 같은 시험이고 로그가 `test-media/test-logs/`에 남는다.
- 설치·P2·재생 구간 시험은 겹치면 실패하므로 일부러 차례로 돈다. 나눠서 동시에 돌리지 말고, 그동안 설치 파일 제작이나 다른 렌더도 하지 않는다.
- 기다리는 동안 저장소 파일은 고치지 말고 릴리스 안내 초안만 임시 폴더에 쓴다.
- 실패하면 그 시험 파일만 `node --test tests/<파일>.test.mjs`로 다시 돌려 원인을 확인한다. 제품 문제면 고치고 전체를 다시 돌린다. 환경 문제로 보이면 근거와 함께 사용자에게 알리고 계속할지 묻는다.

## 3. 기록하고 커밋 (올리지 않음)

- `docs/TEST_REPORT.md` 맨 위에 이번 세션: 실제 통과·실패·건너뜀 수, 실행한 명령, 확인하지 못한 것.
- `docs/PROGRESS.md` 맨 위 절에 `[ ] <버전> 작업 PC 설치`, `[ ] <버전> GitHub 릴리스`.
- `인수인계서.md` A.1의 개발 버전.
- 이번 배포의 파일만 이름을 지정해 `git add`하고 커밋한다. **아직 push하지 않는다.**

커밋 뒤에 만들어야 설치 파일에 올바른 커밋이 적히고 `git_dirty`가 `false`가 된다.

## 4. 설치 파일 만들고 확인

```powershell
node tools/package.mjs --verify --installer   # 약 2분
```

`dist/DISTILL-<버전>-<커밋12>/`와 `dist/DISTILL Setup <버전>-<커밋7>.exe`가 생긴다. 확인할 것:

1. 출력에 `커밋 안 된 변경 포함`이 없고, `package-manifest.json`의 `version`·`git_commit`이 맞고 `git_dirty`가 `false`다.
2. `dist/release-<버전>-<커밋7>/`를 만들어 설치 파일을 `DISTILL-Setup.exe`로 복사하고 SHA-256을 구한다.
3. 그 복사본을 아래처럼 임시 폴더에 설치해 본다. 두 환경 변수가 모두 있어야 실제 설치와 섞이지 않는다. 같은 창에서 이어서 다른 일을 하지 않는다. 임시 폴더 이름은 짧아야 한다. 길면 설치 중 경로가 260자를 넘어 종료 코드 1로 실패한다(2027-01-02 확인).

```powershell
$root = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('d' + [guid]::NewGuid().ToString('N').Substring(0, 6)))).FullName
$env:NRS_SETUP_TEST_ROOT = $root
$env:LOCALAPPDATA = Join-Path $root 'LocalAppData'
Remove-Item 'HKCU:\Software\NewsEditorSetupTest' -Recurse -Force -ErrorAction SilentlyContinue   # 시험 전용 키
$p = Start-Process -FilePath "<DISTILL-Setup.exe 전체 경로>" -ArgumentList '--auto' -Wait -PassThru -RedirectStandardError (Join-Path $root 'err.txt')
"종료 코드 $($p.ExitCode) " + [Text.Encoding]::GetEncoding(949).GetString([IO.File]::ReadAllBytes((Join-Path $root 'err.txt')))
Get-Content (Join-Path $root 'Programs\NewsEditor\package-manifest.json') -TotalCount 5
```

종료 코드가 0이고 설치된 manifest의 버전·커밋이 맞아야 한다. 끝나면 이번에 만든 `$root` 폴더와 시험 전용 키만 지운다.

릴리스 안내는 같은 폴더의 `릴리스_안내.md`에 쓴다. 직전 릴리스 본문을 틀로 쓴다(`gh release view -R noimsay-bot/distill --json body --jq .body`).

- 순서: 한 줄 소개 → 달라진 점 → 설치 → 함께 들어 있는 프로그램 → 설치 파일 SHA-256.
- '달라진 점'은 팀원이 화면에서 겪는 변화로 쉽게 쓴다. D-번호, 함수 이름, 확인하지 못한 성능 수치는 쓰지 않는다.
- 공개되는 글이다. 사람 이름, 회사 내부 정보, 취재 내용, 이 PC의 경로를 넣지 않는다. '정제본 MXF'가 아니라 'MXF 파일'이나 '완성본'이라고 쓴다.
- SHA-256이 이번 파일의 값인지 확인한다. 직전 값이 남기 쉽다.

## 5. 공개 전 확인 — 여기서 반드시 멈춘다

아래를 한 번에 보여 준다.

- 버전과 커밋, 직전 공개판
- 시험 결과(통과·실패·건너뜀)와 확인하지 못한 것
- 설치 파일 크기와 SHA-256, 임시 설치 결과
- 함께 공개될 커밋 목록(`git log --oneline "@{u}..HEAD"`)
- 릴리스 안내 **전문**

그리고 마지막 줄에 이렇게 묻고 차례를 끝낸다.

> DISTILL <버전>을 공개할까요? 커밋을 공개 저장소에 올리고 `DISTILL-Setup.exe`를 새 릴리스로 냅니다. 팀원 링크도 바로 새 버전으로 바뀝니다.

사용자가 직접 그렇다고 답해야 6단계로 간다. 고쳐 달라고 하면 고친 뒤 이 단계를 다시 한다. 이 확인에는 6단계와 7단계의 기록 커밋을 올리는 것까지 들어간다.

## 6. 공개하고 팀원 링크 확인

공개 직전에 `git fetch`로 원격이 그대로인지, 설치 파일의 SHA-256이 보여 준 값과 같은지 다시 본다. 다르면 멈춘다.

```powershell
git push origin HEAD
gh release create "v<버전>" "dist/release-<버전>-<커밋7>/DISTILL-Setup.exe" -R noimsay-bot/distill --target <커밋 전체 해시> --title "DISTILL <버전>" --notes-file "dist/release-<버전>-<커밋7>/릴리스_안내.md" --latest
```

`--target`은 설치 파일을 만든 커밋이다. 강제로 push하지 않는다. 중간에 실패하면 다시 실행하기 전에 `gh release view "v<버전>" -R noimsay-bot/distill`로 어디까지 됐는지 본다.

올린 뒤 팀원이 쓰는 링크로 새 임시 폴더에 받아 SHA-256을 비교한다.

```powershell
curl.exe -fL -o "<임시 폴더>\DISTILL-Setup.exe" "https://github.com/noimsay-bot/distill/releases/latest/download/DISTILL-Setup.exe"
Get-FileHash -Algorithm SHA256 -LiteralPath "<임시 폴더>\DISTILL-Setup.exe"
```

값이 다르면 바로 사용자에게 알린다. 릴리스를 지우거나 바꾸는 것은 물어본 뒤에 한다.

## 7. 작업 PC 설치와 마무리

- 작업 PC 설치: DISTILL이 꺼져 있으면 `dist/release-<버전>-<커밋7>/DISTILL-Setup.exe --auto`를 실행한다. 4단계의 시험용 환경 변수가 없는 새 창에서 한다. 켜져 있으면 종료 코드 1로 멈추고 아무것도 바뀌지 않는다. 이때는 작업을 저장하고 꺼 달라고 알리고 보류한다.
- `docs/PROGRESS.md`에서 실제로 끝난 항목만 `[x]`로 바꾸고 커밋·SHA-256을 적는다. `인수인계서.md`의 공개판 버전도 고친다. `<버전> 배포 기록`으로 커밋하고 push한다.
- 보고: 버전, 릴리스 주소, 팀원 링크, 링크로 받은 파일의 해시 비교 결과, 작업 PC 설치 여부, 남은 일.
