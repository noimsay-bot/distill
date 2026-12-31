# 테스트 보고서 (TEST_REPORT)

## 세션 2026-12-31 (D-177~D-179) — 화면 비율, 긴 파일, 음성 채널 옮기기, 0.1.12

- 원격의 D-175·D-176(80ecf68, 공개판 0.1.11)과 합친 커밋 `770f9c4`에서 실행했다. 앱 자료와 분리 캐시는 임시 폴더를 썼고 E: 카드에는 쓰지 않았다.
- **전체 527개 중 526개 통과, 1개 실패, 건너뜀 0개**(약 31분). 실패는 `SEG-8`(낮은 우선순위로 첫 구간을 미리 만드는 것을 60초 기다림)이다. 같은 코드에서 따로 세 번 모두 2.3~2.9초에 통과했다. 12월 18일(P2-6)과 19일(프록시 단독 통과) 기록과 같은 모양이라, 대기 한도는 두고 `proxy_segments.test.mjs`를 따로 도는 묶음으로 옮겼다. 옮긴 뒤 그 파일과 묶음 시험은 모두 통과했다. 제품 코드는 바뀌지 않아 전체를 다시 돌리지는 않았다.
- 설치 시험 실패: 중간에 끊긴 시험이 `HKCU\Software\NewsEditorSetupTest`를 남기면 다음 시험이 옛 임시 폴더에 설치해 실패했다. 시작할 때 이 시험용 키를 비운다. 낡은 키를 일부러 심고 통과를 확인했다. 제품 문제는 아니다.
- 채널 옮기기: `tests/channel_move.test.mjs` 4개. 채널마다 다른 주파수로 melt 출력, 전체 재생본, 구간, 복구 결과를 확인했고 원본 SHA-256은 그대로였다. 화면에서 마우스로 끌어 CH2→CH1(재생 598Hz·빈 CH2 자리 무음, 출력 왼쪽 599Hz·오른쪽 CH4 1199Hz), CH3→CH1(902Hz), 두 클립 함께 옮기기, 줄 삭제 뒤 옮기기, 되돌리기와 다시를 확인했다. 합성 4채널 파일이며 실제 P2 카드에서는 확인하지 않았다.
- 합치면서 싱크 판정(D-175)의 출력이 적어 쉬기가 늦게 걸리는 것을 고쳤다: 멈춘 뒤 더 읽는 음성 106.5초 → 18.4초 분량.
- 커서 이동(E:, 5곳): 예전 1.6~6.9초, 지금 1.4~1.8초. 8분 52초 구간을 복구로 여는 시간은 225.7초, 해시를 뒤로 미룬 뒤 285.6초(사용자의 DISTILL이 같은 카드를 읽던 중)로 단축을 확인하지 못했다.
- 생성 금지 검사 `ok: true, findings: []`.

```powershell
npm.cmd test
node --test tests/channel_move.test.mjs tests/cut_restore.test.mjs tests/field_view.test.mjs
node --test --test-name-pattern="SEG-8" tests/proxy_segments.test.mjs
node --test tests/proxy_segments.test.mjs
node --test tests/test_suite.test.mjs
```

## 세션 2026-12-19 (D-176) — 최신 설치파일

- 버전 0.1.11, 소스 커밋 `80ecf6847b32`, manifest `git_dirty: false`. 제품 코드·효과 기본값·생성 금지 정책 변경 없음.
- 기존 로컬 `C:\Users\noims\Downloads\DISTILL-Setup.exe`는 0.1.10이었다. .NET ReflectionOnlyLoadFrom으로 내장 ZIP을 읽고 전개한 4,766개 파일의 크기·SHA-256을 manifest와 비교해 불일치 0개를 확인했다. 음성 분리 실행파일은 저장소의 고정 SHA-256과 별도 비교했다. Node 24.22.0·Shotcut 26.9.27 및 기존 설명서 PDF를 재사용했다.
- 빌드 결과: `dist/DISTILL-0.1.11-80ecf6847b32`(4,767개 파일, 약 649MB). manifest 전체 파일 해시 일치, 포함된 Node로 서버 응답과 포함된 Shotcut 사용, 음성 분리 도구 감지 확인. 실제 미디어를 생성·처리하는 배포본 CLI self-test **29개 통과·0개 실패**, 24.394초. 원본 무결성·효과 OFF·취소·비생성형 감사 포함.
- 설치파일: `dist/DISTILL Setup 0.1.11-80ecf68.exe`, 동일 바이트의 `dist/DISTILL-Setup.exe`. 크기 267,973,632바이트. SHA-256 `c297be5d0e99f1f62a366f2b4a9b79b6387e5b2723524531f43547cb885c5b8e`. 내장 manifest의 버전/커밋/clean 상태와 변경된 앱 소스 6개의 실제 ZIP 내용 해시를 확인했다.
- ZIP 내부 경로가 역슬래시인 것을 고려하지 못한 첫 추가 검사는 항목 조회 오류가 있었다. 경로를 정규화하고 오류 즉시 중단 조건을 둔 검사로 다시 확인했다. 이는 검증 스크립트 오류이며 설치파일을 수정하거나 판정 기준을 낮추지 않았다.
- GitHub CLI는 연결 오류로 조회하지 못했다. 새 다운로드·업로드 없음. 설치파일 실행을 통한 실제 사용자 설치/재설치, 사용자 데이터 변경, 공개 배포는 하지 않았다. 설명서 PDF 내용은 기존 0.1.10 판을 유지했다. D-175의 전체 시험 실패/건너뜀 및 수신 시스템 미검증은 해결됐다고 표시하지 않는다.
- 로그: `test-media/test-logs/package-latest.log`, `package-self-test.json`. 빌드 전 생성 금지 감사 통과. 사내 미디어·시험 파일·문서 원본은 배포본에 넣지 않았다.

주요 실행 명령:

```powershell
node tools/package.mjs --verify --installer --node D:\news-editor\distill\test-media\installer-input\previous\runtime\node.exe --shotcut D:\news-editor\distill\test-media\installer-input\previous\runtime\shotcut
# 아래는 배포본 폴더에서, SHOTCUT_DIR/NRS_FFMPEG/NRS_FFPROBE와 임시 LOCALAPPDATA를 지정해 실행
.\runtime\node.exe cli/restoration-cli.mjs self-test
Get-FileHash -Algorithm SHA256 -LiteralPath 'D:\news-editor\distill\dist\DISTILL-Setup.exe'
git diff --check
```

## 세션 2026-12-18 (D-175) — 체감 반응 속도

- 작업 저장소 `D:\news-editor\distill`, 기준 e467fe8/0.1.11. Node v24.14.0, 설치된 Shotcut FFmpeg/ffprobe 사용. 시험 서버와 작업 폴더는 임시 LOCALAPPDATA로 분리했다. GPU 조회는 CIM 접근 제한으로 확인하지 못했고 GPU 경로는 변경하지 않았다. 실물 E: 카드·EDIUS·설치본 화면 시험은 하지 않았다.
- 신규 `tests/responsiveness.test.mjs`: 실제 미디어 메타데이터 재사용·같은 크기/복원한 mtime의 내용 교체 시 캐시 무효화·원본 SHA-256, 1만 클립의 경계/끝/트림/순서 변경, 비동기 캐시 정리 중 이벤트 처리와 현재 항목 보존, 네이티브 CH1 측정과 종전 PCM RMS의 일치·무음·불완전 창, 연결 클립 확정 뒤 읽기 생략을 확인한다.
- 첫 관련 실행 42개 중 41개 통과. 실패는 `review_safety`의 하드링크 생성 준비 단계 EPERM이며 제품 코드 실행 전이다. 종전 반복 실패했던 R2 재사용 시험은 제품의 최근 쓰기 보호를 유지하고 시험 자료를 기록 완료 상태로 바꾼 뒤 통과했다. 추가 연결/싱크/MLT 시험 13/13 통과.
- 최종 관련 회귀는 신규 성능 시험 5개를 포함해 **41개 통과, 실패·취소·건너뜀 0개**(58.36초)다. `speed-focused.log`에 기록했다. 원본/출력 재사용, 싱크 판정, 연결 복구, 편집 계산과 오늘 일정 경로를 포함한다.
- 부분 경로 측정: 10초 로컬 미디어 메타데이터 초기 검사 102.24ms, 같은 미디어 재열기 1.58ms(메타데이터 취득과 Library 등록 경로). 1만 클립에서 5천 번 위치 탐색은 종전 순회 28.67ms, 누적 위치/이진 탐색 1.10ms. UI 전체 로딩/첫 화면 시간이나 EDIUS 대비 수치로 해석하지 않는다.
- CH1 10초 MOV는 종전 105.6ms, 네이티브 121.8ms, 3.25초 가변 레벨 WAV는 119.8ms → 114.0ms였다. 짧은 자료의 전체 처리 시간 개선은 확인되지 않았다. 서버로 전달하던 PCM은 MOV에서 960,000바이트였으며 새 경로는 100ms별 RMS/표본 수 텍스트만 전달한다. 두 방식의 최종 RMS 통계·판정과 원본 SHA-256은 시험 자료에서 일치했다.
- 실제 서버를 시험 프로세스의 자식으로 띄워 `/` → `/api/browse` 두 번 → `/api/files` → 종료를 확인했다. 두 영상과 미지원 시험 파일이 있는 폴더의 HTTP 응답은 421.5ms → 238.4ms, 미디어 1개 등록 성공, 원본 SHA-256 동일이다. 전체 시험과 동시에 실행한 소규모 자료의 초기/재조회 비교이며 대량 카드나 EDIUS 비교 결과가 아니다.
- 브라우저는 별도 시험 서버의 localhost 연결이 시간 초과되어 화면 조작 검증을 완료하지 못했다. 서버와 HTTP 검증은 같은 시험 프로세스 안에서 별도로 통과했다. 시험용 서버는 종료했다.
- 전체 시험은 두 번 모두 **513개 중 486개 통과, 9개 실패, 18개 건너뜀, 취소 0개, 시험 실행기 종료 코드 1**이었다. 최종 로그는 `test-media/test-logs/speed-final.log`(시작 19:39:37, 끝 19:44:24 한국 시각)에 보존했다. 별도 `test:quality`는 이번 성능 변경에서 실행하지 않았으며 이전 품질 미통과를 해결했다고 표시하지 않는다.
- 기준 커밋 HEAD를 `git archive`로 시험용 폴더에 풀고 변경 전 `range_field.test.mjs`를 실행했다. 4개 중 3개 통과, RNG-3의 같은 `exportXdcam.ok` 실패가 재현됐다. 따라서 해당 실패는 이번 변경 전에도 이 환경에 있다. 실패 판정을 약화하거나 출력 코드를 바꾸지 않았다.
- 변경 전 코드의 추가 24개 시험은 19개 통과·5개 실패였다. PRESET-export/PRESET-mkv/RANGE-4/FAST-2/FAST-3의 동일한 실패가 재현됐다. FAST 로그는 melt 음성 렌더 시작 실패(종료 코드 3221225480)를 표시한다. 현재 코드와 변경 전 코드의 프록시 시험은 각각 별도 실행에서 10/10 통과했으며 SEG-8은 1.68초/1.84초에 통과했다. 전체 병렬 실행에서는 같은 시험이 첫 구간 준비 60초를 넘겨 실패했다. 시간 제한은 유지했다.
- 실패 9개 구성: 기존 코드에서도 재현한 MLT 출력 계열 6개, 설치 시험용 레지스트리 쓰기 거부 1개, 하드링크 생성 EPERM 1개, 전체 병렬 실행의 SEG-8 시간 초과 1개다. 건너뜀 18개는 DeepFilterNet3 실행 파일 또는 실제 기기 시험 자료 부재다. 새 의존성 설치나 보안 설정 변경으로 우회하지 않았다. 전체 통과·방송 출력 검증 완료로 표시하지 않는다.
- 생성 금지 정적 감사 `ok: true, findings: []`, 구문 검사·`git diff --check` 통과. 시험 미디어의 실제 원본 SHA-256은 변경 없음. 사용자 원본·실제 작업 저장·기존 설치·공개 릴리스는 바꾸지 않았다.

변경 파일: `app/lib/{library,probe_memo,clip_kind,cache_cap}.mjs`, `app/public/{seq,seq_ops}.js`, `tests/review_fixes.test.mjs`, `tests/responsiveness.test.mjs`, `docs/{PROGRESS,DECISIONS,TEST_REPORT}.md`, `인수인계서.md`(12개). F-01/F-06/M5 성능 개선이며 렌더 알고리즘·프리셋·설치본·버전 변경 없음.

실행 명령(각 시험 셸의 LOCALAPPDATA는 TEMP 아래 고유 경로):

```powershell
node --test tests/responsiveness.test.mjs tests/seq_ops.test.mjs tests/cache_cap.test.mjs tests/review_fixes.test.mjs tests/today_export.test.mjs tests/review_safety.test.mjs
node --test tests/clip_kind.test.mjs tests/sequence.test.mjs tests/source_links.test.mjs
node --test tests/responsiveness.test.mjs
node --test tests/responsiveness.test.mjs tests/review_fixes.test.mjs tests/seq_ops.test.mjs tests/clip_kind.test.mjs tests/cache_cap.test.mjs tests/source_links.test.mjs tests/sequence.test.mjs tests/today_export.test.mjs
npm.cmd test
node tools/test-log.mjs D:\news-editor\distill\test-media\test-logs\speed-final.log
git archive --format=zip --output=test-media/speed-baseline.zip HEAD app engine tests cli tools package.json
Expand-Archive -LiteralPath 'test-media\speed-baseline.zip' -DestinationPath 'test-media\speed-baseline' -Force
node --test --test-reporter=spec test-media/speed-baseline/tests/range_field.test.mjs
node --test test-media/speed-baseline/tests/export_preset.test.mjs test-media/speed-baseline/tests/export_range.test.mjs test-media/speed-baseline/tests/fast_export.test.mjs test-media/speed-baseline/tests/proxy_segments.test.mjs
node --test tests/proxy_segments.test.mjs
node --check app/public/seq.js
node --check app/public/seq_ops.js
node --check app/lib/clip_kind.mjs
node --input-type=module -e "import {auditRepository} from './engine/safety.mjs'; console.log(JSON.stringify(auditRepository(process.cwd())))"
git diff --check
```

## 세션 2026-12-18 (D-174) — Windows 설치 시험과 전체 회귀

- `wireless-interference` 0.1.10. 확인용 서버·작업·분리 캐시는 아래 임시 폴더를 사용했다. 설치 시험은 자체 임시 설치 경로와 시험 전용 등록 키만 사용했다. 실제 사용자 설치와 Windows 보안 설정은 바꾸지 않았다. P2 직접 읽기 시험은 임시 카드 구조를 사용했고 E 드라이브에는 쓰지 않았다.
- D-173 로그에서 두 실패 모두 첫 설치 후 같은 설치 파일로 재설치를 시작하는 시점에 `EPERM`이 발생했다. 자식 프로세스가 시작되지 않았다. 설치 시험과 미디어 시험 여섯 파일을 병렬로 돌린 진단 실행은 46개 모두 통과했다. 진단용 복사본으로 실행 시작·종료를 기록했으며 같은 파일로 재설치도 성공했다. 따라서 특정 프로그램이 실행을 막았다는 결론을 내릴 근거는 부족하다.
- 별도로 Windows 응용 프로그램 로그에서 시험용 텍스트 도구의 실행 시도(이벤트 1109)를 확인했다. 최종 수정 후 같은 조건의 라이선스 오류 시험과 전체 설치 시험에서 해당 기록이 0건이었다. 이 기록은 잘못된 도구 호출을 보여 준다. 설치 파일의 실행 거부와 같은 원인인지는 확인하지 못했다.
- 첫 전체 실행은 508개 중 507개 통과했다. 설치 5개는 통과했고 P2-6만 대기 한도 240초를 넘겼다. P2 미리보기의 저우선순위 작업을 다른 인코더와 분리한 뒤 해당 시험은 3.50초에 통과했다. 프레임 비교, 중단과 재개, 대기 한도는 유지했다.
- 최종 실행 결과는 **508개 통과, 실패·취소·건너뜀 0개, 종료 코드 0**이다. 설치 5개, P2 직접 읽기 8개, 나머지 495개로 구성된다. 세 단계의 합산 시간은 약 19분 32초다. 설치 파일 시험은 재시도 없이 통과했다. 실제 도구 버전 조회도 별도로 확인했다(Node v24.22.0, FFmpeg n9.0.2-12-gc867e13549, melt 7.41.0).
- 추가 로그 확인에서 이름 필터를 좁게 지정했을 때 `engine.test.mjs`가 초기화되지 않은 컨텍스트를 정리하려 했고, 시험 서버 4개가 남아 해당 자식 프로세스만 중단했다. 이때 합산 실패 5개와 종료 코드 1이 로그에 기록됐다. 해당 파일들의 시험도 포함하도록 조건을 넓혀 다시 실행하니 로그 요약은 104개 통과, 종료 코드 0이었다. 이 집계에는 필터로 개별 시험이 선택되지 않은 파일의 Node 실행 결과도 포함된다. 필터 없이 실행한 전체 결과는 위 508개다.
- 생성 금지 검사 `ok: true, findings: []`. 커밋·배포·공개 릴리스 및 실제 사용자 설치·제거는 하지 않았다.

실행한 주요 명령은 다음과 같다.

```powershell
$env:LOCALAPPDATA = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('distill-setup-' + [guid]::NewGuid()))).FullName
$env:NRS_SEPARATION_CACHE=Join-Path $env:LOCALAPPDATA 'sep'
# 재현 당시의 임시 진단 복사본(probe.mjs)은 저장소에 포함하지 않는다.
node --test --test-reporter=spec "$env:LOCALAPPDATA\probe.mjs" tests/p2_direct.test.mjs tests/partial_render.test.mjs tests/render_reuse.test.mjs tests/restore_api.test.mjs tests/review_fixes.test.mjs tests/preview_timebase.test.mjs 2>&1 | Out-File -FilePath "$env:LOCALAPPDATA\probe.log" -Encoding utf8
node --test --test-reporter=spec tests/test_suite.test.mjs
npm.cmd test 2>&1 | Out-File -FilePath "$env:LOCALAPPDATA\full.log" -Encoding utf8
node --test --test-reporter=spec --test-name-pattern="PKG 라이선스" tests/package.test.mjs
node --test --test-reporter=spec tests/test_suite.test.mjs
npm.cmd test 2>&1 | Out-File -FilePath "$env:LOCALAPPDATA\final.log" -Encoding utf8
npm.cmd run test:log -- "$env:LOCALAPPDATA\log-check.log" "--test-name-pattern=PKG |P2-6 |Windows 설치 시험|설치와 일반 시험 집계"
npm.cmd run test:log -- "$env:LOCALAPPDATA\log-confirm.log" "--test-name-pattern=PKG |P2-6 |Windows 설치 시험|설치와 일반 시험 집계|M0-tools|DH 확인|M0-gui|RACE 출력|R1 엔진"
node --input-type=module -e "import {auditRepository} from './engine/safety.mjs'; console.log(auditRepository(process.cwd()))"
git diff --check -- package.json tools/package.mjs tools/test-log.mjs tests/package.test.mjs docs
```

## 세션 2026-12-18 (D-173) — 전체 리뷰 12건과 흔들림 보정 v4

- `wireless-interference` 0.1.10. 실행한 모든 확인용 서버와 시험의 작업 위치는 임시 폴더로 분리했다. E 드라이브의 경로 거부 시험은 문자열 검사만 하고 쓰지 않는다. 사용자 작업 저장본이나 원본 파일을 시험 대상으로 바꾸지 않았다.
- 최초 관련 시험 70개와 설치 시험 5개 통과. 손상된 새 설치의 거부와 기존 설치 유지, 사용자 추가 파일의 별도 보관을 확인했다. 설치 시험은 임시 프로그램 폴더와 시험용 레지스트리 키를 사용했다.
- `tests/review_safety.test.mjs`의 16개는 출력 보호와 복원, 원본 식별, MXF 검사 결과·취소, 한글 요청, 설정, 저장 실패, 오늘 일정, 되돌리기를 확인한다. 인코더와 검증 오류는 제어한 조건에서 재현했고 화면 함수는 Node VM에서 실행했다. `tests/export_range.test.mjs`에서는 실제 FFmpeg·MLT 구간 출력과 보고서만 존재할 때의 경고, 승인 후 새 파일이 생긴 경우를 확인한다.
- 실제 서버에 저장소의 `test-media/PHONE/IMG_0001.MOV`와 `test-media/GOPRO/DCIM/100GOPRO/GX010042.MP4`를 열었다. 첫 클립의 확대 한도만 8에서 21로 변경한 뒤 두 번째 클립은 8을 유지했고 이전 요청은 거부됐다. 두 파일의 SHA-256은 전후 동일했다.
- 같은 MOV의 CH1에 기존 80 Hz 고역 통과 설정을 적용했다. WAV·제거 성분·보고서를 임시 폴더에 새로 저장한 뒤 덮어쓰기로 다시 렌더했다. 두 번 모두 원본 SHA-256이 같고 보고서의 출력 SHA-256이 실제 결과와 일치했다. 보고서의 `no_generation`은 참이었다.
- 첫 구간 출력 시험은 덮어쓰기 확인에 MXF 한 경로만 기대해 실패했다. 확인 대상이 MXF와 보고서를 모두 포함하도록 검증했다. 첫 v4 시험은 자동 검출이 끊기는 경우까지 세로 떨림 감소를 요구해 실패했다. 동일한 100프레임의 보정 계획을 확인한 결과 가로 잔떨림은 0.07 → 0.04 px, 세로는 직접 지정 시 0.66 → 0.54 px, 30프레임 검출 유실 시 0.66 → 0.66 px였다. 두 조건 모두 머리끝 잘림은 0이다. 검출 유실 조건에서는 머리끝 보호 때문에 세로 보정이 제한되는 동작을 따로 검증한다.
- 첫 전체 실행은 506개 중 503개 통과, 3개 실패(23분 25초)였다. 고유 임시 파일 이름을 따라가지 못한 취소 시험은 감시가 남아 해당 자식 프로세스만 종료했다. 시험 전용 폴더에서 실제 채널 파일이 생기는지 확인하고 감시를 항상 닫도록 수정했다. 흔들림 API 시험은 분석이 64% 진행 중일 때 고정 횟수에 걸렸다. 렌더 시험과 같은 60초 정지·전체 10분 상한을 적용했다. 설치 시험은 Windows가 프로세스를 시작하기 전 EPERM으로 거부한 경우에만 최대 두 번 다시 시도한다.
- 별도 회귀 시험은 62개 모두 통과했다. 두 번째 전체 실행은 **506개 중 505개 통과, 1개 실패, 건너뜀 0개**(22분 53초)였다. v4, 흔들림 API, 채널 쓰기 중 취소, 구간 출력은 통과했다. 병렬 실행의 설치 시험에서 재설치 시점에 `spawnSync setup-test.exe EPERM`이 반복됐다. 자식 프로세스 번호는 0이었다. 직후 동일한 설치 묶음을 단독 재실행한 결과 **5개 모두 통과**(45.8초)했다. 모든 개별 시험에서 통과를 확인했지만 전체 명령의 종료 코드는 1이다. 병렬 실행 조건에서 발생한 Windows의 실행 거부 원인 확인이 남았다.
- 생성 금지 검사 결과 `ok: true, findings: []`. `git diff --check` 통과. 음성 처리와 흔들림 보정 알고리즘 파일의 변경 없음.
- 실제 방송사 인제스트, 배포용 설치·제거, 물리적인 카드 재장착, 전원 차단 및 브라우저 화면 수동 시험은 하지 않았다. 공개 배포하지 않았다.

주요 명령은 다음과 같다. 실제 미디어 서버 확인은 Node 표준 입력으로 실행했다. 로그는 `$env:LOCALAPPDATA` 임시 폴더에서 확인했다.

```powershell
$env:LOCALAPPDATA = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('distill-review-' + [guid]::NewGuid()))).FullName
$env:NRS_SEPARATION_CACHE=Join-Path $env:LOCALAPPDATA 'sep'
node --test --test-concurrency=2 --test-reporter=spec tests/audio_workflow.test.mjs tests/ensure_dir.test.mjs tests/export_range.test.mjs tests/export_popup.test.mjs tests/source_links.test.mjs tests/today_export.test.mjs tests/work_store.test.mjs tests/workspace.test.mjs tests/render_reuse.test.mjs tests/render_prep.test.mjs tests/restore_api.test.mjs tests/seq_ops.test.mjs tests/sequence.test.mjs
node --test --test-reporter=spec tests/package.test.mjs
node --test --test-reporter=spec tests/review_safety.test.mjs
node --test --test-reporter=spec --test-name-pattern=D173 tests/integration_d081.test.mjs
node --test --test-reporter=spec tests/export_range.test.mjs tests/review_safety.test.mjs
node --input-type=module
npm.cmd test 2>&1 | Out-File -FilePath "$env:LOCALAPPDATA\full.log" -Encoding utf8
node --test --test-concurrency=2 --test-reporter=spec tests/review_safety.test.mjs tests/export_range.test.mjs tests/export_popup.test.mjs tests/work_store.test.mjs tests/audio_workflow.test.mjs tests/restore_api.test.mjs tests/review_fixes.test.mjs
npm.cmd test 2>&1 | Out-File -FilePath "$env:LOCALAPPDATA\final.log" -Encoding utf8
node --test --test-reporter=spec tests/package.test.mjs 2>&1 | Out-File -FilePath "$env:LOCALAPPDATA\pkgfinal.log" -Encoding utf8
node --input-type=module -e "import {auditRepository} from './engine/safety.mjs'; console.log(auditRepository(process.cwd()))"
git diff --check -- app engine docs tools tests 사용설명서.md
```

## 세션 2026-12-18 (D-172) — 음성 복구 설정, 비교 청취와 단독 MXF

- 브랜치 `wireless-interference`, 0.1.10. 확인용 서비스는 로컬 임의 포트와 임시 작업 폴더에서 실행했다. E: 카드와 사용자 작업 저장소는 사용하지 않았다.
- 새 시험 `tests/audio_workflow.test.mjs`는 화면의 이벤트 처리 코드를 Node VM에서 실행하고 실제 복구 서버에 설정을 보낸다. 클립 전환·복귀·삭제, 채널 전환, 수동 조정, 이전 상태 응답, 적용 실패, 연속 저장, 모노, 초기화, 강조 전환, 수동 구간 보존, 예전 채널 대체 해제, 단독 MXF 구간, 채널별 비교를 검사한다. 응답 순서와 제안값이 고정돼야 하는 시험은 소리 나누기 응답을 모의했다. 일반 자동 복구는 엔진을 직접 호출했다.
- 별도 실측은 저장소의 `test-media/PHONE/IMG_0001.MOV`를 사용했다. 앞 5초를 CH2 +6dB로 미리듣기 처리했다. 전체 측정값 −3.9dB와 별개로 CH1은 0dB, CH2는 −6dB였다. `measure=false`, `true`, `'match'`의 채널당 240,000개 표본이 동일했다. 4채널 회귀 시험에서도 [0, −6, 0, 0]dB였다.
- 같은 MOV의 CH1 앞 7초를 임시 모노 WAV로 추출했다. 실제 소리 나누기 엔진과 화면 함수, 로컬 API를 연결해 자동 복구 후 CH1 선택·설정 저장·미리듣기 활성, 음성만 강조 전환, 초기화 후 처리 비활성을 확인했다. MOV와 WAV의 전후 SHA-256이 각각 일치했다. MOV 해시는 `4d96f79053f0895c2475ccfec5c33b415645cdd01a8f3680a3dcb524ceed42dc`다.
- 같은 녹음의 크기를 1, ½, ¼, ⅛로 구분한 임시 4채널 자료를 만들었다. 단독 출력 화면 함수 → `restoredShot` → `clipChannels` → MLT → MXF 인코딩·마무리 → `verifyExport` → FFmpeg 디코드 순으로 확인했다. 첫 30프레임의 두 트랙 차이는 −6.02dB(CH1·CH2), CH2를 제외한 뒤 30프레임은 −18.06dB(CH1·CH4)였다. 두 파일 모두 검증 통과, 입력 MOV 해시 일치. 기존 트랙 배치 규칙을 유지했다.
- 원본 음성 처리·분리·자동 제안 알고리즘 변경 없음. 정적 검사 결과 `ok=true`, 지적 0건. 실제 화면에서 수동 청취, 실물 P2 카드와 송출 시스템, 설치본 검증은 하지 않았다. 별도 품질 시험은 수정 전 3/8 통과로 종전 분리 설정과 헤드룸 측정 관련 5개 미통과가 있었고 이번 수정에서는 다시 실행하지 않았다.

### 시험 결과

- 신규 11개를 포함한 관련 시험 31/31 통과. 기존 시험만 실행한 첫 전체 시험은 477/478 통과(21분 48초). P2-6에서 영상 구간 대기열이 240초 안에 비지 않았다. 같은 파일만 다시 실행해 8/8 통과했다. P2-6은 3.6초 걸렸다.
- 최종 코드로 다시 실행한 전체 시험은 488/489 통과(16분 37초). P2-6은 통과했다. 유일한 실패는 `tests/package.test.mjs:156`의 임시 설치 파일 실행에서 발생한 Windows `EPERM`이다. 설치 관련 시험만 재실행해 5/5 통과했다. 두 번의 전체 시험 모두 건너뜀 0개다. 시간 제한과 판정 기준은 바꾸지 않았다.
- 모든 항목이 적어도 한 번 통과했지만, 전체를 한 번에 통과한 실행은 없었다. 대기 시간 초과와 실행 권한 오류의 정확한 원인은 확인하지 못했다.

주요 실행 명령은 다음과 같다.

```powershell
$d = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('distill-seven-' + [guid]::NewGuid()))).FullName
$env:LOCALAPPDATA = $d
node --check app/public/restore.js
node --check app/public/seq.js
npm.cmd test 2>&1 | Out-File -LiteralPath "$d\npm-test.log" -Encoding utf8
node --test --test-reporter=spec tests/p2_direct.test.mjs 2>&1 | Out-File -LiteralPath "$d\p2-direct.log" -Encoding utf8
npm.cmd test 2>&1 | Out-File -LiteralPath "$d\npm-final.log" -Encoding utf8
node --test --test-reporter=spec tests/package.test.mjs 2>&1 | Out-File -LiteralPath "$d\package.log" -Encoding utf8
node --test --test-reporter=spec tests/audio_workflow.test.mjs
node --test --test-concurrency=1 --test-reporter=spec tests/audio_workflow.test.mjs tests/channel_pick.test.mjs tests/channels.test.mjs tests/skip_ab.test.mjs tests/voice_review.test.mjs tests/export_popup.test.mjs 2>&1 | Out-File -LiteralPath "$d\regression.log" -Encoding utf8
node --input-type=module -e "import { auditRepository } from './engine/safety.mjs';console.log(JSON.stringify(auditRepository(process.cwd())).slice(0,450))"
git diff --exit-code -- engine/audio.mjs engine/separation.mjs engine/auto.mjs
git diff --check -- app engine docs 사용설명서.md
```

## 세션 2026-12-16 (D-171) — 오늘 일정 내보내기
- 실제 카드(E:, 읽기만) 클립 XML 357개: `Shoot/StartDate`가 모두 UTC(+00:00). 이 PC(Asia/Seoul) 날짜로 바꾼 샷 수: 11-28 46 · 11-30 2 · 12-01 12 · 12-08 1 · 12-09 15 · 12-10 64 · 12-11 23 · 12-13 10 · 12-14 1. 오늘(12-16) 찍은 클립은 없음.
- 새 시험 `tests/today_export.test.mjs`: TODAY-1 UTC → 이 PC 날짜(자정 앞뒤), TODAY-2 한국 시각(UTC 12-15 16:30 → 12-16), TODAY-3 그날 클립만 순서대로·없으면 마지막 촬영일, TODAY-4 단추와 흐름 순서(올리기 → 흔들림 → 모음 → In·Out 전체 → 창, 내보내기 자체는 부르지 않음). 함께 `seq_ops`·`export_popup` 19/19 통과.
- 실제 서버·화면(시험용 데이터 폴더 `data4346`, 1600×813):
  - 오늘(12-16)로 누름: "오늘(12월 16일) 찍은 클립이 카드에 없습니다. 이 카드의 마지막 촬영일은 12월 14일입니다." 타임라인 그대로.
  - 화면 안에서만 '오늘'을 바꿔 끝까지(처음, 측정 캐시 없음): 12-13 → 10개, 흔들림 자른 클립 1개, 모두 스케치, 23초. 12-11 → 타임라인 10개를 바꿀지 묻는 창 글 확인, 23개, 자른 클립 20개, 23초. 12-10 → 64개, 스케치 48개 앞·싱크 16개 뒤, 43분 33초, 약 110초(대부분 싱크 판정 — 카드에서 CH1 읽기). 셋 다 내보내기 창이 In 0 ~ 마지막 프레임으로 떴다(내보내기는 누르지 않음).
  - 두 번째(측정이 남아 있음): 12-13이 0.2초.
  - Ctrl+Z: 흔들림 자르기 → 올리기 이전(64개 78,327프레임)으로 단계별로 돌아옴.
  - 카드에 새로 쓴 파일 없음(최근 2시간 안에 바뀐 파일 0개).
- 전체 `npm test`: 477/478 — 실패 1개는 지난번과 같은 PKG 설치 파일 시험(세 번째 설치에서 시험용 설치 파일 실행이 `spawnSync … EPERM`, 254초, 이번 변경과 무관).
- 설치 파일 `DISTILL Setup 0.1.10-509c2a6.exe`(`--verify --installer`): 파일 4766개·649MB 해시 일치, 포함된 node로 서버 실행, 음성 분리 켜짐, 256MB, SHA-256 `0b7fd15a…1a377cfc`.
- 릴리스 v0.1.10(`DISTILL-Setup.exe`, 커밋 509c2a6, 최신): 보낸 링크(`releases/latest/download/DISTILL-Setup.exe`)로 받아 크기 267,958,784바이트·SHA-256 같음.
- 작업 PC 0.1.9 → 0.1.10(`--auto`, DISTILL이 꺼져 있을 때): 종료 코드 0, 실행 파일 0.1.10.0, 제거 목록 0.1.10, 설치된 seq.js가 저장소와 같음(오늘 일정 내보내기 들어 있음).
- 확인 못 한 것: 실제 '오늘' 찍은 카드(오늘 클립이 없음), 프로그램 창(WebView2)에서의 확인창 모양 — 브라우저로만 봄.

## 세션 2026-12-16 — 사용설명서를 내보내기 창으로, 릴리스 v0.1.9
- **설명서 사진**: 시험용 서버(데이터 폴더 따로, 카드 E: 읽기만)를 머리 없는 Edge(1600×813, 배율 1.25, 화이트)로 띄워 찍음. 클립은 지난 설명서와 같은 무인기 행사 16개. 새로 찍은 곳: 5쪽 편집 화면(머리줄 '☰ 내보내기 목록 3'), 17쪽 복구 렌더, 19쪽 내보내기 창, 20·21쪽 이름 칸·태그, 22쪽 내보내기 목록 창, 10쪽 '4 렌더하기' 카드. 미리보기의 사람 그림은 흐리게(D-161처럼 얼굴이 보이지 않게). 17쪽의 저장 경로는 임시 폴더라 화면 글자만 `D:\`로 바꿔 찍음. 설명 상자·강조 테두리 위치는 화면 요소의 실제 위치를 재서 맞추고, 바뀐 슬라이드를 PNG로 내보내 하나씩 확인.
- 글: 6쪽 F11 '내보내기 창', 10쪽 '다 되면 Home에서 I, End에서 O를 누르고 "내보내기"로 저장', 19쪽 'I와 O를 둘 다 잡아야 이 창이 열립니다'·'목록에 추가', 22쪽 '여러 구간 모아 저장하기'. `사용설명서.md`에도 전체 저장 방법과 '내보내기 창이 안 떠요' 한 줄. PDF 23장(`tools/make_manual.ps1`).
- Home → I → End → O: In 0 · Out 2350 = 타임라인 전체(2351프레임)와 같음(실제 화면에서 키 입력).
- **복구 클립 렌더를 창에서 끝까지**(어제 확인 못 한 것): 01202H 흔들림 보정 → '렌더하고 타임라인에 넣기' → 창의 '렌더' → MXF 파일 완료(9초), 검증 통과 20개 항목, 원본 변경 없음(SHA-256 동일), '편집 타임라인 클립에 넣기 (1개)' 나옴.
- 본 것: 창 높이가 화면보다 크면(1600×813) 복구 클립 쪽은 '렌더' 단추가 창 아래로 내려가 창을 내려야 보인다(편집 타임라인 쪽은 '바로 내보내기'까지 보임). 고치지는 않음.
- 전체 `npm test`(커밋 4a41d5c): 473/474(18분). 실패 1개는 PKG 설치 파일 시험의 세 번째 설치에서 시험용 설치 파일 실행이 `spawnSync … EPERM`(같은 파일을 두 번 실행한 뒤, 243초 걸림 — 예전에 백신이 파일 단위로 막던 모양). 그 파일만 다시 돌려 5/5 통과(16초).
- 설치 파일 `DISTILL Setup 0.1.9-4a41d5c.exe`(`--verify --installer`): 파일 4766개·649MB 해시 일치, 포함된 node로 서버 실행, 음성 분리 켜짐, 256MB, SHA-256 `45661536…5e87c5652`. 안의 사용설명서 PDF = 새 PDF(해시 같음).
- 릴리스 v0.1.9(`DISTILL-Setup.exe`, 커밋 4a41d5c, 최신): 보낸 링크(`releases/latest/download/DISTILL-Setup.exe`)로 로그인 없이 받아 크기 267,956,736바이트·SHA-256 같음.
- 작업 PC 설치: DISTILL이 켜져 있어 설치 프로그램이 멈춤(종료 코드 1, 아무것도 바꾸지 않음). 끈 뒤 다시.

## 세션 2026-12-15 (D-169) — 내보내기를 창으로, 내보내기 목록 창
- 새 시험 `tests/export_popup.test.mjs`: POPUP-1 내보내기 화면 없음·설정/대상/출력 칸이 모두 내보내기 창 안·id 중복 없음, POPUP-2 목록은 따로 된 창·머리줄 편집·복구 바로 옆 단추, POPUP-3 목록에 추가 → 창 닫힘·바로 내보내기는 닫지 않음·모두 내보내기 = 남은 것 전부, POPUP-4 내보내기 단추·F11·Alt+3·렌더하고 타임라인에 넣기·예전 `setMode('export')`가 모두 같은 창(복구 화면이면 복구 클립). 4/4.
- 고친 시험: `export_eta` POOL-1(F11 창의 따로 된 풀취재 칸이 없어짐), `layout_store` LAYOUT-6·7(없어진 내보내기 화면의 칸 크기 xl·xc와 손잡이·고정 id).
- 전체 `npm test`(고치기 전): 471/473 — 실패 2개가 위 LAYOUT-6·7. 고친 뒤 화면 관련 시험 5개 파일 29/29 통과.
- 실제 서버·화면(시험용 데이터 폴더, 카드 E: 읽기만, 저장 위치는 임시 폴더): F11·내보내기 단추 → 창. 2초 구간 둘을 '목록에 추가'(누를 때마다 창이 닫히고 머리줄 '☰ 내보내기 목록'에 1 → 2) → 목록 창에서 모두 내보내기 → 차례대로 7초·5초, 둘 다 검증 통과, MXF 2개·보고서 2개 생김. 세 번째 구간 '바로 내보내기' → 창에 진행 막대·남은 시간·중지, 6초 뒤 완료. 복구 화면에서 F11 · '렌더하고 타임라인에 넣기' · Alt+3 → 복구 클립 쪽(렌더 단추). 대상 바꾸기 단추로 편집 타임라인 쪽. 다크·화이트 모두 확인, 스크립트 오류 없음.
- D-170 In·Out 없으면 반응 없음: POPUP-5 추가(구간 판단이 In·Out 둘 다·창을 열기 전에 알림 없이 돌아감·단추 잠김), `export_popup` 5/5. 실제 화면에서 키보드로 X(지움) → F11·내보내기 단추: 창 안 열림, I만 → F11: 안 열림, I·→10프레임·O → F11: 창 열림(00:00:00:00 ~ 00:00:00:10, 바로 내보내기 눌림). 스크립트 오류 없음.
- 확인 못 한 것: 복구 클립 렌더를 창에서 끝까지 돌리기(코드는 예전 화면 그대로 옮김), 작업 PC 설치(0.1.9는 만들지 않음).

### 0.1.9 설치 확인(2026-12-15)
- `node tools/package.mjs --verify --installer`(커밋 d6b4adc): 파일 4766개·648MB, 해시 일치, 포함된 node로 서버 실행, 음성 분리 켜짐. 설치 파일 255MB, SHA-256 `3c73918d…15f66283`.
- 작업 PC 0.1.8 → 0.1.9(`--auto`, DISTILL이 꺼져 있을 때): 종료 코드 0, 설치된 파일 4766/4766 해시 일치(내보내기 목록 창·In·Out 판단 들어 있음), 실행 파일 0.1.9.0, 제거 목록 0.1.9. 데이터 폴더의 파일 8개 설치 전후 같음, 폴더 수 12/12. 바탕 화면 아이콘 둘 그대로.
- GitHub 릴리스는 올리지 않음(배포본 0.1.4 그대로).

## 세션 2026-12-15 (D-168) — 내보내기 빠르게 + DC 10비트·교차 스캔
- 잰 원인(이 노트북 i7-4720HQ, 실제 카드 E: 읽기만): 클립마다 차례로 ffprobe(62번, 약 30초) · melt가 타임라인을 열며 조각을 모두 열어 봄(첫 프레임까지 74~83초 → `avformat-novalidate` 3.4~3.7초, 음성 2,000프레임·영상 30프레임 바이트 같음) · melt 인코드 초당 24.8프레임 · 마무리 120초·검증 42초·SHA-256 약 40초.
- 빠른 출력 만들며 잡은 것(실측): `-ss`만 쓰면 한 프레임 앞이 나옴 → `-copyts`+반 프레임 경계 · `trim`은 파일 마지막 프레임을 떨어뜨림(1,048 → 1,047) → `select` · 서버를 거쳐 원시 프레임을 넘기면 8~16% 느림 → 해독기 출력을 인코더 입력에 직접 · 원시 프레임에 색 표시가 없으면 ffmpeg가 출력 색 표시에 맞춘다며 색을 바꿈(PSNR 22dB) → 표시만 붙임 · 색 공간 표시 없는 원본은 melt가 짐작해 색을 바꿈 → 그런 원본은 melt로 · AVC-Intra 기본 프레임 스레드 해독은 CPU 프레임당 약 30ms(슬라이스 4개는 약 5ms).
- 새 시험 `tests/fast_export.test.mjs`(카드와 같은 AVC-Intra 50 1440×1080 10bit TFF, 전체 범위 꼬리표·BT.709): FAST-1 원본 판정·조각 계획·해독기 인수, FAST-2 같은 타임라인 melt 출력과 비교(프레임 위치·밝기 PSNR 최저 48.2dB 평균 49.9dB·음성 두 트랙 표본까지 같음·검증 DC 10·교차 스캔·TFF), FAST-3 해독기 프레임 모자람 → 실패, FAST-4 취소, FAST-5 novalidate, FAST-6 melt 음성이 시작 못 하면 멈추지 않고 실패. 6/6 통과.
- `export_range`(실제 서버로 구간 2개 출력): 원본에 BT.709 표시 → 서버가 빠른 출력을 쓰는지(`renderer.used`), In·Out 프레임 위치, 보고서의 SHA-256이 뒤에서 채워지는지 확인. `export_preset`: melt 출력도 DC 10·교차 스캔 검증 통과(사용자 프로그레시브 프리셋은 지그재그).
- 실제 카드 41분 타임라인(74,021프레임, 조각 63개, 빠른 출력 모듈로 직접): 인코드 2,394초(초당 30.9프레임, 처음 35 → 뜨거워지며 31) < 클립 2,470초, 첫 프레임 0.8초, 검증 1.9초 모두 통과, 16.0GB. 같은 타임라인 첫 300프레임 melt 출력과: 같은 위치 PSNR 45.8dB(한 프레임 밀리면 26.8dB), 음성 두 채널 표본까지 같음. 시험 출력은 지움.
- 전체 `npm test`: 468/469(20분). 실패 1개는 RANGE-4 — 보고서의 `renderer.used`가 `true`로 덮이던 서버 버그(시험이 잡음). 고친 뒤 `export_range` 4/4 통과(RANGE-4 25.5초 → 15.8초, 서버가 빠른 출력을 씀).
- 확인 못 한 것: 화면에서 '내보내기'를 눌러 실제 카드 41분을 끝까지(모듈로 직접 돌림, 서버 흐름은 export_range로 확인). 작업 PC 설치.

### 0.1.8 설치 확인(2026-12-15)
- `node tools/package.mjs --verify --installer`(커밋 80ff0ef): 파일 4766개·648MB, 해시 일치, 포함된 node로 서버 실행, 음성 분리 켜짐. 설치 파일 255MB, SHA-256 `7c6cfaad…79fafca4`.
- 작업 PC 0.1.7 → 0.1.8(`--auto`, DISTILL이 꺼져 있을 때): 종료 코드 0, 설치된 파일 4766/4766 해시 일치(`fast_export.mjs`·`avformat-novalidate` 들어 있음), 실행 파일 0.1.8.0, 제거 목록 0.1.8. 데이터 폴더의 파일 7개 설치 전후 같음, 폴더 수 10/10.
- GitHub 릴리스는 올리지 않음(배포본 0.1.4 그대로).

## 세션 2026-12-15 (D-167) — 드라이브 맨 위 저장 위치
- 재현: 이 PC의 Node 24에서 `fs.mkdirSync('C:\\', {recursive:true})`·`'D:\\'` 모두 EPERM(비동기도 같음). `D:\하위 폴더`는 만들어짐. subst로 만든 드라이브 맨 위는 EPERM이 나지 않아 시험에 쓸 수 없음.
- 새 시험 `tests/ensure_dir.test.mjs`: 실제 `C:\`에서 mkdir은 EPERM·`ensureDir`은 통과, 여러 단계 만들기·같은 이름의 파일이면 오류, 출력·복구 프로젝트 저장이 `ensureDir`을 씀. `export_range`(실제 서버로 MXF 출력)·`engine`과 함께 36/36 통과.
- 전체 `npm test`(커밋 c43b1c0): 463/463 통과(17분).
- 확인 못 한 것: `D:\`에 실제로 MXF를 출력해 보기(사용자 드라이브 맨 위에 시험 파일을 쓰지 않음) — 사용자 확인 필요.

### 0.1.7 설치 확인(2026-12-15)
- `node tools/package.mjs --verify --installer`(커밋 c43b1c0): 파일 4765개·648MB, 해시 일치, 포함된 node로 서버 실행, 음성 분리 켜짐. 설치 파일 255MB, SHA-256 `0280f09a…254db314`.
- 작업 PC 0.1.6 → 0.1.7(`--auto`, 사용자가 DISTILL을 닫은 뒤): 종료 코드 0, 설치된 파일 4765/4765 해시 일치, 실행 파일 0.1.7.0, 제거 목록 0.1.7. 데이터 폴더의 파일 7개 설치 전후 같음, 폴더 수 10/10.
- GitHub 릴리스는 올리지 않음(배포본 0.1.4 그대로).

## 세션 2026-12-15 (D-166) — 선택창을 PowerShell 없이
- 새 시험(`tests/file_dialog.test.mjs`): spawn이 바로 던지는 EPERM → 백신 알림, 화면의 모든 선택창이 `nrsPick`을 거치고 창 프로그램은 PowerShell을 띄우지 않음·미디어 필터가 서버 쪽과 같음, `nrsPick` 주고받기(폴더·여러 파일·취소·오류·창이 없을 때 서버 길). 파일 7/7 통과.
- 창 프로그램: `compileLauncher`로 컴파일 통과.
- 전체 `npm test`: 459/460 통과(18분). 실패 1개는 P2-7(미리 만들기를 멈추는 시점, 이번 변경과 무관) — 그 파일만 다시 돌려 8/8 통과. 부하가 클 때의 시간 문제로 본다.
- 실제 창(새로 컴파일한 DISTILL.exe, 시험용 데이터 폴더, 설치된 runtime 연결): 내보내기 → '폴더 선택...' → '저장할 폴더 선택' 창이 DISTILL 창 앞에 바탕 화면에서 열림 → '이 폴더 선택' → "저장 위치를 바꿨습니다", 시험 설정에 저장됨. 다시 열어 취소 → 그대로. 파일 서랍 '파일...' → '미디어 파일 열기'(DISTILL 창 소유, 미디어 필터) → 취소. 그동안 `-EncodedCommand` PowerShell 0개, V3 알림 없음.
- 확인 못 한 것: 다른 폴더로 옮겨 고르기(시험 도구가 선택창의 주소 칸 입력을 막음 — 시작 폴더를 그대로 고름), 복구 '새로'·톤 맞추기 기준 파일은 같은 길이라 따로 누르지 않음, 설치한 0.1.6에서 실제로 눌러 보기(사용자 확인 필요).

### 0.1.6 설치 확인(2026-12-15)
- `node tools/package.mjs --verify --installer`(커밋 8040ceb): 파일 4764개·648MB, 해시 일치, 포함된 node로 서버 실행, 음성 분리 켜짐. 설치 파일 255MB, SHA-256 `30465451…54b522f67`.
- 작업 PC 0.1.5 → 0.1.6(`--auto`, 사용자가 DISTILL을 닫은 뒤): 종료 코드 0, 설치된 파일 4764/4764 해시 일치, 실행 파일 0.1.6.0, 제거 목록 0.1.6, 설치된 화면에 pick.js 있음. 설정(settings·theme 등) 그대로, 데이터 폴더 수 10/10. 작업 기록(work-session·restore-session)은 사용자가 '저장하고 종료'로 닫으며 바뀐 것.
- GitHub 릴리스는 올리지 않음(배포본 0.1.4 그대로).

## 세션 2026-12-14 (D-165) — 종료할 때 저장 묻기·다시 켜도 이어지기
- 새 시험: `tests/work_store.test.mjs` 4개(저장본·다른 포트·옛 버전·실제 서버를 끄고 켜기), `source_links` LINK-BARE(길이가 다르거나 두 카드에 있으면 잇지 않음), `workspace` 렌더 중 종료.
- 전체 `npm test`: 457/457 통과. 시험 도중 종료 저장의 시각 처리 한 줄(server.mjs)을 고쳐 `work_store` 4개는 따로 다시 돌림.
- 실제 P2 카드(E:, 읽기만): 사용자 타임라인의 사본 173개에서 이름표를 뺀 것 → 켠 뒤 약 4초에 모두 초록. 서버를 강제로 끄고 다른 포트로 켜도 173개·초록. 저장하고 종료 → In/Out·재생 위치까지 이어짐. 저장 안 하고 종료 → 두 포트 모두 빈 화면, 화면 색은 그대로.
- 실제 프로그램 창(새로 컴파일, 시험용 데이터 폴더, 카드 클립 20개): X → 묻는 창, 취소 → 그대로, X를 거듭 눌러도 열려 있음, 저장/저장 안 함 → 창과 서버가 닫힘(코드 0), 할 일이 없을 때 X → 바로 닫힘.
- 확인 못 한 것: 출력(내보내기) 중 실제 창에서의 종료, Windows 종료 때, 화면이 멈췄을 때의 물음. PPT·PDF 설명서에는 아직 넣지 않음.

### 0.1.5 설치 확인(2026-12-15)
- `node tools/package.mjs --verify --installer`: 파일 4763개 해시 일치, 포함된 node로 서버 실행 확인. 설치 파일 255MB, SHA-256 `d5156d18…a51b098`.
- 작업 PC에 `--auto`로 설치: 종료 코드 0, 설치된 파일 4763/4763 해시 일치, 실행 파일 0.1.5.0, 제거 목록 0.1.5. 설정 파일 5개는 설치 전후 같음, 데이터 폴더 수 10/10 그대로.
- GitHub 릴리스는 올리지 않음(배포본 0.1.4 그대로).

## 세션 2026-12-14 (D-164) — 시작 로고·눈금 커서·없는 폴더 안내·설명서 새 화면(0.1.4)
- 전체 `npm test` 단독 실행: 451/451 통과(19분). 처음에는 사용자 시연 때문에 도중에 멈췄고, 릴리스한 뒤 같은 코드로 처음부터 다시 돌렸다.
- 실제 P2 카드(E:, 읽기만, 앞뒤 파일 목록 1780줄이 같음): 클립이 초록, 구간 없이 모음 = 전체(스케치 4·싱크 2), 구간 모음 = 안의 스케치 2·싱크 1만 순서가 바뀌고 걸친 클립 1개는 그대로, CH1 파형과 '소리 없음'.
- 실제 카드의 클립 하나를 흔들림 보정 → 렌더 → MXF: 검증 17개 항목 통과, 타임라인에 되돌려 넣기까지.
- 없는 폴더(X:\CONTENTS): 새 안내가 나오고, 카드 폴더로 바꾸면 174개가 나옴.
- 시작 로고: 실제 프로그램 창에서 다크·화이트 확인.
- 사용설명서: 바뀐 14쪽을 그림으로 뽑아 확인, PDF 다시 만듦(23장).
- 설치 파일(커밋 4ee0534): 파일 4761개·648MB, 해시 일치, 서버 실행, 음성 분리 켜짐 → 255MB, SHA-256 f34d111a4b1b7a0bf8a21ebd2a83497d47c8045aced2611c9e4f500219a878a6.
- 작업 PC 0.1.3 → 0.1.4: 4761개 해시 일치, 설정 파일 5개·작업 폴더 10개 그대로. 릴리스 v0.1.4를 링크로 로그인 없이 받아 해시가 같음.
- 확인 못 한 것: 실제 카드를 손으로 뺐다 꽂는 것, 다른 PC에서의 설치.

## 세션 2026-12-14 (D-163) — 연결 색·구간 모음·채널 파형·패널 크기·전체 화면·내보내기 화면(0.1.3)
- 새 시험: `tests/source_links.test.mjs` 6개(카드 뺌·다시 꽂음·같은 이름 클립이 든 다른 카드·다시 켠 뒤 자동 연결·일반 파일 크기·드라이브 글자·보내는 중 읽기 실패), `tests/channel_wave.test.mjs` 2개(소리가 시작하는 프레임, 무음, 이어진 조각, 여러 채널, 복구 결과의 구간·늦춤, 카드 없음 = 오류), `clip_kind` KIND-4(In~Out 안에서만)·KIND-5, `layout_store` LAYOUT-6(패널 크기).
- 전체 `npm test` 단독 실행: 451/451 통과(17분).
- 화면 확인은 시험용 P2 카드 두 장(합성 영상, AVC-Intra)을 만들어 가상 드라이브로 꽂고 빼며 했다. 실제 카드는 이 세션에 꽂혀 있지 않았다.
  - 카드를 빼면 약 2초 뒤 네 클립이 붉게, 다른 드라이브 글자로 꽂으면 초록으로 저절로 돌아옴.
  - 찾은 문제: 같은 자리에 첫 클립 이름이 같은 다른 카드를 꽂으면 색은 붉은데 모니터·파형은 그 카드의 것을 보였다 → 서버에서 막음. 고친 뒤 영상·그림 404, 파형·출력 거절 확인.
  - In~Out(2~4번 클립)에서 모음: 1번은 그대로, 2·4·3 순서. 그 타임라인을 출력해 검증 통과, 프레임을 뽑아 순서가 같은 것 확인.
  - 복구 탭: 클립을 바꿔 열고 0.06~0.15초에 V1이 새 클립 그림('여는 중…'), 개요가 오면 교체.
  - 패널 경계 8곳 모두 끌림·저장. 1600×950과 1100×700, 다크·화이트.
- 전체 화면은 실제 프로그램(WebView2 창, 시험용 데이터 폴더)에서 확인: 두 번 누르면 창이 1920×1080 전체를 테두리 없이 채움, → 키로 프레임 이동, Esc와 다시 두 번 누르기로 원래 창으로.
- 사용설명서 PPT의 5·9·10·18쪽 글을 고치고 그림으로 뽑아 확인. 화면 사진은 예전 색(주황) 그대로다.
- 설치 파일 `node tools/package.mjs --verify --installer --out dist/v0.1.3-build`(커밋 a59d94f, 커밋 안 된 변경 없음): 파일 4761개·648MB, 해시 일치, 서버 실행, 음성 분리 켜짐 → 255MB, SHA-256 b6f6205883bc26d29cc3d01da0d8638176a1f84192f9e325c0bbb83f111548ad.
- 작업 PC에 덮어 설치(0.1.2 → 0.1.3): 4761개 해시 일치, 설정 파일 5개와 작업 폴더 수 그대로. 릴리스 v0.1.3에 올린 뒤 팀원 링크로 로그인 없이 받아 해시가 같음.
- 확인 못 한 것: 실제 P2 카드·리더기를 뺐다 꽂는 것, 작업 PC에 설치된 프로그램 창 열기, 화면 배율이 다른 모니터 여러 대에서의 전체 화면.

## 세션 2026-12-14 (D-161 + D-162) — 0.1.2 설치 파일, 작업 PC 업데이트
- 두 변경을 합친 최종 코드로 `npm test` 단독 실행: 440/440 통과(18분). EDGE-6도 통과 — 앞의 시간 초과는 전체 시험 두 개가 동시에 돌 때만 났다.
- `node tools/package.mjs --out dist/v0.1.2-build --verify --installer`(커밋 60698a9 + 커밋 안 된 D-162): 파일 4759개·648MB, 해시 일치, 서버 실행, 음성 분리 켜짐 → `dist/DISTILL Setup 0.1.2.exe` 255MB, SHA-256 66fc59e79872c414b15390f317ea3577383080fdbb70e7bab47dd79e167dff38.
- 작업 PC에 덮어 설치(`--auto`): 0.1.1 → 0.1.2, 설치된 파일 4759개 해시 일치, 설치 폴더의 node로 서버 실행 확인(데이터는 임시 폴더), 바탕 화면 아이콘 둘. 설정 파일 3개는 해시가 같고, 샷·타임라인·복구 폴더의 파일 수도 전과 같음.
- 공개본: 커밋 951e3ee(커밋 안 된 변경 없음)로 다시 만듦 — 시험한 앞의 것과 다른 파일은 `DISTILL.exe`와 `배포본_안내.txt`뿐(만든 시각). SHA-256 a74baffd3879b280fe8251bff8cf38c7e09569f154bcf9ac4f0691b86a9b825b. 릴리스 v0.1.2에 올린 뒤 팀원 링크로 로그인 없이 받아 해시가 같음. 작업 PC에 다시 설치해 4759개 해시 일치·서버 실행 확인.
- 확인 못 한 것: 설치된 프로그램 창은 열어 보지 않음(처음 켤 때 한 번 뜨는 설명서를 사용자에게 남겨 둠).

## 세션 2026-12-14 (D-161) — 사용설명서 PDF·첫 실행·바탕 화면 아이콘(0.1.2)
- `node --test tests/package.test.mjs tests/windows_hide.test.mjs tests/app_window.test.mjs` 11/11: 설명서 PDF가 없거나 PPT보다 오래되면 거부, 배포본에 PDF가 들어감, 바탕 화면 바로 가기가 설치 폴더의 PDF를 가리킴, 제거하면 함께 지워짐.
- PDF 23장: 처음 만든 것을 전부 그림으로 뽑아 확인. 그 뒤 3쪽 글을 줄여 다시 만들고 3쪽만 다시 봄. 사진 29장을 모두 살펴 얼굴이 보이는 세 곳을 모자이크. 작성자 정보 비어 있음.
- 설치 파일 `node tools/package.mjs --verify --installer --out dist/v0.1.2-build`(커밋 bb37176 + 커밋 안 된 변경): 파일 4758개·648MB, 해시 일치, 서버 실행, 음성 분리 켜짐 → 255MB, SHA-256 036a31f15abcfe818673e8a65c262196dfb9b19e365f9d8ee7342698bcb64033.
- 시험 폴더(한글·빈칸 경로, NRS_SETUP_TEST_ROOT)에 설치: 해시 4758개 일치, 바탕 화면에 DISTILL·DISTILL 사용설명서. 첫 실행에서 Acrobat Reader로 설명서가 앞에 뜸, 프로그램을 꺼도 설명서는 남음, 두 번째 실행에서는 열리지 않음, 끈 뒤 남는 프로세스 없음. 제거 명령 뒤 폴더·아이콘·등록 모두 없음.
- 전체 `npm test`: 437/437 통과(커밋 60698a9 뒤에 끝남). 영상·음성 처리 코드는 바꾸지 않음.
- 확인 못 한 것: 다른 PC 설치, Acrobat이 아닌 프로그램(브라우저 등)으로 PDF가 열리는 PC, WebView2가 없는 PC의 첫 실행.

## 세션 2026-12-14 (D-162) — 소리 없는 CH5 이후 음성 줄 숨기기
- 새 시험 `node --test tests/channel_sound.test.mjs` 3/3: P2·스트림 여럿·한 스트림 여러 채널에서 소리 있는 채널만 찾기, 0.2초짜리 소리도 찾음, 쉬익 소리는 없음으로, 이어진 클립의 뒤 조각, 카드를 뺐거나 못 읽으면 오류, 잰 값 다시 쓰기, 보일 줄 고르기.
- 실제 화면(시험 서버 4343, E: P2 카드 173클립, 읽기만): 4채널 1개 + 8채널 무음 3개(017933·018665·01871I) → A1~A4만. 여기에 CH7에만 소리가 있는 시험용 8채널 MOV를 더하면(8채널은 018506·0188FC로 바꿈) A7 줄만 더 나옴.
- 재는 시간: 클립 하나(CH5~CH8) 2.4~2.8초 → 네 채널을 함께 읽게 고쳐 0.6초. 처음 한 번만 잰다.
- 원본 확인: AJ-HPM200E 클립 10개의 8채널 모두 최대 −91dB(ffmpeg volumedetect, 측정 바닥).
- 전체 `npm test` 441개 중 439 통과, 2 실패: `edge_shake` EDGE-6(4분 시간 초과)과 그 시험의 임시 폴더 지우기. 따로 다시 돌려 6/6 통과. 전체를 한꺼번에 돌릴 때의 시간 초과로 보임.
- 확인 못 한 것: 실제 XDCAM 8채널 파일.

## 세션 2026-12-13 (D-160) — 예상 남은 시간·풀취재·복구 순서(0.1.1)
- 새 시험 `node --test tests/export_eta.test.mjs` 6/6: 남은 시간(3초 전 모름·일정·느려짐·멈춤·단계 바뀜), 끊겨 온 melt 진행 글, 출력 하나·여러 구간 합계, 복구 렌더의 검증 시간, 풀취재 파일 이름, 파일 서랍 표시. `tests/export_range.test.mjs` 4/4(구간마다 프레임 수·남은 시간).
- 실제 화면(시험 서버, E: P2 카드, 읽기만)에서 예상과 실제:
  - 타임라인 전체 16클립 78초: 26초에 '약 1분 30초' → 실제 97초, 80초에 '약 50초' → 실제 43초, 110초에 '약 15초' → 실제 13초.
  - 복구 렌더(흔들림 보정, 121프레임) → MXF: 6초에 '약 35초' → 실제 38초, 24초에 '약 15초' → 실제 20초.
  - 구간 3개(F11): 첫 구간에서 전체 예상이 실제보다 짧게 나와(준비 시간이 빠짐) 고침. 고친 계산은 시험으로만 확인하고 실제 카드로 다시 재지 않음.
- 풀취재: F11 구간 3개와 타임라인 전체 → `20261213 시험_JTBC.mxf` 등, 4개 모두 출력 검증 통과. 끝난 뒤 체크와 취재기자 칸이 비워짐. 켜면 이름 칸이 흐려지고 잠김.
- 복구한 클립이 타임라인에서 초록색·'복구 결과'로 바뀌는 것, 파일 서랍에서 타임라인에 있는 클립이 다시 제 크기로 보이는 것 확인. 콘솔 오류 없음.
- 전체 `npm test` 437개 중 433 통과, 4 실패: `proxy_segments` SEG-8·SEG-9와 임시 폴더 지우기, `restore_api` 흔들림 API(시간 초과·연결 끊김). 예전부터 전체를 한꺼번에 돌릴 때 나던 것. 두 파일을 따로 다시 돌려 10/10·14/14 통과.
- self-test 통과(생성 금지·네트워크 감사 0건).
- 설치 파일 `node tools/package.mjs --verify --installer --out dist/v0.1.1-build`(커밋 c4e580e, 커밋 안 된 변경 없음): 파일 4758개·645MB, 해시 일치, 서버 실행, 음성 분리 켜짐 → 253MB, SHA-256 e2aaf7b179291bf0e6bd701d80aadc3816407e889530410007906e6742e4f7de.
- 시험 폴더(한글·빈칸 경로)에 설치(NRS_SETUP_TEST_ROOT): 해시 4758개 일치, 실제 창 DISTILL 0.1.1.0으로 켜짐, 새 화면(풀취재·흔들림 보정 단추)이 들어 있음, 닫으면 남는 프로세스 없음. 시험 등록은 지움.
- `DISTILL 사용설명서.pptx` 23장: 전부 그림으로 뽑아 눈으로 확인.
- 확인 못 한 것: 다른 PC 설치, 사용자의 실제 작업.

## 세션 2026-12-13 (D-158) — 이름 DISTILL·새 아이콘·다크/화이트 화면·사용설명서
- 새 시험 `node --test tests/theme.test.mjs` 4/4: 두 모드의 색 이름 일치, 쓰는 변수가 모두 있고 canvas에 색을 직접 적지 않음, 글자 대비 4.5 이상, 전환(창이 기억한 값 → 저장값 → 다크, 바꾸면 알림).
- `tests/package.test.mjs` 4/4: 예전 이름 위에 덮어 설치, 예전 바로 가기만 지우기, 사용자 데이터 유지. `windows_hide` 2/2, `app_window` 4/4.
- 실제 화면(시험 서버, E: P2 카드 163클립, 읽기만): 파일 서랍·편집·앞뒤 흔들림·SYNC/SK 모음·F11·음성 복구·흔들림 보정·렌더·내보내기를 화이트로 확인. 다크는 첫 화면·편집·음성 복구. 흔들림 보정 렌더 → MXF 출력 검증 통과(17항목).
- 전체 `npm test` 431개 중 427 통과, 4 실패: `p2_direct` P2-6·`proxy_segments` SEG-8·`restore_api` 흔들림 API는 시간 초과, 하나는 `proxy_segments`의 임시 폴더 지우기. 같은 때 화면 캡처·렌더·파워포인트가 돌아 CPU 100%였다. 따로 다시 돌려 `p2_direct` 8/8, `restore_api` 14/14, `proxy_segments` 10/10.
  - `proxy_segments` SEG-9는 다시 돌릴 때 가끔 실패한다(x-seg-from 0, 기대 45). 이번 변경 전 커밋(586dbc8)에서도 8번 중 1번 같은 실패 → 이번 변경과 무관. 구간 전체가 먼저 만들어지면 전체를 주는 정상 동작과 시험의 두 요청이 겹치는 것으로 추정. 시험은 고치지 않음.
- self-test 통과(생성 금지·네트워크 감사 0건).
- 설치 파일 `node tools/package.mjs --verify --installer --out dist/distill-build`: 파일 4756개·645MB, 해시 일치, 서버 실행, 음성 분리 켜짐 → `dist/DISTILL Setup 0.1.0.exe` 253MB(커밋 586dbc8 + 커밋 안 된 변경), SHA-256 470ae04d176e5f852965f4362c5489b7c6576058c12cb13e2d937bf0f8ede8cc.
- 시험 폴더(한글·빈칸 경로)에 설치(NRS_SETUP_TEST_ROOT, 데이터 폴더도 분리) → 실제 창: 이름·아이콘 DISTILL, 화이트로 바꾸면 제목줄도 밝게, 껐다 켜도 유지, 4310을 막아 4311로 열려도 유지, 4311에서 다크로 바꾼 뒤 4310으로 돌아와도 다크(남은 예전 값에 지지 않음). 닫으면 프로세스 남지 않음. 시험 설치와 등록은 지움.
- 카드 `E:\CONTENTS` 파일 1648개의 이름·크기·수정 시각이 앞뒤로 같음(내용 SHA-256은 따로 재지 않음). 사용자 설정 파일 변화 없음.
- `DISTILL 사용설명서.pptx` 22장: 전부 그림으로 뽑아 눈으로 확인, 글 넘침·카드 겹침 없음.
- 확인 못 한 것: 다른 PC 설치, Windows 10에서의 제목줄 색.

## 세션 2026-12-13 (D-157) — SYNC/SK 모음
- 새 시험 `node --test tests/clip_kind.test.mjs` 3/3: 판정(20초 경계, 험·무음·CH2에만 말소리·이어 붙인 클립·소리 없는 파일, 카드를 뺐을 때 오류, 잰 값 다시 쓰기), 실제 카드 값으로 음성 기준, 모으기(순서·in/out·복구·뺀 채널 그대로).
- 실제 화면(시험 서버, E: P2 카드 163클립, 읽기만): 첫 판정과 모으기 7.6초, 스케치 144·싱크 19(20초 이상이고 CH1 음성이 있는 샷과 같음). Ctrl+Z로 원래 순서와 똑같이, 다시 누르면 같은 결과, 한 번 더 누르면 옮길 것 없음. 커서가 싱크 시작에 있고 I → F11이 싱크 19개만 담은 구간.
- 따로 출력: 스케치·싱크·스케치 순 3클립을 모아 두 구간으로 → 스케치 2개 320프레임, 싱크 1개 1048프레임, 둘 다 출력 검증 통과.
- 카드 음성 폴더의 파일 목록(크기·수정 시각)이 앞뒤로 같음. 파일 내용 SHA-256은 따로 재지 않음.
- 전체 `npm test` 426개 중 424 통과, 2 실패(시간 초과): `p2_direct` P2-6, `restore_api` 흔들림 API. 두 파일을 따로 다시 돌려 8/8·14/14 통과.
- 설치 파일 `node tools/package.mjs --verify --installer --out dist/gather-build`: 파일 4754개·645MB, 해시 일치, 서버 실행, 음성 분리 켜짐 → `dist/뉴스 편집기 설치 0.1.0 (SYNC·SK 모음).exe` 253MB(커밋 ed0a324 + 커밋 안 된 변경), SHA-256 24f5775aaaed07c7c7565539b59b4d6ffb4421d58c2c59742e419322237deef0.
- 시험 폴더(한글·빈칸 경로)에 설치(NRS_SETUP_TEST_ROOT): 해시 4754개 일치, 설치본의 Node·ffmpeg로 카드 163클립 모으기 5.8초(스케치 144·싱크 19), I → 싱크 19개만, 버튼 클릭 뒤 X·←·O·F11 → 스케치 144개만, Ctrl+Z 원래대로, 콘솔 오류 없음. 시험 설치와 등록은 지움.
- 확인 못 한 것: 싱크·스케치 판정이 사용자의 판단과 맞는지, 일반 카메라(휴대폰 등) 실제 파일, 이 설치본의 자체 창(화면은 브라우저로 확인), 다른 PC.

## 세션 2026-12-13 (D-156) — 라이선스 글·소스 안내
- `node --test tests/package.test.mjs` 4/4 통과. 새 시험: 안내 글의 버전 = 고정한 버전, 도구 버전이 다르거나 확인되지 않으면 거부.
- `node tools/package.mjs --verify --installer --out dist/share-build`: 파일 4753개·645MB, 해시 일치, 서버 실행, 음성 분리 켜짐. 설치 파일 253MB(커밋 ed0a324 + 커밋 안 된 변경) → `dist/NewsEditorSetup.exe`, SHA-256 429167f26e545ebdfc85229b1754746fbb1a9d7b372a4c061c1e69915e68dd5d.
- 시험 폴더에 설치(NRS_SETUP_TEST_ROOT): 라이선스 글 4개와 GPL 전문이 있음, 해시 4753개 일치, 설치본 서버 실행·음성 분리 켜짐. self-test 29/29.
- 안내 글의 주소는 이 PC에서 모두 열림(HTTP 200). 전체 `npm test`는 돌리지 않음(포장 코드와 문서만 바뀜). 다른 PC 설치는 확인 못 함.

## 세션 2026-12-13 (D-155) — 설치 파일에 음성 분리 엔진
- 새 시험: 엔진이 켜지지 않을 때 이유 알림(`voice_separation`), 배포본에 고정 해시의 엔진만 들어감·`--no-separation`(`package`).
- 부품 없는 PC 흉내(DLL 이름을 바꾼 사본 실행): 'Visual C++ 2015-2022 재배포 패키지' 안내가 나옴. 실제로 그 부품이 없는 PC에서는 확인 못 함.
- 설치 파일(`뉴스 편집기 설치 0.1.0-ed0a324.exe`, 이어서 라이선스 글까지 든 `NewsEditorSetup.exe`)을 한글·빈칸이 든 시험 폴더에 설치 → 설치본의 Node·ffmpeg만 쓰고 PATH는 Windows 폴더만: 소리 나누기 분석·적용·저장, 흔들림 분석 됨. 저장 결과 CH1 −22.7 → −31.0dB, 고르지 않은 CH2와 영상 스트림은 원본과 같음, 원본 SHA-256 그대로. 실제 창 켜짐·닫힘, 제거 확인.
- 전체 `npm test` 422개 중 418 통과, 4 실패: `p2_direct` 1·`restore_api` 2는 시간 초과, `package` 설치 시험 1은 파일 없음. 같은 때 다른 작업이 같은 폴더의 포장 코드를 고치고 설치 파일을 만들고 있었다(그 영향으로 추정). 세 파일을 따로 다시 돌려 8/8·14/14·4/4 통과.
- 확인 못 한 것: 다른 PC(V3·SmartScreen).

## 세션 2026-12-13 (D-154) — 구간 내보내기(F11)
- 새 시험 `export_range` 4개(`node --test tests/export_range.test.mjs`): ① 구간 계산(한쪽만 있을 때, 타임라인 밖, 클립 경계) ② 같은 샷 조각마다 자기 샷 MLT(고치기 전 코드로 재현: 둘째 조각도 첫 조각의 MLT를 씀) ③ 여러 구간(시작 전 확인 6가지, 하나씩 차례로, 실패하면 다음으로, 중지) ④ 실제 서버·melt·ffprobe: 합성 영상으로 전체 120프레임 + 클립 경계를 걸친 일부 50프레임을 한 번에 → 검증 통과, 일부의 첫·끝 프레임이 전체의 In·Out 프레임과 일치, CH1 음소거는 그 구간에만, 같은 이름 거부, 중지하면 예전 파일 그대로·임시 파일 없음, 원본 SHA-256 그대로.
- 실제 화면(시험 서버, E: P2 카드 클립 4개 — 읽기만): 키보드로 Home·I·End·O·F11 → 목록에 추가 → X·I·O·F11 → 추가 → 모두 내보내기. 전체 689프레임(83초)·일부 276프레임(33초), 둘 다 검증 통과. 일부의 0·50·66·67·100·275번째 프레임 = 전체의 172+n번째, 소리 어긋남 0표본. 출력 중 클립을 지우고 화면을 새로 고쳐도 결과·진행 그대로. '이 구간만 바로'(51프레임)·'지금 것으로 바꾸기'·바뀜 알림 확인.
  - 이때 찾아 고친 것: 위치 막대를 마우스로 쓴 뒤 I·O·X·Home이 듣지 않음(예전부터), Esc로 창을 닫자마자 누른 키가 빠짐.
- 전체 `npm test` 421개 중 420 통과, 1 실패: `restore_api`의 '흔들림 API'가 분석 64%에서 시간 제한을 넘김(같은 때 카드 출력이 돌고 있었음). 그 파일만 다시 돌려 14/14 통과(이 시험 13.8초). 마지막 화면 수정 뒤 관련 11개 파일 43/43 통과. self-test 통과(생성 금지 감사 0건).
- 설치 파일 `뉴스 편집기 설치 0.1.0-ba206be.exe`(240MB, 커밋 ba206be, `node tools/package.mjs --verify --installer`): 첫 시도는 마지막 폴더 이름 바꾸기에서 EPERM으로 실패(원인 확인 못 함, 다른 프로그램이 잠깐 잡은 것으로 추정), 다시 돌려 성공. 배포본 해시 4749개 일치. 시험 폴더에 설치(NRS_SETUP_TEST_ROOT) → 설치된 파일 해시 4749개 일치, 설치본의 node·서버·Shotcut으로 `export_range` 4/4 통과, 설치된 프로그램 창(WebView2)에서 F11 키 입력 → 내보내기 창 열림·화면 오류 없음. `package` 시험 3/3 통과.
- 확인 못 한 것: 설치본 창에서 실제 키보드로 누른 F11(개발자 도구 연결로 넣은 키만 확인, 창 메시지로 보낸 키는 창에 포커스가 없어 화면에 닿지 않음), 이 출력의 실제 인제스트 수용(D-031과 같음).

## 세션 2026-12-11 (D-153) — 자체 프로그램 창(WebView2)·터미널 창 없앰·설치 파일
- 새 시험 `windows_hide` 2개: 앱·엔진·CLI에서 child_process로 띄우는 모든 곳(여러 줄 인수·as 이름·문자열 속 괄호 처리)에 `windowsHide: true` — 처음 돌렸을 때 서버의 cmd start 등 4곳을 찾아 고침.
- `package` 시험 3개: 실행 파일(PE, 엔진 `--embedded`, 매니페스트 asInvoker), WebView2 DLL 3개·라이선스, support의 .bat(ROOT는 한 단계 위), 중간 파일 없음. **설치 파일**(가짜 배포본으로 만들어 `--auto`): 설치 폴더에 풀림·바탕 화면·시작 메뉴 아이콘·등록(설치 위치·제거 명령 = conhost --headless cmd rmdir …), 다시 설치하면 옛 파일은 지우고 사용자 데이터는 그대로, 다른 파일이 있는 폴더에는 설치 거부, 등록된 제거 명령 그대로 실행 → 설치 폴더·아이콘·등록 사라지고 사용자 데이터 남음. 실제 바탕 화면·레지스트리는 건드리지 않음(NRS_SETUP_TEST_ROOT, HKCU\Software\NewsEditorSetupTest — 시험 뒤 지움).
- 실제 배포본·설치 파일(스크래치 폴더, 실제 Shotcut 도구, 별도 LOCALAPPDATA·바탕 화면 — 사용자가 켜 둔 예전 배포본(포트 4310)은 그대로): 배포본 4747개 파일 619MB, 설치 파일 240MB(약 45초).
  - 설치 → 실행: 보이는 창은 '뉴스 편집기'(WinForms) 하나뿐, 새로 뜬 msedge.exe 0개. 프로세스는 뉴스 편집기.exe → node(콘솔 숨김)·msedgewebview2 6개. 엔진은 4311로(4310은 사용자 앱). 화면 캡처: 어두운 제목줄·새 아이콘, 주소창 없음, E: P2 카드 클립 목록(읽기만).
  - 두 번째 실행 0.9초에 끝남(떠 있는 창을 앞으로). 창 닫기(WM_CLOSE) → 자식 8개 모두 끝남. 화면의 종료(/api/restore/exit) → 엔진 코드 0, 오류 알림 없이 닫힘.
  - 폴더째 실행(설치 안 함): 처음 실행 때 바탕 화면 아이콘(대상·아이콘 = 실행 파일), 엔진 준비까지 0.3초 단계 기록(진단 빌드).
  - 설치 → 실행 → 닫기 → 제거(등록된 명령) 3회 반복: 매번 설치 코드 0·아이콘 생김·엔진 준비·닫힘·폴더·아이콘·등록 모두 사라짐.
- **V3가 막은 것으로 보이는 것**(고치기 전, V3 로그로 확인하지는 못함): ① 실행 파일이 숨은 cmd(ping 뒤 rmdir)로 자기 설치 폴더를 지운 뒤부터 그 실행 파일이 시작되지 않음(프로세스의 첫 스레드가 Initialized에 멈춤, 이후 spawn EPERM). 같은 코드를 다시 컴파일한 진단 빌드는 정상 → 파일(해시) 단위로 막힘. ② 설치 폴더 밖의 제거 프로그램(영구 삭제, 그다음 휴지통으로)도 한 번 지운 뒤부터 '액세스가 거부되었습니다'. ③ Windows의 cmd `rmdir`로 지우면 3회 반복해도 막히지 않음 → 이 방식으로 바꿈. 시험 중 멈춘 프로세스는 내가 띄운 것만 pid로 끝냄.
- 전체 `npm test` 417/417 통과(약 17분). self-test 29항목 통과(생성 금지 감사 포함).
- 확인 못 한 것: 다른 PC(V3 정책·SmartScreen이 다른 PC, WebView2 런타임이 없는 PC), 'Windows 설정 → 앱' 화면에서 직접 제거 누르기(같은 명령을 직접 실행해 확인), 사람 눈으로 본 닫기 전 확인 창.

## 세션 2026-12-11 (D-152) — 독립된 앱 창·새 아이콘
- 새 시험 `app_window` 4개(브라우저 찾기 순서, 앱 창 인수, 창 닫힘 감지 — 새로 고침은 닫힘 아님·창 두 개 중 하나·두 번 끊김, 저장소 icon.ico 9개 크기 PNG), `package`(실행 파일 PE·'server.mjs --app' 포함·manifest·중간 파일 없음, .bat·아이콘 파일). app_window·package·local_guard·file_dialog·folder_tree 16/16 통과. self-test 29항목 통과.
- 시험 배포본(스크래치 폴더, 별도 LOCALAPPDATA·포트 4361 — 사용자의 앱·설정은 그대로):
  - 실행 → 실행 파일 → node(콘솔 없음) → Edge 앱 창. 화면 캡처: 주소창·탭 없는 최대화 창, 제목줄·작업 표시줄에 새 아이콘과 '뉴스 편집기'(Edge·EDIUS와 따로).
  - 두 번째 실행 → 15초 안에 코드 0으로 끝남, 서버는 하나.
  - 창 닫기(WM_CLOSE) → 로그 '앱 창이 닫혔습니다 — 서버를 끝냅니다', 9초 뒤 남은 프로세스 0.
  - 화면의 종료(/api/restore/exit) → 실행 파일 코드 0, 남은 프로세스 0.
  - 이미 떠 있는 서버(4342)로 실행 → 처음엔 창이 바로 사라짐(Node가 자식을 자기 작업 개체로 함께 끝냄) → 떼어 열도록 고침 → 창이 뜨고, 닫으면 실행 파일만 끝나고 원래 서버는 그대로.
- 아이콘: Edge 헤드리스 스크린샷은 msedge.exe가 먼저 끝나 파일이 안 생기거나 작은 창 크기로 실패 → canvas + --dump-dom 방식으로 16~256px 바로 그림. 16·32·256px 눈으로 확인.
- 확인 못 한 것: V3·SmartScreen이 있는 다른 PC, Chrome만 있는 PC.

## 세션 2026-12-11 — 시험 배포본 새로 만들기(커밋 a4c9b92)
- `node tools/package.mjs --verify`: `dist/NewsEditor-0.1.0-a4c9b9218801`, 파일 4737개 · 618MB · 36.5초, 커밋 안 된 변경 없음(git_dirty false). 확인: manifest 해시 4737개 일치, 포함된 node로 서버 실행, 엔진 = 배포본 안의 runtime/shotcut.
- 배포본으로 띄운 앱(포함된 node.exe, 포트 4351, 별도 LOCALAPPDATA): 화면 정상·콘솔 오류 없음, E: P2 카드 읽음(읽기만). 클립 0002W7(3.3초)을 타임라인에 넣고 출력 → `[정제본_영상취재] 20261211 배포본 시험_시험.mxf`(임시 폴더), 검증 17항목 통과. 포함된 ffprobe: mpeg2video yuv422p tt 29.97 50Mbps, pcm_s16le 모노 트랙 2개, 3.337초.
- 압축: PowerShell 7 Compress-Archive → `dist/NewsEditor-0.1.0-a4c9b9218801.zip` 245MB. 다른 폴더에 풀어 `verifyPackage` 다시 실행 → 4737개 해시 일치·서버 실행 통과(한글 파일 이름 그대로).
- 확인 못 한 것: 다른 PC(Shotcut·Node가 없는 PC)에서 실행, 코드 서명 없음에 따른 Windows 경고 동작.

## 세션 2026-12-11 (D-150·D-151) — 전체 점검·파일 이름 순서
- D-151 시험 서버(4342): 문구 [정제본_영상취재]·오늘 날짜·내용 '한강공원 추위'·취재기자 sk·영상취재 정철원 → 미리보기 `[정제본_영상취재] 20261211 한강공원 추위_sk 정철원.mxf`(날짜 강조 위치 맞음), 복구 정제본 출력이 쓰는 이름(`binExportTarget`)도 같음. 샘플 이름과 같은 순서.
- 문법: app/public/*.js · app/lib/*.mjs · app/server.mjs · engine/*.mjs 전부 `node --check` 통과.
- `node cli/restoration-cli.mjs self-test`: 29개 항목 모두 통과, T-12/T-13 네트워크·생성형 코드 정적 감사 발견 0건.
- 코드 훑기: 생성형 기능 이름은 engine/safety.mjs의 금지 목록에만 있음. 외부 주소(127.0.0.1·localhost 밖) 없음.
- 전체 `npm test`(D-150 고침 전 코드): 실패 1개 — EDGE-6(전체 병렬 부하에서 99초, 대기 한도 60초 초과). 혼자 돌리면 6/6 통과(EDGE-6 2.9초). 대기 한도를 4분으로 늘림.
- 새 시험 `local_guard` 3개: 같은 출처·주소창·node/curl은 받고, 다른 사이트 POST·Origin null·다른 포트·cross-site GET·DNS 재바인딩 Host는 거부. 실제 HTTP 헤더로도 확인. package·file_dialog·folder_tree와 함께 12/12 통과.
- 시험 서버(4342, 별도 LOCALAPPDATA): 고친 서버로 화면 정상(콘솔 오류 없음, /api 요청 모두 200, E: 카드 145개 클립 표시). curl: Origin 없음 200, 같은 출처 POST 200, `Origin: https://evil.example` POST 403, `Host: evil.example` 403.

## 세션 2026-12-11 (D-148·D-149) — 복구 정제본 출력·저장 폴더 선택·문구 칩·드라이브 감지
- 전체 `npm test`(D-148 변경 뒤): 407개 중 403개 통과, 4개 실패 — 이번 변경과 무관한 시험이었다:
  - playback_quality·proxy_segments SEG-6: 시험 서버가 우연히 받은 포트를 fetch가 막는 포트로 거부("bad port").
  - edge_shake EDGE-6: 전체 병렬 부하에서 90초 시간 초과.
  - 세 파일만 다시 돌림: 1회차 SEG-9 하나 실패(이번엔 SEG-6 통과 — 들쭉날쭉), 2회차 21/21 통과.
- 새 시험:
  - `restore_api` MXF-out: 켠 효과 없으면 NOTHING_TO_RESTORE, 음성만·전체 → 작업 폴더 .mov(영상 재인코딩 없음)·제거 성분 파일 없음·샷 연결 가능, 같은 설정 → 같은 파일·같은 SHA-256, 구간 → .wav·구간 연결, 설정 바꾸면 다른 파일(예전 결과 그대로), 영상 효과 → .mkv. 통과.
  - 처음에 이 시험이 P2 한 조각 클립 연결에서 RESTORED_DURATION으로 실패 → `audioSeconds` 빈 줄 버그(D-148) 고침.
  - `file_dialog`: 폴더 선택창 스크립트(탐색기식·제목·가운데·시작 폴더 base64), 고른 한글 경로·취소. `folder_tree`: 드라이브 글자(오류 난 드라이브는 없는 것으로). 7/7 통과.
- 실제 화면(시험 서버 4342, 별도 LOCALAPPDATA, D 드라이브 원본 읽기만):
  - `D:\20261029 통일교 … 확대 버전….MXF`(17.8초) 복구(저역 차단) → 렌더 → 정제본 MXF 36초. ffprobe: mpeg2video 4:2:2 50Mbps tt 29.97, pcm_s16le 모노 트랙 2개, TC 00:00:00;00 — 샘플 정제본과 같음(ANC 트랙만 없음). 검증 17항목 통과, 534프레임. 출력 CH1 − 복구 결과 CH1 RMS 8.8e-6(16bit 양자화 크기), 원본과의 차 3.2e-4 — 복구한 소리가 들어감. 편집 타임라인 출력용 MLT는 그대로(null).
  - '복구 결과 파일만'으로 바꾸면 경로 칸·예전 요약, 다시 정제본으로. 저장 위치는 설정에 남음.
  - 폴더 선택창: 띄워서 창 목록으로 맨 위·포커스·화면 안 확인, '이 폴더 선택'(BM_CLICK) → 시작 폴더(한글·작은따옴표) 경로가 돌아옴, 닫기 → null. 사용자 화면에서 마우스로 누른 확인은 아님.
  - 문구 칩: 들어 있는 칩 × → 파일 이름에서 빠지고 목록에 남음, 칩 누르면 다시 들어감, 새 문구 저장 → 서버 설정에 저장, 안 들어간 칩 × → 물은 뒤 목록에서 지움.
  - 드라이브: `subst Q:`로 붙이기 → 새로 고침 없이 트리에 Q:, 지난번 폴더 Q:\vid가 열리고 'Q: 연결됨'. 떼기 → 'Q: 빠짐'·안내. 시험 뒤 subst 해제.

## 세션 2026-12-11 (D-147) — 복구 화면 이어 재생
- 화면 동작만 바꿨다(재생 상태 전환). 자동 시험은 없고, 시험 서버(4332, 내장 브라우저, 카드 E: 읽기만)에서 확인했다:
  - 0108AJ '② CH1 자동 복구' 뒤 2초에서 재생(반복 끔). 7.0 → 15.2 → 21.3초로 작업 구간 끝(10초)을 지나 이어졌다.
  - 미리듣기 창이 12~22초, 32~39초로 넘어갔고, A/B 키가 정상이었다. 38:29에서 '▶ 재생'으로 멈췄고 콘솔 오류는 없었다. 타임라인에 노란 박스는 없었다.
  - 반복 켬: 1초마다 읽은 위치가 6.7 … 9.7 → 0.7 … 6.7초로 0~10초를 되풀이했다. 처음 약 3초는 창을 만드는 동안 시각 표시가 2.05초에 머물렀다(전과 같음).

## 세션 2026-12-11 (D-146) — 소리 나누기 일곱 소리·−100~+100
- `tests/stems.test.mjs`를 새 값에 맞게 다시 써서 9개, 9/9 통과(합성 신호):
  - SND-1 켜짐 판단·예전 stems 읽기.
  - SND-2 모두 0 = 원본, 무음, 줄이기만이면 이득 ≤ 1, 음성 +100이면 말소리 +4~+6.1dB·쉼 +1dB 미만.
  - SND-3 웅웅거림·지속 잡음 −100(쉼 < −12dB, 말소리 > −1dB).
  - SND-4 1kHz 윙 소리는 톤(> 40%), 톤 없는 잡음은 톤 < 10%. 톤만 지우면 넓은 잡음은 남는다.
  - SND-5 말소리 보호. SND-6 울림.
  - SND-7 바람(음성 몫 < 10%, 저음 > 50%, 저음 −100 → 저역 < −4dB, 저음·울림·지속 잡음 −100 → < −15dB), 딸깍(튀는 소리 > 20%, −100 → < −3dB).
  - SND-8 값 검사. SND-9 처리기·보고서 문구·예전 stems와 같은 결과(차 < 1e-6).
- 처음 실패한 것과 고친 것(D-146):
  - SND-4: 톤 없는 갈색 잡음이 톤 29.8%로 나왔다 → 가장자리 칸 제외.
  - SND-7: 바람이 음성 62.9~71.6%로 나왔다 → 저음 칸 보호 조건(넓은 대역 말소리 증거 또는 엔진).
  - SND-7: 딸깍이 −1.7dB만 줄었다 → 튀는 소리 칸은 빨리 닫음.
- 음성 관련 11파일(소리 나누기·학습형 분리·채널별 값·채널 고르기·잡소리 구간·출력 이득·강도 키프레임·울림/톤 맞추기·미리듣기 캐시·엔진 기본 시험) 85/85 통과(마지막 엔진 수정 뒤 다시 돌림).
- 시험 서버(4332, 별도 LOCALAPPDATA, 카드 E: 읽기만, 내장 브라우저):
  - 0108AJ '소리 분석' → 찾은 소리 6가지·줄마다 제안, 값은 그대로.
  - '제안대로' → 서버 값 sounds·채널 복구 켜짐. 음성 +50 → 미리듣기 문구에 일곱 값·'클립 전체 문맥', A/B 키, 새 콘솔 오류 없음.
  - 음성만 WAV 렌더 12.1초, 보고서 파이프라인 같음, 원본 SHA-256 전후 같음, 클리핑 경고 없음.
  - 새로 고친 뒤 '② CH1 자동 복구' → 같은 제안값과 다른 억제 끔.
- 실제 클립 측정(임시 스크립트, 원본 읽기만): DECISIONS D-146.
- 하지 않은 것: 전체 `npm test`, 귀로 듣는 확인(사용자), 바람·군중이 실제로 든 카드 클립.

## 세션 2026-12-11 (D-145) — 소리 나누기
- `tests/stems.test.mjs` 새로 7개, 7/7 통과(합성 신호, 엔진 출력 자리에 정답·일부러 틀린 결과):
  - STEMS-1 켜짐 판단·처리 채널·전체 문맥, 원음 혼합 0%면 엔진을 돌리지 않음.
  - STEMS-2 모두 100이면 원본과 차 < 1e-5, 무음 → 무음, 50ms마다 원본보다 커지지 않음.
  - STEMS-3 지속 잡음 0 → 쉼 < −12dB, 말소리 > −1dB. 나머지만 0이면 지속 잡음은 6dB 넘게 덜 줄어든다.
  - STEMS-4 엔진이 말을 전혀 못 잡아도 말소리 > −4dB, 쉼 < −12dB.
  - STEMS-5 합성 울림(RT60 0.6초) 꼬리 < −4dB, 말소리 > −2dB. 처음엔 꼬리 −1.8 → −2.0 → −3.1dB로 실패해 보호 판단·몫·평활을 고쳤다(D-145).
  - STEMS-6 값 검사, STEMS-7 처리기(엔진 결과 없으면 SEPARATION_NOT_PREPARED, 분리와 함께 켜면 거부, 보고서 문구).
- 음성 관련 11파일(stems·voice_separation·separation_speech_limit·channel_params·channel_pick·burst·out_gain·strength_keyframes·reverb_match_thump·audio_preview_cache·engine) 83/83 통과(76.7초).
- 시험 서버(4332, 별도 LOCALAPPDATA, 카드 E: 읽기만, 내장 브라우저):
  - 0108AJ 복구 열기 → 'CH1 자동 복구' → 몫 음성 87.1·지속 잡음 6.5·울림 3.8·나머지 2.6%, 슬라이더 100/10/30/30.
  - 12초에서 재생 → 미리듣기 문구에 stems·'클립 전체 문맥으로 처리', A/B 키 전환, 콘솔 오류 없음.
  - 지속 잡음 슬라이더 0 → 서버 값 noise 0·분리 null·게이트 0, 미리듣기 문구도 0.
  - 음성만 WAV 렌더(제거 성분 포함) 8.1초. 보고서 파이프라인에 같은 stems, 원본 SHA-256 전후 같음.
- 실제 클립 측정(임시 스크립트, 원본 읽기만): DECISIONS D-145 표.
- 하지 않은 것: 전체 `npm test`, 귀로 듣는 확인(사용자), 배포본 시험(엔진 없음).

## 세션 2026-12-11 (D-144) — 복구 화면 A/B 고장 · 말소리 보존 측정
- `node --check app/public/restore.js` 통과.
- 앱(4310, 실제 카드 0108AJ, 읽기만, 내장 브라우저): 고치기 전 33초부터 재생해 클립 끝에 닿자 콘솔 `TypeError: Cannot read properties of null (reading 'forEach') at stop ← rollTick`, 그 뒤 Space도 같은 오류. 고친 뒤 같은 동작에서 오류 없이 '▶ 재생'으로 멈춤. 22초에서 다시 재생 → A 키: 이득 원본 1·복구 0·제거 0, B 키: 0·1.035·0. 원본/복구 모니터 누르기도 같음.
- 말소리 보존 측정(`engine/audio.mjs processAudio` + `engine/separation.mjs prepareSeparation`, 작업용 WAV에서 CH1, 임시 스크립트): DECISIONS D-144 표. 분리 첫 실행 11.5초, 캐시 1~2초.
- 하지 않은 것: 전체 `npm test`(바꾼 것이 화면 스크립트 세 줄뿐), 귀로 듣는 확인(사용자).

## 세션 2026-12-09 (D-143) — 편집 타임라인 여러 개 고르기·채널만 지우기
- `tests/seq_ops.test.mjs` SEQ-10 더해 10/10 통과: 구간에 걸친 클립 찾기(거꾸로 끌기·폭 0), 클립 지우기는 뒤를 당김, 채널만 빼면 길이 그대로·그 클립에만 chOff, 이미 뺀 채널은 바뀐 것 없음(null), 받은 배열 그대로, 뺀 채널이 다른 조각은 합치지 않음.
- `tests/channels.test.mjs` CH-clip 더해 2/2 통과: 트랙 ✕(CH4) + 클립에서 뺀 CH1·CH3 합치기, 잘못된 번호 버림, CH1을 빼면 CH3이 음성, CH1·CH3을 모두 빼면 음성 없음, 샷 MLT 이름 `S1_x0-2.mlt`(경로 글자 제거).
- 앱(시험 서버 4330, 8클립 1447프레임 — 이 시험 서버에는 빈을 불러오지 않아 클립이 '빠짐' 색):
  - 음성 줄 A1~A3을 4클립에 걸쳐 끌기 → "클립 0개 · 채널 12개". Delete → 12채널 빠짐, 길이 1447 그대로, 빈칸·점선으로 보임(다시 열어도 남음).
  - Ctrl+클릭 7번 클립 A1 + 8번 클립 영상 줄 → "클립 1개 · 채널 1개". Delete → 7클립 1222프레임, 7번 클립 chOff [0]. Ctrl+Z → 8클립 1447프레임, 7번 chOff 없음. Ctrl+Y → 다시 같음.
  - 음성 줄에서 영상 줄까지 위로 끌기 → 클립 3개(4·5·6번). Delete → 5클립 783프레임(뒤를 당김). Ctrl+Z → 8클립 1447프레임.
  - 음성 줄에 CH 글자가 없다. 콘솔에 스크립트 오류 없음(404는 빈을 불러오지 않은 시험 서버의 아이콘·프록시).
- 하지 않은 것: 채널을 뺀 시퀀스의 실제 출력(시험 서버에 빈이 없어 /api/sequence/build가 "먼저 빈에 소스를 불러오세요"). 전체 `npm test`는 돌리지 않았다.

## 세션 2026-12-09 (D-142) — 편집 타임라인 클립 앞뒤 흔들림 자동 컷 제안
- `tests/edge_shake.test.mjs` 새로 6개, 6/6 통과(12.3초). `tests/seq_ops.test.mjs` SEQ-8·9 더해 9/9 통과.
  - EDGE-1~4(이동 값 배열): 고요하면 제안 없음. 앞 흔들림 24쌍 → 25프레임. 0.2초 뒤에 시작한 움직임은 무시. 2초 팬은 '팬'으로 알리기만, 0.4초 한 방향 움직임은 '카메라 움직임'으로 제안. 정합 실패는 흔들림. 최대 길이를 넘으면 '더 길 수 있음'. 손떨림 수준은 자르지 않음. 짧아짐 표시, 클립 전체가 흔들리면 제안 없음, 59.94 측정은 타임라인 프레임으로 반.
  - EDGE-5(시험 전용 합성 무늬 영상 8초, 실제 ffmpeg 해독 + 측정): 앞 0~23 흔들림 → 앞 25프레임(흔들림), 끝 0.47초 아래로 빨라짐 → 뒤 14프레임(카메라 움직임), 가운데 2초 팬은 건드리지 않음. 원본 SHA-256 그대로. 4초 클립은 한 번에 다 풀고, 프레임 수가 같은 프록시는 쓰고 다른 프록시(100/120)는 원본으로.
  - EDGE-6(서버 작업): 작업자에서 재고 샷 폴더에 남김, 다시 찾기는 잴 것 0, 앱을 다시 켜도 파일에서 읽음, 원본 수정 시각이 바뀌면 남긴 측정을 쓰지 않음, 취소.
- 실제 카드(E: 70클립, 읽기만, 앱과 같은 길 Library → 서비스, 작업자 2개): 76.6초, 실패 0, 모두 카메라 프록시. 제안 41클립(뒤 41·앞 3), 짧아짐 4(0028HJ·00340R·0038MH·0061JM), 팬 알림 2(0011G4·0044EZ). 컷 5~62프레임(중앙 8). 다시 찾기 0.06초. 0004U8·0065NP·0012A6 원본 SHA-256 전후 같음.
  - 차례로 한 개씩(측정 스크립트) 151.9초. 클립당 앞뒤 3초: 프록시 1.3~1.6초, 원본 MXF 4.5~5.9초(구현 전 측정).
- 앱(시험 서버 4330, 별도 LOCALAPPDATA, 카드 읽기만): 카드 8클립(1447프레임)을 타임라인에 → '〰 앞뒤 흔들림' → 제안 6개(모두 끝에서 카메라 움직임 0.17~0.37초).
  - 붉은 빗금·경계선이 보인다. 짧음 5초로 바꾸면 0002W7·0003LK가 주황 테두리·주황 줄이 된다(다시 읽지 않고 바로).
  - 체크한 것 모두 수락(6) → 1398프레임(49프레임 = 1.63초 줄어듦, 뒤를 당김). Ctrl+Z 한 번 → 1447프레임, 클립 in/out이 수락 전과 같고 제안 6개가 다시 보임. 콘솔 오류 없음.
- 전체 `npm test`(앱 서버 끔, 21분): 393개 중 392 통과, 1 실패.
  - 실패: `restore_api.test.mjs` '흔들림 API'에서 복구 화면 흔들림 분석이 30초 안에 끝나지 않았다(64%에서 시간 초과, 그 시험 92.9초). 시험 파일들이 동시에 돌아 CPU가 붐빈 탓이다. 새 edge_shake 시험도 그 사이 작업자·ffmpeg를 돌렸다.
  - 그 파일만 다시 돌리면 13/13 통과했다(그 시험 18.1초). 이번 변경은 복구 화면 흔들림 분석 코드를 바꾸지 않았다.
- 생성 금지: 화면을 만들거나 고치지 않는다(측정만). 결과는 기록된 프레임을 빼는 컷뿐이다. 수락해야 적용한다.

## 세션 2026-12-09 (D-141) — 채널 하나 골라 듣기·자동 복구, 큰 옵션
- `tests/channel_pick.test.mjs` 새로 2개, 2/2 통과.
  - 4채널(−6·−30·0·−40dB 사인파, full range라 재생 영상을 새로 만듦) 원본의 복구 재생 영상: L −27.3 · R −51.1dB이다. 원본 CH1 −27.1 · CH2 −51.1dB와 같다. 섞였으면 CH3(−21.1dB)이 더해진다.
  - 화면 구성: 채널 버튼·자동 복구·큰 옵션은 세부 설정 위에 있고, 세부 값(잡음 줄이기 세부·채널 체크·분리·잡소리 목록·EQ·기본값)은 세부 설정 안에 있다. 자동 복구가 고른 채널 하나만 재고, 처음 재생이 고른 채널 쪽만 여는지도 확인한다.
- restore_api·playback_quality·burst와 함께 28/28 통과. 원본 바이트 그대로 보내기(D-100) 시험도 그대로 통과(1·2채널은 바꾸지 않음).
- 앱(따로 띄운 시험 서버 4330, 카드 E: 읽기만): 0073H9 열기 → 채널 버튼 CH1~4 '원본'.
  - CH1 자동 복구: 강도 20, 톤성 잡음 억제(15~16kHz), 게이트·튀는 소리, EQ, 잡소리 5곳. CH1만 '복구 켜짐'.
  - CH2로 바꿔 자동 복구: 강도 43·잡소리 0곳. CH1 값(강도 20·5곳)은 그대로.
  - CH3을 고르면 '꺼짐 — 원본 그대로'가 보이고, 그 채널 결과 알림은 비어 있다.
  - 보정음 전 처음 재생: CH1을 고르면 왼쪽만, CH2를 고르면 오른쪽만, CH3을 고르면 둘 다 끔(재생 중 바꾸기 포함).
  - 재생 영상 소리 L −38.7 · R −46.0dB이다. 카드 작업 WAV CH1 −38.6 · CH2 −45.9 · CH3 −33.1dB와 견주면 섞이지 않았다.
  - '목록 보기·듣기'는 세부 설정을 펼치고 잡소리 목록(5줄)을 연다. 콘솔 오류는 없다.
- 고친 것(같은 날, 사용자 "타임라인 왜 없어졌어"): 주변 소리 남김을 위로 옮기며 감싸던 칸의 여는 태그만 지우고 닫는 태그를 남겼다. 그래서 화면 묶음이 어긋나 편집 화면 아래 타임라인 칸이 사라졌다. 남은 닫는 태그를 지웠고, 편집 화면 아래 묶음(gBot)에 타임라인이 다시 보인다. 음성 탭의 div 짝을 확인하는 시험을 channel_pick에 넣었다(깨진 상태 66/67을 잡음).

## 세션 2026-12-08 (D-140 5차) — 말 없음이 말소리를 지우지 않게
- `tests/burst.test.mjs` 8개 8/8 통과. voice_review·reverb_match_thump·restore_api와 함께 29/29.
- BU-8 고침:
  - 스침을 주기가 없는 대역 잡음(이동 평균 차)으로 바꿨다. 말 없음이 보통보다 3dB 넘게 더, 6dB 넘게 줄인다. 4차의 '15dB 넘게'는 목소리 보호 때문에 맞지 않는다.
  - 말소리 위에 말 없음을 켜도 목소리 대역(100~2000Hz)이 보통과 1dB 안이다. 목소리 프레임이 80% 넘게 보호된다.
  - 70Hz 아래 처리를 끈 것과 비교해 150·300Hz·100~2000Hz가 0.2dB 안이다(기본음·배음을 건드리지 않음).
  - 시험 중 바로잡은 것: 합성 '음 40개 더한 스침'은 주기적이라 목소리로 보였다. 이것을 대역 잡음으로 바꿨다.
- 실제 카드(E:, 읽기만):
  - 0073H9 20dB 후보 9곳 안 프레임: 목소리 92%(4차 말 없음 6곳 기준 352 중 324) → 4차에서 말소리가 지워진 까닭.
  - 목소리 판단 기준 비교(0073H9·0053HV 앞 40초, 유성 프레임이 보통보다 더 준 양): 0.6·셋 이상 최대 5.2dB, 0.5·둘 이상 0.3dB(고름).
  - 판단 점수 분포(구간 밖, 3클립): voicingTrack 유성 프레임의 86~93%가 0.6 이상, 무성의 6~40%가 0.6 이상.
  - 70Hz 아래: 구간 전체 에너지로 80Hz 아래가 4차보다 3~9dB 더 줄었다. 80Hz 위와 유성 프레임은 0.0~0.4dB.
  - 후보의 목소리 비율: 0073H9 24~94%, 0053HV 20dB 55곳 중 20% 미만 3곳, 0059VK 150곳 중 2곳. 찾기 2~7초(150곳).
- 앱(4310): 0073H9를 새로 열고 20dB로 찾았다. 제안 9곳에 '목소리 24~94%'가 보이고, 말 없음은 켜지지 않았다.
  - 클립 전체 미리듣기 처리 기록: 'burst=40dB 2000Hz↑·몸통 (9구간, 최대 −14.1dB)'.
- 전체 `npm test`(5차 뒤, 앱 서버 끈 채): 383개 모두 통과(17.6분).
- 사용자가 들음: "말소리는 돌아왔어".

## 세션 2026-12-08 (D-140 4차) — 말 사이 쿵·스침을 바닥 소리까지
- `tests/burst.test.mjs` 8개(BU-1~8) 8/8 통과. voice_review·reverb_match_thump·restore_api와 함께 29/29.
  - BU-8(새로 추가):
    - 말 사이 목소리 대역 스침: '말 없음'이면 −15dB 넘게, 보통보다 8dB 넘게 더 줄어든다.
    - 8Hz 쿵: 0~60Hz가 −10dB 넘게 줄어든다. 0Hz 칸을 처리하지 않는 엔진 사본에서는 −3.8dB로 실패하는 것을 확인했다.
    - 어느 대역도 커지지 않고, 구간 밖 표본은 같다.
    - 말 없음 구간과 붙은 그냥 구간이 합쳐지면 말 없음으로 보지 않는다.
    - quiet 값을 검사하고, 처리 기록에 '말 없음 1'이 남는다.
  - BU-4: 처리 기록이 'burst=40dB …'이다(기본값 40).
- 실제 카드(E:, 읽기만), 0073H9 CH1, 바닥 소리(앞뒤 1초 10% 분위)보다 남은 dB(저역/몸통/2~4k/고역/12kHz 위, 3차 → 4차):
  - 말 없음 4.0초: 35/37/17/18/15 → 15/11/1/5/4.
  - 말 없음 5.1초: 32/39/19/15/17 → 10/11/7/5/8.
  - 말 없음 7.0초: 30/36/19/20/14 → 6/10/9/10/3.
  - 말 없음 1.65초: 27/32/14/13/7 → 5/8/3/2/−1.
  - 말 없음 8.9초: 9/16/8/4/3 → −1/−1/1/1/1.
  - 구간 밖 몸통 변화 0.00dB. 처리 0.34초.
  - 주기성(0.45)으로 본 유성 여부: 0073H9 후보 9곳 모두 유성 → 자동 말 없음 판단을 쓰지 않음.
- 앱(4310):
  - 0073H9를 복구로 열고 20dB 후보 9곳을 찾았다. 화면 목록의 '말 없음' 칸 6곳을 켰다(바뀜 이벤트로).
  - 클립 전체 미리듣기 처리 기록: 'burst=40dB 2000Hz↑·몸통 (9구간, 말 없음 6, 최대 −39dB)'.
  - 좁은 패널에서 목록 줄이 두 줄로 나뉘어 시작·끝 숫자와 '말 없음'이 다 보인다(화면 확인).
- 전체 `npm test`는 4차 뒤 다시 돌리지 않았다.
- 미검증: 사람 귀로 들은 판단.

## 세션 2026-12-08 (D-140 3차) — 잡소리 구간이 꼬리까지 덮게
- 앞 실행(2차 전체 시험)에서 실패한 P2-6·P2-7·흔들림 API를 따로 다시 돌렸다: 3/3 통과. 앞 실패는 부하(앱 서버·측정 동시 실행) 탓으로 본다.
- `tests/burst.test.mjs` 7개(BU-1~7) 7/7 통과. voice_review·reverb_match_thump와 함께 15/15.
  - BU-7(새로 추가): 큰 지직거림 뒤 90ms 쉬고 이어지는 약한 꼬리(기준 20dB 아래)를 같은 구간에 덮는다. 같은 크기라도 따로 떨어진 솟음은 제안하지 않는다.
  - BU-3: 꼬리 잇기·한 프레임 고역 규칙을 넣은 뒤에도 말소리는 제안하지 않는다.
  - 한 프레임 규칙은 합성 신호로 만들지 못했다(5ms 창이 겹쳐 프레임 둘 이상이 됨). 실제 카드 8.925초로 확인했다.
- 실제 카드(E:, 읽기만):
  - 0073H9 CH1 20dB 후보 9곳: 0.905·1.645·3.995·5.135~5.456·6.555~6.731·6.945·8.89~9.006·9.525·10.625~11.036초.
  - 남은 초과분(고역/12kHz 위, 2차 → 3차):
    - 5.1~5.4초: 4/10 → −6/−1.
    - 6.6초: 12/10 → −11/−12.
    - 8.92초: 2/10 → −9/−7.
    - 10.9초: 7/10 → −6/−6.
    - 구간 밖 말소리 변화는 0.4dB 안이다.
  - 15dB 후보 17곳이면 시작 부분 9/16 → −7/−9.
  - 인터뷰 클립 6개 후보 수: 15dB 49~283곳, 20dB 16~167곳, 25dB 4~83곳, 30dB 2~26곳.
- 앱(4310): 0073H9를 복구로 열고 찾는 기준 20dB로 찾아 제안 9곳을 넣었다(찾는 기준 메뉴 30·25·20·15).
  - 클립 전체 미리듣기 처리 기록: 'burst=30dB 2000Hz↑·몸통 (9구간, 최대 −13.2dB)'.
- 전체 `npm test`는 3차 뒤 다시 돌리지 않았다. 바뀐 것은 findBursts와 화면 메뉴뿐이라 관련 시험만 돌렸다.
- 미검증: 사람 귀로 들은 판단.

## 세션 2026-12-08 (D-140 2차) — 잡소리 구간 낮추기 더 세게
- `tests/burst.test.mjs` 6개(BU-1~6) 6/6 통과. 관련 시험(voice_review·reverb_match_thump·restore_api)과 함께 27/27.
  - BU-6(새로 추가): '목소리 대역도' 켜면 솟은 몸통(300~1500Hz)이 −4dB 넘게 줄어든다(실제 −5.3). 끄면 변화가 0.5dB 안이고, 말소리만 있는 구간은 몸통 변화가 1dB 안이다.
  - BU-3: 앞 50ms와 견주는 저역 찾기와 여유 20/60ms를 넣은 뒤에도 고역 4.04초·저역 7.01초 두 곳만 찾고, 말소리는 찾지 않는다.
  - BU-4: 처리 기록 'burst=30dB 2000Hz↑·몸통 (1구간…'이 나오고 `burst.mid` 값을 검사한다.
- 실제 카드(E:, 읽기만), 0073H9 CH1:
  - 20dB 후보는 8곳이다(1차 6곳 + 0.91·6.56초 저역). 25·30dB는 5곳이다.
  - 처리 뒤 남은 초과량(DECISIONS D-140 2차): 4.0·7.0·10.7초의 고역·12kHz 위가 −5~+2dB로 1차보다 5~11dB 더 줄었다.
  - 6.6초는 고역 부분(6.62~6.66초)이 구간 밖이라 남는다. 9.6초(말 중)는 몸통이 원본보다 7dB 더 낮아져 얇아질 수 있다.
  - 구간 밖 말소리 변화는 0.4dB 안이다.
  - 인터뷰 클립 6개 후보 수: 30dB 2~26곳, 25dB 4~84곳, 20dB 16~167곳.
- 앱(4310): 서버를 다시 시작하고 카드를 불러와 0073H9를 복구로 열었다. 찾는 기준 20dB로 '잡소리 후보 찾기'를 눌러 제안 8곳이 들어가고, 음성 복구가 켜지고 CH1만 처리된다.
  - 클립 전체(0~12.2초) 미리듣기 처리 기록은 'burst=30dB 2000Hz↑·몸통 (8구간, 최대 −13.1dB)'이다. 복구 목록에 그대로 두었다(사용자가 들어 보도록).
- 전체 `npm test`: 381개 중 378 통과(23분). 실패 3개:
  - P2-6: 기다림 시간 초과, 전에도 같았다.
  - P2-7(떠난 자리의 미리 만들기)과 흔들림 API: 이번 변경(잡소리 구간)과 관계없는 시험이다. 이 실행 동안 앱 서버(실제 카드)와 측정 스크립트가 함께 돌고 있었다. 다시 돌려 보지 않았다 — 미확인.
- 미검증: 사람 귀로 들은 판단(2차의 줄어든 정도, 9.6초 말 중 몸통).

## 세션 2026-12-08 (D-140) — 잡소리 구간 낮추기
- 새 시험 `tests/burst.test.mjs` 5개(BU-1~5) 5/5 통과:
  - BU-1: 고른 구간의 고역 지직거림 −15dB 넘게, 목소리 몸통(300~1500Hz) 변화 < 0.5dB, 구간(± 10ms + 512표본) 밖 표본은 원본과 같음, 어느 대역도 커지지 않음(+0.1dB 안), 저역 쿵 −8dB 넘게, 최대 6dB이면 6.5dB 안, 깊이 0이면 그대로.
  - BU-2: 구간 없음·버퍼 밖이면 그대로, 클립 전체를 덮는 구간은 주변이 없어 건너뜀.
  - BU-3: 후보 찾기가 고역 지직거림·저역 쿵을 찾고 말소리 덩어리(디지털 무음에서 시작하는 것 포함)는 제안하지 않음. 클립 시작 시각만큼 밀림.
  - BU-4: 값 검사(10초 넘는 구간, from_hz 범위), 1.5초 넘는 구간만 클립 전체 문맥, 처리 기록 'burst=30dB 2000Hz↑ (1구간…)', 채널별 값.
  - BU-5: 미리듣기(창, 클립 전체 아님) = 렌더, 같은 미디어 시각 표본 차 ≤ 2⁻²⁰. 후보 찾기 API 함수(autoBursts)가 원본 채널 하나로 찾고, 없는 채널은 거부.
- 실제 카드(E:, 읽기만):
  - 0073H9 CH1 후보 찾기 0.11초. 20dB 6곳, 30dB 5곳(4.0·5.2·7.0·9.5·10.6초). 처리 0.15초.
  - 줄어든 양(원본 대비 CH2보다 더 큰 양, 후보 6곳 기본값): 고역 −6~−19dB, 12kHz 위 −10~−27dB(말하는 도중 9.6초 −18/−27), 저역 −12~−16dB(4.0·5.1·7.0초). 목소리 몸통 0~2dB, 구간 밖 말소리 0.0dB. CH2는 재기만 함.
  - 인터뷰 클립 6개 후보 수: 30dB 2~26곳, 25dB 4~90곳, 20dB 16~176곳. 찾기 0.7~2.4초, 처리 0.3~2.0초.
  - 한 채널 특징 비교(고역 모양·1ms 거칠기·유성음 겹침): 시험 클립 잡소리와 인터뷰 클립의 크게 솟은 덩어리가 모두 겹침 → 자동 처리하지 않음.
- 앱(4310, 실제 카드):
  - 0073H9를 복구로 열고(2.7초) '잡소리 후보 찾기'(기준 30dB) → 제안 5곳, 음성 복구 켜짐·CH1 처리.
  - 미리듣기 처리 기록 'burst=30dB 2000Hz↑ (5구간, 최대 −14.6dB)'.
  - 10.6초 시각을 누르면 미리듣기가 9.1~12.2초로 옮겨지고 그 구간이 선택됨. 파형에 주황 띠.
  - 시험 뒤 복구 목록에서 0073H9를 뺌.
- 전체 `npm test`: 380개 중 379 통과(21분). 실패 1: P2-6(AVC-Intra 부분 구간, 이번 변경과 무관) 240초 기다림 시간 초과 — D-139 때와 같다. 단독 실행 4.6초 통과. D-139에서 고친 SK-4는 이번 전체 실행에서 통과.
- 미검증: 사람 귀로 들은 판단(줄어든 정도·'ㅅ·ㅆ' 손상). 화면 폭이 좁으면 목록의 시작·끝 칸 숫자가 잘려 보임(낮출 구간 목록과 같은 배치).

## 세션 2026-12-08 (D-139) — 음성 복구 다시 검토
- 새 시험 `tests/voice_review.test.mjs` 4개(VR-1~4) 4/4 통과:
  - VR-1: 쉬익(−69dBFS, 흰 잡음)은 입력 없음 — 예전 기준(−70dBFS)으로는 소리 있음이던 값. −85dBFS는 입력 없음(quiet). 험·일정한 현장음(크기 변화 1.5dB 미만)·말소리·아주 작은 말소리(−58dBFS)는 소리 있음.
  - VR-2: 자동 복구(음성)가 쉬익 채널만 고르면 `NO_INPUT`, 함께 고르면 그 채널만 빼고 `NO_INPUT_SKIPPED`.
  - VR-3: CH1 삭제 → 쉬익 CH3은 대신 넣지 않고 음성 자리를 비움(예전 동작은 CH3을 넣음), 소리가 있는 CH3은 예전처럼 대신. 연결 클립(조각 여럿)은 하나라도 소리가 있으면 소리 있음.
  - VR-4: 게이트 50 미리듣기 = 렌더(같은 미디어 시각 표본 차 ≤ 2⁻²²), 예전 방식(창 앞뒤 2초만 처리)은 렌더와 0.1초 창에서 3dB 넘게 달랐다.
- 관련 기존 시험(channels·file_channels·reverb_match_thump·substitute·audio_preview_cache·preview_timebase·preview_noise_edge·restore_api·integration_chain) 48/48 통과.
- 전체 `npm test`: 375개 중 373 통과, 실패 2:
  - P2-6(AVC-Intra 부분 구간, 영상 구간 만들기 — 이번 변경과 무관): 240초 기다림 시간 초과. 단독 실행 4.3초 통과.
  - SK-4(미리듣기 처리 중 취소): 취소에 1534ms(기준 1400ms). 이 시험은 게이트 40을 켜고 있어, 이번 변경으로 앞 미리듣기가 클립 전체를 캐시해 '처리 중 취소' 부분을 건너뛰게 되었다 → 게이트를 빼고 같은 말소리 판단을 쓰는 튀는 소리 낮추기만 남겨 창 처리 중 취소를 다시 시험하게 고침(3회 모두 CANCELLED·통과). 게이트를 켠 클립 전체 처리 중 취소는 따로 재서 7~166ms 안에 멈추고 작업자 재시작 없음.
  - 고친 뒤 `skip_ab`·`p2_direct`·`voice_review` 19/19 통과. 전체 시험은 다시 돌리지 않았다.
- 실제 카드(E:, 읽기만):
  - 채널 측정 69클립 276채널(분포·평탄도는 DECISIONS D-139). 새 판단으로 입력 없음이 되는 것은 쉬익 CH3 24개뿐, CH2·CH4 0개.
  - 앱 서버(4310): CH1을 삭제하고 배치 → 00301X는 CH2만(쉬익 CH3 안 넣음), 0053HV는 CH3(목소리)+CH2. 측정 포함 2.4초.
  - 복구 화면 API: 00301X CH3만 자동 복구 → `NO_INPUT`("원본 그대로"), CH2+CH3 → CH2만 강도 82와 `NO_INPUT_SKIPPED`.
  - 0053HV CH2 강도 40: 게이트 끔 미리듣기 1.7~2.0초, 게이트 50 첫 미리듣기 16.2초(context 0~150.5초 full_clip), 다음 위치 0.8~1.1초.
  - 화면: 결함 구간 대체 칸 없음. 예전 설정(채널별 substitute 구간)을 넣으면 '예전 설정이 남아 있습니다: 결함 구간 대체…' 안내, '모두 끄기' → 구간 null.
  - 미리듣기 vs 렌더(엔진 직접, 실제 카드 소리): 0053HV CH2·CH1에서 게이트 외 단계(잡음 감쇠·튀는 소리·울림·쿵)는 차 −37dB 이하, 게이트만 최대 12.5dB.
  - 작업용 음성 파일 = 카드 채널(0019QY 4채널, 00301X·000583 CH1·2) MD5 같음.
- 시험 뒤 되돌림: 확인용으로 복구 목록에 넣은 00301X·0053HV를 빼고, 배치로 만든 타임라인 파일을 지움.
- 기존 도구로 잡소리 줄이기(시험 촬영 0073H9, CH1·CH3, 엔진 `processAudio` 직접, 숫자는 DECISIONS D-139):
  - 쿵 소리 줄이기 100: 저역 −5~−12dB(4곳), 1.65초는 못 잡음, 고역 그대로, 말소리 0dB.
  - 튀는 소리 낮추기 100: 잡소리 구간 0dB(다른 곳 32곳 낮춤, 말소리 고역 0.5dB).
  - 게이트 100: 맨 앞 −25dB만.
  - 잡음 감쇠 60: 0~4dB.
  - 말하는 도중 9.6·10.7초의 고역 +18, 초고역 +30dB은 어떤 도구로도 줄지 않음.
- 미검증: 사람 귀로 들어 본 판단(어느 구간이 지직거림·건드림·옷 스침인지). 10분 넘는 클립의 게이트 미리듣기(앞뒤 30초 문맥 + 경고, 예전과 같음).

## 세션 2026-12-08 (D-138) — P2 AVC-Intra 범위 꼬리표, 원본 모니터 첫 필드, 원본 화질 다시 압축으로 빠지던 문제
- 새 시험 `tests/range_field.test.mjs` 4개(RNG-1~4) 4/4 통과:
  - RNG-1: 판정 규칙(H.264 Intra + pc만), 검사 결과의 범위 덮어쓰기와 경고, 표시 필터 `in_range=tv`, 파일 판정 캐시.
  - RNG-2: 옮겨 담기에서 꼬리표만 tv, 화소는 framemd5로 비트까지 같음, 필드 순서 'tff', 범위를 고친 구간은 다른 폴더. nodirect면 setparams.
  - RNG-3: melt 내보내기에서 고치기 전에는 레벨이 눌리고, 고친 뒤에는 ±3 안으로 그대로.
  - RNG-4: 예전 전체 프록시 캐시가 있어도 원본 화질은 옮겨 담기를 쓰고, nodirect면 파일.
- 전체 `npm test`: **371개 중 371 통과**, 실패·건너뜀 0(약 17분 18초).
- 실제 카드(E:, 읽기만) 측정:
  - 레벨: 크롬 원본 화질 p1·p50 12·78 = 프록시 13·78(고치기 전 26·83). melt 내보내기 24/117/233, 그대로 통과시킨 값 23/116/234, 최대 255.
  - 첫 필드 표시: 빗살 지수 25.5 → 2.9. 윗 필드 줄은 그대로(짝수 줄 차 2.15, 홀수 줄 13.14 — 홀수 줄은 보간).
  - 0001NE 원본 화질: 예전 전체 프록시 캐시가 남아 있어도 옮겨 담기로 나옴(캐시는 지우지 않고 무시).
- 측정 주의: 이 PC의 보안 프로그램(AhnLab asdsvc)이 측정 중 약 2.3코어를 써서 원본 화질 재생 프레임 수가 회차마다 229~768/899로 흔들렸다. 같은 시각 프록시는 884/899. D-137 코드와 범위 수정 없는 서버로 번갈아 재도 같은 폭으로 흔들려, 이번 변경 탓으로 보지 않는다. 깨끗한 조건의 원본 화질 재생 측정은 다시 해야 한다.
- 미검증: AVC-Intra 100 카드, 복구 화면 눈 확인, 앱 화면에서 끝까지 내보내기(MLT 내용과 손으로 돌린 melt만 확인).

## 세션 2026-12-07 (D-137) — 재생 끊김 줄이기, 카드 원본 옮겨 담기
- 새 시험 `tests/direct_remux.test.mjs` 3개(DIR-1~3): AVC-Intra 50·100 판정(긴 GOP·표시 필터·nodirect는 아님), 구간·부분 구간의 프레임이 원본과 비트까지 같음(framemd5, 구간 처음·가운데·끝), 첫 시각 0, 다시 압축하지 않음, 채널별 음성 파일 둘 → 왼쪽 440Hz·오른쪽 1000Hz, 구간 앞뒤 0.2초 여유.
- 관련 회귀 `direct_remux`·`proxy_segments`·`seq_ops`·`timeline_view` → 22/22 통과.
- 전체 `npm test`: 368개 중 366 통과, 실패 2(P2-7 미리 만들기 멈춤 시각 — D-135 때도 시간 탓으로 실패한 시험, 그리고 그 뒤 임시 폴더 지우기 EPERM). `p2_direct`만 다시 돌리니 8/8 통과.
- 실제 카드(E:, AU-XPD1 리더기, 읽기만) 재생 측정: 화면 없는 크롬(Claude 앱 안 창은 가려지면 초당 1.5번만 그려 쓸 수 없음)으로 앱을 열어 카드 클립 12개를 타임라인에 올리고, 편집점 이동(S) 10번과 30초 재생. 보이는 영상이 화면에 낸 프레임(requestVideoFrameCallback)만 셈. 고치기 전 코드는 git worktree로 다른 포트에 띄워 번갈아 쟀다.
  - 소리 켬, 네 쌍 번갈아: 보인 프레임 고치기 전 823~869(평균 850) → 뒤 875~887(평균 882) / 899. 0.1초 넘는 멈춤 합계 0.58~2.06초(평균 1.2초) → 0.12~0.43초(평균 0.24초). 고치기 전에는 첫 재생마다 0.45~1.2초 멈춤이 있었고, 뒤에는 없다.
  - 클립 경계 멈춤(앞 클립 끝 → 다음 클립 0.03초): 고치기 전 30초에 1~5번(각 약 0.12초) → 뒤 대부분 0번. 한 경계에서 다음 클립이 0.17초 먼저 움직인 뒤 0.11초 멈춘 경우가 있었다.
  - 같은 조건의 다른 회차에서 고친 뒤 555/899(긴 멈춤 없이 느리게 그림) 한 번 — 그 뒤 8번 다시 재도 되풀이되지 않음. 원인은 찾지 못했다.
  - 편집점 이동은 회차마다 0.05~0.4초로 흔들려 전후 차이를 말할 수 없다(카드 읽기·PC 상태).
  - 원본 화질(처음 보는 클립): 서버는 안내 0.35~0.4초, 첫 조각 0.25~0.3초, 5초 구간 0.85초(33MB). 화면은 편집점 이동 1~4초, 재생 883/899. 한 번 본 클립은 이동 0.2~0.37초.
- 화면 확인(localhost:4310): "화질: 원본"으로 바꾸면 1920×1080 원본 프레임이 보이고, 되돌리면 프록시. 콘솔 오류 없음(서버를 다시 켠 직후 카드를 불러오기 전 404만).
- 시험 뒤 되돌림: 측정용 실행 설정·고치기 전 사본·측정 데이터 폴더를 지움. 앱 화면의 타임라인·화질 설정 저장값을 지움.

## 세션 2026-12-07 (D-136) — 편집 타임라인 EDIUS 단축키
- 새 시험 `tests/seq_ops.test.mjs` 7개(SEQ-1~7): 편집점 이동, 자르기·합치기, In~Out 지우기, 끼워 넣기·덮어쓰기(끝에서 잇기 포함), N·M 트림, , . 트림 한도, Z 구간. 결과를 프레임 하나하나(샷·샷 프레임)로 비교.
- 전체 `npm test`: 364개 중 362 통과, 2 실패(P2-6, 흔들림 API — 서버 시간 시험, 이번에 바꾸지 않은 곳). 그 두 파일(`p2_direct`, `restore_api`)만 다시 돌리니 21/21 통과.
- 실제 화면(localhost:4310, 키 이벤트를 보내서 확인):
  - 확인함: A·S 편집점 이동(누르는 즉시 재생 헤드·시간코드가 따라옴), Home·End, Shift+→, C, Ctrl+Delete, N, M, I·O·D, Shift+Z, X, V·Shift+Page Down·Shift+Alt+V, . 트림 한도 알림, Alt+Page Down 고르기, Ctrl+C·Ctrl+V(끝에서 잇기), Insert 뒤 덮어쓰기 붙여 넣기, Backspace 알림, Tab, F 매치 프레임, Ctrl+1·Ctrl+U·Ctrl+0, Ctrl+↑, Ctrl+Z·Ctrl+Y, ⌨ 단축키 창(69줄).
  - 재생(시험 영상 test-media/PHONE/IMG_0001.MOV, 소리 끄고): L 재생, 다시 L 2배, K 멈춤, / 편집점 앞뒤 재생 시작 확인. J 거꾸로 재생은 3초에 약 90프레임 뒤로.
  - 확인하지 못함: Ctrl+Space 반복이 끝에서 처음으로 돌아가는 것 — 시험 중 창이 가려져 브라우저가 화면 갱신(requestAnimationFrame)을 멈췄다. 같은 끝 판정을 쓰는 / 재생은 화면이 보일 때 시작을 확인했다.
  - 시험 뒤 되돌림: 타임라인(비어 있었음)·I/O·마커·줄 높이 저장값, 설정의 불러온 폴더 목록(시험 폴더 항목 뺌, 서버 다시 시작).

## 세션 2026-12-07 (D-135) — 불러오기는 편집, 복구는 지정한 클립만
- 바꾼 것은 화면 코드뿐(`app/public/restore.js`, `bin.js`, `seq.js`, `index.html`). `node --check` 통과.
- 전체 시험 `npm test`: 357개 중 354 통과, 3 실패(P2-7, SEG-9, 흔들림 API). 모두 서버·엔진 시간 관련 시험이며 이번에 바꾸지 않은 곳이다. 앱 서버와 브라우저가 함께 돌던 때였다. 그 3개 파일(`p2_direct`, `proxy_segments`, `restore_api`)만 다시 돌리니 31/31 통과.
- 실제 화면 확인(localhost:4310): 복구 작업 32개가 남은 상태로 새로 고쳐도 편집 화면으로 열림. 복구 화면에서 서랍 클립을 내리니 편집 화면으로 넘어가고 타임라인에 1개가 들어감(확인 뒤 되돌리기로 뺌). 콘솔 오류 없음.
- 화면 자동 시험은 없다(이 저장소의 시험은 서버·엔진 대상).

## 세션 2026-12-05 (D-134) — 배포본 만들기 복구
- 폴더를 옮긴 앞뒤로 파일 47개의 SHA-256이 같음.
- 늘 실패하던 2개가 통과: T-12/T-13 정적 감사, PKG 배포본(`tests/package.test.mjs` 2/2). 코드는 바뀌지 않아 전체 시험은 다시 돌리지 않았다(D-133에서 나머지 355개 통과).
- 실제 배포본: `npm run package` → `dist/NewsEditor-0.1.0-49a84b6bac36`(4,729개 파일, 618MB, 39.8초). 해시 일치, 배포본 안의 Node·Shotcut으로 서버 실행 확인. 다른 PC에서 실행해 보지는 않았다.

## 세션 2026-12-04 (D-133) — 흔들림 분석 빠르게, 여러 번 옮겨도 멈추지 않게
- 새 시험 `tests/fast_stab_preview.test.mjs` 6개:
  - FS-1 흔들림 분석 값이 작업자 1개·4개·SIMD 없음·쉬어 가며 한 경우 모두 같음(순차·인터레이스). FS-2 취소.
  - FS-3 함께 뽑은 얼굴용 화면 = 따로 뽑은 화면(바이트), 얼굴 결과 같음. FS-4 파일 없이 받은 표본 = WAV 표본, 음량 맞춤 값 같음.
  - FS-5 표본이 든 응답, 다음 창의 순서, 더 새 요청이 있으면 만들지 않음. FS-6 브라우저가 몰래 지운 구간으로 돌아가면 다시 받음(가짜 버퍼로 확인).
- 예전 코드와 비교(실제 카드 0053HV, 1080i 2분 30초, 4,511프레임): 흔들림 이동 값과 얼굴 위치가 JSON까지 같음.
- 실제 카드 화면 실측(리더기 E:, 헤드리스 크롬, 구간 캐시 없이 시작, 0050RR 4분 4초, D-132와 같은 설정. 백신이 0.3코어 안팎을 계속 쓰는 상태):

| 조작 | 고치기 전 | 지금 |
|---|---|---|
| 흔들림 분석(0053HV) | 약 5분 | 2분 14초(클립을 연 직후, 표시 영상 만들기와 함께), 분석만 따로 돌리면 약 84초 |
| 재생 중 20곳으로 옮김 → 영상 | 9번 중 2번은 4초 넘게 멈춤 | 중앙값 0.82초(0.67~1.2초) |
| 재생 중 20곳으로 옮김 → 보정음 | 중앙값 약 3.6초 | 중앙값 3.2초(2.7~4.8초) |
| 옮긴 뒤 4.5초 동안 화면 멈춤 | 0.5~4초가 자주 | 20번 중 2번(0.28초, 0.57초) |
| 여러 번 옮긴 뒤 화면이 끝없이 기다림 | 22번 중 3번(같은 날 중간 코드) | 없음(42번) |
| 25초 이어 듣기 | 원본으로 떨어짐 0 | 떨어짐 0, 되감김 0, 영상 최대 멈춤 72ms |
| 멈춘 채 옮기고 3.5초 뒤 재생 → 보정음 | 3ms~0.6초 | 4~6ms(4번) |
| 값 바꿈 → 새 보정음 | 2.4초 | 2.2초 |

  - 따로 한 번 더 잰 5곳(이어 듣기 시험의 앞부분)은 보정음 3.0~5.7초였다. 같은 코드에서도 이만큼 흔들린다.
  - 크롬이 알리지 않고 지운 구간은 22번 옮기는 동안 31개(영상·소리를 따로 셈)였고 모두 다시 받았다.
  - 멈춘 상태에서 옮기고 바로 재생하면 보정음 4.4초(연 직후 1번).
  - 흔들림 바로 그리기: 4곳 중 3곳은 서버 보정 프레임과 어긋남 0, 프레임 사이 이동이 가장 큰 1곳은 480폭에서 1화소(D-132와 같음).
- 전체 시험: 357개 중 355 통과, 실패 2(16분 37초). T-12/T-13과 PKG이며 예전과 같은 이유다(git에 없는 `app/bin/sherpa`).
- 확인하지 못한 것: 사람이 듣는 확인(보정음 이음새), 카드를 중간에 뽑는 경우.

## 세션 2026-12-04 (D-132) — 실제 P2 카드(리더기 E:)에서 바로 작업
- 새 시험 `tests/p2_direct.test.mjs` 8개(카드와 같은 구조·AVC-Intra 50으로 만든 작은 시험 카드):
  - P2-1·2 카드 안 폴더·영상 파일을 골라도 채널 음성이 있는 카드 클립. P2-3 미리 만들던 음성 이어받기, 카드 파일 목록 그대로.
  - P2-4 WAV 직접 읽기 = ffmpeg 해독(비트까지), 시간축 = ffprobe 전체 검사(16·24·32비트·부동소수점·RF64, 잘린 파일은 쓰지 않음).
  - P2-5 음량을 함께 잰 값 = 따로 잰 값. P2-6 AVC-Intra 부분 구간의 프레임, 첫 보정음 동안 미리 만들기 쉼. P2-7 떠난 자리는 되살리지 않음.
  - P2-8 정지 화면 PNG에 BT.709 곡선을 적지 않음, 화소 값 같음, HDR은 그대로.
- 예전 코드와 비교: 미리듣기 WAV 3개(원음·복구음·제거 성분)의 SHA-1이 5곳 모두 같음.
- 실제 카드 화면 실측(헤드리스 크롬 하나를 계속 띄워 두고, 백신이 조용할 때. 0050RR 4분 4초, 구간 캐시 없이 시작, 강도 35·하이패스 80·톤성 80·튀는 소리 60·게이트 50):

| 조작 | 고치기 전 | 지금 |
|---|---|---|
| 재생 중 옮김 → 영상·원본 소리 | 0.8~2.1초 | 0.8~1.0초 |
| 재생 중 옮김 → 보정음 | 8~12초 또는 12초 안에 안 나옴 | 3.1~4.5초(5곳) |
| 멈춘 상태에서 옮기고 바로 재생 → 보정음 | 10.9초 | 5.1초(연 직후 1번) |
| 멈춘 채 옮기고 3.5초 뒤 재생 → 보정음 | 1.4~6초(12초 넘은 적 있음) | 3~5ms 3번, 0.6초 1번 |
| 값 바꿈 → 새 보정음 | 7.6초 | 2.4초 |
| 25초 이어 듣기 | 일부 원본 소리로 떨어짐 | 떨어짐 0, 되감김 0, 영상 최대 멈춤 52ms |

  - 열기(0057IY, 새 캐시, 첫 화면까지) 9.4 → 5.6초. 이미 만든 자리로 재생 중 옮기면 보정음 1.6~1.7초.
  - 새 헤드리스 크롬을 띄우거나 새 파일을 많이 만들면 이 PC의 백신이 2~3코어를 써서 값이 크게 나빠진다. D-131의 측정값도 같은 영향을 받았을 수 있다.
- 흔들림 보정(0053HV, 1080i 2분 30초): 분석 약 5분. 재생 중 화면 4곳 모두 서버 보정 프레임과 같은 번호가 앞뒤 프레임보다 가깝고, 3곳은 어긋남 0, 프레임 사이 이동이 가장 큰 1곳은 480폭에서 1화소.
- 멈춘 화면과 재생 화면의 밝기(같은 프레임, 초록 채널 평균 절대차): 7.5 → 1.9(남은 차이는 필드 한 장과 압축 오차).
- 확인하지 못한 것: 사람이 듣는 확인, 카드 여러 장·연결 클립 복구, 카드를 중간에 뽑는 경우.
- 전체 시험: 352개 중 346 통과, 실패 6(23분 20초).
  - T-12/T-13·PKG는 예전과 같은 이유다(git에 없는 `app/bin/sherpa`).
  - P2-6·P2-7·SEG-8과 P2 시험 폴더 정리는 여러 시험이 CPU를 채운 동안 낮은 우선순위 인코딩이 늦어 시간이 넘었다(정리 실패는 그때 남은 작업이 파일을 잡은 것으로 본다). 이를 보고 지금 보는 구간은 4초 뒤 보통 우선순위로 되돌리게 고쳤고, P2 시험의 기다림을 늘렸다.
  - 고친 뒤 `p2_direct`·`proxy_segments`를 각각(8/8, 10/10), 그리고 관련 시험 6개 파일을 함께(48/48) 돌려 모두 통과했다. 전체를 다시 돌리지는 않았고, 위 화면 실측도 이 마지막 수정 전 값이다.
- 앱 화면(4330, 서버를 막 켜고 D: 폴더를 읽는 중): 0059VK를 `CONTENTS/VIDEO`에서 열어 소리 4채널, 첫 화면까지 8.1초, 옮기기·재생 정상, 콘솔 오류 없음. 미리 준비 없이 바로 연 값이다.

## 세션 2026-12-03 (D-131) — 아무 데나 옮겨도 바로 재생·보정 전후 비교
- 새 시험 `tests/skip_ab.test.mjs` 7개:
  - SK-1 빠른 음성 시간축으로 자른 표본 = 전체 검사로 자른 표본. SK-2 뒤쪽을 찾아 푼 표본 = 처음부터 푼 것을 자른 표본.
  - SK-3 새 FFT = 한 단계씩 하는 FFT(비트까지), 트루 피크 = 모든 표본을 보간한 최댓값.
  - SK-4 처리 중 취소해도 작업자가 남는다. SK-5 창의 끝 = 다음 창의 시작, 이음새 차이 −20dB 아래, 먼 잡음 샘플만 붙이기.
  - SK-6 원본 확인이 사용자 요청 동안 쉬고 급하면 쉬지 않음, 해시 같음. SK-7 나눠 뽑은 파형 = 한 번에 뽑은 파형.
- `tests/restore_api.test.mjs`에 더함: 바로 그리는 흔들림 값 = 렌더 계획 값, 가벼운 응답에서 큰 분석 배열 제외, 다음 창이 지금 듣는 미리듣기를 바꾸지 않음. `tests/proxy_segments.test.mjs` SEG-9·10은 부분 구간이 다음 구간 앞 15프레임까지 덮는 것에 맞춰 기대값을 고쳤다.
- 예전 코드와 비교(실제 인터뷰 음성 12초 × 2곳, v2 여러 단계·MCRA·v1): 다른 표본 0, 통계 같음. 처리 3.0~3.4초 → 2.2~2.3초(v2 여러 단계).
- 화면 실측(헤드리스 크롬, 실제 인터뷰 XDCAM MXF 12.6GB, 강도 35·하이패스 80·톤성 80·튀는 소리 60·게이트 50, 각 자리는 처음 가는 곳):

| 조작 | 결과 |
|---|---|
| 재생 중 옮김 → 영상·원본 소리 재생 | 0.15~0.25초(가끔 0.5~0.9초) |
| 재생 중 옮김 → 보정음으로 바뀜 | 2.9~4.4초(고치기 전 1회 실측 약 40초) |
| 멈춘 채 옮기고 3.5초 뒤 재생 → 보정음 | 바로(3~8ms, 3번) |
| 값을 바꿈 → 새 보정음 | 약 3.4초, 그동안 멈춤 0 |
| 다섯 곳을 빠르게 누른 뒤 여섯째 | 영상 0.26초, 보정음 2.8초 |
| 작업 구간 밖 25초 이어 듣기 | 원본 소리로 떨어짐 0, 되감김 0, 소리·영상 차이 0.03초 아래 |

  - 조건에 따라 달라진다. 시험 브라우저를 막 켠 뒤 10여 초나 파일을 막 열어 뒤의 일이 많을 때는 5~10초까지 걸린 적이 있다.
  - 이음새(나가는 소리를 받아 한 번에 처리한 것과 비교, 3곳): 어긋남 0표본, 최대 단차 같음, 이음새 구간 차이 −27~−30dB.
- 흔들림 보정(실제 손 들고 찍은 1080i 17.8초): 재생 중 화면 4프레임을 서버 보정 프레임과 비교했고, 4곳 모두 같은 번호가 앞뒤 프레임보다 가깝고 가장 맞는 이동이 0이다. 옮긴 뒤 첫 보정 화면 0.11~0.18초. 그리기 한 번 약 0.5ms. 헤드리스에서는 초당 24~25장이 그려졌다(원본 29.97, 일부 프레임은 그리지 않음 — 실제 화면에서는 재지 못함).
- 화면 동작: 작업 구간 반복, 음성 복구 꺼진 채 재생, 파일 끝에서 정지 정상.
- 이어 재생: XDCAM 13.9GB 34분 47초 멈춤 0번, 소리 검사 131번 모두 어긋남 0. 소리 없는 P2 원본(10bit) 약 2분 멈춤 없음(창이 가려진 때 제외).
- 확인하지 못한 것: 30분 재생의 영상 프레임 누락, 그 시험에서 소리 장치 시계가 실제 시간보다 약 21초 덜 간 이유(재생 위치는 소리 시계와 같이 갔다), P2 원본에서의 흔들림 바로 그리기, 사람이 듣는 확인.
- 전체 시험: 343개 중 339 통과, 실패 4(14분 51초). 2개는 예전과 같은 이유다(T-12/T-13·PKG: git에 없는 `app/bin/sherpa` 헤더 파일의 TTS 문구가 감사에 걸림). 나머지 2개는 이번 변경으로 시험의 전제가 달라진 것이라 시험을 고치고 각각 다시 돌려 통과했다(전체를 다시 돌리지는 않음). 제품 코드는 그 뒤 바꾸지 않았다.
  - M1-preview: 미리듣기가 늘 앞뒤 2초 문맥을 처리하게 되어 예전 비교 구간과 STFT 위치가 달랐다. 문맥까지 포함한 같은 구간을 `processAudio`로 직접 처리한 결과와 비교하도록 바꿨다(차이 1e-6 아래).
  - 보정 재생 캔버스 크기: 시험이 `drawRec()` 선언 글자로 코드를 잘라 썼다. 새 선언에 맞추고 미리 만든 보정 영상을 쓰는 경우로 조건을 적었다.

## 세션 2026-12-03 (D-130) — 만들지 않은 구간으로 옮기기 빠르게
- 새 시험(`node --test tests/proxy_segments.test.mjs`, 10/10 통과, 3번 되풀이 같음):
  - SEG-9: 부분 구간의 프레임 수·첫/끝 프레임이 원본과 같고 음성 첫 표본이 표본 단위로 맞다. 잘못된 시작 프레임은 400. 구간 전체가 있으면 전체를 주고 부분 파일을 지운다.
  - SEG-10: 떠난 구간은 대기열에서 빠진다. 멈추는 중인 구간으로 바로 돌아와도 온전한 파일이 나온다. 중간 파일이 남지 않는다.
- 브라우저 실측(시험 서버 4330, 실제 D 드라이브 XDCAM MXF 12.6GB·13.9GB, 같은 서버에서 예전 화면 코드와 새 화면 코드 비교):

| 만들지 않은 구간으로 옮김 | 예전 | 지금 |
|---|---|---|
| 구간 끝 쪽(4.5초), 멈춘 상태 | 1.62초 | 0.43초 |
| 구간 끝 쪽(4.6초), 재생 중 | 1.73초 | 0.57초 |
| 구간 가운데(3.4초), 재생 중 | 1.36초 | 0.49초 |
| 구간 앞(0.2초), 재생 중 | 0.55초 | 0.44초 |
| 다섯 곳을 빠르게 누른 뒤 여섯째 | 9.3 · 5.7초 | 0.39 · 0.96초 |

  - 옮긴 뒤 6초씩 이어 재생한 5번 모두 멈춤(0.15초 이상) 0번.
  - 프레임 확인: 구간 끝·부분 구간 시작·그 바로 앞 등 8곳의 화면을 구간 전체로 본 앞/같은/뒤 프레임과 비교했고, 8곳 모두 같은 번호가 가장 가깝다(한 곳은 앞 프레임과 차이가 같음).
  - 실제 화면: 편집 소스 모니터 옮기기·재생, 복구 열기·옮기기(1.09초)·재생 정상. 새 콘솔 오류 없음.
- 전체 시험: `npm test` 336개 중 334 통과. 실패 2개(T-12/T-13 정적 감사, PKG 배포본)는 예전과 같다(git에 넣지 않는 app/bin/sherpa 헤더의 음성 합성 문구, 이번 변경과 무관).
- 하지 않은 것: 프록시 없는 P2 원본의 브라우저 전후 비교, 30분 넘는 이어 재생, 소리 이음새 청취.

## 세션 2026-12-01 (D-129) — 재생 로딩 빠르게
- 새 시험(tests/proxy_segments.test.mjs):
  - SEG-7: 기억한 ffprobe 결과로 구간 정보·재생 가능 판정을 한다. 없는 ffprobe 경로를 줘도 같은 결과가 나오므로 ffprobe를 부르지 않는다. 파일이 바뀌면 기억을 버린다.
  - SEG-8: 불러오면 첫 구간을 만든다. 화면이 구간 1을 보면 요청하지 않은 구간 2·0까지 채우고 일이 끝난다. 중간 파일이 남지 않는다. 다 만든 클립은 다시 만들지 않는다.
  - 구간 시험 SEG-1~8 모두 통과했다.
- 실제 파일(D 드라이브 XDCAM MXF 1080i, 52.7초), 시험 서버 4341, 구간 캐시를 비우고 쟀다:
  - 단계별 시간: 구간 하나 3.4~3.8초, ffmpeg 시작만 약 0.95초, 5초 해독 약 1.3초, 파일 전체 읽기 1.2초.
  - 고치기 전: 첫 화면 3.9초. 처음부터 끝까지 재생할 때는 끊김 0번.
  - 고친 뒤:
    - 첫 화면은 캐시가 없을 때 0.34초, 불러온 뒤 5초 지나 누르면 0.19초.
    - 이어 채우기가 끝난 뒤 45·22·8초로 옮기면 0.1·0.035·0.041초. 만들지 않은 구간(45초)으로 바로 옮기면 3.4초.
  - 편집 화면 타임라인에서 재생하면 바로 재생되고 오디오 미터도 움직인다.
- 전체 시험: 331/334. 실패 중 2개(T-12/T-13 정적 감사, PKG)는 예전과 같다(app/bin/sherpa 헤더의 음성 합성 문구). 나머지 1개(복구 원본 재생 API: HDR 거부)는 전체 실행 부하 중 7.9초가 걸려 실패했고, 따로 돌리면 통과했다(그 파일 5/5, 0.5초). 확인한 경로는 HDR을 구간 변환 전에 거부해서 이번 변경과 닿지 않는다.

## 세션 2026-12-01 (D-128) — 음성 복구는 채널을 고르기 전에는 원본 그대로
- M1-gui에 더함: 새로 연 파일의 `channels`가 `[]`이다. 음성 복구를 켜고 강도·잡음 샘플을 넣어도 미리듣기가 비활성(`active: false`)이다. 그다음 `channels: [0]`을 고르면 예전처럼 처리된다.
- M1-gui · SKF-gui는 처리를 확인하는 시험이므로 `channels: [0]`을 명시하도록 고쳤다. restore_api · workspace 16/16 통과.
- 시험 서버 4341(실제 D 드라이브 MXF를 새로 열기):
  - 새 프로젝트 `channels: []`, '처리할 채널' 체크 모두 풀림 + 안내 문구.
  - '자동 복구(음성)'를 누르면 안내만 나오고 음성 복구는 꺼진 채, `channels`도 `[]` 그대로.
  - CH1 체크 → `[0]`, 다시 풀기 → `[]`(예전처럼 하나 이상을 강제하지 않음).
- 전체 시험 330/332. 실패 2개(T-12/T-13 정적 감사, PKG 배포본)는 D-127 때와 같다. 원인은 app/bin/sherpa 안 C 헤더의 음성 합성(TTS) 문구로, 이번 변경과 상관없다.

## 세션 2026-12-01 (D-127) — 일반 파일의 모든 음성 채널
- 새 시험 tests/file_channels.test.mjs 4개 통과. 자료는 합성 MXF(MPEG-2 + 음성 스트림 3개: 300Hz 모노, 600Hz 모노, 900/1200Hz 스테레오)이고, 채널마다 주파수가 달라 섞임·바뀜을 판정한다(가장 센 주파수와 다른 주파수보다 30dB 이상).
  - FILECH-1: 스트림 [1,1,2] → 4채널, 역할 음성/현장음/음성/현장음, 채널 → (스트림, 채널) 대응. 채널 WAV 4개가 각각 맞는 주파수다. 원본 SHA-256 전후 같음, 다시 부르면 캐시를 쓴다.
  - FILECH-2: 기본 배치 CH1 음성·CH2 현장음. CH1을 삭제하면 CH3이 음성이 되고, 음소거는 자리를 유지한다. MLT에 채널 WAV가 들어간다. 채널이 하나인 파일은 예전처럼 양쪽 현장음.
  - FILECH-3: 복구 작업 원본은 영상 = 원본 파일, 음성 = 4채널 WAV(pcm_s16le, 채널 순서·주파수 맞음, SHA-256 기록)이다. 다시 열면 다시 쓴다.
  - FILECH-4: 편집 모니터 프록시는 왼쪽 300Hz(CH1), 오른쪽 600Hz(CH2)다.
- 관련 기존 시험(channels · restored_clip · restore_source · export_preset · deferred_hash · sequence · source_browser · folder_tree · proxy_segments) 32/32 통과.
- 실제 파일(D 드라이브 "[정제본_영상취재]20261012 가늘 모기 극성 홍제천 sk_박상욱 정철원.MXF", MPEG-2 + PCM 모노 스트림 2개), 시험 서버 4341:
  - 원본 스트림 크기(10~15초): a:0 −89.2dB(거의 무음), a:1 −36.9dB.
  - 빈 샷: 채널 2개(CH1 음성 · CH2 현장음). 편집 타임라인 CH1 · CH2 + 'CH3 없음' · 'CH4 없음', 채널마다 M · ✕ 단추.
  - 모니터 구간 조각 0~3: 왼쪽 −90.5dB, 오른쪽 −35.9~−37.9dB. 전체 프록시: 왼쪽 −90.4dB, 오른쪽 −37.0dB(예전: 첫 스트림만 양쪽 −93.5dB → 소리 없음).
    - 처음 확인 때는 예전 규칙으로 만든 조각 캐시가 남아 있었다. 고치기 전 서버가 같은 캐시 이름으로 만든 것이라, 시험 데이터에서 그 폴더만 지우고 다시 만들었다.
  - 복구 화면: 원본 준비 '음성 스트림 2개(1ch+1ch)를 작업용 WAV 2채널 pcm_s16le로 · 샘플 = 원본(1프레임 이내)'. 타임라인 A1 · A2 파형 + A3 · A4 '원본에 없음'. 음성 카드 '처리할 채널' CH1 · CH2.
  - CH1 체크를 풀고 음성 복구를 켠 뒤 '자동 복구(음성)'를 하면 CH2에만 자동 값이 들어간다(강도 70, 잡음 샘플 41~42초). 미리듣기 결과 10초(48만 표본)는 다음과 같다.
    - CH1: 같은 표본 100%, 최대 차 0(원본 그대로).
    - CH2: 같은 표본 0%, −36.6 → −41.0dB(처리됨).
  - 이 자동화 브라우저에서는 편집 화면 오디오 미터가 재생 중에도 값을 잡지 못했다(복구 화면 미터는 잡음). 원인은 확인하지 못했고, 채널 크기는 위처럼 파일로 직접 쟀다.
- 전체 시험(`npm test`) 332개 중 330 통과. 실패 2 = T-12/T-13 생성형 감사·PKG 배포본으로, 둘 다 `app/bin/sherpa` 헤더 때문이다(D-126과 같은 원인, 이번 변경과 무관).
- 출력 렌더(MPEG-2 MXF)는 이번에 실제 파일로 돌리지 않았다. 배치는 FILECH-2(MLT)와 기존 출력 시험으로만 확인했다.

## 세션 2026-12-01 (D-126) — 화면 단순화(컷편집 · 음성 복구 · 흔들림 보정만, A안 배치 + C안 색)
- 문법: `node --check`로 restore.js · bin.js · seq.js · layout.js 통과. 스크립트가 찾는 ID가 index.html에 모두 있음(임시 검사 + LAYOUT-7).
- LAYOUT-7을 새 구조로 고침: 서랍 · 모니터 · 카드 · 내보내기 덮개 ID 있음, 모드는 편집 · 복구(가져오기 없음), 복구 카드는 audio · stab 둘, 지운 요소(마스크 · 노출 · 노이즈 · WB · 히스토그램 · Shotcut · 분석 · 정렬)가 없음. layout_store · timeline_view · mask_geom 12/12 통과.
- 전체 시험(`npm test`, 934초): 328개 중 325 통과, 실패 3.
  - LAYOUT-7: 예전 화면 구조(wsTop · 가져오기 모드)를 확인하던 시험이었다. 위처럼 고친 뒤 통과.
  - T-12/T-13 생성형 코드 정적 감사와 PKG 배포본: 이번 변경과 무관하다. 감사 지적 26곳이 모두 `app/bin/sherpa/.../include/sherpa-onnx/c-api/c-api.h`(D-125 시험 때 받은 TTS 없는 빌드의 C 헤더, TTS 설정 선언 주석)에 있다. 배포본 만들기는 같은 감사로 거부된다. 이 폴더는 git 제외이며 제품에 연결되어 있지 않다. 처리(삭제 또는 app 밖으로 옮기기)는 사용자 결정을 기다린다.
- 브라우저(시험 서버 4341, 1600×900):
  - 편집 · 복구 · 내보내기 화면 모두 콘솔 오류 없음.
  - 실제 MXF 클립을 복구로 열면 원본 확인을 마친 뒤 원본 | 복구 결과에 프레임이 보이고, 흔들림 보정 카드로 바뀐다.
  - 편집에서 클립을 클릭하면 소스 탭으로 바뀌고(body data-mon=src), 더블클릭하면 타임라인 V1 · A1~A4에 들어간다.
  - 내보내기에서 Esc를 누르면 이전 화면으로 돌아간다.
- 음성 4채널 표시(같은 날 추가): restore.js · meter.js `node --check` 통과.
  - 실제 2스트림 MXF를 복구 화면에서 열면 타임라인이 A1(파형) + A2~A4 빈 줄('다른 음성 스트림(복구 대상 아님)')이다.
  - 재생 중 `AudioMeter.read()`는 칸 1~4, 피크 [−31.3, 없음, 없음, 없음]이다.
  - 콘솔 404 하나는 /favicon.ico(예전부터, 무관).
- 원본 보존 · 생성 없음: 엔진 · 서버 코드는 바꾸지 않았다(화면만). 생성 기능 추가 없음. 효과 기본값은 꺼짐 그대로.

## 세션 2026-11-13 — 실제 P2 카드 복구 시험(사용자 지정 클립 2개)
- 스크립트 `research/p2-card-2026-11-13/`(video.mjs·audio_pair.mjs·apply_audio.mjs, 시험 서버 4341·따로 데이터 폴더), 결과 `result-*.json`, 결과물 `p2-test/20261113/`(git 제외). 카드 원본 10개(영상 2·음성 8) SHA-256 전후 같음.
- **0001P4 화이트밸런스**(실내 텅스텐 조명, 1440×1080i 3분 10초): 자동은 `WB_NO_EVIDENCE`로 제안 안 함(무채색 후보 0.9% — 설계대로 보수적). 기준 카드(오른쪽 벽 사인지 흰 종이) 세 곳 측정이 서로 맞음(필요 온도 −93~−100·틴트 +28~+35, 신뢰 high/medium) → 기본 모양(조명 분위기 일부 유지) 적용 −65.4/+19.9, 예측 잘림 0.1%. 프레임 3장 비교 PNG, 10초 구간 렌더 72초.
- **006422 노출**(야외, 모자 그늘 얼굴, 3분 48초): 얼굴 자동 추적 키프레임 430·성공률 99%(끝 2초 놓침 → 그 구간 보정 끔), 자동 노출 v3 제안 +0.5EV·그늘 50·재조명 90(피부 밝은 면 61.7%, 그늘 31.9%, 1.7스톱 차). 효과는 작게 보임 — 사람 판정·조정 필요. 10초 구간 렌더 65초.
- **0001P4 음성 CH2(카메라 마이크) → CH1(슈어) 수준**: 같은 화자 동시 녹음, CH2가 2.56ms 늦음(약 88cm). 말소리 대역(100Hz~8kHz) 음색 차·바닥 잡음·말−바닥:
  CH1 기준 −58.7dB/19.5dB · CH2 원본 3.4dB/−45.9/12.4 · 자동 4.3/−59.2/23.3 · **자동+톤 맞추기(기준 CH1) 2.1/−66.9/24.1** · +잔향 줄임 2.2/−65.8/22.0 · 학습형 분리+톤 맞추기 2.7/−87.4/42.0.
  SI-SDR(파형 같음)은 −8.3 → −5.6~−6.8dB로 여전히 낮음 — 마이크 위치·방 반사가 달라 신호 처리로는 같은 파형이 되지 않는다(생성 없이 가능한 한계). 처음 음색 차를 40Hz~20kHz 전부로 재서 80Hz 아래 차가 숫자를 덮었다(7.5dB) → 말소리 대역으로 고쳐 다시 잼.
  청취 파일(같은 −26 LUFS, 이득만, 잘림 없음): `p2-test/20261113/0001P4_청취비교/`.

## 세션 2026-11-17 (D-125) — 학습형 화자 모델 실제 자료 시험(제품 연결 안 함)
- sherpa-onnx v2.0.1(TTS 없는 빌드) 화자 분리 + 임베딩 2종(wespeaker resnet34_LM, 3D-Speaker CAM++)을 0001P4 CH1·CH2에서 시험했다. 방식은 화자 분리 그대로(화자 2·4·6), 2초 고정 조각, 예시 비교 세 가지다.
- 목표 상황인 CH2(카메라 마이크만)에서는 어느 방식·모델도 기자와 인터뷰이를 가르지 못했다. CH1(핀)에서는 부분적이고 일관되지 않다. 자세한 수치는 DECISIONS D-125.
- 코드 변경·제품 연결 없음. 내려받은 파일은 `app/bin/sherpa/`(git 제외)에 있다.

## 세션 2026-11-17 (D-123·D-124) — 결함 구간 대체·낮출 구간
- 새 시험 tests/substitute.test.mjs 6개 통과. 자료는 합성이다(CH1 = 깨끗한 말소리 + 결함, CH2 = 37표본 늦고 극성 반대·저역 통과·잡음):
  - 시간 차·극성을 찾는다(±1표본).
  - 끊김·튐·지직·부딪힘 4곳을 모두 찾고 헛것은 1곳 이하다. 깨끗한 CH1에서는 거의 찾지 않는다.
  - 대체 구간 밖 표본은 비트 그대로다. 끊긴 말은 잔차 < 말 −6dB로 돌아오고, 크기는 ±3dB 안이다.
  - 렌더 = processAudio(최대 차 < 1e−6)이며 주는 채널은 그대로다. 파이프라인에 기록되고 잘못된 값은 거부한다.
  - duck은 구간만 정확히 −20dB이고, 레벨링은 낮춘 구간을 말소리로 재지 않는다(뒤 말소리 이득 차 < 2dB).
  - 화자 제안: 크기 차가 분명하면 작은 목소리를 후보에 넣지 않고, 같은 크기면 확신도 '낮음'.
- 실제 자료:
  - 0001P4 CH1+CH2(2채널로 묶은 시험 파일)에서 화면의 '결함 구간 찾기' → 2곳(174.6·189.9초 부딪힘). 시간 차 3.5ms·극성 반전·상관 0.448.
  - 구간 끝 고치기(종류 표시 지워짐)·선택 → 낮추기·낮추는 양 변경이 채널별 설정(channel_params)에 들어감을 브라우저에서 확인했다.
  - '낮출 목소리 찾기'는 CH2에서 확신도 낮음 + 경고이며 자동 적용하지 않는다. CH1(핀)에서는 후보의 60%가 인터뷰이였다(D-124 표).
- 전체 시험(`npm run test:log`) 328/328 통과.
- 청취는 아직 안 함: 대체 구간·낮춘 구간의 실제 소리는 사용자 청취가 필요하다.

## 세션 2026-11-17 (D-122) — 분리의 말소리 칸 한계
- 새 시험 tests/separation_speech_limit.test.mjs 3개 통과(잘못 지운 마찰음 −15dB까지만·쉼 −40dB 그대로·말 구간 잡음 칸 < −30dB·디지털 무음 뒤 바닥 회복·값 없음/한계 이상/direct는 예전과 표본 동일·범위 밖 거부·보고서 기록).
- 전체 시험 322개 중 321 통과, 실패 1 = frame_seek 임시 폴더 삭제 EPERM(부하 중, 전체 실행 2번 재현, 이번 변경과 무관) → 지우기 재시도(maxRetries 10) 추가 후 단독 통과. 고친 뒤 전체 재실행은 안 함.
- 실제 0001P4 CH2(분리 80·주변 −18·출력 +22·톤 맞추기 음색만) 말소리 한계 18/15/12dB: 시간만 나눈 첫 설계는 바닥 −46.9 → −44.5/−43.5/−42.2dB(실패, 93%가 말 구간) → 칸 조건 추가 후 바닥 −46.9 그대로, 말−바닥 24.7/24.8/25.0dB, 음색 차 2.1dB, 보호 칸 2.2%. 청취 12번(15dB).
- 화면(시험 서버 4341): '음성만 강조' → 서버 separation.speech_db 15·화면 15, 숫자 칸 20 입력 → 서버 20, 엔진 없음일 때 조절 꺼짐, 콘솔 오류 없음.
- 음성 대 주변 소리(사용자 청취 후): 평균 차 CH1 16.9/12번 14.0, 중앙값 차 13.7/19.2, 레벨링 후보 g3 중앙값 31.1. 청취 13번.
- 13번이 낫다(사용자) → 버튼 값 변경, 화면에서 버튼 → 서버 dereverb 60·wet 94·level 100·목표 −26·제한 −2·speech_db 15 확인. `node --check app/public/restore.js` 통과.
- 음질 후보 h1~h4 렌더·측정(꼬리·또렷함 지표): 울림 80·100은 60과 같음(RT60 244ms), EQ 후보 또렷함 +2.3dB·음색 차 3.3dB. 청취 14번.

## 세션 2026-11-14 (D-121) — 출력 이득
- 새 시험 tests/out_gain.test.mjs 2개 통과. 전체 시험 319/319 통과.
- 0001P4 CH2 변형: e5(레벨링 100·목표 −26, 음량 맞춤 끔) −37.7 LUFS·말−바닥 31.8dB(한계 ±12dB) / e6(출력 이득 +22dB·제한 −2dBTP) −26.1 LUFS·트루 피크 −2.6dBTP·제한 표본 0·말−바닥 24.5dB·음색 차 2.2dB. 청취 파일 11번(음량 그대로).
- 시험 서버(4341) 다시 띄운 뒤 두 클립(WB·노출)과 CH2 설정 다시 적용, 화면 CH2 '출력 이득' 22·'주변 소리 남김' 87 확인.

## 세션 2026-11-13 (D-120) — 음성만 강조·주변 소리 남김
- 변형 e1~e4(분리 DFN3 마스크 80, 잡음 감쇠·게이트 0, 톤 맞추기 CH1, wet 100/94/87/75) 렌더·측정: 말−바닥 38.1/29.2/24.5/20.2dB, 음색 차 2.7/2.4/2.2/1.7dB. 청취 파일 7~10번(−26 LUFS, 잘림 없음).
- 화면(시험 서버 4341, 크롬): CH2 '주변 소리 남김' = 87·힌트 −17.7dB·분리 dfn3, 94로 바꾸면 서버 wet 94, 되돌림 확인. `node --check app/public/restore.js` 통과. 엔진 변경 없음(전체 시험은 직전 317/317).

## 세션 2026-11-13 (D-117~D-119) — 남은 개발 항목
- 새·바뀐 시험: `mkv_timing` 2/2(합성 6종 판정·패킷 수 = 전체 읽기, 판정 못 하면 null), `sad_wasm` 1/1(SIMD = JS, 정합 바이트 같음 — 다른 프로세스에서 SIMD 끄고 대조), `motion_d113` 4/4(바꾸기 전 해시 그대로), `restored_clip` 7/7(RESTORED-range-audio 새로), 노이즈 관련 시험 49/49.
- 실제 파일: MKV 렌더물 10개 블록 머리 판정 = 전체 읽기(6~11ms vs 240~960ms). 1440×1080 10bit 정합 하나 680 → 375ms(결과 같음).
- 전체 `npm test`: **317/317 통과**(1210초).

## 세션 2026-11-07 (D-113~D-116) — 실제 P2 카드 재시험
- 실제 카드(E:, 207클립 AVC-Intra 1440×1080i): `node research/p2-card-2026-11-07/run.mjs --port 4340 --shot 01047D --at 400`(시험 서버 `LOCALAPPDATA=<임시> NRS_PORT=4340 node app/server.mjs`). 결과 `research/p2-card-2026-11-07/result-01047D*.json`. 원본 SHA-256 전후 같음(eb6045e9…) — 매 실행.
  - 구간 재생: 복구 0/200/400초 3.8/4.2/5.5초, 편집 file 모드(카메라 프록시).
  - 노이즈 첫 미리보기: 바꾸기 전 12.9/9.9/12.4초 → 뒤 7.6/4.8/4.7초, 같은 프레임 다시 0.03초.
  - 보정 조각(노이즈 v2+WB, 960폭): 280/189/174초 per 5초 조각, 0.66MB/초.
  - 구간 렌더 5초: 처음 .mov로 요청 → UNSUPPORTED_OUTPUT(정상 거부, 스크립트 오류), .mkv → **BAD_PARAM 잡음 샘플 구간 밖(결함, D-115)** → 수정 뒤 성공 666초 → D-116 뒤 378초. 150프레임·tb·4ch 240240표본·SHA 같음. 같은 설정 다시 렌더는 재사용(19초, D-089).
- 일회 대조: 정합 바꾸기 전(b8bc938) = 뒤 — 실제 P2 프레임 이웃 2개, 합성 4종 mv·sad 해시 같음. 실제 카드 짧은 클립 4개 패킷 시각 = 디코드 시각.
- 새·바뀐 시험: `motion_d113` 4/4, `cache_cap` 1/1, `packet_timestamps` 2/2, `partial_render` 6/6(PR-noise 새로 — 문맥은 contextClip, 없으면 BAD_PARAM), `preview_timebase` 4/4(D081 클립 중간 — 처음 원본 전체 문맥으로 실패했다가 원래 클립 한정 뒤 통과), `denoise_reuse` 3/3.
- 전체 `npm test`: 1차 312/313(D081 — D-115가 원본 전체를 문맥으로 씀 → 원래 클립 한정), 2차 312/313(playback_quality 복구 원본 재생 API — 부하로 변환 임시 파일이 20초 안에 안 생기면 빈 응답 → 변환 끝날 때까지 기다리게 고침, 단독 2초 통과), **3차 313/313 통과**(1084초).

## 세션 2026-11-02 (D-112) — 재생 중 보정 영상 길이 제한 없앰
- `node --test tests/chain_preview.test.mjs` → **4/4**(새: 조각 30/30/10프레임·moof·첫 시각 0·한 파일 결과와 평균 차 < 2.5·임시 파일 없음·무손실 조각 거부 / API: 10~끝 2조각, at_frame 200 → 조각 1만 먼저, 조각 0은 요청 때 만들어 보냄, Range 206, 없는 번호 400, 한 파일 요청 400, 예전 key 404·예전 조각 파일 지움, 효과 없음 NO_VIDEO_EFFECT).
- 브라우저(내장, 4330): 640×360 MXF 40초, WB v3, 작업 구간 0~39.97초 → 8조각. 재생 3초 원본 4.92 / 보정 4.91초, 32초 찾기 → 조각 6 새로 만들기 → 5.8초 뒤 표시(위치 차 0.002초), 서버 오류 없음. 화면 캡처는 창이 가려져 실패(값으로 확인).
- 미실행: 4K·노이즈 v2 긴 구간, 효과를 바꾸며 재생(시험의 API 경로로만 확인).
- 전체 `npm test`(D-110~D-112 함께): **305/305 통과**(16분28초).

## 세션 2026-11-02 (D-111) — 노이즈 미리보기 빠르게(결과 같음)
- 새 시험 `node --test tests/denoise_reuse.test.mjs` → **3/3**: 바꾸기 전 코드(b95fbce) 출력 해시 3종 고정, 정합 재사용 = 새로 계산(값 5종 × 2형식, 정합 4번만), 정지 프레임 미리보기 값 변경 때 정합 재계산 0·처리 PNG = previewVideoFrame.
- 일회 대조(시험 밖): 바꾸기 전 `engine/denoise.mjs`와 24가지 조합 출력·통계 같음.
- 관련 회귀: `frame_preview`·`partial_render`·`denoise_chroma`·`preview_noise_edge`·`engine` → 통과(15/15, 37/37).
- 시간(1080i MXF, 디코드 캐시): 노이즈 값 변경 13.9 → 2.1초, 첫 미리보기 12.8 → 8.3초, 노이즈+WB+노출 값 변경 14.0 → 2.4초.
- 미실행: 브라우저 화면에서 슬라이더 끌기 체감, 4K 재측정(처음 49초).

## 세션 2026-11-02 (D-110) — MP4/MOV VFR 판정을 표본 표로
- 새 시험 `node --test tests/mp4_timing.test.mjs tests/vfr_fixed_rate.test.mjs` → **7/7**: 합성 6종(CFR B-프레임·faststart·MPEG-2 MOV·VFR MP4·VFR MOV·음성 트랙 먼저) 표본 표 판정 = 전체 읽기 = inspect, 표본 수 = nb_frames. 조각 MP4·잘린 파일·MP4 아님·파일 없음·없는 트랙 번호 → null. 실제 기기 표본(DJI·GoPro·휴대폰) 같은 답.
- 시간: 448MB MPEG-2 MOV 전체 읽기 470ms → 표본 표 3.5ms, 작은 파일 120~153ms → 0.7~1.8ms.
- 미실행: 느린 카드·USB 리더에서의 실제 열기 시간(로컬 SSD만). 전체 `npm test`는 마지막에.

## 세션 2026-11-02 (D-109) — 구간 복구 결과 타임라인 연결
- `node --test tests/restored_clip.test.mjs` → **6/6**(새 RESTORED-range).
- 브라우저(내장, 4330): 빈에 합성 29.97 MXF(360프레임) → 복구 화면 API 구간 [60,150) 노이즈 렌더(90프레임) → `/api/sequence/restored` range {60,150} → `/api/sequence/build`: 원본 0~29 + 복구 70~139 = 100프레임, MLT 복구 producer 0~89·항목 10~79; 구간 밖 40~100은 400(이유 문구). 편집 화면 프로그램 모니터 t=10/40/99 위치 0.3347/0.6683/2.637초(기대 +0.001초), 20→끝 재생: 경계에서 복구 프록시로 바뀌고 99프레임에서 멈춤.
- 미실행: 화면 클릭으로 하는 '타임라인 클립에 넣기'(내장 브라우저 창이 가려져 클릭 입력 불가 — 같은 함수를 스크립트로 확인), 전체 `npm test`(마지막에).

## 세션 2026-11-02 (D-108) — 첫 화면 빠르게
- `node --test tests/proxy_segments.test.mjs` → **6/6**(새 SEG-6: stream=1 첫 조각 180~480ms·끝 530~1015ms·조각 35개, 받은 바이트 = 다 만든 파일, 이미 있는 구간 8회 반복 200, 음성 흘려받기 바이트 같음·조각 ≥ 6, 잘못된 번호 400). SEG-3(음성 표본 위치) 그대로 통과.
- 관련 회귀 `node --test tests/playback_quality.test.mjs tests/restored_clip.test.mjs tests/restore_api.test.mjs tests/proxy_segments.test.mjs` → 1·2회차에서 P2-direct(예전 전체 프록시 빈 응답 경합)·SEG 파일 끝 처리되지 않은 예외(이름 바꾸기 ENOENT) 발견 → 수정 후 **29/29**.
- 브라우저(내장, 4330, 합성 1080i 50Mbps MXF 60초): 새 위치 첫 화면 수정 전 1.30~1.81초 / 흘려받기만 1.10~1.58초 / 최종 **0.58~0.76초**, 이미 만든 구간 0.09~0.4초. 27.5초부터 12초 재생: 11.944/12.005초·waiting 0·버린 프레임 0·버퍼 25.0~50.1 한 덩어리. 재생 중 57.5초 찾기 → 끝까지.
- 미실행·미검증: 편집 화면 모니터에서 같은 측정(같은 재생기), 실제 P2·30분 원본, 다른 브라우저. 전체 `npm test`는 다음 단계들과 함께 마지막에.

## 세션 2026-11-02 (D-107) — 부분 구간 복구 렌더
- 새 시험 `node --test tests/partial_render.test.mjs` → **5/5**: 합성 MPEG-2 4:2:2 인터레이스 MXF(긴 GOP·B프레임) 300프레임, 노이즈(시간축 반경 2)+WB. 구간 [5,60)·[200,290)·[250,300)(시작 가장자리·3초 넘게 뒤 찾아가기·원본 끝) 각각 출력 프레임 = 전체 렌더 같은 프레임 framemd5 **모두 같음**, 음성 = 원본 같은 구간 표본 **모두 같음**(16비트), 출력 음성 시작 0초, 원본 SHA-256 그대로. 음성 효과 켠 구간 [120,180): 처리 음성 표본 수 = 구간, 영상 같음. VFR·범위 밖 거부, 임시 파일 없음.
- `restore_api.test.mjs` M3-gui에 API 구간 렌더(잘못된 구간 BAD_RANGE, [10,25) 15프레임, 화면 설정 그대로) → 통과.
- 시간(320×180, 노이즈 반경 2, 부하 없음): 전체 300프레임 48.0초 / 구간 55프레임 11.3초 / 90프레임 18.1초 — 처리 시간이 프레임 수에 비례.
- 브라우저(내장, 4330 시험 서버): 합성 640×360 MXF 599프레임, 내보내기 → 복구 렌더 '작업 구간만' 체크 → 렌더 완료, 보고서 range_frames {0, 300, full:false}, 출력 300프레임, 경로 `range:source frames 0~299`·`audio:source-pcm range-trim (pcm_s16le)`. 콘솔 오류 없음.
- 전체 `npm test`: **296/296 통과**(18분13초).
- 미실행·미검증: 실제 P2(별도 음성 WAV) 구간 렌더, 30분 원본 뒤쪽 구간의 찾아가기 시간, `npm run test:quality`(전체 렌더 경로 바이트 같음 — 기존 불합격 3/5 유지로 봄).

## 세션 2026-11-02 (D-106) — 표시 프록시 구간 변환
- 새 시험 `node --test tests/proxy_segments.test.mjs` → **5/5**: SEG-1 안내(150프레임 구간·VFR 제외), SEG-2 구간 영상 = 원본 프레임 [i·N,(i+1)·N) 첫·가운데·끝 대조와 프레임 수·첫 PTS 0, SEG-3 음성 첫 내용 표본 = 안내 식 + 1024표본(같은 파일·따로 받은 음성, 상호상관 어긋남 0표본, 상관 0.95), SEG-4 대기열(미리 바꾸기 잡힘·같은 구간 한 번), SEG-5 HTTP.
- 시험 중 고친 것: 초 단위 `trim=start`가 경계를 걸친 앞 프레임을 넣어 한 프레임 어긋남 → `start_pts/end_pts`. 미리 바꾸기가 두 자리를 차지해 먼 탐색이 5.1초 → 선점 추가 후 1.7~2.0초. 붙이는 중인 구간을 다시 받던 것 → `queued` 표시.
- SEG-4 첫 판은 전체 시험 부하에서 실패(미리 바꾸기 30초 안에 안 끝남). CPU 8개 바쁜 루프 부하에서 재현: Windows가 BELOW_NORMAL 미리 바꾸기에 60초 동안 시간을 주지 않음(의도한 양보). 시험을 '잡혀 있음 + 화면 요청 때 그 작업을 그대로 씀'으로 바꿈 → 평상시 5/5, 같은 부하에서 통과(11.8초).
- 관련 회귀 `node --test tests/proxy_segments.test.mjs tests/restore_api.test.mjs tests/playback_quality.test.mjs tests/layout_store.test.mjs tests/sequence.test.mjs tests/restored_clip.test.mjs tests/source_browser.test.mjs tests/timeline_view.test.mjs` → 41/41.
- 전체 `npm test`: 1회차 290/291(SEG-4 위 내용) → 수정 뒤 **291/291 통과**(21분46초).
- 브라우저(내장, 4330 시험 서버): 복구 화면 실제 조작(타임라인 2:30 → 재생 2:34, 음성 미터 −18dB), 편집 소스 모니터 프레임 4200 = 140.141초 1.9초, 프로그램 모니터 프레임 5000 1.25초, 145.5→160.5초 재생 15.000/15.047초·waiting 0·버린 프레임 0·버퍼 한 덩어리.
- 전후 측정 `research/proxy-segments-2026-11-02/`(bench.mjs, bench-result.json, REPORT.md).
- 미실행·미검증: 브라우저 안 음성 표본 단위 위치, 긴 재생 버퍼 버리기, 실제 P2·30분 원본, `npm run test:quality`(표시 전용 변경 — 렌더·품질 경로 안 바뀜).

## 세션 2026-11-02 (D-105) — 미커밋 D-093~D-104 전체 시험·시험 두 가지 수정
- 1회차 `npm test`(12:06~12:25): **287개 중 285 통과 / 2 실패**.
  - `M1-preview`(tests/engine.test.mjs): "구간 밖 잡음 샘플 미리듣기 결과가 다름(0.00179)". 단독 실행에서도 재현. 원인 = D-101의 디코드 여유 0.1초로 far 버퍼가 0.1초에서 시작하는데 비교 기준 wide는 0.2초 시작 → STFT 프레임 위치 차이. 기준을 0.1~7초로 맞춤(`engine/checks.mjs`).
  - `tests/frame_preview.test.mjs` 정리 단계 EPERM(임시 폴더 rm). 단독 실행 7/7 통과 → 부하 중 파일 잠금. `cleanupContext`에 rmSync 재시도.
- 수정 뒤: `node --test tests/engine.test.mjs tests/preview_noise_edge.test.mjs tests/audio_preview_cache.test.mjs tests/preview_timebase.test.mjs` → 40/40. `node --test tests/frame_preview.test.mjs` → 7/7.
- 2회차 `npm test`(12:31~12:51, 20분15초): **286/286 통과**, 실패·건너뜀 0.
- 미실행: `npm run test:quality`(엔진 동작 변경 없음 — 기존 불합격 3/5 유지로 봄), 실제 P2 카드.

## 세션 2026-10-30 (D-104) — Codex 재검토 S1~S6 반영
- 범위: 연구 하네스(`research/filmcraft-integration-2026-10-28/aprime/`)와 보고서만. 앱 코드·기존 테스트·다른 작업의 미커밋 변경·사용자 서버 4310·사용자 데이터 손대지 않음. 앱 경로 git 항목 39개(작업 시작 때와 같음). FilmCraft GUI·Rust 빌드는 재실행하지 않음.
- 새 파일: `REVIEW_RESPONSE_CLAUDE_2.md`, `aprime/`의 `avsync_pts.mjs`·`avsync_controls.mjs`·`sidecar_contract_check.mjs`·`export_route_check.mjs`·`reclassify_gui.mjs`·`timecode.mjs`.
- 수정: `REPORT.md`(3판 정정), `aprime/sidecar.mjs`·`gui.mjs`·`gui_bench2.mjs`·`export_bridge.mjs`(주석)·`rust/apply_aprime.sh`·`rust/aprime-ffsrc/src/lib.rs`(미빌드), `.gitignore`.
- 결과:
  - `node avsync_controls.mjs` → **10/10 기대대로**(합격 3: 원본·양쪽 0.5초 시작·AAC 편집 목록 / 불합격 7: 음성 ±120ms·+1.5ms·편집 목록 없는 AAC·중간 200ms 공백·삐 누락·0.1% 드리프트). 2판 검사는 +120ms·+1.5ms·중간 공백을 합격으로 냄.
  - 2판 FilmCraft 출력 3개 `avsync_pts --ref` → 3/3 합격(시작 차 0, 원본 대비 변화 0ms).
  - `node sidecar_contract_check.mjs` → **6/6**(300프레임, 첫 삐 0.021/120.021/−119.979/0.021/0.021ms, 중간 공백 거부). 합성 P2형 120프레임·TC 108000 확인. `timecodeFrames` 10가지 기대값.
  - `node export_route_check.mjs` → 통과(CH1 440Hz·CH2 880Hz 진폭 변화 0dB, 트랙별 삐 9/9·오차 최대 0.021ms, verifyExport ok). 기존 smoke 출력은 두 트랙 모두 440Hz 재확인.
  - `node reclassify_gui.mjs` → CPU 합성 27/27, FXC 오류 27/27, 업데이트 확인 실패 로그 6/27(회차별 전체 로그 27/27).
- 검증: 원본 SHA-256 불변(동기 시험·합성 P2형). `auditRepository` → ok, findings 0. `node --check aprime/*.mjs` 26/26.
- 미실행: FilmCraft GUI 재측정(패치 빌드 필요), Rust 빌드, GPU 합성 성공 조건, 출력 장치 A/V 실측, 실제 P2 카드, 전체 `npm test`(앱 코드 변경 없음).

## 세션 2026-10-28 (D-103) — Codex 검토 반영·A′ 격리 검증
- 범위: 보고서 수정과 격리 실험만. 앱 코드(`app/`·`engine/`·`cli/`·`tools/`)·기존 테스트·다른 작업의 미커밋 변경·사용자 서버 4310·사용자 데이터 손대지 않음. 앱 경로 git 항목 39개(작업 시작 때와 같음).
- 새 파일·수정 파일:
  - `research/filmcraft-integration-2026-10-28/`의 `REPORT.md`(2판), `REPORT_v1.md`, `REVIEW_RESPONSE_CLAUDE.md`, `.gitignore`
  - `aprime/`: 스크립트 20개, `rust/`(공급자 크레이트), `out/`(원시 결과)
- 빌드:
  - 바닐라 성공(33분 31초, `build_vanilla_ok.log`).
  - A′ 재빌드는 rustc "액세스 거부"로 실패(`build_aprime_blocked.log`).
- GUI(DX12, 3회 중앙값):
  - XDCAM 중간 탐색: 자체 디코더 18,969ms / Y4M 137ms.
  - 재생: Y4M 1080 74~108장 표시·144~175장 누락(10초). 렌더 p95 348~552ms.
  - A/V: 내보낸 파일 0.02ms.
  - Vulkan 회차 27개는 검은 화면이라 무효(`vulkan_program_black/`).
- 현재 앱(5회): 중간 탐색 MP4 383 / XDCAM 317 / 합성 443ms, 반복 1.2~1.9ms.
- 사이드카 이어 읽기(초당 프레임): MP4 108, XDCAM 43, 합성 28, WB 복구 10.
- 검증:
  - 원본 SHA-256이 모든 실행 전후 같다.
  - Y4M·결과 캐시가 바이트 대조로 일치한다.
  - `auditRepository` → ok, findings 0.
  - `node --check` 20개 통과.
  - 내 프로세스는 남은 것이 없다(사용자 서버 PID 18452 유지).
- 미실행: 공급자 경로 GUI 시험, 전체 `npm test`(앱 코드 변경 없음), 실제 P2 카드, GPU 사용률.

## 세션 2026-10-28 (D-102) — FilmCraft 엔진 재사용 재검토·통합 실험·같은 조건 성능
- 범위: 조사·실험·권고만. 앱 코드(`app/`·`engine/`) 변경 없음, 기존 미커밋 변경·사용자 데이터·사용자 서버(4310) 손대지 않음.
- 새 파일: `research/filmcraft-integration-2026-10-28/`(fc_session·experiment·fidelity_baseline·bench_playback·bridge·probe_stream·probe_mcp.mjs, REPORT.md, out/*.json). 큰 매체·PNG·MP4·MOV는 .gitignore.
- 결과 요약: MP4 720p 탐색 A 345~361ms / B 411~719ms, 반복 A 3ms / B 94ms. XDCAM 1080i 탐색 A 371~438ms / B 13.3~17.4초. 잡음 감소 ON 프레임당 A·B 모두 13~17초. 연속 디코드 FFmpeg 174~579fps / FilmCraft 82~373fps, AVC-I는 FilmCraft 거부. 보정 재생 미리보기 0.15~0.29× 실시간. FilmCraft 프레임 대 FFmpeg 루마 MAE 0.01~0.86(같은 RGB 왕복 기준선과 같은 수준). P2 계열 직접 열기는 조용히 엉뚱한 그림(MAE 327/1023).
- 검증: 모든 실험 원본 SHA-256 전후 같음. `node --check` 새 스크립트 7개 통과. `auditRepository` → ok, findings 0. 실험 종료 후 filmcraft-cli·ffmpeg·melt 프로세스 없음 확인(사용자 서버 PID 18452 유지).
- 미실행: 전체 `npm test`(앱 코드 변경 없음), 실제 P2 카드, 연속 재생 A/V 동기, GPU 사용률.

## 세션 2026-10-27 (D-101) — 음성 복구 A/B 미리듣기
- 변경 파일: `app/public/restore.js`(ensurePreview·togglePlay), `engine/preview.mjs`(잡음 샘플 디코드 여유·먼 잡음 샘플 이어 붙이기), `tests/preview_noise_edge.test.mjs`(신규), 문서 3개.
- 실제 영상(525.7초 H.264+AAC 스테레오, 채널별 잡음 88.3~89.3·26.6~27.6초): 120~140초 미리듣기에서 원음 대비 차이 CH1 −10.8dB·CH2 −9.9dB, 표본 일치 0%(복구 처리됨 확인). 0~10초 `previewAudio`: 예전 코드 BAD_PARAM, 수정 코드 OK(36.3초).
- `node --test tests/preview_noise_edge.test.mjs tests/audio_preview_cache.test.mjs tests/preview_timebase.test.mjs tests/restore_api.test.mjs` → **24/24 통과**. 신규 시험 1(AAC 끝 시각 7가지)은 합성 파일에서 1표본 부족이 재현되지 않아 예전 코드에서도 통과한다(회귀 보증 아님 — 실제 영상 재현으로 대신 확인). 신규 시험 2(먼 잡음 샘플)는 예전 코드라면 BAD_PARAM이고, 수정 코드는 클립 전체 처리 대비 −59.5dB. 문서 작성 중 셸 따옴표 오류로 앞의 세 파일(11개)이 한 번 더 실행됨 — 11/11 통과.
- UI(내장 브라우저, 4310 재시작 후): 재생 위치 5:16에서 재생 → 9초 뒤 작업 구간 5:16~5:26 미리듣기 완료 → 영상 음소거·A/B 오디오 재생, 구간 끝에서 처음으로 반복 확인. 원본/복구 모니터 pointerdown으로 A/B(orig↔processed) 전환 확인. 소리 자체는 들어 보지 않았다.
- 미실행: 전체 시험, 품질 게이트, 사용자 청취.

## 세션 2026-10-27 (D-099·D-100) — 취소 정규화·API 대기 원인·실영상 A/B·품질 게이트
- 범위: 사용자 남은 작업 1~5. AGENTS.md·DEVELOPMENT_SPEC.md 전체, D-097·D-098 기록, Git 상태 확인. 기존 미커밋 변경 보존. D-100(복구 원본 재생 재인코딩 생략) 코드·시험은 다른 세션이 수행, 기록만 여기에 통합.
- 변경 파일: `engine/render.mjs`(renderProject 취소 정규화), `engine/checks.mjs`(T-09는 CANCELLED·130만 인정), `tests/render_cancel.test.mjs`(신규), `tests/restore_api.test.mjs`(waitJob 정지 판정), `docs/DECISIONS.md`·`PROGRESS.md`·`TEST_REPORT.md`. D-100: `app/lib/restore_api.mjs`·`tests/playback_quality.test.mjs`(다른 세션). 진단 스크립트·로그 `research/qa-followup-2026-10-27/`(MKV·작업 백업은 .gitignore).
- 취소: `node --test --test-reporter=spec tests/render_cancel.test.mjs` → 3/3. 정규화를 잠시 끈 사본에서 같은 시험 2 실패(pre 단계 ABORT_ERR — 원인 재현) 후 복원. `node --test --test-reporter=spec --test-name-pattern="VFR, 영상 1.5초" tests/integration_d080.test.mjs` → 1/1 통과, 68.7초(`d080-vfr-cancel.log`).
- M3 API: `node research/qa-followup-2026-10-27/m3-api-latency.mjs none` / `… cpu 8`(NRS_THREADS=2) → 20.4초 / 57.1초 모두 완료, 진행률 단조, 최장 무변화 10.8초(`m3-latency-cpu8.json`). `m3-latency-none.json`은 문서 작성 중 셸 따옴표 오류로 의도치 않게 다시 실행돼 덮어써졌다(26.0초, 기본 스레드, 다른 시험과 동시 — 같은 결론: 완료·최장 무변화 4.3초). 부분 부하 `restore_api.test.mjs`(시작 후 약 8분만 8스레드 부하, 이후 다른 세션이 부하 종료) → 12/13, M3 87.0초 통과, FC-gui 응답 300초 초과 실패(낮은 우선순위 개요 작업 굶음 추정, `restore-api-under-cpu8.log`). 부하 없이 D-100 뒤 13/13(`restore-api-after-d100.log`).
- 실영상 A/B: `node research/qa-followup-2026-10-27/ab-playback.mjs stab` / `expo` → `ab-0155D5.json` / `ab-0153K1.json`(수치·해석은 DECISIONS D-099). 저장본 프로젝트 사본, 원본은 읽기만, 새 픽셀·소리 생성 없음. 0155D5 무손실 체인 315프레임 112.2초.
- 품질: `npm run test:quality`(NRS_THREADS=2) → **불합격, 통과 3·실패 5·미실행 0**(`quality-gate.log`, `test-media/quality/quality-2026-10-27T06-02-32-059Z.json`). 실패 수치 10-26과 동일(v2@48k 마찰 −33.3·파열 −38.4dB, v3@48k 파열 −10.1dB, v3@44.1k 마찰 −10·파열 −11.1dB, 헤드룸 미측정 2 — 손실 0). 기준·대상 변경 없음.
- 집중 회귀: `NRS_THREADS=2 node --test --test-reporter=spec --test-concurrency=2 tests/render_cancel.test.mjs tests/integration_d080.test.mjs tests/frame_seek.test.mjs tests/exposure_stability.test.mjs tests/frame_preview.test.mjs tests/chain_preview.test.mjs tests/playback_quality.test.mjs` → **32/32**, 376.3초(`focused-regression.log`).
- 전체: `$env:NRS_THREADS='2'; node --test --test-reporter=spec --test-concurrency=4 "tests/**/*.test.mjs"` → **284/284 통과, 0 실패·취소·건너뜀·todo**, 1266.3초(`full-tests.log`). 이전 실패 2개(VFR 취소·M3 대기) 해소.
- 무결성·비생성: 0155D5/0153K1 원본 영상과 별도 음성 SHA-256 4개 시작·끝 모두 일치(`source-integrity-start.json`·`-end.json`). 0153K1 최종 출력 279프레임·yuv420p10le·pc·SAR 4:3·프레임 플래그 TFF(스트림 표기 `tb`는 FFV1 디코더 표기 — 합성 시험으로 확인). `node --check` 변경 파일 모두 0, `git diff --check` 0, `auditRepository` ok/findings 0.
- 미실행/한계: 사용자 화면 육안 재생 판정, 큰 밝기 변화 실영상, 송출 장비 수용. 라이브 4310 작업 목록이 조사 중 0개가 됨(`/api/restore/remove`, 저장 안 됨 — 사용자 조작 추정). 디스크 저장본은 2개·선택1 그대로이며 백업만 하고 복원하지 않았다. 진단용 CPU 부하가 사용자 앱의 재생 준비를 늦췄다(D-100 원인 ②) — 이후 사용자 앱이 켜진 동안 인공 부하를 띄우지 않는다.

## 세션 2026-10-27 (D-098) — 시간 축·글꼴·화면 고정 노출
- 요구/범위: 사용자 확인 '화면의 지정 위치·모양 고정'. M2/F-03 노출 안정화, M4/F-06 편집·복구 시간 축 조작, GUI 가독성 보완. 앞선 D-097의 재생 잔상/뿌연 비교 수정도 유지. DEVELOPMENT_SPEC 전체와 Git 상태·도구·하드웨어 확인 후 구현, 기존 미커밋 변경 보존. Node v24.22.0·Shotcut FFmpeg/ffprobe n9.0.2·i7-4720HQ/16GB·GT750M+HD4600, CPU 처리. 의존성·모델·글꼴 다운로드 없음.
- 변경 파일(이번 추가분): `app/public/timeline_view.js`(신규), `app/public/restore.js`, `app/public/seq.js`, `app/public/index.html`, `app/public/fc-theme.css`, `app/lib/restore_api.mjs`, `engine/exposure_stability.mjs`(신규), `engine/exposure.mjs`, `engine/auto.mjs`, `engine/video_render.mjs`, `engine/frame_preview.mjs`, `engine/preview_cache.mjs`, `engine/chain_preview.mjs`, `tests/timeline_view.test.mjs`·`tests/exposure_stability.test.mjs`·`tests/frame_seek.test.mjs`(신규), `docs/DECISIONS.md`·`PROGRESS.md`·`TEST_REPORT.md`. 진단/검증 스크립트와 로그는 `research/ui-exposure-stability-2026-10-27/`. 이 밖의 시작 전 변경은 이번 성과로 주장하지 않는다.
- 기능: 양쪽 시간 축 확대/축소·좌우 이동·전체 보기(마우스 시각 기준 확대), 한글 UI 맑은 고딕 13px·시간 Consolas·대비/줄 흐름 개선. 노출 기하/피부 경계/명암 기준 고정 + 기본 1.5초 보정량 평활화·최대 0.5EV/초. 기준 밝기 변경과 영역 기준은 분리. API 유효성·취소·VFR 실제 시각·캐시 메모리 상한 포함. 설계·한계는 D-098 결정 참고.
- 최초 집중 실행: `node --test --test-reporter=spec tests/timeline_view.test.mjs tests/exposure_stability.test.mjs tests/exposure_v3.test.mjs tests/chain_preview.test.mjs tests/auto.test.mjs` → **16/16**, 65.0초(`focused-tests.log`). 마지막 auto.test.mjs는 존재하지 않아 이 실행의 검증 항목에 포함되지 않았다. 최초 신규 시험만 실행 때 테스트 하네스의 cache.close/frame 잘못된 호출 1건을 올바른 render/reset API로 고친 후 재실행했다.
- 전체 회귀: `$env:NRS_THREADS='2'; node --test --test-reporter=spec --test-concurrency=4 "tests/**/*.test.mjs" *> research/ui-exposure-stability-2026-10-27/full-tests.log` → **종료 1, 278개 중 276 통과 / 2 실패 / 0 취소·건너뜀·todo**, 1830.98초(30분31초). 시작 시점 스냅샷이라 이후 full-range/SAR·CFR 탐색 수정과 추가 2시험은 아래 집중 회귀로 별도 검증했다. 실패 1: 기존 `tests/integration_d080.test.mjs:436` VFR 취소 `ABORT_ERR` 대 `CANCELLED`(D-093 기준 커밋 재현 및 D-097과 같은 오류, 이번 기준선 재실행은 하지 않음). 실패 2: `tests/restore_api.test.mjs:256` WB 영역·노이즈 렌더 waitJob 대기시간 초과. 병렬 부하 가능성이 있으나 원인 확정하지 않음, 테스트 시간/기대값 변경하지 않음.
- full-range/SAR 수정 후 집중 회귀: `$env:NRS_THREADS='2'; node --test --test-reporter=spec --test-concurrency=2 tests/exposure_stability.test.mjs tests/exposure_v3.test.mjs tests/chain_preview.test.mjs tests/frame_preview.test.mjs tests/stabilize.test.mjs tests/restore_api.test.mjs tests/timeline_view.test.mjs *> research/ui-exposure-stability-2026-10-27/final-regression.log` → **42/42 통과**, 390.94초. 전체에서 시간 초과 난 M3 API 시험도 이 실행에서 통과. 전체 실패를 없던 것으로 보지 않는다.
- 마지막 CFR 탐색/매개변수 검증 후: `$env:NRS_THREADS='2'; node --test --test-reporter=spec --test-concurrency=2 tests/frame_seek.test.mjs tests/exposure_stability.test.mjs tests/frame_preview.test.mjs tests/chain_preview.test.mjs *> research/ui-exposure-stability-2026-10-27/seek-final-regression.log` → **15/15 통과**, 175.40초. NTSC MXF·MKV에서 11개 시작 위치 × 단일/일괄3장/지속3장 읽기가 처음부터 센 프레임과 정확히 같고 SHA 불변. 고정 ROI/매트 불변·밖/검정 보존·기준 변경·평활/변화율·VFR PTS·취소/범위 오류·저장/역순 캐시·미리보기/출력·10bit pc/SAR 검증 포함. 이 15개는 앞 집중 시험과 중복되므로 합계 고유 시험 수로 더하지 않는다.
- 실영상: `node research/ui-exposure-stability-2026-10-27/verify-real.mjs` → 0153K1 전체 279프레임 FFV1 렌더. 첫 부분구간 시도는 기존 partial-render 미지원으로 거부되어 전체로 변경. 첫 전체 결과는 pc→tv·SAR 유실을 드러냈고 출력 색 옵션/setsar 수정. 수정 후 0/끝은 일치했으나 중간139가 달라 `node research/ui-exposure-stability-2026-10-27/diagnose-frame139.mjs`로 처음부터 순서대로 읽어 비교: 출력139=엔진139, 당시 미리보기의 원본은138임을 확인했다. 1/4프레임 공통 CFR seek 수정 후 같은 진단에서 세 경로 모두139로 일치(`frame139-diagnostic.json`).
- 최종 실영상 검증: `node research/ui-exposure-stability-2026-10-27/verify-existing.mjs` → 이미 렌더한 수정본에서 출력은 처음부터 ordinal select, 미리보기는 수정된 seek로 독립 대조. **0/139/278프레임 처리 바이트 모두 동일**, 279장·yuv420p10le·pc·SAR4:3·TFF 유지. 원본/출력 PTS 최대 차 0.500ms(컨테이너 1ms 허용0.501ms), 음성 **110패킷 내용/시각 검증 통과**. `real-media-verified.json`/log. 원본 SHA `70ad9859c9d343e158d9c4a37743bf76191422a4993bb978c1413e518564d856` 불변. 이전 실패 JSON도 원인 기록으로 보존한다. 원본을 수정하거나 덮어쓰지 않았고 출력 MKV·PNG·작업 스냅샷은 폴더 .gitignore로 제외.
- UI: 별도 LOCALAPPDATA·4339 테스트 서버에 활성 프로젝트 사본, 내장 브라우저1280×720. 복구225%→pan끝→타임라인 클릭216프레임(고정 타원 SVG 동일)→전체100%; 편집 실제 클립1개(9초9프레임)→225%·pan·전체100%. 맑은 고딕13px·적응1.5·fixed 체크·페이지 가로 overflow 없음 확인. 도구 묶음은2줄, 버튼 한글 분절 없음. `ui-verification.json`, `restore-ui-final.png`. 시험 탭/서버 종료. 사용자 Chrome에는 손대지 않았으며 F5 필요. 육안으로 모든 문제 구간의 잔상이 사라졌다는 판정은 하지 않았다.
- 실제 적용: `/api/restore/session/save`→실제 Claude MSIX LocalCache 저장본 백업→`/api/restore/exit {save:true}`→같은 LOCALAPPDATA에서 `Start-Process -FilePath (Get-Command node).Source -ArgumentList 'app/server.mjs','--no-open','--port','4310' -WorkingDirectory 'C:\Users\Jnote\Desktop\news-editor' -WindowStyle Hidden`(PID23128). `node research/ui-exposure-stability-2026-10-27/apply-current.mjs` → 항목2·선택1 유지, 0153K1 masked_exposure에 fixed/ref0/region0/1.5초만 추가·저장. 기존 파라미터·마스크·활성 효과·기타 프로젝트 JSON 동일(새 history 항목 제외). 원본 SHA와 별도 음성 SHA `027c5a0b92b0b8bbfc07a4b935b3f922b4c34961405a77f79deb50a0896122fa` 검증, validation ok(`apply-verification.json`).
- 저장된 두 작업 최종 검증: `node research/ui-exposure-stability-2026-10-27/verify-workspace.mjs` → 백업과 현재 세션의 모든 항목 JSON이 요청한 네 파라미터·history 외 동일. 선택1 유지, 0155D5/0153K1의 원본과 별도 음성 SHA 모두 일치(`workspace-verification.json`).
- 정적 검사: `node --check`를 timeline_view.js/restore.js/seq.js/restore_api.mjs/exposure_stability.mjs/exposure.mjs/video_render.mjs/preview_cache.mjs/frame_preview.mjs/auto.mjs/chain_preview.mjs/frame_seek.test.mjs에 실행 → 모두0. `git diff --check` →0(기존 줄바꿈 경고만). `node --input-type=module -e "import {auditRepository} from './engine/safety.mjs';const r=auditRepository();console.log(JSON.stringify(r));if(!r.ok)process.exitCode=1;"` → **ok/findings0**, 네트워크/생성형 기능 추가 없음. 시험의 패턴 영상은 검증 전용이며 제품 생성 기능이 아니다.
- 미실행/남은 제한: 최종 수정 뒤 전체 30분 시험 재반복은 안 함(변경 영향 집중 회귀 완료). `npm run test:quality` 미실행, 기존 자음·헤드룸 품질 게이트 실패 미해결. 소스의 급격한 광량 변화·기록된 모션 블러·롤링셔터 완전 복원 미지원. 다음 작업은 보고한 구간의 실제 A/B 재생·적응 시간 검토, 이어 기존 VFR 취소 오류 정규화.

## 세션 2026-10-27 (D-097) — 재생 중 뿌연 비교·좌우 필드 잔상
- 범위: F-01 A/B 표시·F-04 잔상 검증, M3/M5 표시 경로 보완. 기존 미커밋 변경은 유지. 최종 흔들림 계획/워프/렌더 계산은 변경하지 않았다.
- 이번 변경 파일: `engine/chain_preview.mjs`, `app/lib/browser_proxy.mjs`, `app/lib/restore_api.mjs`, `app/public/restore.js`, `tests/playback_quality.test.mjs`(추가), `tests/restore_api.test.mjs`, `docs/DECISIONS.md`, `docs/PROGRESS.md`, `docs/TEST_REPORT.md`. 진단 스크립트/메타데이터는 `research/playback-quality-2026-10-27/`(`compare-source-proxy.mjs`, `verify-real.mjs`, `make-ramp.mjs`, `browser-ramp.mjs`, 비교 JSON·재시작 확인 JSON·로컬 미디어 제외 .gitignore). 시작 전에 존재하던 다른 미커밋 파일의 변경은 이번 작업으로 주장하지 않는다.
- 환경 확인: Node v24.22.0, FFmpeg/ffprobe n9.0.2-12-gc867e13549(`C:\Program Files\Shotcut`), i7-4720HQ(4코어/8스레드), GeForce GT 750M + Intel HD 4600. CPU 처리, 외부 설치/다운로드 없음. 기존 Node/FFmpeg 앱을 유지했다(Python은 버전 명령이 정상 버전 문자열을 주지 않아 이번 구현에 사용하지 않음).
- 실원본 원인 확인: `node research/playback-quality-2026-10-27/compare-source-proxy.mjs` → 0153K1의 같은 5.238566초에서 효과 없이 디코드·축소한 적색 채널 회귀 `고화질 원본 ≈ 0.854887 × 카메라 프록시 + 16.9677`, MAE 11.4713/255. 원본 재생만 카메라 프록시였기 때문에 비교 기준이 달랐다. 이 측정은 제작 장비의 올바른 입력 range를 확정하는 색 교정 시험은 아니다.
- 실제 엔진: `node research/playback-quality-2026-10-27/verify-real.mjs`(첫 실행은 저장한 스크립트를 `Get-Content … | node --input-type=module`로 실행, 이후 재실행 가능하도록 상대 import 경로 정리). 실제 P2 0153K1 157~162프레임(인물 노출)·0155D5 100~105프레임(흔들림 v3)을 새 재생 경로로 처리. 각 6프레임, 30000/1001fps, 960×720/SAR 4:3/DAR 16:9, BT.709, limited H.264, progressive. SHA-256 전후 동일: `70ad9859c9d343e158d9c4a37743bf76191422a4993bb978c1413e518564d856`, `b44bf73ec3bac18e3c6704d946d7d5fd7b3b42139057aa0f8017f4bc8eb776f7`. `real-media.json`에 결과. 원본에서 나온 MP4/PNG·프로젝트 스냅샷은 해당 폴더 `.gitignore`로 제외.
- 집중 회귀 1: `node --test --test-reporter=spec tests/playback_quality.test.mjs tests/chain_preview.test.mjs` → **6/6 통과**, 69.6초(소스 재생 경로 추가 전). 기존 무손실 체인 일치·취소·HTTP Range 포함.
- 집중 회귀 2: `node --test --test-reporter=spec tests/restore_api.test.mjs tests/restored_clip.test.mjs` → **18/18 통과**, 235.4초(`source-api-tests.log`). P2 원본/카메라 프록시가 함께 있어도 실제 원본에서 재생 표시를 만들고, 생성 후 Range 바이트 일치. 편집 모드의 복구 결과·음성 전용 연결 프록시 회귀 통과.
- 최종 표시 회귀: `node --test --test-reporter=spec tests/playback_quality.test.mjs` → **4/4 통과**, 88.3초(`playback-tests-final.log`). ① full/limited 10bit 회색 단계 → limited 값/태그·RGB [0,85,170,255] ±3·SAR·프레임 수·원본/보정 재생 차이 ≤2코드 ② TFF/BFF, 축소/원래 크기에서 첫 필드 막대 >245·반대 시점 잔상 <5, 무손실 경로 두 필드 바이트 동일 ③ 실제 drawRec 함수를 모의 DOM으로 실행해 640×360 프록시와 무관하게 보정 캔버스 1280×720, 전환 즉시 960×540 ④ HDR 원본 재생은 HDR_UNSUPPORTED, SDR 프록시 생성 없음. 모든 시험 원본 SHA-256 동일.
- 브라우저 색 재현 대조: `node research/playback-quality-2026-10-27/browser-ramp.mjs`, Chrome에서 '재생 검증' 클릭 → full range 태그의 종전 경로 [0,80,180,255], 명시적 limited 변환 [0,85,170,255](Canvas RGB). FFmpeg RGB 디코드에서는 각각 [0,85,171,255]/[0,85,170,255]. 브라우저/하드웨어 경로 차이를 확인한 것으로 모든 브라우저에 대한 보증은 아니다.
- 브라우저 앱: 별도 LOCALAPPDATA·4338 포트에 원본 프로젝트 사본(12프레임 작업 구간)으로 실행, 내장 브라우저에서 원본 표시 1707×960·보정 1280×720(뒤에 표시 폭 변경으로 853×480) 준비와 보정 캔버스 같은 해상도 확인. 작업 구간 밖에서는 기존 안내·검은 화면 유지. Chrome 별도 검증 탭은 연결 실패로 내장 브라우저 사용. 긴 구간의 사람 눈 동시 재생 평가는 아직 미검증.
- `node --check app/public/restore.js`, `node --check app/lib/restore_api.mjs`, `node --check app/lib/browser_proxy.mjs`, `node --check engine/chain_preview.mjs` → 종료 0. `git diff --check` → 종료 0(기존 파일 줄바꿈 알림만). `auditRepository()` → **ok / findings 0**.
- 실제 적용: 4310 서버의 `/api/restore/session/save` → 저장본과 현재 프로젝트 동일·두 파일의 원본/별도 음성 SHA-256 검증 → `/api/restore/exit {save:true}` → 저장본과 같은 앱 데이터 폴더를 사용해 `Start-Process node -ArgumentList 'app/server.mjs','--no-open','--port','4310' -WindowStyle Hidden`으로 재시작(PID 5544). 예전 서버가 Claude MSIX의 가상화된 LocalCache 데이터를 쓰고 있어 처음 일반 LOCALAPPDATA에서 저장본을 못 찾았을 때는 종료하지 않았다. 실제 저장본을 찾고 확인한 뒤 진행. 새 서버에서 항목 2개·선택 1·활성 프로젝트 JSON 완전 동일·원본 validation ok 확인(`restart-verification.json`). 실제 사용 중인 Chrome 탭 새로고침은 Computer Use의 현재 URL 확인 실패로 중단돼 수행하지 않음, 사용자에게 F5 안내. 별도 4337/4338 시험 서버는 종료.
- 전체 회귀 실행: `node --test --test-reporter=spec --test-concurrency=2 "tests/**/*.test.mjs" *> research/playback-quality-2026-10-27/full-tests.log` → **종료 1, 273개 중 272 통과 / 1 실패 / 0 건너뜀 / 0 취소 / 0 todo**, 1720.7초(28분 40.7초). 표시/체인/API/무결성 회귀는 모두 통과. 유일한 실패 = `tests/integration_d080.test.mjs:436` VFR 렌더 시작 300ms 뒤 취소가 `{code:'CANCELLED'}` 대신 `{code:'ABORT_ERR'}`. D-093 기록에서 수정 전 기준 커밋 24d6a5b에서도 재현됐고 D-096에서 시점 의존 미해결로 남긴 동일 실패. 이번 표시 수정과 무관한 렌더 취소 오류를 해결했다고 보지 않으며, 시험 기대값도 완화하지 않았다. 이번 실행에서 수정 전 코드 재실행은 하지 않았으므로 이전 기준선 증거와 현재 오류 일치로 분류했다.
- 미실행/한계: `npm run test:quality`는 미실행(최종 처리 알고리즘 미변경, 기존 자음/헤드룸 불합격 해소로 보지 않음). 인터레이스 재생은 첫 기록 필드만 사용하므로 세로·시간 해상도가 한 필드 분량. 촬영 모션 블러·롤링셔터, 실제 최종 납품 장비의 인터레이스 표시/색 범위는 미검증.


## 세션 2026-10-26 (D-096) — 흔들림 v4: 헤드룸 보호 = 머리끝 잘림 방지, 기본 꺼짐
- 원인 측정(`research/stab-v4-2026-10-26/p2-0155D5-v3-vs-v4.mjs`·`.log`): 실제 P2 0155D5(1440×1080i)의 앱 분석값으로 계획만 계산(원본 다시 읽지 않음). 같은 강도(smoothing 3·max_crop 12·vertical 100·보호 켬)에서 빠른 떨림 RMS — 원본 x 9.34 / y 16.02px, **v3 x 1.65 / y 14.47(630단위 전부 세로 제한)**, **v4 x 1.65 / y 1.15, 출력 머리 위 최소 74px·잘린 단위 0**. 보호 끔(v3)·예전 v1도 y 1.15.
- 새 시험 `tests/headroom_v4.test.mjs` **3/3**: 머리가 위쪽(여백 60px)인 걷기 — v3 세로 남은 떨림 11.17 / 원본 11.92(막힘 재현), v4 0(머리 위 최소 17.3px, 잘림 0) · 7가지 머리 경우(맨 위·3px·움직임·두 사람·검출 유실 등) × 1080p·4K에서 식으로 머리끝 출력 y ≥ 0, 가장 위로 간 단위의 실제 워프 첫 줄에 머리 없음 · 새 프로젝트 기본 v4·보호 꺼짐·효과 꺼짐, 보호 끔이면 머리 정보와 무관하게 같은 계획.
- 전체 `npm test`(변경 직후, `research/stab-v4-2026-10-26/npm-test.log`): 269개 중 264 통과 / **5 실패** — 모두 예전 기본값(파이프라인 이름 nrs-stabilize-3, 헤드룸 보호 켬)을 기대한 시험. 기대값 수정: 통합 시험 2곳 이름 → nrs-stabilize-4, `stabilize.test.mjs`는 v3 + 보호 켬을 명시해 D-081 검사 그대로 유지(기준 완화 없음).
- 수정 뒤: `node --test tests/stabilize.test.mjs tests/integration_chain.test.mjs tests/headroom_v4.test.mjs tests/headroom_v3.test.mjs tests/stabilize_v2.test.mjs tests/restore_api.test.mjs` **41/41**, `tests/integration_d080.test.mjs` **9/9**(앞서 실패하던 VFR 취소 ABORT_ERR도 이번엔 통과 — 시점 의존, 원인 미해결). 수정 뒤 전체 `npm test` 재실행·`npm run test:quality`는 미실행(품질 시험은 v3 기준 고정 — D-096).
- 원본 무결성·생성 금지: 계획 계산만 바꿈(변환식·재표본 그대로), 원본 읽기 전용, 새 픽셀 생성 없음.

## 세션 2026-10-26 (D-094 · D-095) — 재생 중 실제 보정 영상 비교 · 복구 화면 배치
- 새 시험 `tests/chain_preview.test.mjs` **3/3 통과**: ① 무손실 시험 모드로 만든 프레임 100~129(노이즈 반경 2 + WB)와 0~2가 같은 프레임의 정지 미리보기(previewChainFrame, 렌더와 바이트 같음 D-079)와 **픽셀 단위로 같음**, 원본과는 다름, 프레임 수 그대로, 원본 SHA-256 동일 ② 표시용 H.264(작업자 스레드): 60프레임·폭 160·음성 없음, 15초 초과·영상 끝 넘는 구간 BAD_PARAM, 효과 없음 NO_VIDEO_EFFECT, 진행 중 취소 → CANCELLED·결과/임시 파일 없음 ③ 실제 HTTP: pv-build → ready → pv-video 200·Range 206(바이트 일치)·잘못된 key 404, 같은 요청은 같은 key, 효과 값 변경 → 새 key·예전 영상 404, 효과 모두 끄면 failed(NO_VIDEO_EFFECT).
- 개발 중 찾아 고친 것: 취소 뒤 인코더가 닫혀 'drain'이 오지 않아 영원히 기다리던 경로(close·abort도 기다림, 닫힌 입력이면 바로 실패).
- 관련 회귀: `node --test tests/restore_api.test.mjs tests/frame_preview.test.mjs tests/chunked_render.test.mjs tests/layout_store.test.mjs tests/chain_preview.test.mjs` → **33/33 통과**. `auditRepository()` ok, findings 0. 전체 `npm test`·`npm run test:quality`는 이번 변경 뒤 미실행.
- 내장 브라우저(시험 서버 4330, 별도 LOCALAPPDATA): 합성 흔들림 클립(1280×720 8초, 사인 흔들림)을 열고 흔들림 분석 → 보정 켜기 → 보정 영상 자동 생성 약 14초(239프레임, 폭 640) → 재생: 오른쪽 화면이 원본과 다름(평균 휘도 차 67.7), 연속 프레임 차 원본 43.9 → 결과 38.4, 두 영상 시각 차 0.14초 → −0.025초로 수렴. 창이 숨겨진 상태라 화면 갱신은 시험 코드에서 직접 불러 확인(사람 눈 확인은 미실행).
- 화면(D-095): 복구 위 줄 원본 566px | 결과 566px | 효과 컨트롤 454px(1600×1000), 편집 모드 오른쪽 = 속성. 복구 타임라인 눈금자 클릭 00:00:01:04 → 끌기 00:00:01:27, 클립 고름(노란 테두리) → Delete → 복구 목록 1 → 0, 원본 파일 그대로. 편집 타임라인 같은 조작(클립 2 → 1, 4초 → 2초). 빈 미리보기 112×63 칸을 영상이 채움, 고를 때 스크롤 200 → 200.

## 세션 2026-10-26 (D-093) — 출력 재사용 확인 중 원본 변경 경합(후속 리뷰 R1)
- 환경: 이 PC `C:\Users\Jnote\Desktop\news-editor`(이전 문서의 `D:\news-editor`는 당시 PC), Windows 11 Enterprise, Node v24.22.0, FFmpeg·ffprobe `C:\Program Files\Shotcut\`, GPU NVIDIA GeForce GT 750M + Intel HD 4600(이번 작업은 GPU 미사용). 기준 커밋 24d6a5b(main), 시작 시 작업 트리 깨끗. 증거 `research/filmcraft-r1-race-fix-2026-10-26/`(리뷰 원자료 `research/filmcraft-review-followup-2026-10-25/`는 그대로).
- **수정 전 재현**(리뷰 스크립트 복사본, 같은 1080p 시험 영상): `node research/filmcraft-r1-race-fix-2026-10-26/repro-reuse-during-check.mjs` 종료 0 — 주 영상·별도 음성 모두 `same_size=true`, `source_hash_changed=true`, **`reuse_accepted=true`**(`before-fix-repro-reuse.json`). `repro-api-during-check.mjs` 종료 0 — 실제 HTTP API **`job.ok=true`, `stage='reused'`**(`before-fix-repro-api.json`).
- **수정 후**: 같은 시나리오를 정상 기대(거부)로 바꾼 `after-fix-repro-reuse.mjs` 종료 0 — 두 경우 `reuse_accepted=false`, `MEDIA_MISMATCH`(SOURCE_CHANGED), 출력·보고서 그대로. `after-fix-repro-api.mjs` 종료 0 — `ok=false`, `error.code='MEDIA_MISMATCH'`, `stage='reuse_check'`(reused 아님), 출력·보고서·시험 원본 그대로. 원래 재현 스크립트는 이제 'If rejected, the reviewed race has been fixed' assertion으로 종료 1(정상 — `after-fix-original-repro-*.log`).
- 새 회귀 `tests/reuse_race.test.mjs` 4개(시점만 `fs.createReadStream` 후킹, 해시·stat·검증 결과 대체 없음, 시험 소유 복사본만 변경): ① 출력 해시 중 주 영상·별도 음성 같은 크기 변경, 별도 음성 해시 중 앞서 확인한 주 영상 변경·삭제, 별도 음성 삭제, 같은 내용 새 파일 교체(주 영상·별도 음성) 8가지 → MEDIA_MISMATCH, 크기 같음 확인, 출력·보고서·프로젝트 해시 그대로, 되돌리면 재사용 ② 톤 맞추기 기준 파일 같은 크기 변경(출력·원본 해시 중)·같은 내용 교체·삭제 → MEDIA_MISMATCH ③ 출력·원본 해시 중 취소 → CANCELLED, 방금 쓴 원본 → null(렌더로), 안정되면 재사용 ④ 실제 HTTP API(LOCALAPPDATA·workDir·포트 0 격리): 열기 → 렌더 → 출력 해시 중 같은 크기 변경·교체·삭제 → `ok=false` MEDIA_MISMATCH·보고서 게시 없음, 화면 취소 → CANCELLED, 되돌리면 `reused`. **수정 전 render.mjs로 돌리면 4/4 실패**(`new-tests-against-old-render.log`), 수정 후 4/4 통과.
- 기존 시험 보정: 되돌린 원본·새로 만든 WAV를 `settleFiles`로 '기록이 끝난 파일'로(방금 쓴 파일은 D-093에서 재사용하지 않음). 기대값 완화 없음.
- 집중 회귀 `node --test --test-reporter=spec tests/render_reuse.test.mjs tests/chunked_render.test.mjs tests/render_prep.test.mjs tests/frame_preview.test.mjs tests/restore_api.test.mjs tests/review_fixes.test.mjs tests/reuse_race.test.mjs` → **38 통과 / 0 실패 / 0 건너뜀**, 종료 0, 2분 14초(`targeted-tests.log`). R2·R3·R4 시험 모두 통과.
- `npm test`(`npm-test.log`) → 종료 1, **263개 중 261 통과 / 2 실패 / 0 건너뜀**, 28분 24초(같은 폴더에서 다른 세션의 브라우저 시험·시험 서버가 함께 돌아 평소 약 6분보다 느림). 첫 실행(`npm-test-interrupted.log`)은 세션 종료로 중단 — 결과로 세지 않음. 실패 분리:
  - `FC-gui`(restore_api): fetch HeadersTimeout(311초) — 부하 시간 초과. **단독 재실행 restore_api 13/13 통과**(`rerun-restore-api.log`).
  - `D080 … VFR … 취소 뒤 임시 파일 없음`(integration_d080:419): 렌더 시작 300ms 뒤 취소가 `CANCELLED`가 아니라 `ABORT_ERR`. 단독 재실행에서도 실패(`rerun-d080.log`, 9개 중 8 통과). **수정 전 기준 커밋 24d6a5b를 그대로 풀어 같은 시험을 돌려도 같은 실패**(`base-commit-d080-vfr.log`) → 이번 변경과 무관한 기존 문제(이 PC에서 취소 시점이 이른 단계에 걸릴 때 AbortError가 그대로 나감, renderProject 경로 — reusableRender 미사용). 이전 PC 기준선(258/0/1)에서는 통과했던 시점 의존 실패. 고치지 않음(후속 후보).
  - 건너뜀 0: 이전 기준선의 건너뜀 1(실제 기기 VFR 표본)이 이 PC에서는 `test-media/`에 자료가 있어 실행·통과(`✔ 실제 기기 표본: inspect의 VFR = 전체 패킷 읽기`). 시험 수 259 → 263 = 새 시험 4개.
- `npm run test:quality`(`quality.log`, 보고서 `test-media/quality/quality-2026-10-26T04-50-48-369Z.json`) → 종료 1, **불합격 — 통과 3 / 실패 5 / 미실행 0**. 8항목 판정이 2026-10-25 기준과 이름별로 모두 같고(`quality-comparison.json`), 측정값도 D-084 기록과 같다: 자음 v2@48k 마찰 −33.3·파열 −38.4, v3@48k 파열 −10.1, v3@44.1k 마찰 −10.0·파열 −11.1dB(기준 −6dB), 헤드룸 미측정 기본 장면 흔들림만 1·노이즈 끔 3·자동 검출 1, 교차 장면 전체 13·노이즈 끔 38·자동 검출 8, 손실 0. **기존 실패 그대로, 신규 품질 회귀 없음.**
- `npm run self-test` → 종료 0, 29 통과 / 0 실패(`self-test.log`). `auditRepository()` → ok, findings 0.
- 성능(정상 재사용): 엔진 2.4MB 1080p MP4 재사용 확인 39~80ms(`after-fix-repro-reuse.json`), 시험 영상(320×180 MPEG-2 + 별도 음성) 58~101ms, HTTP API 정상 재사용 전체 응답(렌더 요청→작업 끝) 66~344ms 대 렌더 817~1,378ms. 큰 파일 `perf-reuse.mjs`(합성 1080p MPEG-2 40Mbps 60초, 308MB, 효과 끔): 렌더 7.4초, 재사용 확인 중앙값 3.0초(2.9~3.7초, 5회) = 출력 SHA-256 1.3초 + 원본 SHA-256 1.3초 + 지문 stat 0.2ms. 효과 끈 렌더는 스트림 복사라 이득이 작고, 효과를 켠 렌더(이 PC 시험 영상 렌더 수 초~수십 초)에서 이득이 크다. D-090 대비 추가 비용은 stat 두 번과 기준 파일 재해시뿐.
- NTFS 지문 확인 `ntfs-stat-probe.mjs`(3회): 열린 핸들 같은 크기 쓰기·mtime 되돌리기(ctime 변함)·같은 내용 교체(파일 번호 변함) 감지, 읽기만은 변화 없음. 첫 실행에서 직전 쓰기와 같은 시계 틱의 쓰기를 못 본 사례 1회(`ntfs-stat-probe-first-run.txt`) → 2.5초 '최근 쓰기' 규칙의 근거.
- 원본 무결성·생성 금지: 리뷰 시험 영상 SHA-256 b38b241d…4fd73 전후 동일(`fixture_unchanged`), 의도적 변경은 시험 소유 복사본에만. 프로젝트 해시 자동 갱신 없음, 실패 시 기존 출력·보고서 SHA-256 불변. 생성형 기능·외부 업로드·텔레메트리·모델 다운로드 추가 없음, 효과 기본 OFF 그대로. 화면 클릭으로 재사용 경합 직접 조작은 미실행(엔진·HTTP API로 확인).

## 세션 2026-10-25 (D-090 ~ D-092) — FilmCraft 개선 리뷰 R1~R4 수정
- 기준: 리뷰 `research/filmcraft-review-2026-10-25/`(재현 스크립트는 문제가 있으면 성공하도록 쓰였으므로 다시 돌리지 않고 원자료 보존). 새 결과는 `research/filmcraft-review-fixes-2026-10-25/`.
- 새 회귀 시험 `tests/review_fixes.test.mjs` 8개(정상 동작 기대): R1 엔진(같은 크기 내용 변경·덧붙임·삭제 → MEDIA_MISMATCH, 렌더도 같은 거부, 출력·보고서·프로젝트 해시 그대로, 되돌리면 재사용, 확인 중 취소 → CANCELLED) · R1 실제 HTTP API(시험 전용 workDir 서비스) · R2 별도 음성 440→880Hz(재사용 거부, 새 렌더 880Hz·표본 수 그대로, 같은 의존성 반복 재사용, 같은 이름은 OUTPUT_EXISTS) · R2 의존성 항목(origin·mask_id·구간·크기·효과 값)과 예전/불완전 보고서 · R2 톤 맞추기 기준 내용 변경 · R3 60초 8채널, 첫 채널 파일 바이트 뒤 취소(디코드·렌더 각각: 채널 파일·렌더 임시 파일·출력 없음, 해당 ffmpeg 프로세스 0, 원본 SHA-256 동일) · R3 시작 전 취소·디코드 실패·구간 밖 거부·정상 4채널(표본 바이트·채널 순서·길이가 decodePcm과 동일) · R4 같은 파일 새 프레임 계산 뒤에 줄 선 스코프 → STALE, 파일 전환 3회 → 스코프 CANCELLED·프레임 STALE, INTERNAL 0, A의 프레임·스코프·그림 404, B 프레임·스코프 정상.
- `node --test --test-reporter=spec tests/render_reuse.test.mjs tests/chunked_render.test.mjs tests/render_prep.test.mjs tests/frame_preview.test.mjs tests/restore_api.test.mjs tests/review_fixes.test.mjs` → **34 통과 / 0 실패**(`targeted-tests.log`).
- `npm test` → **종료 0, 259개 중 258 통과 / 0 실패 / 1 건너뜀**(383초, `full-tests.log`). 건너뜀 = 실제 기기 VFR 표본(test-media 없음, 리뷰 때와 같음). 리뷰 때 250+1 → 새 시험 8개 추가분.
- `npm run test:quality` → **종료 1, 통과 3 / 실패 5 / 미실행 0**(`quality-tests.log`, 보고서 `test-media/quality/quality-2026-10-25T12-37-54-930Z.json`). 리뷰 때 보고서(`quality-2026-10-25T12-01-32-258Z.json`)와 8항목 모두 판정·측정값 동일(시간 필드 제외 비교, `quality-comparison.json`). 실패 = 기존 자음 보존 3·헤드룸 미측정 2 — **이번 수정의 새 품질 회귀 없음**, 기존 불합격은 그대로 남은 문제.
- 실제 경로 확인 `node research/filmcraft-review-fixes-2026-10-25/verify-fixes.mjs`(1080p 시험 영상 복사본, 프로세스 안 임시 포트 HTTP 서버, LOCALAPPDATA·작업 폴더 = 그 폴더의 work/ — 끝나면 삭제 확인) → 종료 0, `verify-fixes.json`:
  - R1 API: 렌더 690ms → 같은 설정 재사용 147ms(원본 SHA-256 다시 읽기 포함). 같은 크기 변경·덧붙임·삭제 → 세 경우 모두 `ok=false`, `MEDIA_MISMATCH`, 단계 `reuse_check`(reused 아님), 출력 SHA-256 그대로. 원래대로 되돌리면 다시 `reused`.
  - R2: 바뀐 별도 음성 재사용 거부, 예전 출력 440Hz / 새 렌더 880Hz·61,440표본, 같은 의존성 반복 재사용.
  - R3: 첫 채널 파일 2,621,440바이트 시점 취소 → AbortError, 출력 없음, 남은 임시 파일 0(리뷰 때 8개 10,485,760바이트), 해당 ffmpeg 0.
  - R4: 5회 모두 전환 200, 이전 스코프 CANCELLED·이전 프레임 STALE, 활성 B·frame null·이전 스코프 그림 404, B 스코프 200(made_at 일치). 시험 원본 SHA-256 전후 동일.
- 화면(내장 브라우저, `app-test` 구성 — 별도 LOCALAPPDATA, 4330): 복구 화면 스코프 탭 표시 정상 → 화면이 열린 채 API로 같은 전환 경합 3회(스코프 CANCELLED·프레임 STALE) → 다시 열면 B 파일·스코프 정상, 스코프 문구에 오류 없음. 화면에서 직접 클릭으로 재사용·취소 흐름은 미실행.
- 확인 중 본 기존 문제(이번 변경과 무관, 고치지 않음): 이 1080p MP4(AAC)의 미리듣기 `/api/restore/preview`가 `DECODE_FAILED`(구간 표본 수 60,416 ≠ 기대 61,440) — `decodePcm` 구간 검사(D-081)이며 이번에 바꾸지 않은 코드.
- 원본 무결성·생성 금지: 모든 시험·확인에서 시험 원본 SHA-256 전후 동일, 효과 OFF 경로 그대로. 생성형 기능·외부 업로드·모델 다운로드 추가 없음. `npm run self-test` 미실행.

## 세션 2026-10-25 (D-085 ~ D-089) — FilmCraft식 화면 · 미리보기/미리듣기 작업자·캐시 · 출력 개선
- 새·바뀐 시험(개별 실행, 모두 통과): `tests/layout_store.test.mjs` 7/7, `tests/frame_preview.test.mjs` 7/7(기존 previewVideoFrame과 PNG·통계 바이트 동일 — 8bit MPEG-2·10bit 4:2:2 인터레이스, 캐시 재사용 구분, 원본 변경, 메모리 상한, 스코프 지연 계산, 작업자 대체·취소·오류 복구), `tests/audio_preview_cache.test.mjs` 5/5, `tests/render_reuse.test.mjs` 1/1, `tests/restore_api.test.mjs` 12/12(스코프 API 계약 변경 반영), `tests/chunked_render.test.mjs`·`integration_chain`·`worker_failure`·`render_prep` 16/16, `sequence`·`source_browser`·`workspace`·`mask_geom` 10/10.
- 전체 `npm test` 1회차(`npm-test.log`): 종료 1 — 250개 중 248 통과 / 1 실패 / 1 건너뜀. 실패 = `M1-gui`가 같은 설정 재렌더를 `OUTPUT_EXISTS`로 기대 — D-089 재사용이 의도한 새 동작이라 시험을 고침(같은 설정 → 재사용, 설정 변경 → OUTPUT_EXISTS).
- 새 통합 시험 `SWITCH-gui`(tests/restore_api.test.mjs): 무거운 프레임 미리보기(인물 기준 + 노이즈 반경 2) 중 다른 파일로 전환 → 이전 요청 400 CANCELLED(작업자 ffmpeg 끊김, 취소 1회 계수), 상태의 frame·그림 비움(이전 그림 404), 새 파일 프레임 정상·이전 효과 없음, 두 원본 SHA-256 불변. 단독 4회 모두 취소 경로로 통과.
- 전체 `npm test` 2회차(`npm-test-2.log`): **종료 0 — 251개 중 250 통과 / 0 실패 / 1 건너뜀**(348초).
- `npm run test:quality`(`test-quality.log`, 보고서 `test-media/quality/quality-2026-10-25T10-24-42-162Z.json`): **종료 1 — 불합격, 통과 3 · 실패 5 · 미실행 0**. 실패 = 자음 보존 3(v2@48k·v3@48k·v3@44.1k)·헤드룸 미측정 2(기본 장면·교차 장면) — D-084 기준 실행(`quality-2026-10-24T08-52-11-490Z.json`)과 항목별 판정·측정값이 모두 같다(시간 필드 제외 비교). 이번 변경으로 품질이 바뀌지 않았고, 불합격은 기존 남은 문제 그대로.
- `npm run self-test` 미실행.
- 전후 성능(같은 입력·HTTP·5회 중앙값, `research/filmcraft-improvement-2026-10-25/REPORT.md`·`SUMMARY.json`): 상태 응답 p95 71~4,084ms → 1~3ms, 이벤트 루프 최대 97~15,351ms → 15~20ms, 같은 프레임 반복 287~5,903ms → 1~2ms, 1080p WB 값 변경 500 → 221ms, 4K 노이즈 이웃 19.0 → 15.0초, 전후 PNG 바이트 전부 동일. 불러오기: 프록시 생성 중 뒤쪽 탐색 1,246 → 935ms(MXF).
- 화면 실제 흐름(브라우저): 빈 → 소스 I/O → 타임라인 → 되돌리기/다시 → C 자르기 → 복구 → 노이즈 값 연속 변경(마지막 값만 표시) → 스코프 지연 계산 → 미터 −18.1 dBFS(기대 −18.06) → 복구 렌더(100=100프레임·TFF·원본 불변) → 재렌더 재사용 0.57초 → 타임라인 MPEG-2 출력(검증 17항목 통과, 이동 0ms). 1600×1000·1920×1080·1366×768 페이지 스크롤 없음.
- 원본 무결성: 시험 미디어 SHA-256 전후 모든 실행에서 동일, 렌더 보고서 `unchanged: true`. 생성 금지: 생성형 기능·외부 업로드·모델 다운로드 추가 없음.
- 미실행·미검증: 실제 P2 AVC-Intra 카드, 느린/네트워크 저장장치, HDD 다른 드라이브 출력, 파일 전환 중 진행 요청 취소의 HTTP 통합 시험(작업자 단위 취소 시험만 있음).

## 세션 2026-10-24 (D-084) — 모든 인물 헤드룸 판정 · 남은 미측정 원인과 측정 개선 · 자음 후속
- 기준 커밋 bdbf340(브랜치 d082-d083-quality-verifier) + 이번 미커밋 변경. 제품 처리 코드(engine/)는 바꾸지 않음(검증 도구·시험만). 새 결과는 `test-media/headroom-d084/`, `test-media/consonant-diag-d084/`, `test-media/integ-eval/011240_d084_consonants/`, `test-media/test-logs/d084-*`(이전 결과는 그대로). 최종 tools/integ-synth.mjs SHA-256 b72d1e32…(`d084-final-exits.txt`, 각 report.json `run`).
- **수동 경로 두 번째 사람 판정 누락 — 수정 전·후**(`node test-media/headroom-d084/repro-p2.mjs <모듈>`, 320×180·60프레임, 정상 σ1.5 seed 11, 10~12 왼쪽 35% 8px 위):
  - 수정 전(bdbf340 사본, `prefix/repro-p2-before.txt`): 기본·['p1','p2'] → fail(p2 손실 [10,11,12]), **['p1'] → p2.status fail인데 전체 pass**. 품질 검사 로그(D-083): 기본 장면 `all`의 p2 95~99 미측정인데 전체 pass.
  - 수정 후(`repro-p2-after.txt`): 세 경우 모두 fail(손실 [10,11,12]), `all_people: true`. `targets:['p1']`만 재면 `partial`/`unmeasured`(합격 아님).
  - 실제 판정 경로: `evaluateSynth`의 `outputHeadroom`(렌더 판정과 같은 호출)으로 수동 경로 실제 렌더 디코드 사본에서 두 번째 사람만 머리 위 여유 + 3px(이 렌더 여유 ≈6.5px → 10px) 올림 → 전체 fail, p2 손실 [10,11,12] — 일반 회귀(`tests/integration_d081.test.mjs`)와 품질 시험 둘 다.
- **모든 인물 포함 다시 산출**(개선 전, `pre-breakdown.txt`, 320×180 실제 렌더): 기본 장면 `all`·음성 끔·WB 끔·노출 끔 각 미측정 5(p2 95~99 열 부족), 노이즈 끔 17, 흔들림만 18 / 교차 장면 `all` 15, 노이즈 끔 51, 자동 검출 8. 손실 0.
- **원인 분류와 개선**(DECISIONS D-084): ① 두 번째 사람 머리가 줌·팬 끝에 화면 왼쪽 끝(출력 머리 가운데 x ≈ −5 ~ −10px, 머리카락 윗부분 0~12px 보임) — 구현 문제 → 머리 위 경계 열 창을 화면 안으로 옮기고 원본 대응 열(변환 역산)의 원본 경계와 비교, 반올림 오차 기울기 보정, 기울기 > 1.0이면 사용 안 함. ② 두 사람 모두 머리 위가 화면 위에 닿는 프레임에서 배율 없음 — 첫 번째 사람 눈 아래 경계 추가, (경계, 안쪽 경계) 쌍 배율, 둘째 경계는 좁은 창. ③ 교차 장면 끝 두 번째 사람 얼굴 아래 일부만 남음 — 원본 근거 부족, 미측정 유지.
  - 처음엔 안쪽 경계에도 옮긴 창을 썼는데, 교차 장면 수동 경로 p2 98프레임에 4.9px '손실'이 나왔다. 변환식 위반 0이고, **같은 변환식으로 warp한 깨끗한 원본(실제 손실 0)에서도 같은 값** → 측정 결함(곡선 경계의 옆 열 원본 위치가 탐색 창 밖)으로 확인해 되돌림. 이 대조 검사를 `headroom_geometry_check`로 상설화하고 품질 시험에 넣음.
- **개선 전후 오탐·누락**(`compare-*.txt`, 같은 시험 사본): 정상 1,600 인물·프레임 손실 오판 0 → 0, 미측정 320×180 172 → 125, 640×360 104 → 10. 손상 5종(두 번째 사람 8px, 상단 근접 1px·5px, 왼쪽 끝 두 번째 사람 3px, 잘린 두 번째 사람 3px) 누락 0 → 0. 왼쪽 밖 변환(실제 warpFrame, 옮긴 창 60프레임) 정상 통과·여유 + 3px 손실 3.00~3.41px 검출.
- **검증기 시험** `node --test tests/integ_verifier.test.mjs` **17/17**(+3: 모든 인물·partial·예전 protectedIds 무시 / 화면 밖 인물 not_in_source vs 화면 안 미측정 / 왼쪽 밖 옮긴 창). 높이 교차 σ1 시험은 개선으로 전부 측정·통과가 되어 기대값을 '통과'로 강화.
- **실제 최종 출력(개선 후, 모든 인물)** — 변환식 최악 −0.000001px·위반 0, 오탐 점검(warp 대조) 손실 0(모든 조합·해상도):
  - 640×360 기본(`v4-640`): 전체·흔들림만·음성 끔·WB 끔·노출 끔·자동 검출 **두 사람 100/100 통과**. 노이즈 끔 p1 56 미측정(안쪽 경계 0.69px 손실 후보 — 같은 렌더 두 방법 실측 차이 1.35px 안 = 불확실).
  - 640×360 교차(`v4-cross-640`): p1 전체·노이즈 끔 100/100, 자동 검출 99/100(84 불확실). **p2 94~99(전체·노이즈 끔)·96~99(자동 검출) 미측정** — 얼굴 아래 일부만 원본에 남음.
  - 320×180 기본(`v4-320`): 전체·음성 끔·WB 끔·노출 끔 두 사람 통과, 노이즈 끔 p1 3·흔들림만 1·자동 검출 1 미측정(배율 없음/배율 불일치). 320×180 교차: 전체 p2 87~99, 노이즈 끔 38, 자동 검출 8 미측정.
  - 1080p(`v4-1080`)·4K(`v4-4k`) 기본 장면 전체·노이즈 끔·자동 검출: **두 사람 100/100 통과**, 의도 동작 틸트 31~50·팬 56~80·줌 80~99, 틸트 보존 1.000, 프레임 100, 원본 SHA-256 같음.
  - 프레임별 잔상·디테일(640, 7조합): 모두 통과. 음성(640): 다섯 기능 쉼 잡음 −39.5dB, CH2 그대로, 지연 0, 표본 192000 = 원본.
- **자음**: `node tools/consonant-diag.mjs --out test-media/consonant-diag-d084` — 수치 2,648개 전부 D-083과 같음. 품질 시험: v2@48k 마찰 −33.3·파열 −38.4 / v3@48k 파열 −10.1 / v3@44.1k 마찰 −10.0·파열 −11.1dB(기준 −6dB) **불합격**, 쉼 잡음 감소는 기준 안. 제품 음성 코드 수정 없음(근거 있는 안전한 수정으로 기준을 맞출 수 없음 — 엔진 단계 파열 −8.9dB). 실제 녹음 비교 자료 `test-media/integ-eval/011240_d084_consonants/`(원본·분리만·분리+후처리·다섯 기능·제거 성분, 같은 음량 6구간 — D-083과 같음). **청취·사람 표시 없음 → 실제 자음 보존 미검증.**
- **정식 실행**(`test-media/test-logs/d084-final-exits.txt`):
  - `npm run test:log -- test-media/test-logs/d084-run1.log`·`run2.log` **종료 1** — 228 통과 / 1 실패 / 1 건너뜀. 실패 = 이번에 추가한 D084 통합 시험의 손상량이 이 렌더의 머리 위 여유(≈6.5px)보다 작아(6px) 실제 손실이 아니었던 **시험 설계 오류**(검사는 옳게 pass). 손상량을 여유 + 3px로 고침(integ-synth 그대로).
  - `npm run test:log -- test-media/test-logs/d084-run3.log`·`run4.log` **종료 0** — 230개: 229 통과 / 0 실패 / 1 건너뜀 / todo 0 / 실행 오류 0(2회).
  - `npm run test:quality` **종료 1 — 불합격**: 통과 3(판정 경로, 프레임별 7조합, 의도 동작) · 실패 5(자음 3, 헤드룸 기본 장면 미측정: 노이즈 끔 3·흔들림만 1·자동 검출 1, 헤드룸 교차 장면 미측정: 전체 13·노이즈 끔 38·자동 검출 8; **손실 0, 오탐 점검 손실 0**) · 미실행 0 · todo 0. `test-media/quality/quality-2026-10-24T05-38-09-403Z.json`.
  - `NRS_DEEP_FILTER=D:/news-editor/no-such-engine.exe npm run test:quality` **종료 3 — 미실행 8**(합격 아님).
  - `npm run self-test` **종료 0**(29/0).
- **전체 실행 오류**: 공용 임시 폴더 경쟁 — 4회 실행 모두 SEP 시험 통과(테스트 파일별 격리 유지). "Unable to deserialize cloned data" — 4회 모두 0건, **이번 실행 미재현, 원인 미확인**. 로그 실행기는 자식 종료 코드를 그대로(1·1·0·0), 품질 실행기 1·3.
- 원본 무결성: 모든 평가에서 합성 원본 SHA-256 같음. 동기: 프레임 100·PTS 오차 0, 음성 지연 0. 생성 금지: 제품 경로 변경 없음, 손상은 시험 메모리 사본만, 네트워크 호출 없음, DeepFilterNet 정책 그대로.
- 판정: **모든 인물 판정 누락 수정(예)** · **헤드룸 검증 완료(아니오 — 손실 0이지만 노이즈 끔·교차 장면 등에 미측정 남음)** · **자음 품질 합격(아니오)** · **전체 실행 오류 해결(부분 — 임시 폴더 경쟁은 격리 유지·재현 안 됨, 직렬화 오류는 미재현·원인 미확인)**. 다섯 기능 통합 품질 검증은 **완료가 아니다**.

## 세션 2026-10-23 (D-083) — 통합 품질 검증기 누락 세 가지 수정 · 실제 최종 출력 재검사 · 자음·전체 실행 후속
- 환경: Windows 11, Node v24.14.0, FFmpeg n9.0.2(Shotcut), DeepFilterNet3 0.5.6(연구용 — 평가·품질 시험에서만 명시적으로 켬). 제품 처리 코드(engine/)는 바꾸지 않음(검증 도구·시험만). 이전 결과물은 읽기만, 새 결과는 `test-media/verifier-d083/`·`test-media/integ-synth-d083/`·`test-media/consonant-diag-d083/`·`test-media/integ-eval/011240_d083_consonants/`·`test-media/test-logs/d083-*`.
- **수정 전 재현**(수정 전 `tools/integ-synth.mjs` 사본 `test-media/verifier-d083/prefix/integ-synth.prefix.mjs` + `repro.mjs`, 결과 `prefix/repro-before.txt`): 320×180·60프레임, 정상 σ1.5 seed 11, 기준선 σ3 seed 23.
  - 헤드룸: 10~12프레임 왼쪽 35% 8px 위 → **pass**(두 번째 인물 안 잼). 50~52프레임 전체 5px 위(원본 머리 위 여백 0.462·1.094·1.758px) → **pass**(source_boundary_at_top로 제외).
  - 잔상: 30~32프레임 이전 휘도 막대 자리 +12/−12(픽셀 수 맞춤) → |평균| 0.025·0.325·0.55, RMS 12.04·12.35·11.79(기준선 3.43·3.26·3.53) → 모든 frameGate **pass**.
  - 디테일: 100프레임 중 1개만 출력 1·기준 1, 나머지 출력 0·기준 NaN → valid 100·bad 0·**pass**.
- **수정 후 같은 손상 사본**(`repro-after.txt`): 두 번째 인물 손실 [10,11,12](p1 pass), 상단 근접 +5px 손실 [50,51,52](방법 안쪽 경계, 손실 4.89·5.22·4.89px), ±12 잔상 `objL_trail_mae`·`objL_trail_rms` 실패 [30,32](문턱 RMS 4.20, |평균| 지표는 여전히 pass = 상쇄 재현), 디테일 미측정(유효 1/100, base_invalid 99, 미측정 구간 [1,99]).
- **검증기 자체 시험** `node --test tests/integ_verifier.test.mjs` **14/14 통과**(D-082 3 + D-083 11): 두 번째 인물 8px(손실량 8±0.5px) · 상단 근접 +5px·+1px 실패(1px도 손실 0.89·1.22·0.89px) · 정상 상단 근접 프레임 측정 성공 · 머리 경계를 지운 출력 = 그 프레임 미측정·전체 미측정 · 원본 프레임 없으면 두 번째 방법 안 씀 · 높이 교차 장면(두 번째 사람이 33프레임부터 더 위, 원본부터 잘림 39~59 중 21프레임): 잡음 없음 통과, σ1에서 손실 오판 0·미측정 2+2프레임(배율 없음 — 합격 아님으로 보고), 잘린 두 번째 머리 +3px 손실 [41,42,43](2.97·2.58·3.24px) · 회전·확대·이동 warpFrame(확대 1.04, 회전 ±0.006rad) 통과·3px 더 올리면 손실 [24,25] · ±12 잔상 · 국소 잔상(절반 자리 ±8, 2프레임)·Cr만 ±6·Cr만 +3(Cb 지표는 pass — 한 채널만 보면 놓침) 실패 · 정상 잡음 4 실현 통과 · 디테일: 기준 NaN·일부 누락(30% → 통과·구간 [40,69])·전부 누락·0 분모·Infinity·평탄 영역(flat_reference)·실제 소실(실패 [20,22])·프레임 번호 밀림(base_missing)·시각 불일치(time_mismatch)·PTS 불일치(misaligned)·프레임 수 다름(오류).
  - 잔상 문턱 근거(`frameGate` 주석): 정상 20 실현 × 58프레임 × 4지표 문제 1개(0.02%), 혼합 부호 잔상 휘도 ±4~5·색 ±4~6코드부터 검출. 헤드룸 두 번째 방법: 정상 출력 2,800 인물·프레임(잡음 0·1.5·3, 두 장면, 320×180·640×360) 손실 오판 0, 원본 대비 오차 RMS 0.03~0.21px.
- **실제 최종 출력 재검사**(다섯 기능 실제 렌더 파일 디코드): `node tools/integ-synth.mjs --out test-media/integ-synth-d083/full-640-final --size 640x360`(종료 0, 449초) · `node tools/integ-synth.mjs --out test-media/integ-synth-d083/cross-640-final --size 640x360 --crossing --variants headroom --no-metrics --no-pictures`(종료 0). report.json `run`: git 42f41eb + 미커밋, integ-synth SHA-256 9ce3fc6e7705…, 로그 같은 폴더 `.log`. (같은 설정의 첫 실행 `full-640`·`cross-640`은 '불확실' 판정 추가 전 코드 — 비교용으로 남김.)
  - 헤드룸(인물별, 판정 대상: 수동 경로 p1, 자동 검출 경로 p1+p2), 변환식 최악 −0.000001px·위반 0(모든 조합):
    - 전체·음성 끔·WB 끔·노출 끔: **p1 100/100 측정·통과**(경계 58·안쪽 경계 42 — 원본부터 위에 닿은 42프레임도 픽셀로 잼), 최악 여유 −0.50px(오차 범위 안), 두 방법 차이 최대 1.12px. p2(참고) 100/100 통과·최악 +3.56px.
    - 노이즈 끔(잡음 σ3 그대로): 손실 0, **미측정 3**(56: 0.70px 손실 후보지만 두 방법 실측 차이 0.94px 안 = 불확실, 96~97 배율 없음). 흔들림만: 미측정 2(97~98). 자동 검출: 손실 0, **미측정 1**(83: 0.26px 손실 후보 — 실측 차이 1.11px 안), p2 100/100 통과. 기준선용 렌더 셋도 손실 0·미측정 2~6.
    - 교차 장면(640): 전체 p1 100/100 통과(p2는 head1 밖 — 참고: 94~99 미측정, 얼굴 일부만 보여 경계를 못 찾음), 자동 검출 p1 100/100 통과·**p2 미측정 5**(43, 96~99), 노이즈 끔 미측정 22(p1)·34(p2). 손실 판정 0.
  - 프레임별 판정(전체·노이즈 단독·음성 끔·WB 끔·노출 끔·흔들림 끔·자동 검출 7조합, 각자 기준선): **모두 통과**. 전체: 휘도 잔상 RMS 최악 2.56(프레임 16, 문턱 3.49), 색 잔상 RMS 최악 2.61(88, 문턱 3.45), 얼굴 디테일 최악 0.85(29), 색 잔상 비교 표본 90/100(미측정 0, 91~99 — 막대가 화면 밖), 색 대비 61/100.
  - 의도 동작: 틸트 31~50·팬 56~80·줌 80~99 판정, 틸트 보존 1.000, 확대 1.067. 프레임 100·PTS 오차 0(모든 렌더), 출력·이상적·원본 PTS 짝 맞음. 원본 SHA-256 같음. 음성 CH2 그대로, 지연 0샘플, 표본 수 192000 = 원본.
  - 음성(이 장면의 v2 자료 4초): 분리만 마찰 −14.6·파열 −35.7dB, 다섯 기능 −14.1·−36.0dB(유성음 대비), 쉼 잡음 −39.5dB. listened=false.
- **자음 후속**: `node tools/consonant-diag.mjs --out test-media/consonant-diag-d083`(종료 0) — 모든 단계 값이 D-082와 같음(엔진 깨끗한 입력 v2 마찰 −31.0·파열 −54.7, v3 마찰 −2.0·파열 −21.5 / 마스크 80 v3 −3.2·−8.9 / +감쇠 30 파열 −12.1 / 44.1kHz v3 분리만 −9.0·−21.1). 분리 캐시는 내용 해시 키라 결과가 같다. 원인: 엔진(주원인) > 입력 대역·리샘플(44.1kHz에서 마찰 −3.2 → −9.0) > 후처리 감쇠(짧은 파열 −3.2dB 추가) > 마스크 적용(≤ 2dB). 제품 수정 없음(근거 있는 안전한 최소 수정이 기준을 못 맞춤 — DECISIONS D-083).
  - 품질 시험(20초 자료): v2@48k 마찰 −33.3·파열 −38.4 / v3@48k 파열 −10.1(마찰 기준 안) / v3@44.1k 마찰 −10.0·파열 −11.1dB — 기준 −6dB **불합격**, 쉼 잡음 감소는 기준(≥ 6dB) 안.
  - 실제 녹음(카카오 011240 — 휴대폰으로 모니터 스피커를 찍은 실제 한국어, 인터뷰 원본 아님): `node tools/real-consonant.mjs test-media/integ-eval/011240_d081/audio_orig.wav --series sep_only=… --series sep_post=… --series all5=…/all5.mkv --series removed_all5=…/audio_removed_all5.wav --out test-media/integ-eval/011240_d083_consonants` — 후보 CH1 185·CH2 211창(D-082와 같음). 3~8kHz 변화 CH2 다섯 기능 후보 −3.1·유성 −4.6·쉼 −10.8dB, CH1 −5.1·−4.7·−4.7(구분 불가). 제거 성분 사본 포함, 같은 음량 청취용 후보 6구간. **청취하지 않았고 사람이 표시한 자음 구간이 없어 실제 자음 보존 미검증.**
- **정식 실행**(순서대로, 다른 작업 없이, 기록 `test-media/test-logs/d083-exits.txt`):
  - `npm run test:log -- test-media/test-logs/d083-run1.log` **종료 0** — 226개: 225 통과 / 0 실패 / 1 건너뜀(실제 기기 표본 — test-media 없음) / todo 0 / 실행 오류 0.
  - `npm run test:log -- test-media/test-logs/d083-run2.log` **종료 0** — 같은 수(재현성 2회).
  - `npm run test:quality` **종료 1 — 불합격**: 통과 2(프레임별 잔상·디테일 7조합, 의도 동작) · 실패 5(자음 3, 헤드룸 기본 장면 — 노이즈 끔·흔들림만 미측정 7·8, 헤드룸 교차 장면 — 전체 1·노이즈 끔 22·자동 검출 8 미측정; **손실 판정은 0**) · 미실행 0 · todo 0. `test-media/quality/quality-2026-10-23T13-57-17-250Z.json`, 로그 `d083-quality.log`.
  - `NRS_DEEP_FILTER=D:/news-editor/no-such-engine.exe npm run test:quality` **종료 3 — 미실행 7**(합격 아님), 로그 `d083-quality-noengine.log`.
  - `npm run self-test` **종료 0**(29 통과/0 실패).
- **전체 실행 오류**: A(음성 분리 시험 공용 임시 폴더 경쟁) — 테스트 파일별 임시 폴더로 고친 상태에서 전체 실행 2회 SEP 시험 모두 통과(재현 안 됨). B(whitebalance_v3 "Unable to deserialize cloned data") — 2회 모두 0건, **이번 실행 미재현, 원인 미확인**(해결로 보지 않음). 로그 실행기는 자식 종료 코드를 그대로 돌려줌(0·0), 품질 실행기 1·3.
- 원본 무결성: 합성 원본 SHA-256 전후 같음(두 평가), 실제 녹음은 읽기만. 생성 금지: 제품 경로 변경 없음, 새 코드는 측정만(손상은 시험 메모리 사본에만), 네트워크·업로드 호출 없음, DeepFilterNet 기본 꺼짐 정책 그대로.
- 판정: **일반 테스트 통과(예)** · **검증기 결함 수정(예 — 세 결함 수정 전 재현·수정 후 실패/미측정 확인)** · **필수 품질 기준 충족(아니오 — 자음 불합격, 상단 근접·노이즈 끔·교차 장면 헤드룸 일부 미측정)** · **실제 자료 검증 완료(아니오 — 실제 한국어 자음 청취 없음, 실사 촬영 헤드룸 미검증)**. 다섯 기능 통합 품질 검증은 **완료가 아니다**.

## 세션 2026-10-23 (D-082) — 자음 미합격 원인 · 품질 판정 분리 · 실제 출력 헤드룸 · 프레임별 검증기 · 전체 실행 불안정
- 환경: Windows 11, Node v24.14.0(V8 13.6), FFmpeg n9.0.2(Shotcut), DeepFilterNet3 0.5.6(SHA-256 검증, 연구용 — 시험·평가에서만 명시적으로 켬). 기존 증거 `test-media/integ-eval/011240_d081/`·`test-media/integ-synth-d081/`은 읽기만, 새 결과는 별도 경로.
- **자음 원인 분리** `node tools/consonant-diag.mjs --out test-media/consonant-diag-d082`(8초, 정답 있는 합성, 값 = 말 성분 투영 이득 dB — 자음은 유성음 대비):
  - 측정·정렬(B): 모든 구간 지연 0(±2ms 탐색), 지연 허용 투영 = 투영 → 구간·지연·리샘플 정렬 오류 없음.
  - 엔진(C), 깨끗한 입력(잡음 0): v2 자료 마찰 −31.0·파열 −54.7dB(유성 −0.2) / v3 자료 마찰 −2.0·기식 −2.0·파열 −21.5·작은 말 −20.3dB(디지털 무음 사이 — 실제 녹음엔 없는 조건). 잡음 입력: v2 마찰 −34.1·파열 −52.0 / v3 마찰 −3.4·기식 −3.8·파열 −8.9·작은 말 −2.0.
  - 적용(D): 마스크 80·100·직접 80 차이 마찰 ≤ 2dB, 마스크는 엔진 원출력보다 손상을 키우지 않음.
  - 후처리(E, v3·48kHz, 잡음 입력): 분리만 마찰 −3.2·파열 −8.9 → +하이패스 같음 → +감쇠 30 마찰 −3.7·**파열 −12.1** → +레벨 30 마찰 −3.1·파열 −6.4(전체 음량 +1.7dB) → 전부 마찰 −3.6·파열 −9.5, 쉼 잡음 −35.0dB. 분리 없이 감쇠 30만: 파열 −6.8·쉼 −6.9dB.
  - 입력 대역(v3, 분리만): 원래 −3.9/−9.6(마찰/파열) → 22kHz 저역 통과 −10.1/−21.0 → 20kHz −10.2/−32.4 → 16kHz −9.1/−25.9. 44.1kHz 원본 경로 −10.2/−22.3 = 48kHz 신호를 44.1kHz 왕복해 넣은 것과 같음. 엔진 입력에만 빈 고역 잡음 바닥: 20kHz −3.3/−11.0(좋아짐), 16kHz −7.6/−12.9·작은 말 −1.9 → −6.9(나빠짐) → 제품 미적용.
- **품질 판정** `npm run test:quality` 2회(종료 코드 1·1 = 불합격): 마지막(20초 음성) — v2@48k 마찰 −33.3·파열 −38.4dB ✖ / v3@48k 마찰 −5.9 ✔·파열 −10.1 ✖·기식 −1.1·어미 −0.5·작은 말 0.0, 쉼 −36.0dB / v3@44.1k 마찰 −10.0 ✖·파열 −11.1 ✖·작은 말 −3.7 / 다섯 기능 영상 품질 ✔. 통과 1 · 실패 3 · 미실행 0 · todo 0. 보고서 `test-media/quality/quality-2026-10-23T06-08-13-051Z.json`. 첫 실행(8초 음성, v3 파열 1개)도 같은 판정.
- **실제 최종 출력 헤드룸**(렌더 파일 디코드, 다섯 효과 전체):
  - 320×180(품질 시험): 전체·노이즈 끔·WB 끔·노출 끔·흔들림만·자동 검출(두 사람 + 70프레임부터 유실 — 검출 70·확인 불가 30) 모두 식 최악 −0.000001px·위반 0, 픽셀 측정 50/52 통과·손실 0·최악 여유 +0.26px. 원본 경계가 화면 위 2px 안인 48프레임은 픽셀로 잴 수 없음(식만).
  - 1080p `node tools/integ-synth.mjs --out test-media/integ-synth-d082-1080 --size 1920x1080 --variants headroom --no-metrics --no-pictures`(816초): 전체·노이즈 끔·자동 검출 식 −0.000001px, 픽셀 64/69 통과·손실 0·최악 +0.70/+0.71/+0.46px(저신뢰 5 — 열 부족), 의도 동작 틸트 31~50·팬 56~80·줌 80~99, 틸트 보존 1.000, 프레임 100·PTS 오차 0. 걷기 세로 떨림 4.03 → 4.00px(머리가 위쪽이라 거의 못 줄임).
  - 4K `--size 3840x2160`(화소당 표본 1개로 생성, 1818초): 전체·노이즈 끔·자동 검출 식 −0.000001px·위반 0, 픽셀 64/71 통과·손실 0·최악 +1.01/+1.01/+0.37px(저신뢰 7 — 열 부족, 원본 경계가 맨 위 29), 의도 동작 세 구간·틸트 보존 1.000, 확대 1.093(자동 검출 1.038), 걷기 세로 떨림 8.06 → 7.49px(자동 검출 8.06 → 8.06), 프레임 100·PTS 오차 0, 원본 SHA-256 같음.
  - 이 합성 카메라 움직임에는 회전이 없다 — 회전·확대가 섞인 최종 변환의 픽셀 경계는 `tests/headroom_v3.test.mjs`(실제 warpFrame, 1080p·4K 회전 −0.0088rad·크기 −0.0076)로 확인.
- **프레임별 판정**(320×180, 전체 vs 노이즈 끔 기준선): 휘도 잔상 유효 98/100 문제 0(최악 프레임 15: 1.11코드), 색 잔상 87/100 문제 0(최악 55: 2.44), 얼굴 디테일 100/100(최악 49: 0.78), 머리카락 100/100(최악 0: 0.49 — 기준선 대비 0.6 이상), 글씨 무늬 92/100(최악 74: 0.63), 벽 질감 100/100(최악 70: 0.95), 휘도 대비 88/100(최악 18: 0.86), 색 대비 61/100(최악 68: 0.35 — 기준선 최솟값 − 0.2 안). 모두 통과.
- **검증기 자체 시험** `tests/integ_verifier.test.mjs` 3/3: 정상(잡음 σ1.5) 모든 지표 통과·헤드룸 48/50 통과 / 프레임 30~32 휘도 잔상 +6코드 → 실패(범위 [30,32], 최악 3.55 vs 기준선 최댓값 1.15), 45~46 색 잔상 +3 → 실패, 20~22 얼굴 번짐 → 실패(그 프레임 0.0, **평균은 0.93** — 예전 평균 기준 0.85는 통과시켰을 것) / 10~12 위로 3px 잘림 → 손실 [10,11,12](최악 −2.91px) / 경계 없는 출력 → 미측정 / 무효 표본만 → 미측정. 처음 실행에서 검증기 결함 2개를 찾아 고침: 실제로 잘려 경계가 측정 창 위로 가면 저신뢰로 숨김, 색 막대가 느려 이전 자리 표본 0개(미측정).
- **전체 실행 불안정**: `npm run test:log -- test-media/test-logs/repro-1.log`·`repro-2.log`(1080p 렌더와 동시에) — 둘 다 종료 1, 213 통과·1 실패·1 건너뜀. 실패는 서로 다른 SEP 시험(작업 폴더 개수). 원인 재현: 다른 프로세스가 공용 임시 폴더에 `nrs-sep-*`를 1.5초씩 남기는 동안 예전 시험 3회 중 1회 실패, 고친 시험 3/3 통과. whitebalance_v3 직렬화 오류는 단독 24회(8개 병렬)·전체 실행 5회(이전 세션 2회 + 재현 시도 2회 + 정식 최종 1회)에서 재현 안 됨 → 미해결.
- 실제 녹음 자음 후보(카카오 011240, 실제 한국어 말소리 — 휴대폰으로 모니터 스피커 녹음, 인터뷰 원본 아님) `node tools/real-consonant.mjs test-media/integ-eval/011240_d081/audio_orig.wav --series sep_only=… --series sep_post=… --series all5=…/all5.mkv --out test-media/integ-eval/011240_d082_consonants`: 예전 기준(고역 > 저역)은 0개였고 0개를 성공으로 보지 않는다. 새 기준(3~8kHz가 바닥 + 10dB, 유성 아님, 앞뒤 150ms 안에 유성) 후보 CH1 185창·CH2 211창. 다섯 효과 전체의 3~8kHz 변화: CH1 후보 −5.1·유성 −4.7·쉼 −4.7dB(구분 불가), CH2 후보 −3.1·유성 −4.6·쉼 −10.8dB(후보는 잡음처럼 지워지지 않음). 전 대역: CH2 후보 −11.8·유성 −8.6·쉼 −18.1dB. 대리 지표 — **청취하지 않아 실제 자음 보존 미검증**. 청취용 후보 상위 6구간(원본 + 분리만·분리+후처리·전체, 같은 음량) `011240_d082_consonants/cand*_*.wav`.
- **정식 최종 실행**(다른 작업 없이 순서대로, 기록 `test-media/test-logs/final-exits.txt`):
  - `npm run test:log -- test-media/test-logs/final-npm-test.log` **종료 0** — 215개: 214 통과 / 0 실패 / 1 건너뜀(실제 기기 표본 — test-media 없음) / todo 0 / 실행 오류 0.
  - `npm run test:quality` **종료 1 — 불합격**: 통과 1(다섯 기능 영상 품질) · 실패 3(자음 v2@48k·v3@48k·v3@44.1k) · 미실행 0 · todo 0. `test-media/quality/quality-2026-10-23T06-57-40-377Z.json`.
  - `npm run self-test` **종료 0**(29/0).
- 판정: **일반 테스트 통과(예)** · **전체 실행 안정성(부분 — SEP 경쟁은 고쳤고 재현 조건에서 통과, whitebalance_v3 직렬화 오류는 재현·원인 확인 못 함)** · **필수 품질 기준 충족(아니오 — 자음)**. 따라서 다섯 기능 통합 품질 검증은 **완료가 아니다**.

## 세션 2026-10-23 (D-081) — 미리듣기 시간축 · 노이즈 v2 색 잔상 · 헤드룸 허용치 · 다섯 효과 통합 품질
- 환경: Windows 11, Node v24.14.0, FFmpeg n9.0.2(Shotcut), DeepFilterNet3 `app/bin/deep-filter.exe`(0.5.6, SHA-256 검증 통과 — 연구용·기본 꺼짐 정책 그대로, 시험·평가에서만 명시적으로 켬).
- **수정 전 실패 재현**: 수정 전 코드 사본(커밋 전 사용자 변경 포함, 이번 수정만 되돌림)에서 새 시험을 돌림.
  - `tests/preview_timebase.test.mjs` 4개 모두 실패(예: 분리 켬 "표지음 0.7초가 화면 −0.00002초에"). 재현 스크립트(영상 0초·음성 0.3초, 0.700초 표지음): 수정 전 화면 시각 전체 문맥 0.4001초(시작 0·0.2), 시작 0.5는 표지음이 버퍼에서 빠짐 / 부분 미리듣기 0.4000·0.6000·**0.6440**초(매트로스카 찾기 오차) → 수정 후 모두 0.7000~0.7001초. 직접 디코드 시험: MKV `-ss 0.5`의 첫 표본 0.556초·96000 대신 93312표본 → 0.5000초·96000표본.
  - `tests/denoise_chroma.test.mjs` 3개 모두 실패: 보고 조건 막대 색차 4→**2**, 이전·다음 자리 **1** / σ1 잡음 막대 대비 2.41 / 색 무늬(±3) 진폭 1.26. 수정 후: 4·0·0(4:2:0 짝수·홀수 이동, 4:2:2, 10bit, 인터레이스 4:2:0·4:2:2 모두).
  - 헤드룸: `tests/headroom_v3.test.mjs` 2개 실패("1920x1080 touch: 헤드룸 손실 −2.16px"), `tests/integration_d080.test.mjs`의 v3 헤드룸 단언을 엄격하게(−0.0021 → −1e-6px) 바꾼 2개 실패(−2.16px). 1080p −2.160px · 4K −4.320px(위반 0으로 보고) → 수정 후 v3 최악 −0.000001px(계산 오차), 위반 0.
- **새·바뀐 시험** (모두 합성 자료 — 정답을 아는 신호, 실제 화질·음질 판정 아님)
  - `preview_timebase` 4: 음성 0.3초 늦게 시작(전체 문맥·부분, 시작 0/0.5/1.2/2.6), 음성이 영상보다 이름(영상 0.3초), 둘 다 0이 아닌 PTS + VFR + 44.1kHz(영상 1.52초·음성 1.82초), 클립 중간(인 1.0초) 전체 문맥 + 음성만 WAV 렌더, **실제 분리 켬**(시작·중간·끝). 확인: 원음 버퍼 표지음의 화면 시각(= `preview.start + k/sr`)이 정답과 1.5표본 이내(측정 0.70002 등 — 문턱 검출 1표본), 처리 결과는 **렌더 출력의 같은 미디어 시각 표본**과 차 ≤ 2^-22(측정 1.19e-7, 24bit 양자화), 렌더 출력 음성 시작 PTS 오차 ≤ 0.501ms, 음성 없는 구간만 요청 → NO_AUDIO_IN_RANGE, 음성 앞 구간 → AUDIO_PARTLY_ABSENT(무음 채움 없음). 분리 엔진은 2kHz 표지음 자체를 지워(처리 결과 표지음 null) 동기 판단은 표본 비교로만 했다.
  - `denoise_chroma` 3: 위 재현 + 실제 잡음 σ1·σ2(시드 8개 평균): 평평한 곳 색 잡음 1.04→0.73(−30%), 1.98→1.41(−29%), 10bit 1.00→0.66, 2.01→1.37; 움직이는 막대 대비 3.57~4.02(≥3.4), 잔상 |≤0.19|코드. 정지 색 경계 높이 9.98·10.02(공간 0·40, 기준 10), 잡음 1.03→0.75·0.45. 2표본 주기 색 무늬(±3, σ1, 공간 40) 진폭 2.87. 휘도는 오른쪽·색은 왼쪽으로 움직임 → 4/0/0, 새로 나타난 색 조각 5 그대로·다음 처리 때 잔상 0.
  - `headroom_v3` 2: 머리 맨 위·여유 3px·움직이는 머리·여유 큼(회전·크기 보정 남음)·두 사람(자동 검출)·원본부터 잘림·검출 유실(확인 불가 = 맨 위) × 틸트·팬·줌 자동 제외 + 수동 제외, 1080p·4K. 최종 변환 손실 ≥ −1e-6px, 출력 모서리가 원본 화면 안, 틸트 구간 세로 보정 상수·회전 0, 팬 구간 가로·회전 0, 줌 구간 크기 0, 수동 제외 구간 가로·회전·크기 0·세로 상수. **실제 워프 결과 픽셀 경계**(머리 아래 200·하늘 40, 경계 줄은 면적 비율): v3 측정 = 식 ± 0.15px, 출력 경계 ≥ 원본(1080p 회전 −0.0088rad 단위: 원본 424.81 → 출력 424.89px, 4K 회전 −0.0057rad·크기 −0.0076 단위: 859.73 → 892.03px), 머리가 맨 위면 출력 첫 줄이 원본 0번 줄(250) 그대로. v2(예전 프로젝트)는 예전 결과(−0.002H)를 바꾸지 않음을 같이 확인 — 첫 줄이 200(머리카락 끝 줄이 잘림).
  - `integration_d081` 6(5 통과 + todo 1): 아래 통합 평가를 320×180·100프레임으로 자동 시험.
  - 고친 기존 시험: `integration_d080` v3 헤드룸 단언 5곳 −0.0021(높이 비) → −1e-6px(사용자 지시). `stabilize.test.mjs` '합성 질감 영상' — 얼굴 정보가 없어 전 프레임 '확인 불가 = 맨 위'인 화면에서 전체 잔여 흔들림 < 0.75배를 요구했는데, 예전 통과(0.73배)는 0.36px 위 깎기로 세로를 조금 보정한 덕이었다. 이제 세로는 보정하지 않으므로(0.76배) 가로 < 0.25배(측정 3.08→0.003px)와 세로 ≤ 원본 × 확대(3.35→3.47, ×1.042)·최악 여유 ≥ 0으로 바꿈 — 인물 없음으로 바꿔 통과시키지 않았다.
- **통합 품질 평가(정답 있는 합성)** `node tools/integ-synth.mjs --out test-media/integ-synth-d081 --size 640x360` (100프레임 25fps, 렌더 11개 + 이상적 결과 5개, 457초): 결과 `test-media/integ-synth-d081/report.json`, 비교 그림 `f15·f50·f70_compare.png`(원본 | 같은 흔들림 변환 원본 | 이상적 | 전체 | 음성·노이즈·WB·노출·흔들림 하나씩 끔), 청취용 `listen/`(같은 음량 사본·제거 성분).
  - 설정: 분리 dfn3 mask 80 + 감쇠 30(쉼에서 잡음 샘플) + 하이패스 80 + 레벨 30(CH1만) / 노이즈 v2 강도 70·색 45·공간 30·반경 1(잡음 σ3·2코드에 맞춘 값) / WB v3 −15·+5 + 인물 +10(공유) / 노출 v3 +1.2EV·채움광 50·피부 마스크 100·명암 50·하이라이트 50 / 흔들림 v3 최대 크롭 10%·세로 80·자동 의도 동작·**heads_absent:false + 머리 보호 마스크 head1**(머리카락 위 끝).
  - 흔들림 분석 실패 1/100(처음 장면은 벽이 너무 고르게 만들어져 83/100 실패 → 불규칙 질감을 넣고 다시 — 시험 자료 문제였다). 의도 동작: 진짜 틸트 31~50 → 판정 31~50, 팬 61~75 → 56~80, 줌 86~99 → 80~99. 틸트 동안 출력 머리 이동 / (원본 이동 × 확대) = 1.001.
  - 헤드룸(최종 렌더): 식 최악 −0.000001px, 픽셀(머리 가운데 열 배경→머리카락 경계, 64프레임) 최악 −0.058px(측정 정밀도 안), 원본부터 잘린 29프레임은 출력 첫 줄이 머리카락. 깨끗한 원본·잡음 원본의 흔들림 계획 같음.
  - **걷기 세로 떨림(빠른 성분 RMS)**: 원본 1.34px → 출력 1.34px — 머리가 위쪽에 있어 100단위 모두 헤드룸 때문에 세로 보정을 못 함(헤드룸 우선 설계대로, 목표 '세로 진동 감소'는 이 자료에서 **달성 못 함**). 가로 0.16 → 0.00px.
  - 잔상·대비(전체 / 노이즈 끔 / 잡음 원본 기준선): 저대비 휘도 막대 대비 0.985/0.994/0.994, 이전 자리 오차 −0.04/−0.05/−0.04코드, 색만 다른 막대 대비 0.969/1.035/1.029, 이전 자리 오차 0.11/0.11/0.06코드(최악 프레임 72: 1.5코드).
  - 얼굴(역광 어두운 얼굴 → 선형 ×2.22): 디테일(고주파 투영 이득, 노이즈 켬/끔) 0.877, 얼굴 잔여 잡음 전체 3.10 / 노이즈 끔 3.97 / 노출만 4.78 / 원본 3.02코드 — 밝히면 잡음이 1.58배로 커지고(NOISE_AMPLIFIED 경고) 노이즈를 켜면 원본 수준으로 돌아온다. 최악 디테일 프레임 41(0.79).
  - 깜빡임(얼굴 평균 오차 표준편차): 0.19코드(노출 켠 조합), 0.03(노출 끔). 피부색(원본 대비): 색상 −0.26°(최악 −0.56°), 채도 비 1.09(최악 1.10) — WB만 1.10, 노출만 1.00. 새 잘림: 화면 0~0.02%, 얼굴 0%.
  - 음성(정답 기준 구간별 말 성분 이득 = <y,s>/<s,s>, 잔여 = |y − g s|²/|s|²): 분리만 / 분리+후처리 / 다섯 효과 전체 — 유성음 이득 −0.3 / +2.2 / +2.2dB, 유성음 잔여 −21.5 / −16.3 / −16.3dB(입력 −11.4), 어미(유성음 대비) 0.0 / +0.1 / +0.1dB, 작은 말 −2.2 / −0.5 / −0.5dB, 쉼 잡음 −39.5dB, **마찰음 −14.6 / −14.1 / −14.1dB, 파열음 −35.7 / −36.0 / −36.0dB**. 후처리(감쇠 + 레벨)가 분리만보다 유성음 잔여를 5.2dB 나쁘게 한다. 지연(말 구간 상호상관) 0표본, 표본 수 192000 같음, CH2 바이트 같음. 청취하지 않음.
  - 합성 자음 한계: 이 '자음'은 모음에 이어지지 않은 대역 잡음(ㅅ 4.5~9kHz, ㅌ 8ms 파열)이라 학습형 분리가 잡음으로 볼 수 있다 — 실제 한국어 자음 손상으로 단정하지 않는다. 기준은 그대로 두고 todo로 기록, 실제 녹음 평가로 보완(아래).
- **실사 평가**(이 PC에 있는 실제 자료만, 원본 읽기만, 결과 git 제외):
  - 카카오 011240 1080p VFR 작업 사본(휴대폰으로 모니터 속 다큐 화면을 찍은 것 — 실제 한국어 말소리 녹음이지만 인터뷰 원본 아님): `node tools/integ-eval.mjs test-media/integ-eval/kakao_011240_1080p_av.mkv --out test-media/integ-eval/011240_d081 --sep --loo`(35분). 예전 `011240_d080`(하나씩 끔 도중 멈춘 기록)은 덮어쓰지 않고 새 폴더. 값은 화면 자동 복구와 같은 함수: 분리 dfn3 80 + 감쇠 35 + 톤 80, 노이즈 v2 강도 14·공간 20, WB v3(강도 50), 노출 v3 **+0.2EV**(얼굴 찾기 신뢰 12%, 유실 0~99·120~299·320~326), 흔들림 v3 크롭 9.3%.
    - 다섯 효과 렌더 365초·Node 최대 2094MB, 327프레임, PTS 최대 오차 0, 음성 522240표본·2채널·시작 0·끝 오차 0.67ms(허용 1.01), 원본 SHA-256 같음. 하나씩 끈 렌더 5개 모두 성공(97~418초).
    - **헤드룸이 실제로 개입**: 검출 240·확인 불가 87단위, 원본부터 잘린 머리 200단위, 모든 327단위에서 보정 제한, 최악 여유 0px·손실 0. 의도 동작은 이 클립에 없어 판정 0건 → **실사 의도 동작 보존 미검증**.
    - 노출이 **+0.2EV**(어두운 얼굴이 아님) → **실사 어두운 얼굴 밝히기 미검증**. 조합: 얼굴 새 잘림 0.51%(노출 끄면 0.21%), 화면 0.07%, 얼굴 배율 ×1.08, 채도 비 0.92, 색상 1.5°, 최악 프레임 112(0.69%).
    - 노이즈 얼굴 상자 고주파 비 0.986~0.993(강도 14 — 약하게 제안된 값).
    - 음성(정답 없음, 원본 기준 구간 에너지 변화, CH1/CH2): 분리만 — 쉼 −12.6/−15.4dB, 유성음 −3.9/−4.7dB(4~8kHz −2.7/−2.4dB); 분리+후처리 = 다섯 효과 — 쉼 −17.1/−18.9dB, 유성음 −9.5/−8.2dB, 통합 라우드니스 −40.1 → −48.6LUFS(8.5dB 작아짐). **고역 우세 말 창(마찰음 같은 구간)이 0개**로 잡혀 실제 자음 보존은 이 녹음으로 판정하지 못함(모니터 스피커·휴대폰 녹음이라 고역이 적음) → **실제 한국어 자음 보존 미검증**. 같은 청취 음량 사본·제거 성분 `011240_d081/listen/`(orig·sep_only_matched +4.3dB·sep_post_matched·all5_matched +8.5dB·removed_*). **청취하지 않음.**
  - 역광 흉내 1080p(실제 클립을 인위로 어둡게 한 것 — 진짜 역광 촬영 아님, 음성 없음, 수동 타원): `--out test-media/integ-eval/backlit_d081 --mask 0.49,0.5,0.075,0.17 --assume-bt709`. 자동 노출 +0.4·채움광 90 → 얼굴 배율 ×1.25, 새 잘림 0%, 채도 비 0.99, 색상 2.6°. 흔들림: 검출 40·확인 불가 80, 원본 잘림 40, 제한 120, 손실 0.
- 화면(Browser pane, 임시 데이터 폴더 서버 4399): 영상 0초·음성 0.3초 파일에서 작업 구간 0~2초 미리듣기 → `start` 0.3·`requested` 0~2·AUDIO_PARTLY_ABSENT, 처리 버퍼 표지음 화면 시각 0.7001·1.7501초(정답 0.7·1.75). 0.05초에서 재생 → 원본 영상 재생(vplay) → 0.43초에 미리듣기 구간 진입 처리(vtick) → A/B 재생으로 넘어감(offset = 화면 시각 − 0.3). 창이 숨겨진 상태라 rAF가 멈춰 vtick은 손으로 한 번 호출해 확인했다(자동 반복 호출 미확인).
- **`npm test`: 213개 — 211 통과 / 0 실패 / 1 건너뜀(실제 기기 표본 — 기존과 같음) / 1 todo(합성 자음 — 실패 기록)**, 342초. **`npm run self-test`: ok(29/0).** 지정 시험: preview_timebase 4/0, denoise_chroma 3/0, headroom_v3 2/0, integration_d081 5/0(+todo 1), integration_d080 9/0, stabilize 5/0, stabilize_v2 9/0.

## 세션 2026-10-23 (통합) — 다섯 효과 함께(D-079)
- 환경: Windows 11, Node v24.14.0, FFmpeg n9.0.2(Shotcut), 작업자 스레드 기본(가용 코어 − 2, 최대 8).
- 새 시험 `node --test tests/integration_chain.test.mjs` 9개 통과(합성 자료 — 정답을 아는 얼굴 도형·2px 무늬·2채널 음·딸깍, **실제 화질·음질 판정 아님**):
  - 좌표: 네 영상 효과 결과 = (원본 좌표 색 보정) 뒤 흔들림 변환 한 번(바이트 같음), 미리보기 처리 = 렌더 처리, 기준 카드 측정은 흔들림 켬/끔과 같은 값.
  - 조합: 강한 WB(+60)+노출(+2.5, 보호 0) → 얼굴 새 잘림 26.1%(WB 단계 0%, 노출 단계에서), 화면 2.81% → COMBINED_NEW_CLIP(단계별 몫·조절안, 설정 그대로). 보통 값(WB −12·노출 +0.8) 얼굴 0.97%·화면 0.1% → 알림 없음. 노출 채도 −60 → 채도 비 < 0.8 FACE_COLOR_SHIFT. 노이즈+노출 +1.5 → NOISE_AMPLIFIED("노이즈 감소 뒤"), 노이즈 강도 그대로. 노이즈+흔들림 분석 → DENOISE_CAMERA_MOTION("움직임 정렬 없이").
  - 노이즈+흔들림 디테일: 2px 무늬 고주파 에너지 비(같은 흔들림 변환을 한 원본 대비) 0.994~0.996, 노이즈 단독보다 덜 깎지 않음.
  - 인물 노출 × 인물 우선 WB: WB가 노출 기준 객체를 그대로 공유(`masked_exposure`), 노출이 꺼지면 WB가 따로(`white_balance`), tracking 없는 예전 설정 = 프레임마다. 유실 구간(22~23)에서 노출·WB 인물 둘 다 꺼짐(바이트로 확인).
  - 다섯 효과 전체 실제 렌더(CFR 0 시작 / VFR + 첫 프레임 1.52초 — 만들 때 ffmpeg가 1.5초를 1.52초로 둠, 그 값 그대로 확인): 모든 효과 단계가 보고서에 있음(분리 제외 음성·노이즈·WB(인물 공유)·노출·흔들림), 원본 SHA-256 같음, 프레임 30개·PTS(ms)·표시 프레임 순서 3·15·27, 미리보기 = 렌더(프레임 3·15·22·27 바이트), 음성 시작 시각 오차 0·샘플 수 같음·채널 순서(CH1 300Hz/CH2 700Hz), **시작·중간·끝 딸깍 위치 원본과 같은 샘플, 소리−그림 차 0ms**, 병렬 = 단일(영상·음성 바이트), 저장·재열기 설정·마스크 같음. 렌더 약 3.2초(320×240·30프레임).
  - 지원 안 하는 시간축: VFR 부분 구간 거부, 0.3ms 간격 PTS(MP4 1/10000) TIMESTAMP_UNSUPPORTED — 음성 처리 전 217ms에 거부, 임시 파일 없음.
  - 인터레이스 4:2:0 TFF(x264) + 네 영상 효과 + 음성: 필드 순서·30프레임·음성 48000샘플 같음.
  - 음성: 분리 + 감쇠 60 → AUDIO_STACKED_SUPPRESSION(20이면 없음), 레벨링 100(목표 −20) → 말 사이 +12dB·말소리 +12dB → AUDIO_PAUSE_NOISE_RAISED, 분리가 켜져 있으면 자동 제안 감쇠 강도 절반·게이트/튀는 소리 제안 없음·지금 설정 그대로.
- 고친 기존 시험: `tests/stabilize.test.mjs` 'VFR 흔들림 렌더'가 VFR + 음성 효과를 TIMESTAMP_UNSUPPORTED로 거부하는 것을 단언 → 이제 지원(의도한 변경)이라 PTS·음성 시작·샘플 수 확인으로 바꿈.
- 처음 실행에서 고친 것: 얼굴 채도를 크로마 크기로 재 밝히기만 해도 1.44배로 나옴 → 크로마/Y′(1.03). 분할 비교 그림 경로 정규식이 실제로 안 바뀌어 404(주석만 바뀜) → 브라우저 확인에서 찾아 고침. 미리보기 '빠진 효과'에 인물 우선만 빠진 경우도 'WB 전체'로 나옴 → 'white_balance.person'.
- 화면(Browser pane, 임시 데이터 폴더 서버, 1080p 011240 사본 + 흔들림 자동 제안 켬): 소스 모니터 = 원본 그림(`image/orig`), 레코더 = 처리, "원본 좌표 · 편집·측정은 여기서"/"흔들림 보정 화면 · 편집은 소스 모니터(원본)에서" 표시. 분할 비교 왼쪽 = `orig_geom` — 흔들림만 켠 상태에서 처리 그림과 평균 차 **0.000**(예전처럼 원본과 비교하면 21.3/255). 인물 우선 켜고 얼굴 마스크 없음 → 상태줄 "⚠ 빠진 효과", 단계 표시 `person(얼굴 마스크 없음 — 건너뜀)`. 콘솔 오류는 새로 고침 beforeunload 알림과 고치기 전 404뿐.
- 실제 영상(`node tools/integ-eval.mjs …`, 결과 `test-media/integ-eval/`, git 제외. 원본 OneDrive 카카오 20261018_011240.mp4는 읽기만):
  - 원본 4K VFR + AAC(`--render-only`): 다섯 효과 렌더 성공(예전 거부 입력). 프레임 PTS 최대 오차 0.500ms, 음성 522240샘플·2채널·시작 0, SHA-256 같음, 219초, Node 최대 3753MB. 조합: 원본 잘림 1.05%, 새 잘림 0.03%, 얼굴 새 잘림 0.5%, 얼굴 배율 ×1.13, 채도 비 0.91.
  - 1080p VFR 사본(음성 PCM): 14가지 × 3프레임. 얼굴 검출 12%라 자동 노출 +0(노출 조합 확인 불가). 노이즈 얼굴 상자 고주파 비 0.86~0.95, 노이즈+흔들림 0.88~0.94(같은 변환 원본 대비). 렌더 49초·최대 2037MB, 2초 간격 메모리 곡선 1.3~2.0GB에서 오르내림.
  - 역광 흉내 1080p(수동 타원): 노출 +0.4·채움광 90 → 얼굴 배율 ×1.19~1.29, 새 잘림 0%, 채도 비 0.97~1.00, 색상 ≤ 3°. 비교 그림 `f60_compare.png`(원본 | 같은 흔들림 변환 원본 | 전체 | 노이즈 끔 | WB 끔 | 노출 끔 | 흔들림 끔)을 작게 직접 확인 — 노출을 끄면 얼굴만 어두워짐, 눈에 띄는 후광·잔상 없음(작은 그림이라 판정 한계).
  - 고주파 비는 노이즈 제거와 디테일 손실을 구분하지 못한다(둘 다 줄임). 노출이 켜진 변형은 밝아진 만큼 커진다(정규화 안 함).
  - **사람이 큰 화면으로 본 판정·청취는 미실행.** 비교 청취용 `audio_orig.wav`·`audio_restored.wav`·`audio_restored_listen_matched.wav`(+3.6dB, 청취 전용).
- **`npm test`: 189개 — 188 통과 / 0 실패 / 1 건너뜀**(실제 기기 표본 — 기존과 같음). 지정 시험 묶음(exposure_v3·whitebalance_v3·stabilize_v2·voice_separation·chunked_render·vfr_fixed_rate·stabilize·preview_display·integration_chain) 63개 — 62/0/1. **`npm run self-test`: ok(29/0).**

## 세션 2026-10-22 (화이트밸런스) — WB v3(D-078)
- 새 시험 `node --test tests/whitebalance_v3.test.mjs` 10개 통과(합성 색 패치·합성 프레임 — **실제 화질 검증 아님**):
  - 견고한 측정: 반사·잘림·붉은 점·어두운 픽셀이 섞인 카드에서 참값(텅스텐 쪽 조명) ±3 안, 쓸 수 없는 상자는 값 없이 실패, NaN 없음.
  - 현장 색감(카드 Cb/Cr): 원본 −0.054/0.046 → 기본(30% 남김) −0.017/0.014 → 현장 색감 0 0.001/0.001. 노란 벽은 노랗게 남음. 강도 0 = 원본(단계 없음).
  - 기본 모드 얼굴 독립: 얼굴 패치가 있어도 같은 측정·같은 값.
  - 이중 보정: 전역 뒤 같은 물체를 영역 기준으로 → v3 0.001/0.001, v2식(전역 + 원본 기준 영역 다시) 0.063/−0.041. 반복 측정 누적 없음.
  - 영역 겹침: 두 목표 사이, 넘치지 않음, 영역 밖 = 전역.
  - 측정 API: 프로젝트 값·활성 상태 그대로, 같은 장면 이웃 ≥ 3프레임, 출력 잘림으로 강도 제한.
  - 렌더 = 미리보기, 사람이 들어와도 카드 크로마 흩어짐 < 0.003, 영역 밖·카드 오버레이 없음, 원본 SHA-256 같음, 저장·재열기 같음.
  - 인물 우선: 얼굴 마스크 없으면 WB_PERSON_NO_MASK 거부, 얼굴 쪽만 잔여 보정, 추적 유실 구간 끔.
  - 호환: v1·v2 프로젝트 예전 단계 그대로, 새 프로젝트 기본 v3·꺼짐. 카드 화면 좌표(card_geom.js) 픽셀 범위 = 엔진 측정 범위.
- 기존 시험 단언 고침(의도한 변경): `tests/whitebalance_v2.test.mjs` 새 프로젝트 기본 v2 → v3, `tests/restore_api.test.mjs` 'M3-gui'의 WB 단계 수 3 → 2(전역 + 영역을 한 단계로), 'AUTO-gui'의 WB 자동 제안은 근거 없는 합성 화면에서 값 없이 WB_NO_EVIDENCE 허용(화면 평균 대체 없음).
- 실제 영상(`node tools/wb-eval.mjs test-media/stab-eval/kakao_011329_1080p.mkv --frame 30 --out test-media/wb-eval/011329`, 1080p 작업 사본 — 원본은 OneDrive 카카오 20261018_011329.mp4, 읽기만): 상자 0.75,0.2,0.08,0.07(서랍장 흰/크림 면).
  - 측정: 신뢰도 높음, 유효 44982/58520, 흩어짐 0.002, 5프레임, 필요량 −11.0/−1.4, 경고 없음.
  - 적용값(색온도/틴트, 상대값): 예전 v2 자동 −15.5/−1(무채색 후보 54.5%), v3 자동 −3.9/−0.45(필요량 −11.1/−1.3), v3 카드 기본 −7.7/−1.0, v3 카드 완전 중립 −11/−1.4.
  - 비교 그림 `frame30_compare.png`(원본 | v2 자동 | v3 자동 | v3 카드 기본 | 완전 중립, 각 640px) 직접 확인: 원본은 노란 기운, v2 자동은 흰 면이 눈에 띄게 차가워짐, v3 카드 기본은 약간 따뜻함이 남음, 완전 중립이 가장 흼. 작은 그림이라 차이는 작음. 서랍이 실제 크림색이면 완전 중립은 과보정.
  - v3 카드 기본 설정 클립 전체 렌더 `v3_card.mkv`: 184프레임 = 디코드, 단계 `nrs-white-balance-3 global(t=-7.7 m=-1)`, 경고 없음, 원본 SHA-256 전후 같음. 이 작업 사본에는 음성이 없음(음성 경로는 이번 변경 밖).
- 화면(Browser pane, 임시 데이터 폴더 서버, 같은 작업 사본 프레임 0): WB 탭 '기준 카드' → 플레이어에 상자·모서리 손잡이·안내 패널, 끌어 옮김(895,475 → 1452,194), '기준 측정' → 제안 패널(측정색·보정 후 예상·완전 중립 견본, 신뢰도 높음 37868/50700, 필요량 −11.2/−3.8 → 적용 −7.8/−2.7, 새 잘림 0%). 측정·미리보기 뒤 저장 값 그대로(꺼짐), 상태 줄 "화이트밸런스 제안 미리보기(저장 안 됨)", '적용' 뒤 켜짐·기준 저장. 적용 뒤 다시 재도 필요량 −11.2/−3.8 그대로(누적 없음). **고친 것**: 적용 뒤 제안 패널이 남아 있던 문제(`applyWbProp`가 패널을 다시 그리지 않음). 콘솔 오류는 새로 고침 때 beforeunload 차단 알림뿐.
- **`npm test`: 180개 — 179 통과 / 0 실패 / 1 건너뜀**(test-media 실제 기기 표본 — 기존과 같음). **`npm run self-test`: ok(29 통과 / 0 실패).**

## 세션 2026-10-22 (흔들림) — 흔들림 v2(D-077), 세 작업 통합 시험
- 새 시험 `node --test tests/stabilize_v2.test.mjs` 9개 통과(합성 카메라 경로 — 정답 이동을 아는 시험, 실제 영상 부드러움 판정 아님):
  - 걷기(오르내림 + 착지 충격 + 좌우·기울기, 사람 없음 확인): 출력 경로 세로 빠른 떨림 7.86 → v1·v2 0.00px(크롭 4.3/4.4%), 자동 의도 동작 오탐 0.
  - 헤드룸(잘린 머리 / 두 사람, 최대 크롭 12%): 보호 켬 위반 0(최종 출력 좌표, 회전 포함), 보호 끔 240/240단위 위반. 대가: 세로 떨림 켬 10.9·9.97px / 끔 0.00px — 머리가 위쪽이면 세로 보정을 거의 못 함(우선순위대로).
  - 확인 불가(얼굴 정보 없음): 모든 단위 출력 위 가장자리 보존. 한쪽에서만 잡힌 얼굴은 머리 위 여유가 더 큼.
  - 팬 90~134(40px/프레임)·줌 200~229: 자동 제외 [81,143,pan]·[193,236,zoom], 팬 안 가로·회전 보정 0, 줌 안 크기 보정 0, 걷기 구간 오탐 0, 경계 보정량 변화 최대 15.06px(걷기 구간 15.26px).
  - 수동 제외 60~99: 보정 0, 경계 바로 밖 < 3px. 분석 실패 3프레임 이어 붙임·20프레임 보정 해제·장면 전환 끊음.
  - 값 누적 vs 행렬 합성: 10초 뒤 모서리 차이 최대 28.1px(기울기 0.004rad + 크기 표류 — 기록).
  - 렌더: 수동 제외 프레임 보정 0, 미리보기 = 렌더, 병렬 = 단일, 30프레임, 원본 SHA-256 같음, 저장·재열기 값 같음.
  - 처음 실행에서 고친 것: 회전이 섞이면 확인 불가 구간 위가 2.5% 잘림(마지막 안전장치가 크롭 창 위치까지 없앰), 세로 가장자리 이분 탐색이 5490px를 냄 → 네 모서리에서 세로 범위를 바로 구함, 제외 구간 안을 헤드룸 처리 뒤에 0으로 덮어써 경계 계단 → 순서 바꿈, 확대 선택 손실을 '오프셋 크기'가 아니라 '잃은 빠른 보정'으로.
- 기존 시험 `tests/restore_api.test.mjs` '흔들림 API'가 단계 이름 nrs-stabilize-1을 고정 → 새 프로젝트 기본이 v2라 단언을 v2로 고침(의도한 변경).
- 실제 영상(`node tools/stab-eval.mjs <작업 사본> [--absent]`, 결과 `test-media/stab-eval/`, 1080p 30fps 작업 사본 — 원본은 OneDrive 카카오 받은 파일, 읽기만): 위상 상관 경로(보정에 쓴 분석기와 다른 방법)·출력 얼굴 재검출.
  - 011240(모니터 속 인물, 손떨림): 가로 빠른/느린 13.18/21.52 → v1 8.58/14.21 → v2 4.47/10.79px, 세로 5.47/12.95 → v1 4.58/12.69 → v2 6.36/15.63px. 출력 재검출 헤드룸: v1 1표본 −6.7%p, v2 2표본 0. 회전·크기 완화 전 v2 세로 빠른 떨림 9.23px이었음. 프레임 150 비교 그림 `011240/cmp150.png` 직접 확인.
  - 011329(방 안 전진, 사람 없음 확인): 가로 5.87/13.76 → v1 2.35/11.98 → v2 2.03/11.89px, 세로 4.22/28.48 → v1 2.77/23.49 → v2 3.61/30.89px, 실제 크롭 v1 11.7% / v2 6.4%, 자동 의도 동작 전진(크기) 16~183·틸트 139~167. 성분별 제외로 바꾸기 전에는 전진 때문에 16~183 전체가 보정 해제였음. `011329_absent/cmp160.png` 직접 확인.
  - 화면(Browser pane, 임시 데이터 폴더 서버, 011240 작업 사본): 자동 복구(흔들림) → 분석 + 얼굴 위치 → 제안 v2(헤드룸 보호·자동 판정 켬), 패널 표시 "헤드룸 보호: 검출 100 · 확인 불가 227 · 원본부터 머리가 잘린 곳 75 · 헤드룸 때문에 보정을 줄인 곳 327", '머리' 마스크 대상 버튼. 콘솔 오류는 이동 때 beforeunload 차단 알림뿐.
- **`npm test`: 170개 — 169 통과 / 0 실패 / 1 건너뜀**(실제 기기 표본, test-media 표본 없음 — 기존과 같음). **`npm run self-test`: ok.** 음성·노출·흔들림 변경을 모두 넣은 상태.

## 세션 2026-10-22 (노출) — 인물 노출 v3(D-076)
- 확인한 불일치: `processChainFrame`은 기준 프레임 모델·채움광 기준(원본 프레임)과 달리 프레임별 마스크 판정·밑밝기를 노이즈·WB 뒤 프레임에서 했다. v3에서 원본 프레임 기준으로 통일.
- 새 시험 `node --test tests/exposure_v3.test.mjs` 8개 통과(합성 얼굴 `tests/face_fixture.mjs` — 실제 얼굴 아님):
  - 선택 alpha [v2, v3]: 눈·입·수염·그늘진 피부 1.00/1.00(둘 다 남음 — v2의 눈 빠짐은 이 합성에서 재현 안 됨), 머리카락 위 0.94 → 0.11, 옆 0.96 → 0.26, 비슷한 색 배경 0/0. 어두운 피부(×0.45)는 머리카락 0.94/0.94(구분 실패 — 한계 기록).
  - 중립·혼합 0 원본 바이트 동일, 검정 = 검정, 마스크 밖 루마 동일, 4:2:0 크로마는 2×2 블록에 alpha > 0 픽셀이 없으면 동일(경계 영향 = 마스크에 걸친 크로마 블록까지).
  - 명암 보존(조명 고른 얼굴, 코 그늘/옆 볼 선형 비): 원본 0.612 · 0 → 0.644 · 100 → 0.605. 처음 구현(가이드 필터 반경만 키움)은 0.779로 반대였음 → 피부 가중 평균으로 고침.
  - 하이라이트 보호: 이마 반사 0.9 + 1.5스톱 — 보호 0 잘림, 70 안 잘림·원본보다 어둡지 않음. 피부 색상각 변화 < 2°, 채도 비 < 15%.
  - 선형 RGB 참값 대비 R′G′B′ 최대 오차 6.8/255(+1스톱 피부 패치 4개) — 기록.
  - WB −50 vs +50에서 노출이 바뀐 영역 IoU: **v3 0.998 / v2 0.745**.
  - 렌더 = 미리보기(기준 프레임 두 장 `anchorsAround`) 프레임 3·11·12(장면 전환)·20 바이트 동일, 렌더 출력과 동일, 병렬 = 단일, 24프레임 유지, 원본 SHA-256 같음, 저장·재열기 값 같음.
  - 추적 유실 가중 `lostFade`(구간 0, 앞뒤 6프레임 전환), 잘못된 구간 거부.
- 기존 시험 `tests/improve_voice_expo_stab.test.mjs`의 'EXPO 자동 노출'은 예전 규칙(부족분 40%, feather 50%·expand 40%)을 고정하고 있어 실패 → 의도한 변경이므로 v3 규칙으로 고침(통과).
- `npm test`: **160 통과 / 1 실패(위 시험, 고친 뒤 단독 통과) / 1 건너뜀(test-media 표본)**. 다음 전체 실행은 흔들림 작업 뒤.
- 실제 영상(`node tools/expo-compare.mjs …`, 결과 `test-media/expo-eval/`): 이 PC의 얼굴 자료는 카카오 011240(모니터의 다큐 화면을 휴대폰으로 찍음 — 인터뷰 원본 아님)뿐. 1080p 4초 작업 사본(`kakao_011240_1080p_4s.mkv`)과 인물 부분만 −1.5스톱 어둡게 한 역광 흉내 파생본(`kakao_011240_backlit_sim.mkv`).
  - 원본 사본: 얼굴이 이미 밝아(밝은 면 ≥ 목표) v2 자동값 −0.1EV, v3(고치기 전) −1EV(과함) → v3는 밝은 면 85% 넘을 때만 −0.5까지로 고침.
  - 역광 흉내 + 얼굴 자동 마스크: Windows 얼굴 검출 성공률 8%(화면 녹화·옆얼굴), 유실 0~64·70~94·100~119. v3는 짧게 잡힌 곳에서 켜졌다 꺼져 보정량 출렁임 RMS 1.32%(v2 0.75%) → 15프레임 미만으로 잡힌 곳도 유실로 합치게 고침.
  - 역광 흉내 + 수동 타원(`--mask 0.49,0.5,0.075,0.17`, `backlit_sim_manual/`): 피부 밝은 면/그늘 면 원본 49.3/36.1% → v2 52.8/40.0 → v3(그늘만 채우기 +0.4EV·채움광 90) 54.0/42.3%, 경계 띠 밝기 변화 3.6 → 1.8코드, 출렁임 0.27 → 0.66%. 그림 `frame60_orig_v2_v3.png`, 얼굴 확대 `face60_crop_orig_v2_v3.png`, 비교 영상 `compare_orig_v2_v3.mp4`(H.264 보기 전용). 직접 본 것: v3는 그늘 면 볼이 더 밝고 코 그늘·안경 반사 남음, 두 방식 모두 눈에 띄는 후광 없음. **큰 화면·실제 인터뷰 시각 평가는 미실행.**
- 화면(Browser pane, 임시 데이터 폴더 서버): v3 선택 상자·명암 보존·하이라이트 보호·자동 제안 목표/최대 표시, 프레임 미리보기 경고 COLOR_ASSUMED만, 준비 1.0초(기준 프레임 2장 디코드 포함).

## 세션 2026-10-22 — 학습형 음성 분리 평가·연결(D-073), 음량 단계(D-074), 자동 EQ·게이트 경계(D-075)
- 환경: Windows 11, Node v24.14.0, FFmpeg n9.0.2(Shotcut), `app/bin/deep-filter.exe` 0.5.6(SHA-256 75e11fa1… 확인), melt `rnnoise` 필터(비교용). DaVinci Resolve 없음 → **Resolve 비교 미실행**.
- 자료: 이 PC에서 프로젝트에 연결된 실제 음성은 `test-media/kakao-1018/011240_original.wav`(휴대폰, 48kHz 스테레오 10.9초, −42 LUFS) 하나. P2 카드·`p2-test/`는 이 PC에 없음. **같은 화자를 근접 마이크로 동시에 녹음한 자료 없음** → 근접 마이크 수준 판정 안 함. 정답 있는 장면은 합성 말소리 v2(실제 말소리 아님) + Shotcut 내장 실제 효과음 녹음.
- DFN 도구 실측(스크래치 스크립트, 실제 카카오 CH1): float32 입력 → 출력 16비트, `-D` 있으면 출력 520800 < 입력 522240(1440샘플 짧음, 상호상관 지연 0), 없으면 길이 같고 지연 1440. 같은 입력 두 번 → 최대 차이 0. 입력 이득 ×0.1·×0.3 → 출력 전부 0(−300dB), ×1 → 처음 234ms 0, 출력/입력 비 −48.7dB vs ×3 이상 −47.1~−47.7dB. 2초 늦게 시작 → 4~8초 뒤에도 차이 −20dB. 무음 → 0, 4.0~4.3초를 0으로 비우면 4.05~4.25초 출력 정확히 0. 처리 RTF 0.09~0.14.
- 고친 실행기(`engine/separation.mjs`) 확인: 지연 0, 앞 0 없음, 입력 이득 0.01·0.1·10배에서 결과 차이 −93dB, 처리 1.36초(10.9초, RTF 0.125). 실행 중 TCP/UDP 연결 0(2.7분 입력 14초 실행 중 30번 `Get-NetTCPConnection`/`Get-NetUDPEndpoint` — 확인 범위 안의 근거).
- 실제 녹음 마찰음 후보 프레임(말 구간·무성·4~10kHz가 바닥보다 12dB↑, CH1 105·CH2 130프레임) 고역 변화: DSP v2 60 −0.7/−0.5dB, DFN 마스크 100 −2.0/−1.8dB, 마스크 60 −2.0/−1.7dB / 쉼 고역 DSP −2.2/−1.0, DFN −10.2/−9.7dB. 합성 ㅅ·ㅎ는 DFN이 −29~−44dB 지움(학습 분포 밖으로 보임 — 청취 확인 필요).
- 잔향 WPE 실험(실내 울림 장면 16초): SI-SDR 원본 3.37 / 현재 dereverb 60·100 3.79·3.82 / WPE(탭 10) 3.90, 마스크 WPE 3.68, 탭 20 4.02 / 말끝 꼬리 0 / −3.2·−4.0 / −0.7, −0.8, −1.2dB / WPE 2.1~5.9초. WPE → DFN 1.91, DFN만 1.79(꼬리 −7.5, −6.4dB). → WPE 넣지 않음.
- 화면(Browser pane, 데이터 폴더를 임시 폴더로 돌린 별도 서버 — 사용자 작업 목록은 건드리지 않음, 실제 카카오 011240): 엔진 확인 표시, 2채널에서 분리 값이 CH1의 `channel_params`로 저장, 미리듣기 상태 "CH1: separation=dfn3 mask 80 … · 클립 전체 문맥으로 처리(렌더와 같음)", 레벨링 60·봉우리 −1dB 반영(복구 −34.5 LUFS, −17.9dBTP), 청취 음량 맞춤 +2.4dB → B 재생 이득 1.318, A는 1. 콘솔 오류 없음.
- CLI: `node cli/restoration-cli.mjs new test-media/kakao-1018/011240_original.wav --project test-media/voice-eval-cli/kakao_sep.project.json` → 분리(마스크 80)·레벨링 50·압축 30·봉우리 −1dB 설정 → `render … --output test-media/voice-eval-cli/011240_dfn_mask80_level50.wav --removed …removed.wav --report …report.json` 종료 코드 0, `sources_unchanged: true`, 보고서 `separation.runs` 2채널(입력 이득 16.3·18.7dB). 원본 SHA-256 cf02af25d888… 전후 같음.
- 비교 평가 `node tools/voice-eval.mjs --out test-media/voice-eval`(약 30분 — RNNoise melt 실행·지표 계산, 16초 장면 10개 + 실제 2채널): 결과 `test-media/voice-eval/report.json`, 장면별 폴더에 `00_input.wav`·`00_reference_clean.wav`·후보별 `<후보>.wav`·`<후보>_removed.wav`(실제 녹음은 `real_011240_original_wav/ch1_*.wav`). 지표 정의는 도구 머리말. **합성 말소리 수치는 회귀·비교용이며 실제 한국어 인터뷰 품질이 아니다.** ms는 분리 엔진 첫 실행 포함(같은 장면 두 번째 DFN 후보부터는 캐시).

  **clean** — 깨끗한 합성 말소리(잡음 없음) — 불필요한 손상 확인

| 후보 | SI-SDR | NR_talk | NR_pause | SpLoss | Fric | Tail | Timbre | Edge 첫/끝 | ms |
|---|---|---|---|---|---|---|---|---|---|
| orig | – | – | 0 | 0 | 0 | 0 | 0 | 0/0 | 0 |
| dsp_v2_60 | 26.1 | – | -14 | -0.3 | -0.5 | -0.1 | 0.2 | -0.5/-0.4 | 444 |
| dsp_v2_60_derev60 | 25.7 | – | -12.3 | -0.5 | -0.5 | -1 | 0.2 | -0.7/-0.7 | 685 |
| dfn_mask_60 | 8.3 | – | -15.4 | -0.8 | -29.3 | -0.1 | 9.1 | -0.9/-0.4 | 2986 |
| dfn_mask_100 | 8 | – | -15.6 | -0.8 | -41.7 | -0.1 | 12.3 | -0.9/-0.4 | 346 |
| dfn_direct_100 | 7.5 | – | -60.6 | -0.7 | -41.6 | 0.1 | 10.5 | -0.9/-0.4 | 273 |
| dfn_mask_100_derev60 | 7.9 | – | -12.1 | -1.1 | -42.1 | -1 | 12.3 | -1.2/-0.7 | 493 |
| dfn_mask_100_dyn | 7.5 | – | -18.2 | 0.6 | -39.7 | 1.4 | 12.1 | 2.5/3.4 | 870 |
| rnnoise | 7.8 | – | -14.3 | -0.6 | -57.4 | 0.1 | 13.8 | -0.8/-0.2 | 13089 |

  **room_reverb** — 실내 울림(RT60 0.6s, DRR −3dB) + 공조 잡음 SNR 20dB

| 후보 | SI-SDR | NR_talk | NR_pause | SpLoss | Fric | Tail | Timbre | Edge 첫/끝 | ms |
|---|---|---|---|---|---|---|---|---|---|
| orig | 2.6 | 0 | 0 | 0.8 | 1.1 | 4.3 | 0.4 | 1.4/1.8 | 0 |
| dsp_v2_60 | 2.4 | 0.5 | 2 | 0.3 | 0.2 | 4.1 | 0.4 | 0.8/1.1 | 483 |
| dsp_v2_60_derev60 | 2.8 | 3.2 | 6.1 | -0.6 | 0 | 1 | 0.3 | -0.4/-0.2 | 680 |
| dfn_mask_60 | 1.4 | 7.9 | 8.5 | -3.1 | -28.4 | -0.2 | 9.1 | -1.9/-1.2 | 2019 |
| dfn_mask_100 | 1.3 | 8.2 | 8.7 | -3.2 | -43.6 | -0.3 | 12 | -2/-1.3 | 274 |
| dfn_direct_100 | 1.4 | 8.3 | 8.7 | -3.2 | -43.5 | -0.3 | 12 | -2/-1.3 | 235 |
| dfn_mask_100_derev60 | 1.3 | 9.5 | 10.5 | -3.5 | -43.9 | -1.7 | 12 | -2.5/-1.8 | 482 |
| dfn_mask_100_dyn | 1.3 | 4.4 | 6.3 | 0 | -40 | 2.5 | 12 | 2.8/4 | 872 |
| rnnoise | 1 | 3.2 | 4.2 | -0.7 | -39.7 | 3.6 | 10.7 | 0.3/1.3 | 4729 |

  **road** — 도로 소음(저역 웅웅·타이어·지나가는 차) SNR 3dB

| 후보 | SI-SDR | NR_talk | NR_pause | SpLoss | Fric | Tail | Timbre | Edge 첫/끝 | ms |
|---|---|---|---|---|---|---|---|---|---|
| orig | 3 | 0 | 0 | 0.1 | 0.1 | 3.3 | 0.8 | 0.5/2.7 | 0 |
| dsp_v2_60 | 6.8 | 5.8 | 6.5 | -1.4 | -2.6 | 0.4 | 0.7 | -0.9/-1.9 | 515 |
| dsp_v2_60_derev60 | 7.4 | 7.6 | 8.3 | -2.6 | -2.8 | -2.7 | 0.6 | -1.9/-3.2 | 759 |
| dfn_mask_60 | 7.6 | 19.9 | 28.2 | -1.1 | -28.1 | -0.4 | 9.3 | -1.1/-0.8 | 2163 |
| dfn_mask_100 | 7.4 | 21.2 | 36.4 | -1.1 | -37.5 | -0.4 | 11.7 | -1.1/-0.9 | 279 |
| dfn_direct_100 | 7.6 | 23.3 | 36.2 | -1 | -37.6 | -0.1 | 11.7 | -1/-0.7 | 266 |
| dfn_mask_100_derev60 | 7.4 | 21.8 | 38.6 | -1.3 | -37.6 | -1.2 | 11.7 | -1.4/-1.2 | 456 |
| dfn_mask_100_dyn | 7 | 19.1 | 33.7 | 0.6 | -34.9 | 1.2 | 11.6 | 2.5/3.3 | 939 |
| rnnoise | 6.5 | 11.6 | 32.7 | -0.8 | -32.4 | 0.2 | 8.8 | -1/-0.5 | 4699 |

  **music_crowd** — 음악(실제 녹음 Music Box) + 웅성거림(합성 4명) + 웃음(실제 녹음) 합 SNR 약 4dB

| 후보 | SI-SDR | NR_talk | NR_pause | SpLoss | Fric | Tail | Timbre | Edge 첫/끝 | ms |
|---|---|---|---|---|---|---|---|---|---|
| orig | 4 | 0 | 0 | 0.1 | 0.1 | 4.5 | 3.3 | 0.3/0.4 | 0 |
| dsp_v2_60 | 3.8 | 0.5 | 1.7 | -0.8 | -0.5 | 4.1 | 3.4 | 0.2/-0.8 | 486 |
| dsp_v2_60_derev60 | 3.2 | 1.1 | 3.1 | -1.9 | -0.7 | 2.1 | 3.6 | -0.8/-2.1 | 688 |
| dfn_mask_60 | 7 | 15.9 | 17 | -1.3 | -26.8 | -0.3 | 7.2 | -1.3/-1.3 | 2185 |
| dfn_mask_100 | 6.8 | 16.5 | 17.9 | -1.3 | -32.7 | -0.3 | 8.3 | -1.3/-1.3 | 281 |
| dfn_direct_100 | 7 | 16.7 | 17.8 | -1.2 | -32.7 | -0.2 | 8.3 | -1.2/-1.3 | 228 |
| dfn_mask_100_derev60 | 6.8 | 16.9 | 18.5 | -1.6 | -32.8 | -1.3 | 8.2 | -1.6/-1.6 | 509 |
| dfn_mask_100_dyn | 6.4 | 14.8 | 15 | -0.3 | -30.3 | 0.7 | 8.2 | 2.5/2.4 | 886 |
| rnnoise | 6.3 | 16.4 | 18.2 | -1.1 | -53.2 | -0.3 | 11.5 | -1.5/-0.4 | 5029 |

  **impacts_rustle** — 충격음·스침(실제 차 문·벨크로·종이·딸랑이 녹음, 말 도중 포함) + 약한 잡음, 효과음 합 SNR 0dB

| 후보 | SI-SDR | NR_talk | NR_pause | SpLoss | Fric | Tail | Timbre | Edge 첫/끝 | ms |
|---|---|---|---|---|---|---|---|---|---|
| orig | 0 | 0 | 0 | 0 | 0.7 | 4.1 | 1.6 | 0/0 | 0 |
| dsp_v2_60 | 0.3 | 0.7 | 1.4 | -0.5 | 0.1 | 4 | 1.6 | -0.8/-0.7 | 488 |
| dsp_v2_60_derev60 | 0.1 | 1.2 | 2.2 | -1.2 | -0.1 | 2.5 | 1.7 | -1.4/-1.4 | 793 |
| dfn_mask_60 | 7.5 | 21.8 | 28.2 | -1 | -28.8 | -0.3 | 8 | -1/-0.8 | 2047 |
| dfn_mask_100 | 7.3 | 23.4 | 35.4 | -1 | -43.1 | -0.3 | 11.4 | -1/-0.8 | 272 |
| dfn_direct_100 | 7.4 | 24 | 35.3 | -0.9 | -43.1 | -0.2 | 11.4 | -0.9/-0.8 | 258 |
| dfn_mask_100_derev60 | 7.2 | 23.7 | 36.5 | -1.3 | -43.6 | -1.4 | 11.4 | -1.3/-1.1 | 582 |
| dfn_mask_100_dyn | 7 | 22 | 31.6 | -0.2 | -41 | 0.6 | 11.2 | 1.8/3.4 | 1222 |
| rnnoise | 6.9 | 20.8 | 27.7 | -0.8 | -61.1 | 0 | 12.6 | -0.9/-0.3 | 4907 |

  **small_voice** — 작은 목소리(말 RMS 약 −46dBFS) + 지속 잡음 SNR 0dB

| 후보 | SI-SDR | NR_talk | NR_pause | SpLoss | Fric | Tail | Timbre | Edge 첫/끝 | ms |
|---|---|---|---|---|---|---|---|---|---|
| orig | 0 | 0 | 0 | 0.1 | 0.1 | 4.6 | 1.2 | 2.1/3.6 | 0 |
| dsp_v2_60 | 4.5 | 6.6 | 7.7 | -1.9 | -2.8 | 0.2 | 0.8 | -1.3/-2 | 508 |
| dsp_v2_60_derev60 | 5 | 8.3 | 9.4 | -3 | -3 | -2.9 | 0.7 | -2.3/-3.3 | 750 |
| dfn_mask_60 | 7.1 | 20.6 | 28.5 | -1.3 | -27.1 | -0.5 | 9 | -1.2/-1 | 2356 |
| dfn_mask_100 | 6.9 | 21.9 | 36.9 | -1.3 | -33.9 | -0.6 | 11 | -1.2/-1 | 311 |
| dfn_direct_100 | 7.4 | 23.6 | 36.9 | -1.1 | -33.9 | -0.3 | 11 | -1.1/-0.8 | 246 |
| dfn_mask_100_derev60 | 6.9 | 22.4 | 38.9 | -1.5 | -33.9 | -1.4 | 11 | -1.5/-1.3 | 515 |
| dfn_mask_100_dyn | 6.7 | 11.6 | 26.3 | 8.5 | -23.1 | 9.1 | 10.8 | 9.4/10.3 | 861 |
| rnnoise | 5.8 | 13.3 | 31.6 | -1 | -25.4 | 0.3 | 7.9 | -0.9/-0.5 | 5738 |

  **continuous** — 쉼 없이 이어지는 발화(음높이 약 200Hz) + 지속 잡음 SNR 10dB

| 후보 | SI-SDR | NR_talk | NR_pause | SpLoss | Fric | Tail | Timbre | Edge 첫/끝 | ms |
|---|---|---|---|---|---|---|---|---|---|
| orig | 10 | 0 | 0 | 0 | 0 | 1 | 0.8 | 0.4/0.2 | 0 |
| dsp_v2_60 | 14.5 | 7.1 | 5.2 | -1 | -1.3 | -0.7 | 0.4 | -1.3/-0.9 | 502 |
| dsp_v2_60_derev60 | 13.3 | 9.3 | 7.1 | -2.5 | -1.5 | -4.6 | 0.3 | -2.6/-2.1 | 709 |
| dfn_mask_60 | 7.9 | 19.8 | 25.6 | -1 | -29.4 | -0.2 | 9.7 | -1.5/-0.8 | 2051 |
| dfn_mask_100 | 7.6 | 21.1 | 29 | -1 | -44.1 | -0.2 | 12.9 | -1.5/-0.8 | 281 |
| dfn_direct_100 | 7.7 | 24.6 | 29 | -1 | -44.2 | -0.1 | 13 | -1.4/-0.7 | 250 |
| dfn_mask_100_derev60 | 7.4 | 22.4 | 33.2 | -1.8 | -44.8 | -2.4 | 12.9 | -2.1/-1.3 | 484 |
| dfn_mask_100_dyn | 7.4 | 18.4 | 26.5 | 1.5 | -41.1 | 2.4 | 12.9 | 2.5/1.8 | 856 |
| rnnoise | 7.2 | 12.1 | 26.6 | -0.9 | -36.4 | -0.1 | 10 | -1.3/-0.7 | 4769 |

  **edges** — 클립 맨 앞(0.02s)과 끝까지 이어진 발화 + 지속 잡음 SNR 10dB

| 후보 | SI-SDR | NR_talk | NR_pause | SpLoss | Fric | Tail | Timbre | Edge 첫/끝 | ms |
|---|---|---|---|---|---|---|---|---|---|
| orig | 10 | 0 | 0 | 0 | 0 | 0.7 | 0.2 | 0.2/0.1 | 0 |
| dsp_v2_60 | 14 | 6.7 | 7.3 | -1 | -1.5 | -0.5 | 0.4 | -0.8/-1 | 486 |
| dsp_v2_60_derev60 | 14.2 | 7.9 | 8.6 | -1.8 | -1.7 | -3 | 0.2 | -1.5/-1.8 | 695 |
| dfn_mask_60 | 7.2 | 18.1 | 27.1 | -1.5 | -29.6 | -0.8 | 9.4 | -0.5/-1.2 | 2132 |
| dfn_mask_100 | 6.9 | 19.4 | 32.7 | -1.6 | -45.6 | -0.8 | 12.8 | -0.5/-1.2 | 279 |
| dfn_direct_100 | 7 | 23.1 | 32.4 | -1.5 | -45.7 | -0.6 | 12.8 | -0.4/-1.2 | 245 |
| dfn_mask_100_derev60 | 6.8 | 20.2 | 36.4 | -2 | -46.1 | -2.2 | 12.8 | -0.9/-1.7 | 467 |
| dfn_mask_100_dyn | 6.7 | 17.3 | 30 | 0.2 | -42.5 | 0.8 | 12.6 | 0.5/-0.1 | 847 |
| rnnoise | 8.4 | 9.6 | 29.9 | -0.6 | -52.8 | 0.1 | 11.2 | -0.5/-0.3 | 5213 |

  **noise_only** (말 없음: 도로 + 음악 + 웅성거림만(새 말소리가 생기는지)) — 출력 dBFS / 최대 |y| / 유성음 판정 % (입력 -34.4 dBFS, 9.6%)
  orig -34.4/0.1261/9.6 · dsp_v2_60 -38.5/0.0849/19.4 · dsp_v2_60_derev60 -40.1/0.0810/19 · dfn_mask_60 -56/0.0199/30.1 · dfn_mask_100 -57.7/0.0186/47.6 · dfn_direct_100 -57.4/0.0191/51.1 · dfn_mask_100_derev60 -58.3/0.0176/48.1 · dfn_mask_100_dyn -49/0.0399/46.5 · rnnoise -55.1/0.0155/48.7

  **silence** (완전 무음) — 출력 dBFS / 최대 |y| / 유성음 판정 % (입력 -300 dBFS, 0%)
  orig -300/0.0000/0 · dsp_v2_60 -300/0.0000/0 · dsp_v2_60_derev60 -300/0.0000/0 · dfn_mask_60 -300/0.0000/0 · dfn_mask_100 -300/0.0000/0 · dfn_direct_100 -300/0.0000/0 · dfn_mask_100_derev60 -300/0.0000/0 · dfn_mask_100_dyn -300/0.0000/0 · rnnoise -300/0.0000/0

  **실제 test-media/kakao-1018/011240_original.wav CH1** (10.9s, SHA-256 cf02af25d888… 전후 같음) — 말 구간/쉼 레벨 변화 dB, LUFS, dBTP, ms
  orig 0/0/-42/-24.8/0 · dsp_v2_60 -1.4/-4.3/-43.4/-25.3/356 · dsp_v2_60_derev60 -2.5/-6/-44.4/-26.6/493 · dfn_mask_60 -4.6/-14.7/-46/-27.3/210 · dfn_mask_100 -4.7/-15.3/-46.1/-27.4/181 · dfn_direct_100 -4.7/-15.2/-46.1/-27.5/178 · dfn_mask_100_derev60 -5.1/-15.9/-46.5/-27.4/327 · dfn_mask_100_dyn 3.7/-3.5/-38/-21.2/621 · rnnoise -5.4/-15.9/-46/-27.9/3703

  **실제 test-media/kakao-1018/011240_original.wav CH2** (10.9s, SHA-256 cf02af25d888… 전후 같음) — 말 구간/쉼 레벨 변화 dB, LUFS, dBTP, ms
  orig 0/0/-44.5/-27.7/0 · dsp_v2_60 -1.1/-4/-45.5/-28/361 · dsp_v2_60_derev60 -2.3/-5.7/-46.6/-28.8/500 · dfn_mask_60 -5.3/-13.4/-49.2/-29.9/193 · dfn_mask_100 -5.4/-13.9/-49.3/-30/187 · dfn_direct_100 -5.4/-13.8/-49.3/-30/164 · dfn_mask_100_derev60 -5.8/-14.6/-49.7/-30/358 · dfn_mask_100_dyn 3.7/-2.2/-40.5/-21.9/854 · rnnoise -5.7/-14.1/-48.8/-31.8/3560
- 읽는 법: DFN은 말하는 도중 잡음 감소(NR_talk)가 DSP v2보다 크게(15~24dB vs 0.5~7dB), 소리가 작을수록(작은 목소리 SI-SDR 0 → DSP 4.5 / DFN 6.9~7.4) 유리. 대신 합성 ㅅ·ㅎ(Fric)를 −27~−46dB 지워 SNR 10dB 장면 SI-SDR은 DSP(14.0~14.5)보다 낮다(6.9~8.3). 음색 차이(Timbre) 8~13dB도 대부분 이 마찰음 대역. 말끝(Tail)은 DFN −0.2~−0.8dB로 보존. 시작·끝 낱말(Edge) −0.4~−2.5dB. 음량 단계(dyn)는 말소리를 키워 Edge·SpLoss가 + 쪽(레벨링 결과). 잡음만 장면의 유성음 판정 증가는 잡음 바닥이 내려가 합성 웅성거림이 드러난 것(출력은 입력보다 22~24dB 작음 — 대상 화자 분리 아님). 무음 → 전 후보 0.
- 시험: `node --test tests/voice_separation.test.mjs` 16개 통과(DFN 필요 시험 포함, 이 PC). 처음 실행에서 봉우리 제한 트루피크가 상한 −3dB를 0.7dB 넘어 실패 → 4배 오버샘플 검출로 고쳐 통과. 자동 EQ 시험은 잡음만 1초 구간이 없는 자료에서 말소리 창을 못 골라 실패 → 창 선택 기준을 고쳐 통과.
- `npm test`: **152 통과 / 0 실패 / 1 건너뜀**(실제 기기 표본 — test-media 표본 없음). `npm run self-test`: ok. (전체 시험 실행 도중 노출 작업 파일 편집을 시작했으나 그 시점 변경은 기본값에서 결과가 같은 추가분뿐이었다.)
- 원본 무결성: 카카오 원본 SHA-256 cf02af25d888… 평가·CLI 렌더 전후 같음, 모든 렌더 시험 보고서 `unchanged: true`. 외부 전송: 엔진 정적 감사(T-12/T-13) 통과, DFN 실행 중 연결 0(위).
- 미실행: 사람 청취(A/B 파일 제공), 동시 녹음 근접 마이크 비교, Resolve 비교, 실제 P2 한국어 인터뷰.

## 세션 2026-10-21 (8) — 별도 세션 MXF 지름길 합침(D-071), 무음 채널·프리셋(D-072)
- 별도 세션 작업(브랜치 claude/nice-hodgkin-52cdd3, 커밋 없이 worktree에 있던 변경)을 본 작업 사본에 합침: `engine/media_io.mjs` 패치(충돌 없음), `tests/vfr_fixed_rate.test.mjs`, 문서(D-059 → D-071로 번호 바꿈).
- 실제 P2 카드(E:, H.264 1080i): 0152N8·0157WR·01204H 지름길 true, 전체 읽기 VFR false(같음). 01204H 54795 → 614ms.
- 새 시험 NEAR_SILENT(−80dBFS 잡음 → 거부, 잡음 바닥 있는 말소리 → 제안). 처음엔 시험 신호가 너무 작거나(−89dB, 기존 무음 판정에 먼저 걸림) 음절 사이가 완전한 0이라(무음 창) 실패 — 시험 신호를 고침.
- 화면(Browser pane, 실제 카드): 0152N8 자동 복구(음성) → CH1 "원본 그대로 — 무음", CH3 "원본 그대로 — 소리가 거의 없는 채널(−84.2dBFS)", 처리할 채널 [CH2, CH4]. 0156CB '더 부드럽게' → 분석 전: 값만 넣고 안내, 분석 뒤: 켜짐, 필요 크롭 10.3%(앞서 렌더와 같음).
- `npm test`: **140 통과 / 0 실패 / 0 건너뜀**.

## 세션 2026-10-21 — VFR 판정 MXF 지름길(D-071)
- 측정(바꾸기 전): D: 실제 MXF 9개(MPEG-2 1080i 29.97, 0.35~13.9GB) 영상 패킷 전체 읽기 1.1~48.8초, 모든 PTS 간격 = 1 tick(VFR 없음). 앞 64개 패킷만 읽기 0.15~0.69초. 정렬한 앞 64개 PTS는 GOP 중간에서 잘려 CFR인데도 틈이 생김(MXF 3 tick, 휴대폰 MOV 1024 tick) → 표본은 DTS로 판정하기로.
- 합성 확인: VFR 원본(FFV1/MKV)을 MPEG-2(긴 GOP·B, passthrough 포함)·DNxHR MXF로 감싸면 패킷 PTS 전부 1 tick, time_base = 1/25 — MXF는 VFR 간격을 담지 못함.
- 새 시험 `tests/vfr_fixed_rate.test.mjs` 4개: ① VFR MKV·H.264 MP4·확장자만 .mxf인 MP4 → 지름길 안 씀, inspect VFR ② VFR 원본을 감싼 MXF → 지름길 = 전체 읽기 판정(CFR) ③ time_base·avg 불일치, 형식 정보 없음, 없는 스트림, 1프레임 MXF → 지름길 거부(전체 읽기) ④ `test-media` 기기 표본 판정 = 전체 읽기(worktree에는 test-media가 없어 건너뜀 — 대신 본 checkout의 PHONE·DJI MP4/LRF·GoPro 2개로 직접 실행: 모두 지름길 안 씀, inspect = 전체 읽기 = CFR).
- 실측 inspect(새 프로세스마다, 예전·새 번갈아 3회, 캐시 일부 있음): bmw 정제본 366MB 573/739/643 → 254/257/261ms, 하영빈 int_sk 12.6GB 31235/102798/31683 → 383/398/628ms. VFR=false·fps 29.97003 같음. cold(캐시 비움) 재측정은 못 함.
- `npm test`(worktree, main 07bb16a 기준): **111 통과 / 0 실패 / 1 건너뜀**(약 193초). 본 checkout의 커밋 안 된 작업(119개 시험)과 합친 실행은 아직 안 함.

## 세션 2026-10-21 (7) — 새 조절 화면 확인(Browser pane)
- 실제 카드 0152N8을 복구 화면으로 열어 오늘 넣은 조절이 모두 그려지는지 확인: 음성 울림 줄이기·마이크 쿵·튀는 소리·말 사이 게이트·톤성 잡음, 노출 채움광·인물 모양 마스크, 흔들림 세로 보정 강화 슬라이더, 톤 맞추기 칸(기준 파일…·지우기, 기준 CH·구간·강도·음량도 맞춤).
- 톤 맞추기 화면 경로(화면 → 서버 → 엔진): 무음인 CH1에 걸면 "맞출 음성(CH1)에서 말소리를 찾지 못했습니다"로 거부(fail closed). CH2를 자기 원본에 맞추면 EQ 전 대역 0dB·음량 +0dB(항등) — 보고서 pipeline에 기준 파일·EQ 값 표시. Windows 파일 선택창은 직접 조작하지 못해 기준 경로를 화면 함수로 넣음. 시험 설정은 저장하지 않고 되돌림.
- 확인 중 `/api/sources`의 `only`가 클립 이름이 아니라 내부 키(`p2:<카드>:<클립>`)라는 것을 알았다 — 오늘 시험 스크립트가 이름을 넘겼는데 빈에 이미 샷이 있어 드러나지 않았음. 제품 버그 아님(화면은 키를 넘김).

## 세션 2026-10-21 (6) — 노출 깜빡임(D-069), 0156CB 더 부드럽게(D-070)
- 새 시험 ANCHOR(`tests/relight_clarity.test.mjs`): 같은 기준 모델이면 다른 사본으로도 마스크 같음, 같은 모델 반반 = 하나, 채움광 기준을 넘기면 그 값을 씀. `npm test`: **135 통과 / 0 실패**.
- 실제 0153K1 다시 렌더(v5, 160초, 프레임 279, 원본 SHA-256 같음): 보정량 프레임 사이 변화 얼굴 안 3.37 → 2.08, 가장자리 5.59 → 2.00(10bit 코드, D-069). 0156CB(v5): 평활 3초·세로 100·크롭 10.3%.
- 큰 화면 파일 추가: `큰화면/0153K1_노출보정_깜빡임수정_*`, `큰화면/0156CB_흔들림보정_부드럽게_*`. 비교 영상 `v5/0156CB_비교_원본_이전_부드럽게.mp4`.
- 미실행: 사람이 큰 화면에서 다시 보기.

## 세션 2026-10-21 (5) — 울림 줄이기·마이크 쿵·톤 맞추기 (D-066~D-068), 큰 화면 확인용 파일
- 새 시험 `tests/reverb_match_thump.test.mjs` 3개 통과(내용은 D-066~D-068). `npm test`: **134 통과 / 0 실패**.
- 실제 카드(E:) 157클립 CH1·CH2 앞 2분 쿵 검사: 가운데 대역 조건 전 최대 46곳/클립(말소리 오검출) → 뒤 최대 17곳, 큰 후보 +28~38dB. 후보 4구간 전후 WAV(쿵·튀는 소리만 처리, 잡음 감쇠 없음)와 0103SI 파형·스펙트럼 그림: `p2-test/20261021/v4/`. 0103SI CH2 0.73초 저역 덩어리·파형 튐 줄고 뒤 말소리 그대로(그림 확인).
- 0152N8 CH2 울림 줄이기: 처리 뒤 RT60 0.33 → 0.25(60)·0.23초(100). WAV `v4/0152N8_CH2_v3·v4_울림60·v4_울림100`.
- 큰 화면 확인용(`p2-test/20261021/큰화면/`): 0153K1(노출, v3)·0155D5·0156CB·0157WR(흔들림, v2) 각각 원본·보정 1920×1080 H.264(CRF 12, 디인터레이스 bwdif — 보기 전용) + 보정 무손실 원본 해상도 .mkv(FFV1 1440×1080i 그대로). 원본 무손실은 카드 MXF 그대로.
- 미실행: 톤 맞추기 실제 자료(리포트 + 다시 읽은 문장 필요), 사람이 듣기.

## 세션 2026-10-21 (4) — 인물 모양 마스크·채움광, 말 사이 게이트, 튀는 소리 낮추기 (D-063~D-065)
- 새 시험 `tests/relight_clarity.test.mjs` 4개 통과: 합성 얼굴(그늘진 왼쪽·밝은 오른쪽·머리카락·파란 배경) → 인물 모양 마스크 얼굴 안 평균 alpha > 0.85, 얼굴 밖(영역 안) < 0.25, 원래 영역보다 커지지 않음, 0이면 그대로; 채움광 → 그늘:밝은 곳 올림 비가 1.2배 넘게 커짐, relight 0은 예전과 바이트 같음, 마스크 밖 비트 동일, 검정 그대로; 게이트 → 말 사이 '탁' 12dB 넘게 줄고 음절 에너지 0.5dB 안, 증폭 없음, 무음 그대로, gate·declick 0은 예전과 샘플 같음; 디클릭 → 모음 한가운데 3ms 튐 6dB 넘게 줄고 말 시작 25ms 마찰음은 0.5dB 안, 손대지 않은 곳 차이 < 1e-5.
- 실제 0153K1(앱 API, 자동값): relight 70·skin_mask 100·+0.9EV → 밝힌 면적 93,345 → 87,683px(얼굴·목), 잘림 0, 경고 없음, 프레임 279 그대로, 원본 SHA-256 같음, 렌더 103초. 매트에서 머리카락·흰 천·사물함 빠짐. 처음 피부색만 쓴 방식은 이 장면에서 배경을 못 뺐다(D-063 기록).
- 실제 0152N8 CH2만(자동값: tonal 80·declick 60·gate 50·3kHz +2dB): 말 없는 구간 −59.2 → −73.2dBFS(D-060만은 −69.4), 말 구간 −44.3dB, 짧은 튐 19 → 12곳. 렌더 9.7초.
- 중간에 매트 그림 함수에 인물 모양 마스크가 빠져 있던 것(줄바꿈 차이로 편집이 일부만 들어감)을 찾아 고침 — 렌더 결과는 처음부터 맞았고 화면 매트 표시만 틀렸다.
- `npm test`: **131 통과 / 0 실패**(skin_mask 자동값 100으로 바꾼 뒤 그 시험 파일 다시 5/5).
- 미실행: 사람이 듣기·보기 판단.

## 세션 2026-10-21 (3) — 음성 톤성 잡음·노출 자동값·흔들림 세로 강화 (D-060~D-062)
- 새 시험 `tests/improve_voice_expo_stab.test.mjs` 5개 통과: 합성 말소리 + 잡음 + 445·779·6920Hz 톤 → 세 톤 모두 찾고 각각 15dB 넘게 더 줄임, 말소리 구간 에너지 차 1.5dB 안; tonal 0이면 예전과 샘플 동일, v1은 무시, 봉우리 없는 잡음은 입력 그대로, 무음 → 무음, 에너지 증가 없음, 1kHz 톤 20dB 넘게 감쇠; 걸음 흔들림(세로 2Hz ±14px) → vertical 0은 예전 보정과 같음, 크롭 3%에서 vertical 80이 세로 떨림을 15% 넘게 더 줄이고 가로는 1px 안; 자동 제안 세로 우세 80·가로 우세 40·큰 움직임 10%에서 멈추고 표시; 자동 노출 feather = 마스크 폭 50%, expand = 25%, EV −1~1.5.
- 실제 P2(E:) 다시 렌더(`p2-test/20261021/v2/`, 앱 API·자동값만): 0152N8 CH2·CH4 tonal 80(445Hz −14.7dB 등), CH3도 봉우리 제안(무음에 가까운 채널); 0153K1 +0.9EV feather 140 expand 70 잘림 0; 흔들림 세로 RMS 0155D5 12.50 → 4.85px, 0156CB 9.93 → 1.83px, 0157WR 13.21 → 12.31px(크롭 7.9%, 자동 크롭 10% 한도 경고). 프레임 수·필드 순서·음성 패킷·원본 SHA-256 모두 그대로.
- 0152N8 CH2 직접 비교(엔진, 같은 강도 42): 말 없는 구간 −59.2 → −66.2(톤 억제 없음) → −69.7dBFS(톤 억제 100).
- 처음 `0157WR` 다시 렌더 때 `fetch failed`(전체 시험과 동시에 돌려 연결 끊김) — 시험 스크립트에 재시도를 넣고 다시 실행해 통과. 앱 서버 오류 아님(로그 깨끗, 응답 정상).
- `npm test`: **127 통과 / 0 실패**.
- 미실행: 사람이 듣기(톤 억제 전후), 보정 영상 육안 판단(사용자).

## 세션 2026-10-21 (2) — 실제 P2 카드(E:) 클립 복구 시험 (D-059)
- 자료: E:CONTENTS 0152N8(음성), 0153K1(인물 노출), 0155D5·0156CB·0157WR(흔들림). 모두 1440×1080i H.264 4:2:0 TFF, 음성 모노 PCM 4채널. 앱 서버 API로 실행(`p2-test/20261021/run.mjs`, 결과물은 같은 폴더, git 제외). 모든 렌더에서 원본 SHA-256 전후 같음.
- 처음 실행: 0153K1 렌더 TIMESTAMP_MISMATCH(버그 — P2 영상 효과 렌더가 음성 패킷을 영상 MXF와 비교), 흔들림 3개 모두 "인터레이스 4:2:0 지원 안 함"으로 거부. 둘 다 고침(D-059) 뒤 다시 실행해 모두 렌더 성공.
- 0152N8 음성: 채널별 자동(CH1 무음 → 건너뜀, CH2·CH4 SNR 21.2dB → 강도 42, CH3 −84dB → 85). 렌더 8.6초, 라우드니스 −39.5 → −40.2 LUFS, 클리핑 없음. 스펙트로그램(원본/복구/제거 성분)에서 말 사이 잡음 바닥이 내려감, 제거 성분은 대부분 넓은 대역 잡음과 저역의 일정한 띠 — 말소리 모양도 약하게 섞여 있어 **청취 확인 필요**.
- 0153K1 인물 노출: 얼굴 자동 마스크 29키프레임 검출 100%, 자동 +2EV(마스크 안 0.8% 잘림 경고), 렌더 63.7초, 프레임 279 = 279, 음성 패킷 110개 일치, TFF 유지. 비교용 +1EV·feather 90 프레임은 잘림 0.
- 흔들림(자동 제안 고친 뒤): 분석 13~24초, 렌더 69~103초, 프레임 315/219/357 그대로, TFF 유지, 음성 패킷 124/86/140 일치. 떨림 RMS 0155D5 13.41 → 7.95px, 0156CB 11.78 → 4.60px, 0157WR 14.69 → 12.56px(고치기 전 자동값으로는 11.78·9.67·13.19px). 0155D5를 손으로 크롭 8%·평활 1.5초로 했을 때 8.59px.
- 새 시험 `tests/stab_interlaced420.test.mjs` 3개 통과. 끝 `npm test`: **122 통과 / 0 실패**.
- 미실행: 사람이 듣기(음성 A/B), 보정 영상 육안 품질 판단(사용자), 송출 형식 출력·인제스트.

## 세션 2026-10-21 — 원본 확인 뒤로·렌더 준비·미리보기 크기·CI·배포본 (D-054~D-058)
- 시작 기준 `npm test`: 108 통과 / 0 실패(146초).
- 새 시험 11개, 모두 통과:
  - `tests/deferred_hash.test.mjs` 5개: 해시 없는 원본 → validateProject SOURCE_UNVERIFIED(deep 둘 다), shotWorkingSource deferHash → null 값 + hashing이 실제 해시(미루지 않으면 예전과 같음), new-shot → sha256 null·pending·확인됨 아님 → 확인 중 렌더 요청(phase hashing) → 확인 뒤 렌더 성공, 보고서 원본 해시 = 실제, key 그대로, history source_hashed; add → 작업 저장이 확인을 기다려 저장본에 null 없음; 확인 중 원본 변경 → SOURCE_CHANGED, 해시 기록 안 함, 렌더 거부. (확인 지연 `NRS_TEST_HASH_DELAY_MS=700`)
  - `tests/render_prep.test.mjs` 2개: 크기 같고 1바이트만 바뀐 원본 → 처리 뒤 MEDIA_MISMATCH, 출력·제거 성분·임시 파일 없음; 작업자 렌더 보고서 timings_ms 9개 항목, 사전·사후 해시 = 실제, 작업자 inspect 1ms(메인 스레드 정보 재사용), 첫 진행률 238ms.
  - `tests/preview_display.test.mjs` 2개: displaySize 규칙; 줄인 미리보기 PNG 크기 = display, 원본 크기 미리보기와 stats·histogram·scopes 같음, 스코프 PNG 바이트 같음.
  - `tests/package.test.mjs` 2개: 실행기 CRLF·환경 변수, 가짜 Shotcut 폴더로 배포본(코드·runtime·안내·manifest, app/bin exe 제외, 시험·문서 제외, 감사 0) → 같은 이름 덮어쓰기 거부 → 복사 뒤 파일을 바꾸면 verify가 그 파일 이름으로 거부.
  - `tests/workspace.test.mjs` 고침: 저장본 다시 열기는 바로는 pending, 확인 뒤 ok.
- 끝 `npm test`: **119 통과 / 0 실패**(254초). `npm run self-test`: 29 통과 / 0 실패(T-12/T-13 감사 findings 0).
- 실측(실제 자료, 원본은 읽기만):
  - 렌더 준비(D-055): `D:\[정제본_영상취재]20261012 … 홍제천 … .MXF`(350MB) 음성 복구 렌더, 출력은 임시 폴더. 첫 진행률 2320ms → 163·139·119ms. 바꾸기 전 단계: source_hash_before 1641, inspect 574ms.
  - 미리보기(D-056): `test-media/DJI/…/DJI_0007.MP4`(3840×2160) WB 켬, 3번씩: 바꾸기 전 3.8·3.1·3.3초 → 원본 크기 2.8·2.2·1.9초, 1280폭 2.4·2.1·2.1초(PC 부하로 흔들림). PNG 4.9MB → 1.1MB(장당).
  - 원본 확인 뒤로(D-054, Browser pane): `D:\[정제본_영상취재] 20261019 …` 500MB add 6.6초(해시 없이, 남은 것은 inspect 패킷 읽기), 2.9GB add → 배지 "원본 확인 중 6%" → "28%" → "원본 확인됨", 정보 칸에 SHA-256. 화면 칸 363px → PNG 384×216(원본 1920×1080). 이 세션의 복구 작업 목록은 저장하지 않음.
  - 배포본(D-058): `node tools/package.mjs --verify` → 4700개 617MB 40.8초, manifest 해시 일치, 배포본 node로 서버 → 엔진 = 배포본 Shotcut. 배포본 안에서 배포본 도구만으로 self-test 29/29.
  - 포트(D-058): 4310을 다른 서버가 쓰는 상태에서 실행 → "4311로 열었습니다", 한 번 더 실행 → "이미 실행 중입니다: …4311", 종료 코드 0.
- 미실행·한계: GitHub Actions CI(푸시 안 함). 창 크기 변경 시 미리보기 다시 받기(ResizeObserver)는 Browser pane이 화면을 그리지 않아 콜백이 오지 않음 — 함수를 직접 불러 384 → 704px로 다시 받는 것만 확인. 다른 PC(Node·Shotcut 미설치)에서 배포본 실행. 실제 P2 카드(E:)는 이번에 없음.

## 세션 2026-10-20 — 작업자 스레드 실패 뒤 멈춤(D-051)
- 재현(`NRS_THREADS=2`, `NRS_TEST_FAULT`): 고치기 전 `worker-clone`(DataCloneError) → 렌더는 code 25로 거부되지만 프로세스가 끝나지 않음(제한 시간 종료, 임시 폴더 삭제 EPERM). `worker-crash` → 프로세스 종료 코드 1(처리되지 않은 거부). 고친 뒤 둘 다 엔진 직접·작업자 스레드 렌더 모두 오류로 거부, 남은 파일 없음, 프로세스 정상 종료(0).
- 새 시험 `tests/worker_failure.test.mjs` 2개(별도 프로세스, 120초 제한): `worker-clone` → 직접 렌더 code 25, API job.error {code 25, "() => {} could not be cloned."}; `worker-crash` → 둘 다 `WORKER_FAILED`. 출력·임시·보고서 파일 없음, 원본 SHA-256 같음, 스스로 종료. 고치기 전 코드로 돌리면 두 시험 모두 실패(제한 시간 / 종료 코드 1)함을 확인.
- `npm test`: 107 통과 / 0 실패 / 0 건너뜀(약 160초, 프로세스 정상 종료) — main 83ebf89 위로 옮긴 뒤(main 105 + 새 2).

## 세션 2026-10-20 (28) — 음성만 복구한 결과의 편집 모드 재생, 도구 경로
- `npm test`: 처음 두 번은 77 통과 / **1 실패** — `흔들림 API …`가 약 30초에 `fetch failed (ECONNRESET)`. 그 파일만, 또는 restored_clip과 함께 돌리면 통과, 변경 전 코드(git stash)로 전체 실행도 77/0 → 전체 시험 부하에서 시험 서버(Node 기본 keepAliveTimeout 5초)가 쉬는 연결을 닫는 순간 fetch가 그 연결을 다시 쓰는 경합으로 판단. 시험 서버만 `keepAliveTimeout = 120000`으로 바꾼 뒤 전체 두 번: **78 통과 / 0 실패** (125초, 119초). 앱 서버는 바꾸지 않음.
- 새 시험(`tests/restored_clip.test.mjs` RESTORED-wav): P2처럼 두 조각 샷 + H.264/AAC 카드식 프록시 → 묶음 파일에서 CH1만 음성 복구해 .wav 렌더 → 연결(has_video false) → 출력용 샷 사본은 원본 영상 그대로. 재생 프록시: h264(복사), 영상 패킷 수 = 프록시, AAC 2채널. 미리보기 CH1과 복구 결과 CH1의 정규화 오차 0.086 vs 원래 소리와 0.43(4배 넘게 복구 쪽에 가까움), CH2는 복구 결과 CH2와 0.085(CH1과 2.35). 두 번째 요청은 만든 파일 그대로. 원본·프록시 SHA-256 그대로. restored_clip 4개 통과.
- 앱(Browser pane, `test-media/PHONE/IMG_0001.MOV`, iPhone 1080×1920 H.264): 엔진으로 음성만 복구(strength 80) .wav 렌더 → `/api/files`로 빈에 넣고 `/api/sequence/restored` 연결(has_video false) → `/api/restored-proxy/<k>?shot=IMG0001` 200 video/mp4 2.9MB 1.3초. ffprobe: h264 1080×1920 601패킷(원본 601), aac 2ch. 첫 1초 RMS: 미리보기 −30.6dB = 복구 결과 −30.6dB(원본 −23.4dB). 타임라인에 그 클립을 넣고 재생 → `<video>` currentSrc = 복구 프록시, 재생 중 오류 없음, 화면 크기 1081×1920 = 원본 프록시와 같음. 원본 SHA-256 그대로. 시험 뒤 타임라인·연결 기록·캐시는 지움.
- `tools/vi-compare.mjs`·`tools/vi-sisdr.mjs`: ffmpeg 고정 경로 → `requireTool('ffmpeg')`. 실행해 ffmpeg까지 도달 확인(인수 없이 실행 → ffmpeg 입력 오류, ENOENT 아님).
- 미실행: 사용자 크롬에서 귀로 듣기, 실제 P2 카드 샷의 .wav 결과(이 PC에 카드 없음).
- 묶음 음성 검증(D-044, 새 파일 `tests/restore_source.test.mjs` 3개): 길이가 같은 2조각·1조각 → 메모에 "음성 2채널 N샘플 = 원본 채널 길이". 2조각 중 둘째 조각 CH2만 0.3초 짧음 → WRAP_MISMATCH(가장 짧은 ambient 채널 이름), 1조각 CH2 0.4초 짧음 → WRAP_MISMATCH, 두 경우 모두 작업 파일 안 남음. 0.02초 차이는 허용. CH2만 44.1kHz → ffmpeg는 오류 없이 48kHz로 묶었고, 검증이 WRAP_MISMATCH(샘플레이트 44100)로 거부. 원본 SHA-256 그대로.
- 이 작업 뒤 `npm test`: **81 통과 / 0 실패** (140초).
- 미실행: 실제 P2 카드 MXF 헤더 길이로 확인(카드 없음).
- 마스크 회전(D-045, 새 파일 `tests/mask_geom.test.mjs` 3개): 320×180 프레임에서 각도 0/30/−45/90/135/400 → 화면 안쪽 판정과 엔진 `rasterizeMask`(feather 0, 픽셀 중심) 차이 **0픽셀**. 정규화 좌표로 돌린 모양과는 500픽셀 넘게 다름(픽셀 공간 회전 확인). SVG transform으로 그린 경계 24점: 0.99배 안·1.01배 밖, 30°에서 위쪽 끝이 오른쪽(시계 방향). 손잡이 ↔ 각도 6개 각도 일치, unwrap(170, −170) = 190 등.
- 앱(Browser pane, 복구 화면, `IMG_0001.MOV` 1080×1920 세로): 플레이어를 끌어 타원 그림 → 회전 입력란·손잡이 보임. 입력 30 → 키프레임 angle 30, SVG rotate(30). 엔진 매트 이미지(540×960) 흰 영역의 긴 축 −60.02°(예상 −60°: 긴 축 ry가 90°+30°), 중심 (0.4917, 0.4894) = 마스크 중심. 손잡이를 중심 오른쪽으로 끔 → angle 90.2, 중심 그대로. 처음에는 입력란에 90.20000000000005가 보여 표시 반올림을 고쳤고, 다시 불러온 뒤 90.2. 화면 배치 전(크기 0) 손잡이 좌표 Infinity 콘솔 오류 → 건너뛰게 고침(고친 코드가 실려 있음은 확인했지만, 콘솔 기록이 다시 불러온 뒤에도 이어져 오류가 다시 나지 않았는지는 따로 가르지 못함). 시험 뒤 복구 목록에서 뺌, 원본 그대로.
- 마스크 회전 작업 뒤 `npm test`: **84 통과 / 0 실패** (185초).
- 파일로 연 복구 작업 연결(D-046, `tests/restored_clip.test.mjs` RESTORED-byfile): 한 조각 샷·두 조각 샷·다른 파일 샷 중 같은 파일 한 조각 샷만 찾음(대문자 경로도), 없는 경로·빈 값 → 없음. 원본 파일로 렌더한 결과 → 찾은 샷에 연결 통과, 다른 샷에는 RESTORED_OTHER_SHOT.
- 앱(Browser pane): `IMG_0001.MOV`를 빈에 넣고 타임라인에 클립 1개 → 복구에서 같은 파일을 파일로 열기(샷 id 없음) → 음성 복구 켜고 렌더(처음에는 제가 없는 출력 폴더를 줘 ENOENT로 실패 — 폴더를 만들고 다시) → '편집 타임라인 클립에 넣기 (1개)' 보임, 설명 '빈의 샷 IMG0001과 같은 원본 파일…' → 누르면 타임라인 클립에 복구 결과 연결(has_video true, 600프레임). 원본 SHA-256 그대로. 시험 뒤 복구 목록·타임라인·연결 기록 지움. 콘솔 오류는 앞 세션의 7개가 그대로였고(이번에 마스크를 그리지 않았는데 같은 목록 — 콘솔 기록이 이어진 것) 새로 생긴 것은 없음.
- 이 작업 뒤 `npm test`: **85 통과 / 0 실패** (148초).
- 구간별 강도(D-047): 수정 전 엔진 사본과 비교(임시 복사 후 지움) — 키프레임 없이 v1·v2 × {강도 60, 잡음 샘플+30, 바이패스+wet 70+80} 출력 차이 **0**. 새 파일 `tests/strength_keyframes.test.mjs` 8개(v1·v2 각각): 같은 값 키프레임 = 고정 강도 샘플 동일(키프레임이 있으면 strength 무시), 0→80(2~3초): 1.8초까지 원음과 차이 < 1e-4, 3.3초 뒤 강도 80 고정과 ±0.5dB, 이득 ≤ 1, att_db 24, pipeline 표시. 무음 → 무음, 모두 0 → 처리 없음(처음에는 이 경우 보고서 문구에서 att_db 없음으로 **엔진이 멈춤** → 고침). 미리듣기 구간 시각 매핑(12초 시작 구간의 3초 = 원본 15초), 채널별 키프레임, 켜짐 판정, 값 검사 6가지. `restore_api` SKF-gui: 잘못된 값 거부, 저장 → 미리듣기 켜짐 → 렌더 보고서 pipeline, 지우기, 원본 SHA-256 그대로.
- 앱(Browser pane, `IMG_0001.MOV` 2채널): 음성 복구 강도 30 → '재생 위치에 키프레임'(0초 → 30), 재생 헤드 6초 → 다시 눌러 6초 키프레임, 목록 입력란에 80 입력 → strength_keyframes [0s:30, 6s:80], 강도 슬라이더 비활성, 파형 0%·60%에 표시, 미리듣기 pipeline "CH1: strength 키프레임 ×2 (0s:30 6s:80, …, max 24.0dB)"(CH2는 공통 30 — 채널별 설정). 같은 미리듣기를 강도 30 고정과 비교한 제거 성분: 0~1초 +0.6dB, 2.5~3.5초 +2.2dB, 5~6초 +2.5dB, 8~9초 +2.9dB(강도가 오를수록 더 제거). 새 콘솔 오류 없음. 시험 뒤 복구 목록에서 뺌.
- 이 작업 뒤 `npm test`: **94 통과 / 0 실패** (159초).
- 흐르는 STFT(D-048): 바꾸기 전 엔진 사본(임시 복사 후 지움)과 72가지 비교 → **출력 차이 0**(아주 짧은 0.05초 클립 = 창 하나보다 짧은 경우 포함). 메모리(별도 프로세스 maxRSS, 2분 모노 합성 신호): 처리 전후 피크 v1 자동 359 → 136MB, v1 잡음 샘플 365 → 144MB, v2 자동 469 → 124MB, v2 잡음 샘플 380 → 135MB(시작 72MB). 10분 모노: v2 자동 피크 381MB, v1 잡음 샘플 382MB(시작 160MB). 시간: v1 자동 2분 24.3 → 8.5초, 나머지는 비슷(v2 자동 10.4 → 10.2초). 새 파일 `tests/streaming_stft.test.mjs` 4개: 가운데 창 최솟값·홀짝 최솟값·겹쳐 더하기를 단순 계산과 대조, 3분 모노 추가 메모리 v1 +78MB·v2 +75MB(< 250MB 기준, 예전 방식 추정 450~600MB). `node tools/audio-bench.mjs --quick` 정상(그림자 필터 경로).
- 이 작업 뒤 `npm test`: **98 통과 / 0 실패** (175초).
- 채널 하나씩 렌더(D-049): 바꾸기 전 엔진 사본(시험 뒤 지움)과 7가지 렌더 비교 → 출력 음성·영상·제거 성분 MD5, 보고서(시각·경로 제외) **모두 같음**, 남은 작업 파일 없음. 라우드니스 40가지 같음. 5분 4채널 24비트(분홍 잡음+사인, 173MB) v2 강도 60·하이패스 80: 바꾸기 전 최대 메모리 1387MB·230초 → 채널별 처리만 554MB·252초 → 라우드니스 필터를 샘플 단위로 합친 뒤 292MB·180초(처음 합친 판은 클로저 호출로 289초라 풀어 씀). 세 번 모두 출력 MD5 74d46310… 같음. 새 파일 `tests/chunked_render.test.mjs` 3개: 파일 디코드·채널 읽기(전체·부분 구간)·인터리브가 메모리 방식과 바이트 동일, 채널별 라우드니스 측정기 = 한꺼번에(1·2·4·6채널, 0채널), 4채널 렌더(일부 채널·채널별 값·키프레임·노치·제거 성분) = 메모리 처리와 샘플 동일·pipeline·라우드니스 같음·작업 파일 없음·원본 SHA-256 그대로.
- 이 작업 뒤 `npm test`: **101 통과 / 0 실패** (137초).
- 화이트밸런스 v2(D-050, 새 파일 `tests/whitebalance_v2.test.mjs` 4개): 색 조명 아래 회색 7단계를 회색 지점 하나로 맞춘 뒤 남은 크로마 BT.709 v1 [2,3,5,3,0,4,7] → v2 [1,1,0,0,0,0,0], sRGB v1 [4,3,2,1,0,1,2] → v2 [1,0,0,0,0,1,1], 감마 2.2 같음. 변환표 = 정확한 곡선(10가지 곡선 × 이득 5가지, 차이 < 1e-7 — 처음 판은 꺾임 칸에서 3.7e-4라 실패 → 꺾임 칸만 곡선 계산). 예전 프로젝트 = v1(예전 식과 같은 값), 새 프로젝트 = v2, 색 정보 structuredClone 가능, 잘못된 algorithm 거부, 중립 값·검정 그대로.
- 구현 중 실패: 곡선 함수를 색 정보에 넣은 판에서 `restore_api` M3-gui가 DataCloneError로 실패하고 그 뒤 시험 프로세스가 끝나지 않음(전체 시험이 10분 넘게 멈춤 → 멈춤). 이름만 넣도록 고친 뒤 restore_api 12개 64초 통과. 멈춤 자체의 원인은 미확인.
- 앱(Browser pane, `IMG_0001.MOV` bt709): 새 복구 작업 = v2(선택 상자도 v2), 색온도 40 → 처리 단계 "nrs-white-balance-2 global temperature=40 tint=0 matrix=bt709 transfer=bt709", 선택 상자를 v1으로 → "nrs-white-balance-1 …"(transfer 없음), 다시 v2. 새 콘솔 오류 없음. 시험 뒤 목록에서 뺌.
- 속도(한 프로세스에서 번갈아 6번, 중앙값): 1080p 4:2:2 10bit 한 프레임 v1 252ms / v2 614ms. 같은 날 다른 측정에서 v1 자체가 156~300ms로 흔들림(PC 상태).
- 이 작업 뒤 `npm test`: **105 통과 / 0 실패** (199초).
- 편집 모드 재생 경계(D-052, 화면 코드라 node 시험 없음 — Browser pane에서 측정): 타임라인 DJI_0007(25fps) 0~59 → IMG_0001(30fps) 0~59 → DJI 120~179. 측정 방법: 두 모니터 영상에 requestVideoFrameCallback(mediaTime·expectedDisplayTime)과 보이기 전환(MutationObserver)을 기록, 나가는 영상의 마지막 프레임 정보로 "클립 끝 시각이 화면에 오는 순간"을 계산해 실제 전환과 비교. 처음 기준(끝을 넘은 프레임이 보였는가)은 타임라인 59번 프레임이 1.969~2.002초를 덮어 30fps의 2.0초 프레임이 원래 클립 안이라 잘못된 기준이었다. 결과는 D-052(이전 −34~+16ms·+733ms 한 번, 이후 −1~+15ms·+218ms 한 번). 창이 숨겨진 상태(타이밍이 틀어질 수 있음), 이전 코드는 git HEAD 판을 잠시 넣어 같은 방법으로 쟀다. 이어지는 컷·끝 정지·정지 후 다시 재생 확인, 새 콘솔 오류 없음. 미실행: 사용자 크롬(보이는 창)에서 같은 측정.
- 이 작업 뒤 첫 `npm test`: 104 통과 / **1 실패** — T-12/T-13 정적 감사가 저장소 안의 다른 세션 작업 폴더(`.claude/worktrees/…`)에 있는 `safety.mjs` 사본(금지 패턴 목록)을 읽어 걸림. 감사가 `.claude`(Claude Code 설정·세션 작업 폴더)를 건너뛰게 고친 뒤 **105 통과 / 0 실패** (125초).
- 흔들림 재표본(D-053): 바꾸기 전 엔진 사본과 32가지 출력 바이트 동일, 새 파일 `tests/warp_golden.test.mjs`(바꾸기 전 출력의 SHA-256 고정) 통과, stabilize 시험 5개 통과. 속도 중앙값 1080p 379 → 269ms, 4K 1880 → 1290ms(다른 세션 시험과 겹쳐 절대값은 흔들림).
- 이 작업 뒤 `npm test`: **106 통과 / 0 실패** (151초).
- D-051(5243af3)을 main에 합친 뒤 D-053을 얹은 상태 `npm test`: **108 통과 / 0 실패** (139초, 프로세스 정상 종료).

## 세션 2026-10-19 (27) — 복구 화면 재생 최적화
- 새 시험(`tests/restore_api.test.mjs`): P2-direct에 카메라 프록시(H.264 + AAC, 같은 길이) → `display_proxy` = 그 파일, `/api/restore/video` Range 206·전체 크기 = 프록시 크기. 길이가 다른(0.4초) 프록시 → 쓰지 않음. restore_api 11개 통과.
- 앱(Browser pane, 실제 P2 0021BP): 열림 → 원본 영상 준비 0.4초(640×360, 카드 프록시), 재생 → 원음 0.18초(디코드된 음성 바이트 > 0), A/B 넘김 3.8초. 반복 켬: position 9.59 → 0.59로 이어짐, 소스 loop 3개 true, 영상 9.90 → 0.38(차이 −0.03~−0.02). 창이 숨겨져 rAF가 멈춰 syncVideo를 50ms 타이머로 불러 확인.
- 시험 뒤 복구 항목은 뺌.
- 미실행: 사용자 크롬에서 직접 듣기(소리 끊김을 귀로 확인), 카메라 프록시가 없는 MXF의 소리 포함 변환 시간.

## 세션 2026-10-19 (26) — 복구 화면 성능 분석, 음성 채널별 설정
- `npm test`: 76 통과 / 0 실패 / 0 건너뜀. 새 파일 `tests/channel_params.test.mjs` 2개: CH1만 켜고 CH1에만 강도 60 → CH2 샘플 동일, CH1 잡음 감소, 같은 값을 공통 값으로 처리한 결과와 샘플 동일. 두 채널 다른 강도·잡음 샘플·하이패스 → CH2 결과 = 그 값 단독 처리. 채널별 값 없으면 예전 pipeline 한 줄. 켜짐 판정(끈 채널 값은 제외), 잘못된 값(150, 알고리즘을 채널별로, 짧은 잡음 구간, 배열 아님) BAD_PARAM.
- 성능 실측(Browser pane, P2 0021BP 다시 열기): 열림 0.4초, 원본 화면 영상 준비 21.6초, 재생 누르고 A/B 오디오까지 3.8초(그 전 무음 — 미리보기 영상에 소리 트랙 없음: ffprobe h264 + data만). 카드 프록시 `E:\CONTENTS\PROXY\0021BP.MOV` = h264 640×360 + aac 2ch 62.1초(바로 쓸 수 있음). → D-040.
- 채널별(Browser pane, P2 0230CX 4채널): 자동 복구(음성) → 채널마다 측정(CH1 20·CH2 39·CH3 20·CH4 39, 잡음 샘플 33.8~34.8초 / 24.4~25.4초). CH2 탭에서 강도 60 → channel_params 강도 [20, 60, 20, 39], 공통 0 그대로. CH3·4 체크 해제 → channels [0,1]. 미리듣기 pipeline "채널별 · CH1 … strength=20 (max 6.0dB) · CH2 … strength=60 (max 18.0dB)". 렌더(.wav) 성공, audio_stats.channels 2개, 원본 그대로. CH1 탭으로 돌아가면 슬라이더 20.
- 시험 뒤 복구 항목은 뺌.

## 세션 2026-10-19 (25) — 엔진이 P2 영상·음성을 묶지 않고 바로 읽기
- `npm test`: 74 통과 / 0 실패 / 0 건너뜀. 새 시험 P2-direct(`tests/restore_api.test.mjs`, 한 조각 P2식 샷): 원본 경로 = 영상 MXF 그대로, `source.audio` = p2one.audio.wav, 메모 "복사 없음", 음성 2채널·영상 코덱 그대로, 출처 3개. WAV 채널 1·2 = 원본 채널 파일 샘플 동일. 미리듣기, 음성 복구 렌더(.mov — 영상 스트림 복사·2채널), 영상 효과만 렌더(.mkv — 음성이 작업 WAV에서 그대로 복사, 채널 2 샘플 1e-6 이내), 빼고 다시 열면 "다시 씀", 작업 WAV를 바꾸면 원본 확인 SOURCE_CHANGED, 카드 원본 SHA-256 그대로.
- 실제 카드(E:, 서버 API): 카드 읽기 790MB 8.8초(약 90MB/s). 0021BP(62초) 처음 7.5초 · 다시 0.016초, 프레임 1.1~1.3초, 미리듣기 10초 3.7~4.6초. (0003DL 27초·02123I 51초 측정은 전체 시험이 같이 돌던 때라 참고만.)
- 화면(Browser pane, 복구 모드 더블클릭 0230CX 42초): 0.5초 "복구 준비 중" → 1.8초 "음성 채널 합치는 중" → 2.1~4.2초 "원본 확인 중 29→94%" → 4.7초 "미디어 정보 읽는 중" → 6.0초 화면. 원본·복구 화면, 타임라인 썸네일, 4채널 파형 정상(스크린샷).
- 정리: 예전 방식 묶음 MOV 6개(약 5.5GB)를 `restore-src`에서 지움(남은 405MB는 새 음성 WAV).
- 그 뒤 서버가 꺼짐(로그: restore_api `Object.assign(st.opening, …)` TypeError — 여는 요청 두 개 겹침). 고친 뒤 0230CX·0019O8을 동시에 new-shot → 둘 다 200, 서버 살아 있음, opening null. restore_api·restored_clip 시험 통과.

## 세션 2026-10-19 (24) — 복구로 열기 진행 표시
- `npm test`: 73 통과 / 0 실패 / 0 건너뜀.
- 확인: 서버 복구 목록에 사용자가 크롬에서 보낸 0229JO·02123I가 들어가 있었음(작업 파일 0.55GB·3.5GB). Browser pane에서 실제 마우스 클릭 + 실제 Shift+Enter 키(합성 이벤트 아님)로 00019R → 약 5초 뒤 복구 목록에 들어감.
- 진행 표시(복구 모드, P2 0019O8 56초, 더블클릭): 0.5초 "복구 준비 중 · 0019O8", 1초 "묶는 중 0%", 3.1초 5% → 6.5초 61% …, 11.4초 "복구로 열었습니다", 그 뒤 첫 화면.
- 시험 뒤 복구 항목은 뺌. 이 세션에서 서버를 여러 번 다시 띄워, 크롬에서 저장하지 않은 빈·복구 목록은 그때마다 비워졌다.
- 미실행: 사용자 크롬에서 직접, 파일 탭의 '파일 불러오기…'(Windows 선택창 — 자동 조작 불가).

## 세션 2026-10-19 (23) — 리뷰 화면 잘림, 복구 열기 실패·속도, 미리보기 속도
- `npm test`: 73 통과 / 0 실패 / 0 건너뜀. 시험 자료 고침: 가짜 P2 샷의 조각 프레임 수를 30+30(실제 31+30)에서 실제 패킷 수로(묶음 검증이 XML Duration 대신 이 값과 대조하게 되어 드러남).
- 실측(서버 API·Browser pane, E:\ 실제 P2 카드 AJ-HPX3100G, D:\ EDIUS MXF):
  - 리뷰 화면: 1280×720 창에서 화면 칸 781×439(보이는 영역보다 큼, 아래 잘림) → 318×179(보이는 영역 191px 안). 휴대폰 세로 영상은 원본 자체가 세로 화면 속 가로 그림(위아래 검은 띠)이라 그 모양이 맞음(원본 프레임으로 확인).
  - P2 빈 등록 0.04초, 모니터 재생 준비 0.16초(카드 프록시). D: MXF 55초: 빈 등록 0.47초, 재생 준비 12.0초(전체 변환 대기) → 바꾼 뒤 31분 MXF 첫 화면 1.6초, 3초 재생 1.8초 진행, 서버 변환 245초분/약 40초(약 6배속).
  - 복구 new-shot 0003DL(2분45초, 묶음 1.2GB): 고치기 전 **"묶음 파일 영상 패킷 수(0)가 원본(4938)과 다릅니다" 실패(18초)** → 쉼표 고친 뒤 27초·다시 열기 35초 → 읽기 줄인 뒤 15초·다시 열기 0.015초(2번·3번). 단계: 해시 1.2GB 약 5초, 미디어 정보 1.4초, 첫 프레임 1.1초, 개요 2.1초, 미리듣기 10초 3.5초.
  - 같은 때 미리보기 변환이 돌면 프레임 3~4초·개요 7.6초·미리듣기 16초로 느려짐 → 변환 스레드 CPU 절반으로 제한.
  - 화면: 복구 모드에서 P2 0004UM 더블클릭 → 1.6초에 "복구로 열었습니다", 4.1초에 첫 화면.
- 시험으로 넣은 복구 항목은 모두 뺐고, 이 창의 타임라인은 지움.
- 미실행: 사용자 크롬에서 직접, 프로그레시브 미리보기를 변환 중에 뒤쪽으로 이동(지원 안 함).

## 세션 2026-10-19 (22) — 복구 모드에서 빈 조작
- `npm test`: 73 통과 / 0 실패 / 0 건너뜀. BIN-shot 시험에 추가: 같은 샷을 다시 new-shot → `reopened: true`, 복구 목록 항목 수 그대로.
- 앱(Browser pane, 복구 모드, `test-media/PHONE`): 복구 목록 0개에서 미리보기 더블클릭 → 복구 모드에서 IMG_0001.MOV가 열림(목록 1개). 클릭 + Shift+Enter → "복구 목록에 있던 작업을 열었습니다", 목록 1개 그대로. 원본 플레이어 패널로 끌기 → 점선 표시, 놓기 → 목록 1개 그대로(다시 엶).
- 시험 뒤 넣은 복구 항목은 `/api/restore/remove`로 뺌, 편집 모드로 되돌림.
- 미실행: 크롬에서 직접, 여러 개를 한꺼번에 복구로 보내기(P2 묶음 작업 파일을 여러 개 만드는 시간).

## 세션 2026-10-19 (21) — 모니터에 끌어 놓기, 파일… → 타임라인
- `npm test`: 73 통과 / 0 실패 / 0 건너뜀. 새 시험 FILES(`tests/source_browser.test.mjs`): 다른 폴더의 두 파일을 고른 순서대로 샷(B001 → A002), 고르지 않은 파일은 안 넣음, 폴더별 소스 2개, 같은 파일 다시 고르면 같은 샷·중복 없음.
- 앱(Browser pane, E:\ P2 카드):
  - 0004UM 클릭 + 0005WO Ctrl+클릭 → 0005WO를 모니터 패널로 끌기: 점선 표시 → 놓기 → 타임라인 0004UM, 0005WO(고른 둘, 화면 순서).
  - '파일…': 선택창 결과만 대신 넣어(`/api/file-dialog` 응답을 IMG_0001.MOV로) → "타임라인에 1개를 얹었습니다", 타임라인 끝 IMG_0001.MOV 0-599, 빈에 등록.
  - 시험 뒤 이 창의 타임라인은 지움.
- 미실행: 실제 Windows 파일 선택창에서 고르기(자동 조작 불가), 사용자 크롬에서 끌어 놓기.

## 세션 2026-10-19 (20) — 빈 패널 안 폴더 보기 + Shift+Enter로 타임라인에 내리기
- `npm test`: 72 통과 / 0 실패 / 0 건너뜀(화면 변경이라 새 자동 시험 없음 — 라이브러리 only/shallow는 세션 19 시험).
- 앱(Browser pane, 1280×720, E:\ 실제 P2 카드):
  - 빈 위 [폴더* | 목록], 폴더 보기에서 마지막 폴더(E:\) 자동으로 열림 — "P2 카드 · 50개".
  - 00019R 클릭 → 소스 모니터 '소스 · 00019R', 정보 줄 "00019R · 10:43:50:06 ~ 10:44:13:10 · 00:00:23:02 · AJ-HPX3100G AVC-I_1080/59.94i · 4ch".
  - Shift+클릭으로 3개 → Shift+Enter → "타임라인에 3개를 내렸습니다", 타임라인 00019R 0-691 · 0002NE 0-70 · 0003DL 0-4937(3개 · 00:03:10:06), 미리보기 3개에 초록 밑줄.
  - 더블클릭(0006CO) → 끝에 1개 추가, 되돌리기 한 번 → 3개.
  - 목록 보기 전환 → 예전 표 보임.
  - 미리보기 칸 높이: 설명 두 줄일 때 120px → 한 줄로 줄인 뒤 290px.
  - 발견·수정: 같은 서버를 크롬에서도 쓰는 중에, 이 창의 등록이 다른 창이 넣은 빈 목록을 새 목록으로 덮어씀(빈 목록이 0006CO·00133F만 남음, 이 창 타임라인 클립 3개가 /api/icon·/api/proxy 404) → 폴더 보기 등록을 항상 '더하기'로(D-034).
- 시험이 끝난 뒤 이 창의 타임라인(localStorage)은 지움. 서버 빈 목록과 `settings.json`의 최근 소스(E:)는 크롬 사용 중일 수 있어 되돌리지 않음.
- 미실행: 사용자 크롬에서 Shift+Enter 직접 확인, 1080p 이상 화면에서 모양.

## 세션 2026-10-19 (19) — 소스 브라우저(폴더 트리 + 클립 썸네일 + 속성)
- `npm test`: 72 통과 / 0 실패 / 0 건너뜀. 새 파일 `tests/source_browser.test.mjs` 2개: 폴더 바로 안만 미리 읽기(하위 폴더 제외 2개), 고른 클립만(A002) → 같은 key, 소스 1개 "(1샷)", A001+A002 다시 → 2개·소스 "(2샷)"·id 중복 없음, 이미 있는 것만 다시 → 오류 없이 그대로, 폴더 전체는 하위 포함 3개, 원본 SHA-256 그대로, 영상 없는 폴더는 오류.
- 드롭프레임 TC 계산(스크래치): 0~2시간 모든 프레임 왕복 오차 0, 00:00:59;29+1 = 00:01:00;02, 00:09:59;29+1 = 00:10:00;00.
- 앱(Browser pane):
  - D:\ → 9개(EDIUS 출력 MXF), 썸네일 9개(160px), TC 예: 정제본 00:02:05;07 / 끝. 속성: 장치·MPEG2VIDEO 1920x1080 29.97fps·길이(드롭프레임)·pcm_s16le 1ch ×2·촬영 시각. `/api/browse` 1.7초, 썸네일 한 장 0.7초.
  - E:\(실제 P2 카드 AJ-HPX3100G) → "P2 카드 (50개)" 0.5초, 썸네일(카드 아이콘). **사용자가 보낸 EDIUS 화면의 12개 클립 시작·끝 TC와 모두 일치**(00019R 10:43:50:06 / 10:44:13:10 … 00133F 10:58:17:24 / 10:59:46:12). 연결 클립은 `0011UY+00125Q` + "2조각".
  - `test-media/PHONE` 클립 더블클릭 → "빈에 1개를 넣었습니다", 썸네일에 '빈에 있음'. 다시 더블클릭 → "이미 빈에 있는 클립입니다", 빈은 1개 그대로.
  - 고친 것: ① 이미 빈에 있는 클립을 다시 넣으면 "영상 파일을 찾지 못했습니다" 오류 → 오류 없이 안내 ② 썸네일 칸이 기존 `.thumb`(48×27) 스타일과 이름이 겹쳐 납작해짐 → `.cthumb` ③ P2 끝 TC가 EDIUS보다 2~6프레임 작음(논드롭·마지막 프레임 기준) → 드롭프레임·"시작 + 길이"(D-033).
  - 스크린샷으로 모양 확인(왼쪽 트리 · 오른쪽 썸네일 격자 · 아래 속성 표 · 아래 버튼).
- 시험으로 바뀐 `settings.json`은 시험 직전 백업으로 되돌림. 사용자 크롬에서는 직접 조작하지 않음.

## 세션 2026-10-19 (18) — 빈 불러오기 폴더 트리
- `npm test`: 70 통과 / 0 실패 / 0 건너뜀. 새 파일 `tests/folder_tree.test.mjs` 2개: 숨김·$RECYCLE.BIN·System Volume Information 제외, 이름 자연 정렬(카드2 < 카드10 < 폰), 영상 수(.MP4·.mov만, .LRV·.txt 제외), P2(CONTENTS/CLIP) 표시 — 카드 폴더와 CONTENTS 자체 모두, 상대 경로 BAD_PARAM, 없는 폴더 NOT_FOUND, 드라이브에 C:, 최근 소스 바로 가기(없는 경로는 뺌).
- 이번 전체 시험은 약 8분 걸렸다(이전 약 2.5분). 같은 시간에 앱 서버가 떠 있었다 — 원인은 따로 재지 않았다.
- 앱(Browser pane): '📁 폴더' → 바로 가기 3개(바탕 화면·사용자 폴더·최근 소스 test-media) + 드라이브, 입력돼 있던 `…\test-media\PHONE`까지 자동으로 펼쳐 선택("바로 안에 영상 1개"). D: 펼침 → 다빈치리졸브·정제본·EDIUS Project 등. 응답: 드라이브 383ms, 폴더 18~55ms. 더블클릭 → 창 닫히고 불러오기("샷 1개 · 총 00:20"). 다시 열면 '지금 목록에 더하기' 보임, ↑ 키로 선택 이동. 스크린샷으로 모양 확인.
- 시험으로 바뀐 `settings.json`(최근 소스)은 시험 직전 백업으로 되돌림.
- 미실행: 사용자 크롬에서 직접 조작, 실제 P2 카드 꽂은 드라이브 표시.

## 세션 2026-10-19 (17) — 실제 인제스트 정제본 형식으로 기본 출력 맞추기
- 레퍼런스 분석(ffprobe + MXF 헤더 라벨 스캔 스크래치 스크립트): `D:\[정제본_영상취재]20261012 가늘 모기 극성 홍제천 sk_박상욱 정철원.MXF` 및 D: EDIUS 출력 MXF 7개 — 모두 OP1a · MPEG-2 4:2:2P@HL 50M · VBV 17825792 · TFF · GOP 15 · PCM s16 모노 2트랙 · ANC 트랙 · 드롭프레임 TC(처음부터 출력한 파일은 00:00:00;00). 결과는 D-031.
- 빈 ANC 트랙 만들기 시도(모두 실패, 스크래치): raw data 입력 → "unsupported data type", 입력 코덱 강제 → "Unknown decoder", NUT 경유 → "No codec tag", 빈 MCC → 패킷 0개. 레퍼런스 ANC 트랙 복사는 MXF에 들어감(먹서는 지원).
- `npm test`: 68 통과 / 0 실패 / 0 건너뜀. 바꾼 시험(`tests/export_preset.test.mjs`):
  - 기본 프리셋 = XDCAM_ARGS(g=15, bf=2, bufsize=17825792), 모노 트랙·드롭프레임, 설명 문구. 예전 사용자 프리셋은 스테레오·논드롭으로 읽힘. 잘못된 트랙 구성·타임코드 값 BAD_PRESET.
  - PRESET-export: melt 인코드 → 마무리 → 검증 17개 통과. 마무리 전후 MPEG-2 ES 바이트 동일, CH1·CH2 PCM 샘플 동일(스테레오 L/R = 모노 트랙 1/2). 기본: vbv 17825792 · gop 15 · 2×1ch · 00:00:00;00. 사용자(35M): vbv 12484608 · 1×2ch · 00:00:00:00.
  - PRESET-mkv도 마무리 단계를 거쳐 통과.
- 앱(Browser pane): 기본 프리셋 이름 'JTBC 정제본 인제스트 형식 (기본)', 편집 폼에 트랙 구성·타임코드. `test-media/PHONE` 타임라인(1200프레임) 출력 32초 — 진행 문구 '출력 중 → 마무리 중(오디오 트랙·타임코드) → 출력 파일 검증 중 → 완료', "검증 통과 · 17개 항목".
- 레퍼런스와 나란히 비교(ffprobe): 코덱·프로파일·레벨·크로마·필드 순서·프레임레이트·비트레이트·VBV·SAR/DAR·범위·전송 특성·오디오 트랙(2×1ch s16 48k, 각 768kbps)·OP·MXF 라벨 4종 같음. 다름: ANC 트랙 없음(레퍼런스 4트랙 / 우리 3트랙), 원색·행렬 표기(레퍼런스 지정 안 함 / 우리 bt709), 시작 TC(레퍼런스는 타임라인 중간부터 출력한 값), 첫 GOP 열림/닫힘.
- 시험 때문에 바뀐 `settings.json`은 백업으로 되돌림(첫 백업과 같은 내용 확인).
- 미실행: 이 앱 출력을 실제 인제스트 시스템에 넣어 보기, EDIUS에서 이 앱 출력 열어 보기.

## 세션 2026-10-19 (16) — 복구 목록에서 파일 빼기, 출력 프리셋, 출력 검증 보고서, .mkv → MXF
- `npm test`: 68 통과 / 0 실패 / 0 건너뜀. 새 시험 5개:
  - WS(`tests/workspace.test.mjs`): 열리지 않은 파일 빼기(열린 파일·설정 그대로, 번호 당김) → 열린 파일 빼기(앞 파일을 엶) → 없는 번호 BAD_PARAM → 저장 → 다음 실행에 뺀 파일 없음 → 마지막 파일 빼기(빈 목록, project null) → 원본 SHA-256 그대로.
  - PRESET(`tests/export_preset.test.mjs`): 기본 프리셋 인수 = 예전 XDCAM_ARGS(순서까지), 사용자 프리셋에 XDCAM 식별자 없음, 잘못된 값 11가지 BAD_PRESET, 설치된 ffmpeg가 yuv444p를 지원하지 않으면 PRESET_UNSUPPORTED.
  - PRESET-export: 합성 영상 50프레임 타임라인을 실제 melt로 기본·사용자(35M 4:2:0 프로그레시브 GOP 15 24bit) 프리셋 출력 → 14개 항목 모두 통과. 크로마·GOP·기대 프레임 수를 바꿔 대조하면 그 3개만 fail.
  - PRESET-verify: 미디어가 아닌 파일 → VERIFY_FAILED.
  - PRESET-mkv: 영상 노이즈 감소 복구 결과(.mkv FFV1, 음성 스트림 복사)를 연결 → 타임라인(구간 5~끝−6) → 기본 프리셋 MXF 출력 → 검증 통과, 원본 SHA-256 그대로.
- 고친 것: .mkv 결과가 RESTORED_DURATION으로 거부됨 — mkv는 스트림 길이 표기가 없어 전체 길이(2.002초)를 원본 스트림 길이(1.963초)와 비교했다. 음성 길이를 양쪽 모두 패킷 시각으로 재도록 바꿈(D-028 보완).
- 앱(Browser pane):
  - 복구 목록: 3개 불러오기 → 열리지 않은 3번 ✕ → 2개(열린 파일 그대로) → 열린 1번 ✕ → 남은 파일을 엶. 음성 복구를 켠 파일은 ✕에서 확인창(문구 확인), '아니요'면 그대로, '예'면 빈 목록 + 안내 문구.
  - 출력 프리셋: 기본 1개 → 편집(기본은 '고치기'·'삭제' 비활성, 이름 '… 사본') → '시험 35M 420P' 새로 저장·선택, 설명 줄 갱신. 비트레이트 200 → "영상 비트레이트(Mbps)는 10~80 사이 정수여야 합니다."
  - `test-media/PHONE` 타임라인(복구 결과 클립 1 + 원본 클립 1, 1200프레임)을 사용자 프리셋으로 출력 25초 → "검증 통과 · 14개 항목", 프로그레시브·yuv420p·35·GOP 15·1200프레임·40.04초·pcm_s24le. 보고서 SHA-256 `e8985e8efdc4eb2e…` = 파일, 클립 목록에 복구 결과 연결(audio_restore) 기록. 기본 프리셋으로 다시 출력 31초 → 검증 통과. 사용자 프리셋 삭제 → 기본만 남음.
  - 콘솔 오류: 기존 썸네일 404, 일부러 넣은 잘못된 프리셋 저장의 400, beforeunload 경고뿐.
  - 시험 때문에 바뀐 `settings.json`(소스 목록·저장 위치·프리셋)은 시작 전 백업으로 되돌림(첫 세션 백업과 같은 내용 확인).
- 미실행: 실제 P2 카드 출력, BFF 출력의 필드 순서 육안 확인, 프로그레시브(디인터레이스) 화질 육안 확인, 실제 송출·인제스트 수용, 10분 이상 출력의 SHA-256 계산 시간.

## 세션 2026-10-19 (15) — 복구 결과를 편집 타임라인 클립에 다시 넣기
- `npm test`: 63 통과 / 0 실패 / 0 건너뜀. 새 파일 `tests/restored_clip.test.mjs` 3개(실제 엔진 렌더 사용):
  - RESTORED-file: 일반 파일 샷(29.97, 299프레임)에서 음성 복구 렌더(.mov, 영상 스트림 복사) → 연결 → 타임라인용 샷 사본의 영상 = 복구 파일, 채널 WAV = 복구 결과 음성과 샘플 차이 < 1e-6, 길이 = 샷 길이. 샷 MLT에 원본 영상 경로 없음. 같은 샷의 원본 클립과 복구 클립이 한 시퀀스에서 producer 2개로 분리. 원본 SHA-256 그대로.
  - RESTORED-p2: P2식 2조각·2채널 샷 → 작업용 묶음 파일 → 음성 복구 렌더 → 연결. 복구 파일 채널 1·2 → 샷 CH1·CH2 WAV 샘플 그대로, 영상 1개 파일·프레임 수 그대로. 원본 영상·음성 6개 파일 SHA-256 그대로.
  - RESTORED-reject: 보고서 없음(RESTORED_NO_REPORT), 렌더 뒤 1바이트 바뀜(RESTORED_CHANGED), 앞 100프레임만 남은 파일(RESTORED_FRAMES), 다른 샷(RESTORED_OTHER_SHOT), 원본 파일 자체(RESTORED_IS_SOURCE). 연결 뒤 파일이 바뀌면 출력 직전 확인·사본 만들기 모두 RESTORED_CHANGED.
- 처음 실행에서 고친 것: ffprobe가 mov 패킷 수를 `299,`(끝 쉼표)로 내서 0으로 읽힘 → `parseInt`. P2식 시험 자료는 음성(2.000초)이 영상(61프레임 = 2.035초)보다 짧음 → 음성 길이 기준을 복구한 원본의 음성 길이로.
- 앱(Browser pane, `test-media/PHONE/IMG_0001.MOV` — iPhone 30fps 20초, 샷 600프레임):
  - 처음에는 정상 결과가 RESTORED_FRAMES로 거부될 상황이었음(샷 600 = 29.97 기준 시간, 실제 패킷 601) → 프레임 비교 기준을 복구한 원본 패킷 수로 바꿈(D-028).
  - 빈 → 타임라인에 같은 샷 2번 → 복구 모드에서 음성 복구(강도 40, 하이패스 80Hz) 렌더(.mov) → '편집 타임라인 클립에 넣기 (2개)' → 두 클립 모두 연결(in/out 0~599 그대로). 2번 클립 선택 → '원본으로' → 1번만 복구 결과. 모니터: 1번 = `/api/restored-proxy/1f785798ad731df2`(206, video/mp4), 2번 = `/api/proxy/IMG0001`.
  - 시퀀스 MLT: `clip_IMG0001_r1f785798`(복구 샷 MLT → 복구 .mov + 복구 음성 ch1.wav) + `clip_IMG0001`(원본). XDCAM MPEG-2 출력 성공 38.6초: 40.04초, mpeg2video + pcm_s16le 2ch. 앞 20초(복구 클립) RMS −27.1dB, 뒤 20초(원본 클립) −22.7dB — 복구 음성이 실제로 출력에 들어감.
  - 원본 SHA-256 `4d96f79053f0895c…` = 렌더 보고서 sha256_before, 보고서 unchanged: true.
  - 시험 때문에 바뀐 `%LOCALAPPDATA%\NewsEditor\settings.json`(불러온 소스 목록)은 미리 복사해 둔 것으로 되돌림. 캐시(`shots/…/restored/`, `restored-links.json`, `timelines/sequence_20261019_092412.mlt`)는 남아 있음.
- 미실행: 실제 P2 카드(4채널 1080i), 영상 효과(.mkv FFV1) 결과를 넣은 출력, 음성만 .wav 결과를 넣은 출력, 화면 스크린샷(앱 창이 가려져 캡처 시간 초과 — DOM·API 값으로 확인), 사람이 들어 본 확인.

## 세션 2026-10-19 (14) — 음성 Attack/Release 설명 문구
- 환경(새 PC): Node v24.22.0, Shotcut `C:\Program Files\Shotcut`(ffmpeg·ffprobe·melt), NVIDIA GPU 없음(`nvidia-smi` 없음).
- 수정 전 `npm test`: 60 통과 / 0 실패 / 0 건너뜀(약 152초 — 이전 PC 약 40초보다 느림).
- 수정 뒤 `npm test`: 60 통과 / 0 실패 / 0 건너뜀. 화면 문구만 바꾼 것이라 새 시험은 추가하지 않았다.
- 엔진 확인: `engine/audio.mjs` 239·426줄 — 이득이 내려가면 release, 올라가면 attack(v1·v2 같음). D-027.
- 앱(Browser pane, `node app/server.mjs --no-open`): 서버가 내려준 `restore.js`의 `buildParams`로 Attack·Release 칸을 그려 새 설명이 나오는 것 확인. 콘솔 오류 없음.
- 미실행: 실제 파일을 연 음성 패널에서의 육안 확인(이 세션 복구 작업 목록이 비어 있음), 화면 스크린샷(앱 창이 가려져 캡처 시간 초과 — DOM 값으로 확인).

## 세션 2026-10-18 (13) — 흔들림 보간, 노출 v2, 얼굴 자동 마스크, 마법봉
- `npm test`: 60 통과 / 0 실패 / 0 건너뜀. 새 파일 `tests/masking.test.mjs` 7개:
  - 흔들림 보간: 이동(0.5, 0.3)px에서 출력이 가장 가까운 원본 2×2 범위를 벗어난 픽셀 0개, 4px 주기 진폭 60% 이상, 보정 0이면 원본 그대로.
  - 노출: BT.709 피부색 4종 EV +1 결과의 R'G'B'가 모두 [0, 1] 안, 3종은 채널별 참값과 오차 < 0.02. Y' 0.03 → 정확히 0.06(선형 구간).
  - 마법봉: 결이 있는 타원 면적 비 0.93~1.05, 오목한 U자 0.88~1.05, 허용 범위를 낮추면 절반 이하로 좁아짐, 옮긴 같은 모양은 같은 시작점.
  - 얼굴 추적(합성 상자): 클릭한 사람을 따라가고 다른 사람에게 옮겨 붙지 않음, 놓친 4샘플은 마지막 위치 유지 후 다시 따라감, 클릭 없으면 가장 큰 얼굴, 얼굴 0개면 null.
  - Windows 얼굴 검출기 실제 실행: 얼굴 없는 프레임 → 0개(결과 줄 수 확인). 얼굴 없는 합성 영상 전체 경로 → FACE_NOT_FOUND, 진행률 100%.
- 측정(스크래치 스크립트):
  - 흔들림 보간 진폭 유지(이중선형 → Catmull-Rom 제한): 2.5px 주기 31 → 45%, 4px 50 → 63%, 8px 86 → 92%(반 픽셀 이동). 4K 4:2:0 워프 220 → 454ms/프레임. 경로 평활 900/3600/18000프레임 19/48/294ms.
  - 노출 오차(RGB 참값 대비, EV +1): 거듭제곱 근사 0.034~0.037 → 정확한 곡선 0.004~0.014. 밝은 피부 EV +1·+2: 0.16~0.25(범위 밖) → 색역 제한 0~0.12(범위 안).
  - 마법봉 1080p 약 36ms, 얼굴 검출 약 16ms/프레임.
- 앱(Browser pane, 합성 1280×720 FFV1: 회색 배경 + 갈색·초록 사각형): 마법봉으로 갈색 사각형 클릭 → 48점 다각형, 범위 x 0.235~0.468 / y 0.210~0.763(실제 0.234~0.469 / 0.208~0.764). Feather 60 → 점선 두 줄 표시. "얼굴 자동 마스크" → "얼굴을 찾지 못했습니다" 안내, 취소 버튼 숨김. 새 API(wand·mask·face/start·filter) 모두 200. 콘솔 오류는 기존 빈 썸네일 404뿐. 시험 뒤 세션 저장 안 함으로 종료.
- 미실행: 실제 얼굴 영상 검출·추적 품질(이 PC에 자료 없음, 사용자가 실물 시험 없이 진행하기로 함), 화면 스크린샷(앱 창이 가려져 캡처 시간 초과 — DOM 값으로 확인), 실제 흔들린 영상에서의 선명도 깜빡임 육안 확인.

## 세션 2026-10-18 (12) — 음성 복구: 위상 버그 수정 + nrs-spectral-attenuation-2
- `npm test`: 53 통과 / 0 실패 / 0 건너뜀. 새 점검 T-03c(하이패스 70Hz + wet 60%가 60·80·100·150Hz에서 이상적인 혼합과 0.05dB 이내, 70Hz에서 −3.0dB), T-03v2(무음 → 무음, 잡음만 → 커지지 않음, 이득 ≤ 1, 강도에 따라 쉼 잡음 단조 감소, 음성 레벨 3dB 이내, 자동 모드 SI-SDR v2 > v1 + 1dB, 클립 앞 0.2~1.3초 잡음 −10.8dB, 지연 0 샘플). F-01-defaults에 새 프로젝트 기본 알고리즘 v2 확인 추가.
- 수정 전 측정(사인파, 하이패스 70Hz + wet 60%): 80Hz −12.16dB(이상값 −0.75), 100Hz −5.17dB(−0.15), 150Hz −1.77dB(−0.01). 수정 후 −1.08 / −0.48 / −0.10dB = 이상값.
- 위상 수정만으로 실영상 시험 설정(강도 25·wet 60·보호 85·하이패스 70)의 합성 SI-SDR이 입력 SNR 0/5/10dB에서 1.94→3.27 / 5.23→8.35 / 7.04→13.36dB.
- `node tools/audio-bench.mjs`(합성 30초, 48kHz, 강도 60, 보호 50%. SI-SDR / 잡음 감소 NR / 음성 보존 SDR_sp, dB):

| 잡음·입력 SNR | 잡음 샘플 v1 | 잡음 샘플 v2 | 자동 추정 v1 | 자동 추정 v2 |
|---|---|---|---|---|
| 지속 0dB | 7.09 / 9.5 / 12.7 | 7.39 / 10.2 / 12.0 | 2.27 / 3.4 / 17.4 | 6.28 / 9.2 / 11.4 |
| 지속 5dB | 11.96 / 9.3 / 15.0 | 12.16 / 9.8 / 14.4 | 7.45 / 3.4 / 19.4 | 11.24 / 8.9 / 13.9 |
| 지속 10dB | 16.29 / 8.9 / 17.4 | 16.36 / 9.3 / 17.0 | 12.49 / 3.3 / 21.6 | 15.61 / 8.5 / 16.4 |
| 변동 0dB | 5.36 / 7.9 / 12.1 | 6.20 / 8.8 / 12.0 | 1.95 / 2.8 / 19.7 | 6.20 / 8.7 / 12.2 |
| 변동 5dB | 10.44 / 7.7 / 14.4 | 11.21 / 8.6 / 14.4 | 7.08 / 2.7 / 21.6 | 11.12 / 8.5 / 14.7 |
| 변동 10dB | 15.02 / 7.5 / 16.8 | 15.68 / 8.3 / 16.9 | 12.11 / 2.7 / 23.5 | 15.53 / 8.2 / 17.2 |

  - 강도 90 지속 잡음에서는 v2 잡음 샘플 모드가 v1보다 SI-SDR 0.4~0.7dB 낮다. 뮤지컬 노이즈 첨도 비(ln, 낮을수록 좋음)는 강도 60 잡음 샘플 모드에서 지속 2.62 → 3.37, 변동 0.77 → 0.95로 v2가 높다.
  - 자동 모드 v1의 높은 SDR_sp는 거의 처리하지 않은 결과(NR 3dB)다.
  - 처리 속도: 오디오 1초(한 채널)당 v1 약 40~90ms, v2 약 50~65ms.
  - 처음 구성(21ms 창, a = 0.98)은 SDR_sp가 v1보다 2~3dB 낮아 버렸다(D-025).
- DeepFilterNet(참고, 제품 기본 비활성): 같은 합성 20초에서 SI-SDR 0/5/10dB → 17.28 / 20.83 / 12.18dB.
- 앱(Browser pane): 음성 탭 선택 상자 표시, 새 상태 기본값 v2. 콘솔 오류는 기존 빈 썸네일 404뿐.
- 미실행: 실제 말소리 비교, 실영상 A/B 청취, 열린 복구 작업에서 v1/v2 전환 조작.

## 세션 2026-10-18 (11) — 편집 모드 타임라인 재생 끊김 없애기
- `npm test`: 51 통과 / 0 실패 / 0 건너뜀(화면 코드만 바뀜, 새 자동 시험 없음).
- 앱(Browser pane, 실제 서버, 합성 카메라 폴더 C0001 180프레임·C0002 300프레임): 타임라인 5클립 = C0001 0~59 → C0001 60~119(이어지는 같은 샷) → C0002 30~89(다른 샷) → C0001 150~179(같은 파일, 떨어진 구간) → C0002 200~260. 재생 12초 동안 매 화면 보이는 영상·`currentTime` 기록(1730회):
  - 경계 4곳 모두 표시가 바뀌는 화면 간격 7ms, 보이는 영상 프레임 59.7→60.0(같은 영상 계속), 119.6→30.0(교체), 89.7→150.2(교체), 179.6→200.0(교체). 보이는 영상이 120ms 넘게 멈춘 구간 0회. 클립 길이대로 약 2.0 / 2.0 / 2.0 / 1.0초 간격, 끝(00:00:09:00)에서 자동 정지.
  - 한 프레임씩 이동·Home·End(마지막 프레임 C0002 260), 재생 4.5초 중 정지 → 위치 유지·두 영상 모두 멈춤. 앱 콘솔 오류 없음.
- 미실행: 실제 P2 프록시·느린 디스크에서의 확인, 경계에서 소리 끊김 청취, 이전 방식과 같은 조건 비교 측정.

## 세션 2026-10-18 (10) — 버벅임·속도 저하 전체 점검
- `npm test`: 51 통과 / 0 실패 / 0 건너뜀. 새 시험 `tests/fast_paths.test.mjs`(VFR H.264 B-프레임·짧은 GOP와 FFV1/MKV에서 패킷 PTS = 디코드 PTS, 탐색 디코드 = 처음부터 디코드 7개 위치 바이트 동일·탐색 경로 실제 사용 확인, 검사 캐시 복사본·파일 변경 시 재검사).
- 사용자 영상 비교(바이트 동일 18/18): VFR 프레임 디코드 끝 프레임 1474 → 360ms, 1635 → 352ms(4K mp4), 2517 → 389ms(4K FFV1 mkv). PNG 압축 단계별 같은 픽셀(MD5 동일), 1370 → 344ms.
- 서버 메인 스레드 막힘(10ms 타이머 지연 측정): 미리듣기(음성 복구 켬) 899 → 9ms, 프레임 미리보기 2502ms·막힘 271ms → 860~1018ms·막힘 99~158ms, 빈 불러오기(7샷) 763ms·막힘 729ms → 277ms·막힘 76ms. 작업자 스레드 렌더 취소 응답 366ms, 임시 파일 남지 않음.
- 화면(앱): 프레임 응답 247KB → 4KB, 반복 조회 4KB, 프레임 이동 후에도 미리듣기·개요 유지, 재생 중 타임라인 그리기 0.686 → 0.006ms(전체 다시 그리기와 픽셀 비교: 재생 헤드 가장자리 39픽셀만 1/255 차이), 레코더 캔버스 3840×2160 → 417×235, 재생 영상-오디오 차 0.04초, 목록 전환 화면 71~115ms(서버 막 켠 직후 첫 전환 860ms).
- 미실행: 사용자 크롬·느린 PC에서의 체감 확인, 편집 모드 재생(→ 세션 11).

## 세션 2026-10-18 (9) — 재생 중 되감김 수정
- 원인 확인: 잠든 AudioContext는 0.5초 동안 currentTime이 0ms 진행. 미리듣기 오디오와 원본 소리의 정렬은 0샘플(원인 아님).
- 수정 뒤 장치를 일부러 재운 상태에서 재생 2초 추적: 영상 위치 이동(seeking) 0회, 뒤로 튐 0회, 영상-오디오 최대 차 0.04초, 재생 속도 1 유지. `npm test` 48 통과.
- 미실행: 사용자 크롬에서 직접 재생 확인.

## 세션 2026-10-18 (8) — 복구 화면 즉시 표시·즉시 재생
- `npm test`: 48 통과 / 0 실패 / 0 건너뜀(`restore_api`·`workspace` 시험 포함 — 미리듣기·개요 폴더를 파일별로 바꾼 뒤에도 통과).
- 측정(앱 미리보기, 실제 서버, 사용자 영상 2개를 번갈아 3회): 목록 전환 17~21ms, 영상 화면 450 / 120 / 88ms(이전 약 1700ms), 화면이 뜬 직후 재생 → 영상이 움직이기까지 252 / 106 / 100ms(원본 영상+원음으로 시작), A/B 오디오로 넘어가기까지 2027 / 1292 / 890ms, 넘어간 뒤 영상-오디오 차 0.056~0.075초(재동기 기준 0.12초 이내), 정지 뒤 처리 프레임으로 교체 확인.
- 이전 측정: 처리 프레임 PNG 1836ms, 미리듣기 810ms, 재생용 영상 요청마다 ffprobe 약 130ms.
- 미실행: 원본 소리 → A/B 오디오로 넘어가는 순간의 청취 확인(소리 출처가 바뀌므로 짧은 끊김이 들릴 수 있음).

## 세션 2026-10-18 (7) — 복구 화면 작업 목록·종료 저장·열기 속도
- `npm test`: 48 통과 / 0 실패 / 0 건너뜀. 새 시험: `tests/workspace.test.mjs`(여러 파일 누적·중복 건너뜀·전환 시 파일별 설정 유지·저장 후 새 서비스에서 이어서(원본 SHA-256 재확인)·저장 안 함이면 저장본 삭제와 빈 목록·없는 파일은 실패 목록·원본 해시 불변), `tests/file_dialog.test.mjs` 다중 선택(한글 경로 2개, 취소).
- 패킷 PTS와 디코드 프레임 PTS 비교(사용자 영상): `20261018_011240.mp4` 327 = 327, `20261018_011329.mp4` 183 = 183, FFV1 렌더 `011329_stabilized.mkv` 183 = 183, 세 파일 모두 최대 차 0. 시간 9608 → 172ms, 4530 → 153ms, 18169 → 582ms.
- 화면(앱 미리보기, 실제 서버): 파일 1개 불러오기 3.9초, 2개(1개 중복) 3.0초, 목록 전환 3.2초(그중 `/api/restore/select` 14ms, 4K 첫 프레임 1.3초). 이전에는 `new` 10.5초 + `timestamps` 9.5초 + `overview` 4.6초 + 프레임 1.9초.
- 종료 → 저장: 세션 파일 생성·서버 종료 확인 → 다시 시작하면 복구 화면으로 열리고 목록 2개(음성 효과 표시), 열린 파일, "원본 확인됨". 종료 → 저장 안 함: 세션 파일 삭제·서버 종료 확인.
- 미실행: 실제 Windows 파일 선택창에서 여러 개 고르기(화면 시험은 선택 결과를 대신 넣음), 크롬에서 탭이 `window.close()`로 닫히지 않는 경우의 안내 문구(코드상 표시).

## 세션 2026-10-18 (6) — 사용자 제공 실영상 음성·흔들림 시험

### 음성 원본 `20261018_011240.mp4`
- 입력: 3840×2160 H.264 VFR 327프레임, AAC 48kHz 스테레오, 10.897722초. 원본 SHA-256 전후 `31333231987AA859C8EE901C6C10703944BA1BBDDFFBB151408FA929A4ED56F5`.
- `node cli/restoration-cli.mjs inspect INPUT`, `node cli/restoration-cli.mjs new INPUT --project AUDIO_DIR/conservative-audio.project.json --name real-media-conservative-audio`, `node cli/restoration-cli.mjs render PROJECT --output AUDIO_DIR/conservative-audio.mov --report AUDIO_DIR/restoration_report.json --removed AUDIO_DIR/removed-component.wav`, `node AUDIO_DIR/verify-audio.mjs`: 모두 통과. 여기서 `INPUT`은 사용자 제공 파일, `AUDIO_DIR`은 `%LOCALAPPDATA%\NewsEditor\real-media-test\audio`, `PROJECT`는 앞 명령에서 생성한 JSON이다.
- 설정: `nrs-spectral-attenuation-1` strength 25, wet 60%, speech protection 85%, 70Hz highpass. EQ·노치·DeepFilterNet OFF. 영상은 스트림 복사, 처리 음성은 PCM.
- `verification.json`: 영상 327패킷의 payload SHA-256·PTS·DTS·duration·size가 원본과 동일. 음성은 전후 48kHz 스테레오, 각 채널 522240샘플. 1·4·7초의 2초 창 상호상관 지연은 최대 2샘플(42μs). 클리핑 0. LUFS −40.1 → −40.6, 샘플 피크 −24.8 → −25.5dBFS. 가장 작은 100ms 창 20%의 RMS 변화는 L −0.706dB, R −0.827dB지만 실제 무발화 구간으로 검증한 값이 아니므로 SNR·명료도 개선 주장에는 쓰지 않는다.
- `node --test --test-reporter=spec tests/engine.test.mjs tests/channels.test.mjs`: 28 통과 / 0 실패 / 0 건너뜀. 무음 입력 신호 생성 없음, 이득 상한 1, 네트워크·생성형 코드 정적 감사 발견 0건. 실제 음성의 청취 평가는 미실행.

### 흔들림 원본 `20261018_011329.mp4`
- 입력: 3840×2160 H.264 VFR 183프레임, AAC 48kHz 스테레오, 6.120878초. 원본 SHA-256 전후 `7895D3BB615563543BADD6C7E50908BAAFC19EEEB9DDE5D56B7B8FD8041DB005`.
- `nrs-stabilize-1` smooth/평활 1초/최대 크롭 5%로 분석·렌더. 보고서의 실제 크롭 3%, 장면 구간 1개. 출력 `%LOCALAPPDATA%\NewsEditor\real-media-test\stabilize\20261018_011329.stabilized.mkv` (FFV1 무손실, 원본 yuv420p/BT.709 유지, AAC stream copy), 같은 폴더에 프로젝트·보고서.
- 실제 렌더 보고서: 원본/디코드/출력 모두 183프레임. 모든 영상 프레임 PTS의 최대 차이 0.0005초(MKV 1ms 양자화 허용 0.000501초), AAC 286패킷의 SHA-256·PTS 일치. 인터레이스 표시는 원본·출력 모두 progressive. `no_generation:true`. 원본 SHA-256 렌더 전후 동일.
- 동일 `analyzeShake`로 원본과 출력의 인접 프레임 이동벡터 차분 RMS(누적 경로의 2차 차분)를 재측정: 1.963 → 0.443px. 장면 전환 양옆은 제외, 둘 다 1구간. 좌우 정지 비교 3시점에서 검은 테두리 없이 의도적인 오른쪽/접근 패닝이 이어짐. 이 측정·표본만으로 모든 구간의 시각 품질을 확정할 수는 없다.
- 출력 재열기 `inspect()`에서도 VFR 판정 `true` 확인. FFV1/MKV가 `r_frame_rate`와 `avg_frame_rate`를 같게 기록할 수 있으므로 영상 패킷 PTS 간격도 검사하도록 변경했다. 기존 CFR의 컨테이너 1tick 반올림 차이는 VFR로 오인하지 않는다.
- `node --test --test-reporter=spec tests/stabilize.test.mjs`: VFR 합성 영상의 프레임별 픽셀/순서·PTS·음성 패킷·원본 해시와 프리뷰 프레임 번호를 포함해 5 통과 / 0 실패. `node --test --test-reporter=spec tests/restore_api.test.mjs`: VFR 화면 API 분석 시작을 포함해 9 통과 / 0 실패.
- 의도적인 카메라 패닝·틸트와 피사체 경계의 시각 품질은 비교 미리보기에서 추가 확인한다. 다른 실제 방송 원본, 롤링셔터, 인터레이스 4:2:0은 검증하지 않았다.

## 세션 2026-10-18 (5) — 흔들림 장면 전환 판정

- `node --test --test-reporter=spec tests/stabilize.test.mjs`: 4 통과 / 0 실패. 서로 무관한 정지 장면 A/B의 24프레임 FFV1 영상에서 전환점 12를 검출해 2구간으로 분리. 움직이는 피사체(화면 약 10%)를 겹친 24프레임 흔들림 영상은 잘못 자르지 않았고 분석 오차 0.004px, 잔여 흔들림 0.007px, 크롭 4.0%, 원본 SHA-256 불변. 분석보다 뒤 프레임의 보정은 `STAB_ANALYSIS_STALE`로 거부.
- `node --input-type=module -e 'import { inspect } from "./engine/media_io.mjs"; import { analyzeShake } from "./engine/stabilize.mjs"; const file="C:/Users/noims/AppData/Local/Temp/news-stab-eval/shaky_exact.mkv"; const v=(await inspect(file)).video[0]; const a=await analyzeShake(file,v); console.log(JSON.stringify({frames:a.motion.length,cuts:a.motion.flatMap((m,i)=>m[4]?[i]:[]),first:a.motion.slice(0,3)}));'`: 기존 720p 합성 150프레임에서 cuts=[0], 장면 전환 오탐 없음.
- `node --test --test-reporter=spec tests/restore_api.test.mjs`: 8 통과 / 0 실패. 분석 취소 API가 즉시 `finished:true`, `CANCELLED`를 반환하는 검사 추가.
- 구버전 분석(version 1)을 가진 저장 프로젝트는 효과 활성화를 거부하고 자동 복구에서 version 2로 다시 분석한 뒤 렌더함을 API 시험으로 확인. 엔진에서 구버전 분석은 `STAB_ANALYSIS_STALE`로 거부.
- `npm test`: 43 통과 / 0 실패. `node cli/restoration-cli.mjs self-test`: 27 통과 / 0 실패, 네트워크·생성형 코드 감사 발견 0건.
- `git diff --check`, `node --check engine/stabilize.mjs`, `node --check engine/video_render.mjs`, `node --check app/lib/restore_api.mjs`, `node --check tests/stabilize.test.mjs`: 통과(기존 일부 파일의 줄바꿈 경고만 출력).
- 실제 P2 1080i 원본·움직이는 피사체·롤링셔터의 시각 품질 확인은 미실행. 복구 렌더 결과를 편집 타임라인에 넣는 경로도 미구현.
- `node app/server.mjs --no-open --port 4310`으로 현재 코드를 실행하고 `Invoke-WebRequest http://127.0.0.1:4310/`에서 HTTP 200 확인. 기존 720p 합성 원본 SHA-256은 `598698E25DB5D587E8B43A797A9A7F9FAF825A934FA8902ECCC71E485817CCC4`로 이전 기록과 동일.

## 세션 2026-10-18 (4) — Windows 파일 선택창

- `node --check app/server.mjs`, `node --check app/public/restore.js`, `node --check app/lib/file_dialog.mjs`: 통과.
- `node --test --test-reporter=spec tests/file_dialog.test.mjs`: 2 통과 / 0 실패. 파일 종류별 필터, 한글 경로 전달, 선택 취소를 검증.
- `npm test`: 42 통과 / 0 실패 / 0 미실행. 기존 원본 SHA-256 불변·생성형 코드 정적 감사도 통과.
- 브라우저에서 **파일로 열기 → 미디어 열기…**를 누르자 Windows 선택창이 표시됨(최상위 창 상태 확인). 선택 취소는 현재 작업을 유지했다. 이어서 로컬 합성 영상 `shaky_exact.mkv`를 선택했고 복구 모드에서 원본 확인·메타데이터 표시까지 완료했다. 원본 SHA-256은 전후 `598698E25DB5D587E8B43A797A9A7F9FAF825A934FA8902ECCC71E485817CCC4`로 동일했다.
- 실제 방송 원본 선택은 미실행. 파일 선택 코드는 미디어 경로만 전달하고 외부 네트워크·생성형 처리를 추가하지 않는다.

## 세션 2026-10-18 (3) — 흔들림 보정

### 실행 명령·결과

```
node --test --test-reporter=spec tests/stabilize.test.mjs   # 3 통과 / 0 실패
node --test --test-reporter=spec tests/restore_api.test.mjs # 8 통과 / 0 실패
npm test                                                    # 전체 40 통과 / 0 실패
node cli/restoration-cli.mjs self-test                       # 엔진 27 통과 / 0 실패
node --check app/public/restore.js                           # 통과
node --check app/lib/restore_api.mjs                          # 통과
node --check engine/stabilize.mjs                             # 통과
node --check engine/video_render.mjs                          # 통과
git diff --check                                             # 통과
node tools/stab-compare.mjs INPUT NRS_OUTPUT MLT_OUTPUT       # 아래 동일 영상 비교
```

- `tests/stabilize.test.mjs`: 소수점 정합 오차 0.05px 미만, 크롭 한도, 보정 0은 원본 버퍼 그대로, TFF 필드 줄 혼합 없음, 이전 프로젝트의 필터 OFF 보충. 합성 질감 320×180 24프레임의 정수 이동 분석 오차 0px, 흔들림 지표 4.5527 → 0.0004px, 필요 크롭 4.1%, 프레임 24개, 미리보기 체인 = 렌더 프레임 바이트 동일, 원본 SHA-256 동일.
- `tests/restore_api.test.mjs`: 분석 전 ON 거부, 비동기 분석 완료, 제안값·경로 API, TFF 4:2:2 10bit 프레임 미리보기와 FFV1 렌더(60프레임·TFF 유지), 프로젝트 저장·재열기, 원본 SHA-256 동일.
- `node tools/stab-exp.mjs <임시 폴더> tools/stab-tex.png`: 1280×720 4:2:2 10bit 150프레임, 분석 오차 RMS 0.218px, 보정 후 재분석 흔들림 0.605px, 크롭 3.2%, 정지 영상 측정 잡음 0px. 분석 표본 간격 2px를 시험했을 때 0.480px/1.110px로 나빠져 3px로 되돌렸다.
- 브라우저(`http://localhost:4327/`): 합성 720p 영상을 복구 모드로 열고 흔들림 탭 → 자동 복구. 분석 완료 후 효과 ON, 평활 시간 2초·크롭 한도 8.6% 제안, 필요 크롭 3.2%, X/Y 경로 그래프와 처리 프레임 표시 확인. 실제 방송 원본은 이 PC에 없어 미실행.
- 비생성형 검사: 외부 AI/API 호출 없음, 원본 픽셀 재표본만 수행. `self-test` T-12/T-13 감사 발견 0건. 출력에는 원본 SHA 검증을 적용.

### 제한

- Shotcut MLT의 `libmltvidstab.dll`을 확인하고 같은 합성 1280×720 150프레임을 2패스로 처리했다. `melt INPUT -filter vidstab filename=mlt45.trf smoothing=45 optzoom=1 crop=0 -consumer xml:mlt45.mlt all=1 real_time=-1` → `melt mlt45.mlt -consumer avformat:mlt45.mkv vcodec=ffv1 pix_fmt=yuv422p real_time=-1`. MLT의 smoothing은 45프레임, 자체 엔진은 1.5초·최대 크롭 10%였다. 공통 `analyzeShake`로 다시 측정한 흔들림 지표(경로 2차 차분 RMS): 원본 22.262px, 자체 0.605px, MLT 2.550px. 순이동 X/Y: 원본 −215.3/+4.0px, 자체 −212.4/−3.0px, MLT −217.0/+32.9px. 세 영상 모두 150프레임. MLT 출력은 8비트 `yuv422p`, 자체 출력은 10비트 `yuv422p10le`이므로 화질 비교가 아니며 설정 방식도 완전히 같지 않다.
- 실제 P2 1080i 4:2:2의 흔들림, 움직이는 피사체, 롤링셔터 품질 평가는 미실행. 인터레이스 4:2:0·VFR·회전 메타데이터는 보정 경로에서 거부한다.

## 세션 2026-10-18 (2) — 출력 파일 이름 · 채널 음소거/비활성

- `npm test`: 36 통과 / 0 실패. 추가: CH-state(비활성 → 같은 역할 대체, 모두 끄면 무음, 음소거는 배치 유지·-100dB, 상태 없으면 그대로)
- 브라우저: 파일 이름 `20261018 방통위 브리핑_윤재영 정철원.mxf`, 취재기자 비우면 `…_정철원.mxf`, 새로고침 뒤 영상취재 유지·취재기자 비어 있음, 출력 뒤 취재기자 비움
- 출력 소리 측정(volumedetect): 처음엔 음소거 없이도 −91dB(무음) → 분석 안 한 일반 파일 음성 미준비 버그 발견·수정 → 켬 −26dB / A1 음소거 −91dB
- 시험 뒤 설정(문구·저장 위치·영상취재 이름·트랙 상태) 원래대로 되돌림

## 세션 2026-10-18 — 편집/복구 모드, 컷편집, 4채널, 자동 복구

### 실행 명령
```
npm test                                   # 35 통과 / 0 실패 / 0 미실행
```

### 추가·수정된 시험
| ID | 내용 | 결과 | 측정값 |
|---|---|---|---|
| CH-select | 스테레오에서 CH1만 처리 | 통과 | CH2 샘플 동일, CH1 바뀜, 잘못된 channels 거부 |
| AUTO | 음성·노이즈·WB·노출 제안 + MAD 추정기 | 통과 | 잡음 구간 0.1~1.1초(실제 잡음만 0.2~1.3초), SNR 14.9dB → 강도 58, 합성 σ8 → 8.0 |
| M1-preview (수정) | 잡음 샘플이 구간 밖: 이제 거부하지 않고 포함 범위로 처리 | 통과 | 같은 시작점 넓은 범위 결과와 오차 < 1e-6 |
| AUTO-gui | 자동 제안 API 4종, 제안만으로 프로젝트가 바뀌지 않음 | 통과 | |
| SEQ-mlt | 시퀀스 → MLT: 순서·구간, 자른 샷 producer 1개 | 통과 | |

### 브라우저 수동 확인 (1680×1000, 합성 카메라 폴더 2클립 + 4채널 파일)
- 편집 모드: 자동 정렬 → 2개, C 자르기 → 3개, Delete → 16:00 → 13:10, Ctrl+Z → 16:00, 새로고침 뒤 타임라인 유지
- ProRes 클립 모니터 재생: 처음엔 검은 화면(크롬이 ProRes 미지원) → 미리보기 H.264 프록시 추가 후 960×540 재생
- 타임라인 MPEG-2 출력 → mpeg2video 4:2:2 1920×1080 TFF 29.97, PCM 16bit 2ch, 480프레임 = 타임라인 길이(16초), 17초 걸림
- 타임라인 "복구" → 복구 모드(왼쪽 원본 | 오른쪽 복구), 자동 복구 4종 → 값 적용·설명·경고 표시
- 4채널 파일: 처리 채널 CH1·CH3 → channels [0, 2], 복구 타임라인 A1~A4, 파형·스펙트로그램 CH3 전환

### 미실행·한계
- 실제 P2 카드로 편집·출력 확인 안 함(P2 PROXY 재생, 4채널 실제 배치)
- 재생은 프록시 `<video>` 기반이라 클립 경계에서 잠깐 끊길 수 있음

## 세션 2026-10-17 (5) — 한 화면 통합(EDIUS 배치)

### 실행 명령
```
npm test                                   # 31 통과 / 0 실패 / 0 미실행
```

### 추가된 시험
| ID | 내용 | 결과 | 측정값 |
|---|---|---|---|
| BIN-shot | 빈 샷 흉내(P2식: 영상만 있는 조각 2개 + 채널별 모노 WAV 2채널×2조각) → 복구 작업 | 통과 | 묶음 음성 2채널 한 스트림, 영상 코덱 그대로(재인코딩 없음), 채널 1 샘플 = 원본 조각 1·2를 이은 것과 동일, 원본 출처 6개 SHA-256 일치. 한 조각 일반 파일은 원본 경로 그대로, 없는 샷 → NO_SHOT |

### 브라우저 수동 확인 (1680×1000)
- 한 화면: 플레이어 | 레코더, 빈 + 팔레트, 타임라인 — 스크린샷 확인
- 빈: 카메라 폴더(합성 2클립) 불러오기 → 클릭 시 플레이어 클립 모드로 프록시 재생, 정보 팔레트에 샷 정보
- 더블클릭 → 복구 작업으로 열기 → 플레이어 원본 모드, 타임라인 썸네일 12장, 기본 출력 경로 `…\C0001_restored.mov`
- 저장 안 된 작업이 있으면 확인 창이 뜨고 취소 시 아무것도 바뀌지 않음
- 레코더 "파형" → I/O 작업 구간 → 미리듣기 → 라우드니스 팔레트 표
- 수정: 기본 출력 이름에 확장자가 남던 문제(`C0002.mov_restored.mov`), 원본 모드에서도 "복구 작업으로 열기" 버튼이 보이던 문제

### 미실행·한계
- 실제 P2 카드로 빈 → 묶음 파일 → 복구 확인 안 함(이 PC에 카드 없음). 연결 클립 concat은 합성 MXF로만 확인

## 세션 2026-10-17 (4) — FilmCraft 기준 화면 + 스코프·라우드니스·색상 키

### 실행 명령
```
npm test                                   # 30 통과 / 0 실패 / 0 미실행
node cli/restoration-cli.mjs self-test     # 25 통과 / 0 실패
```

### 추가된 시험
| ID | 내용 | 결과 | 측정값 |
|---|---|---|---|
| FC-loudness | EBU Tech 3341 사례 1(−23 스테레오)·2(−33)·3(−36/−23/−36)·5(−26/−20/−26), 무음 | 통과 | −23.0 / −33.0 / −23.0 / −23.0 LUFS, 트루 피크 −23.0 dBTP, 무음 = 측정 없음 |
| FC-scopes | 회색 램프: 평균 휘도 50%, 무채색 → 채도 0, 초흑색 감지, PNG 4종 | 통과 | |
| FC-colorkey | 주황·파랑 프레임: 주황 지점 → 키 제안, 주황만 선택(alpha 1/0), 노출 보정이 주황에만 적용, 파랑 비트 동일 | 통과 | 색상 각 133°, 밝기 20~80% |
| FC-gui | HTTP: 타임라인 개요(파형·썸네일, 내부 경로 미노출), 색 고르기, 키 검사(색상 999 거부), 매트·스코프 이미지 5종, 미리듣기 라우드니스 | 통과 | |

### 라우드니스 대조 (합성 잡음 4초)
| 항목 | 이 엔진 | ffmpeg ebur128 |
|---|---|---|
| 통합 | −27.7 LUFS | −27.7 LUFS |
| LRA | 0.0 LU | 0.0 LU |
| 샘플 피크 | −26.0 dBFS | −26.0 dBFS |
| 트루 피크 | −20.3 dBTP (12탭일 때 −21.4 → 48탭으로 수정) | −20.6 dBFS(TP) |

### 브라우저 수동 확인 (1680×1000, 합성 1280×720 혼합 조명 영상)
- 작업 공간 전환(오디오·영상·색·출력), 정리 화면 헤더에서 `/restore?ws=…`로 이동
- 새 프로젝트 → 타임라인에 썸네일 12장·전체 파형, 소스/프로그램 모니터, Lumetri 파형 표시
- 색 작업 공간: WB1 다각형(화면 전체) → 회색 지점 → 색 고르기(주황 벽) → 매트 보기: 매트 PNG 측정 주황 영역 243, 파랑 0, 시험 패턴 0
- 오디오 작업 공간: 재생 헤드 1초에서 I, 5초에서 O → 작업 구간 4.0초 → 음성 복구 켜기·강도 60 → 미리듣기 → 라우드니스 표(원본 −27.7 / 처리 −29.7 LUFS)
- 타임라인 높이가 트랙 헤더와 서로 키우는 문제(451px로 커짐) 발견 → 격자 행 고정으로 수정, 262px 확인
- 스크린샷으로 배치 확인(정리·영상·오디오 작업 공간)

### 미실행·한계
- 실제 P2 원본·실제 인터뷰 음성으로 화면 확인 안 함
- 도킹·커브·컬러 휠·자막 등 FilmCraft의 나머지 기능은 가져오지 않음

## 세션 2026-10-17 (3) — M3 노이즈 감소 · 화이트밸런스 · 렌더 병렬화

### 실행 명령
```
npm test                                   # 26 통과 / 0 실패 / 0 미실행
node cli/restoration-cli.mjs self-test     # 22 통과 / 0 실패 (약 23초)
```

### 추가된 시험
| ID | 내용 | 결과 | 측정값 |
|---|---|---|---|
| M3-wb | 이득 중립=1·휘도 보존, 회색 지점 제안 → 두 영역(전구색/푸른빛 회색) 무채색, 마스크 밖·검정 비트 동일, 색 정보 미기재 거부 | 통과 | 제안 색온도 −68.8 / +58.9, 보정 후 크로마 잔여 0 / 0 (10bit 코드값) |
| M3-denoise | 정지 잡음 감소, 움직이는 물체 잔상, 장면 전환, 볼록 결합, 필드 분리 | 통과 | 정지 영역 표준편차 8.2 → 1.8, 움직이는 사각형 최소 886(원래 900), 잔상 자리 최대 517(배경 512), 장면 전환 이웃 2건 제외, 모든 픽셀 이웃 범위 안, 인터레이스 줄무늬 보존·프로그레시브는 혼합 |
| M3-render | 노이즈+전역 WB+영역 WB 렌더(4:2:2 10bit TFF) | 통과 | 60 = 60 프레임, TFF 유지, 원본 불변, **미리보기 처리 = 렌더 결과(바이트 동일, 프레임 0·1·30·59)**, **병렬 렌더 = 단일 스레드 렌더(전 프레임 동일)** |
| M3-gui | HTTP: WB 영역 마스크 생성/삭제와 영역 연동, 잘못된 마스크 id 거부, 회색 지점 제안, 범위 밖 값 거부, 3단계 미리보기, 렌더 | 통과 | |
| M1-gui (수정) | 음성 전용 원본에 영상 효과 3종 켜기 → NO_VIDEO, 알 수 없는 효과 → BAD_PARAM | 통과 | |

### 브라우저 수동 확인 (합성 1280×720 ProRes 4:2:2 10bit, 왼쪽 전구색 회색·오른쪽 푸른빛 회색, 움직이는 시험 패턴, 시간축 잡음 18)
- WB 영역 1·2를 다각형으로 그림 → 영역 자동 생성, "회색 지점"으로 각 영역 클릭 → 색온도 −80 / +59.4 제안·적용
- 노이즈 켜기(반경 2, 휘도·색 60, 공간 25)
- 처리 PNG 측정(8bit 표시): 왼쪽 RGB (155,126,91) → (126,126,130), 오른쪽 (102,126,159) → (119,122,123), G 채널 표준편차 4.6 → 3.3
- 분할 보기·스크린샷으로 화면 확인, .mkv 렌더 179 = 179 프레임, 원본 불변, 채널 잘림 경고 표시(시험 패턴의 원색 부분)
- 인물 노출 마스크(대상 전환 후) + 노이즈 조합 렌더 확인

### 성능 (12스레드 PC)
| 내용 | 시간 |
|---|---|
| 720p 6초, 노이즈(반경2)+WB 영역2, 최적화 전 단일 스레드 | 79초 |
| 같은 작업, 내부 루프 최적화 + 마스크 캐시, 단일 스레드 | 33초 |
| 같은 작업, 작업자 10개 | 8.5초 |
| 1080i 4:2:2 10bit 10초, 노이즈(반경2)+WB 영역2+인물 노출 | 40.6초 |

### 미실행·한계
- 실제 저조도·혼합 조명 원본 미확인
- HSL 키어, 색관리 라이브러리, 프록시 미리보기 미구현

## 세션 2026-10-17 (2) — M2 인물 노출 복구

### 실행 명령
```
npm test                                   # 22 통과 / 0 실패 / 0 미실행
node cli/restoration-cli.mjs self-test     # 19 통과 / 0 실패 (약 22초)
```

### 추가된 시험
| ID | 내용 | 결과 | 측정값 |
|---|---|---|---|
| M2-math | 곡선 f(0)=0·단조, 10bit 4:2:2 합성 프레임 처리 | 통과 | 검정 64→64(변화 없음), 흰색 940→940, 회색 400→767(EV+2), 무채색 크로마 불변, 경고 SHADOW_CRUSHED·SOURCE_HIGHLIGHT_CLIPPED, alpha 0 = 원본 버퍼 동일, HDR·미기재 전송 특성·RGB 형식 거부 |
| M2-mask | 타원 feather 경계, 다각형 expand, 키프레임 보간 | 통과 | 경계 alpha 0.42, frame 15 보간 cx 0.4 (0.2→0.6), 점 개수 다른 다각형 거부 |
| T-05/T-07v | 마스크 노출 렌더(움직이는 타원 2키프레임) | 통과 | 4:2:0 8bit 299프레임·4:2:2 10bit TFF 60프레임 모두 **마스크 밖 루마 차이 0**(1,527만/306만 픽셀 확인), 마스크 중심 0.30→0.70 이동, 픽셀 형식·인터레이스(TFF) 유지 |
| M2-guards | 거부 조건 + 단일 프레임 디코드 위치 | 통과 | COLOR_ASSUMPTION_REQUIRED, UNSUPPORTED_OUTPUT(.mov), BAD_MASK, 부분 파일 없음. 프레임 0·1·37·298 단독 디코드 = 순차 디코드 |
| M2-gui | HTTP: 마스크 없이 원본 프레임, 마스크·키프레임, 잘못된 마스크 요청이 기존 마스크를 지우지 않음, 범위 밖 값 거부, .mov 거부, .mkv 렌더 | 통과 | 60 = 60 프레임, 원본 SHA-256 불변 |
| M1-gui (수정) | 미구현 효과 거부를 video_denoise로 변경, 음성 전용 원본에 인물 노출 켜기 → NO_VIDEO | 통과 | |

### 브라우저 수동 확인 (합성 1920×1080 ProRes 4:2:2 10bit TFF BT.709, 10초)
- 새 프로젝트 → 인물 노출 탭: 프레임 0 원본 표시, 총 299프레임(영상 스트림 기준)
- 화면 드래그로 타원 → 키프레임(프레임 0) 저장, 켜기 + EV 0.7 + feather 30 → 보정 미리보기, 출력 경로 자동 .mkv
- 프레임 200에서 타원 드래그로 이동 → 키프레임 2개, 프레임 100에서 보간 위치(cx 0.525) 점선 표시
- 분할 보기·히스토그램·클리핑 경고("마스크 안 34.2%가 흰색으로 잘림") 표시, 스크린샷으로 화면 배치 확인
- 렌더 → hd_restored.mkv, 원본 SHA-256 동일, 처리 순서·보고서 표시

### 이 세션에서 고친 버그
- 대비 곡선이 y=1에서 끊겨 단조가 깨짐 → 0.5 기준 S곡선(f(1)=1)으로 수정(M2-math가 잡음)
- 이동한 모양이 원래 키프레임 번호를 덮어써 같은 프레임 키프레임 2개 → 서버가 검증 전에 기존 마스크를 지움. 순서 수정 + 서버는 검증 후 교체(M2-gui 시험 추가)
- 총 프레임 수를 컨테이너 길이로 계산해 1프레임 많음(300 vs 299) → 영상 스트림 nb_frames/duration 우선

### 성능
- 1920×1080 4:2:2 10bit 10초(299프레임), 타원 마스크 2키프레임, feather 40: **46초**(CPU), 출력 102MB(FFV1)

### 미실행·한계
- 실제 역광 인터뷰 원본 미확인(이 PC에 원본 없음)
- SAM 2 추적, 피부 색조 조정, RGB 파형 미구현

## 세션 2026-10-17 — M0 복구 GUI + M1 비교 화면

### 환경 (이 세션부터 다른 PC)
- Windows 11 Home, NVIDIA GeForce GTX 1660 SUPER (GPU 경로 미사용)
- Node v24.14.0, Shotcut 26.9.27(winget, 사용자 폴더 설치 `%LOCALAPPDATA%\Programs\Shotcut`)의 FFmpeg/ffprobe
- 외부 npm 패키지 없음, 네트워크 미사용

### 실행 명령
```
npm test                                   # 17 통과 / 0 실패 / 0 미실행
node cli/restoration-cli.mjs self-test     # 15 통과 / 0 실패 (엔진 점검만, HTTP 시험 제외)
```

### 추가된 시험
| ID | 내용 | 결과 | 측정값 |
|---|---|---|---|
| M1-preview | 미리듣기: 효과 OFF = 원음, 결과 + 제거 성분 = 원음, 구간 위치, 구간 밖 잡음 샘플 거부 | 통과 | OFF 결과·원음 **샘플 동일**, 제거 성분 전부 0, 합 오차 7.5e-9, 쉼 구간 잡음 −35.4 → −51.4 dB, 최대 이득 ≤ 1 |
| M0-gui | HTTP: inspect → new → save(상대 경로·확장자 거부) → open(SHA-256 확인) | 통과 | 저장·재열기 후 SHA-256 동일, 효과 기본 OFF |
| M1-gui | HTTP: 미구현 효과 켜기 거부, 범위 밖 값 거부(상태 유지), 미리듣기 WAV 3종, 렌더 + 보고서 + 제거 성분, 같은 출력 재렌더 거부 | 통과 | 원본 SHA-256 불변, OUTPUT_EXISTS |

### 브라우저 수동 확인 (합성 fixture 영상 12초, 앱 내장 브라우저)
- `/restore`에서 경로 입력 → 새 프로젝트: 메타데이터(mpeg2video Main, 320×180, 30000/1001 CFR, progressive, yuv420p 8bit, pcm_s24le 48kHz mono, 색공간 미기재 경고) + SHA-256 + "원본 확인됨" 표시
- 저장 → "저장됨" 표시, 프로젝트 JSON 생성
- 미리듣기(효과 OFF) → 파이프라인 "bypass". 음성 복구 켜기 + 강도 60 + 하이패스 80 → 자동 재미리듣기
- 파형 드래그(0.96초) → "선택 구간 → 잡음 샘플" → stationary-profile로 바뀜, 최대 이득 0.996
- 파형·스펙트로그램 캔버스 그려짐 확인(픽셀 수), 재생 버튼 실제 클릭으로 재생 진행(00:00:01:21), A/B 키 전환
- .mov 렌더: 영상 스트림 복사 + 음성 교체, 보고서·제거 성분 WAV 생성, "원본 변경 없음(SHA-256 동일)"
- 스크린샷은 창이 가려져 찍지 못했다(화면 배치는 사용자 확인 필요)

### 미실행·한계
- 실제 취재 원본으로 GUI 확인은 하지 않았다(이 PC에 P2 카드 없음)
- 청취 평가(음절 손상)는 사용자 확인 필요
- CI 미구성

## 세션 2026-10-16 — M0 골격 + M1 오디오 복구 엔진

### 환경
- Windows 11 Enterprise, Intel i7-4720HQ, GeForce GT 750M / Intel HD 4600 (GPU 경로 미사용)
- Node v24.22.0, FFmpeg/ffprobe n9.0.2-12-gc867e13549 (`C:\Program Files\Shotcut`)
- 외부 npm 패키지 없음, 네트워크 미사용

### 실행 명령
```
npm test                                   # node --test "tests/**/*.test.mjs"
node cli/restoration-cli.mjs self-test     # 같은 점검을 CLI로, JSON 출력
```

### 자동 테스트 결과: 14 통과 / 0 실패 / 0 미실행 (약 25초)
| ID | 내용 | 결과 | 측정값 |
|---|---|---|---|
| M0-tools | ffmpeg/ffprobe 탐지 | 통과 | Shotcut 동봉본 사용 |
| M0-inspect | 메타데이터(분수 FPS·필드·색공간·오디오) | 통과 | 30000/1001, progressive, COLOR_METADATA_MISSING 경고 정상 |
| T-08 | 프로젝트 저장·재열기 round-trip | 통과 | 필터·마스크·SHA-256 동일, 자리표시자 아님 |
| F-01 | 모든 효과 기본 OFF | 통과 | 4개 효과 enabled=false, strength 0 |
| T-01 | 효과 OFF 렌더 = 원본 동일 | 통과 | PCM 최대 차이 **0**, 원본 해시 불변. 효과 ON + 강도 0도 샘플 동일 |
| T-02 | 무음 → 새 신호 없음 | 통과 | 무음 입력 출력 피크 **0**, 잡음만 있는 입력 -35.4 → -41.8dB(증가 없음), 최대 이득 0.966 ≤ 1 |
| T-03 | 지속 잡음 감소 + 음성 보존 | 통과 | 아래 표 |
| T-03b | wet/dry·구간 바이패스 | 통과 | wet 50% = 0.5·처리+0.5·원음(오차 <1e-5), 바이패스 구간 = 원음 |
| T-04 | 립싱크 | 통과 | DSP 지연 **−5샘플(0.1ms)**, 영상 결합 후 −4샘플 (1프레임 = 1601샘플) |
| T-07 | 프레임 수·순서 | 통과 | 299 = 299, 영상 패킷 MD5 동일(스트림 복사) |
| T-09 | 렌더 취소 | 통과 | 출력·임시 파일 없음 |
| T-11 | 출력=원본 거부, 원본 변경 감지 | 통과 | OUTPUT_IS_SOURCE, SOURCE_CHANGED → 종료 코드 4 |
| T-14 | 지원하지 않는 입력 | 통과 | 종료 코드 3 |
| T-12/T-13 | 네트워크·생성형 정적 감사 | 통과 | 발견 0건 (engine/·cli/ 네트워크 모듈 0, 저장소 생성형 패턴 0) |

T-03 상세 (합성: 말소리 유사 신호 + 갈색/흰 잡음 + 60Hz 험, 10초. 잡음 측정은 음절 사이 쉼 구간)
| 설정 | 쉼 구간 잡음 | 음성 구간 레벨 | 잔여(출력−같은 필터 거친 원음) |
|---|---|---|---|
| 입력 | −35.5 dB | −22.4 dB | −35.4 dB |
| 프로파일 30 | −50.0 | −23.3 | −46.6 |
| 프로파일 60 | −53.0 | −23.5 | −46.3 |
| 프로파일 100 | −55.4 | −23.6 | −45.6 |
| 자동 30 / 60 / 100 | −46.9 / −47.9 / −48.9 | −23.0 / −23.1 / −23.2 | −45.5 / −45.7 / −45.8 |
- 깨끗한 원음 음성 레벨 −22.7dB 대비 처리 후 −23.6dB 이내(1dB 이내 보존).
- 테스트 수정 기록: 처음에는 잔여를 "출력 − 필터 안 거친 원음"으로 계산해 실패했다. 노치 고조파(120/180Hz)가 합성 음성의 기본음 대역을 깎아 생긴 차이였다. 기준을 "같은 하이패스·노치를 거친 원음"으로 고치고, 노치 고조파 사용 시 경고(NOTCH_SPEECH_OVERLAP)를 추가했다.

### 실제 원본 수동 확인 (P2 카드, 커밋하지 않음)
- 대상: `E:\CONTENTS\AUDIO\0003DL00.MXF` (AJ-HPX3100G ch1 인터뷰, 164.8초, 48kHz 24bit 모노)
- `inspect` → `new` → `validate` → `render`(효과 OFF) → `render`(strength 60, highpass 80Hz, 자동 잡음 추정, `--removed`) 모두 종료 코드 0
- 처리 시간 약 20초. 원본 SHA-256 처리 전후 **동일**(보고서 `unchanged: true`)
- 측정(astats): 잡음 바닥 −63.7 → −70.2 dB, 전체 RMS −34.5 → −34.7 dB(음성 유지), 제거 성분 RMS −37.6 dB
- 청취 평가(음절 손상 여부)는 아직 하지 않았다 → 사용자 확인 필요

### 생성 금지·원본 무결성 확인
- 스펙트럼 이득 상한 1(코드 강제, 위반 시 렌더 중단), 무음 → 무음 시험 통과, 정적 감사 0건
- 모든 렌더 후 원본 SHA-256 비교, 출력=원본 경로 거부 시험 통과

### 미실행·한계
- GUI 테스트 없음(엔진 GUI 연동 미구현)
- 실제 송출 시스템 인제스트 미검증, 잔향 억제 미구현, 대용량 청크 처리 미구현
