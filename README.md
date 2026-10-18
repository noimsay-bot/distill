# 뉴스 원본 편집기

JTBC 영상취재 원본(P2·스마트폰·고프로·오스모·드론)을 빠르게 정리하고 최대한 복구해 JTBC 인제스트 규격(XDCAM HD422 MPEG-2 50M MXF)으로 출력하는 도구.
편집·출력 엔진은 설치된 Shotcut(MLT/FFmpeg)을 그대로 쓰고, 이 저장소는 그 위의 보조 프로그램(Node.js, 외부 의존성 없음)이다.

## 복구 엔진·CLI (DEVELOPMENT_SPEC 기준, 비생성형)
```
npm test                                         # 자동 테스트 (합성 fixture)
node cli/restoration-cli.mjs inspect INPUT       # 미디어 정보 JSON
node cli/restoration-cli.mjs new INPUT --project P.json
node cli/restoration-cli.mjs validate P.json
node cli/restoration-cli.mjs render P.json --output OUT.wav --report R.json [--removed REMOVED.wav]
node cli/restoration-cli.mjs self-test
```
화면(`http://localhost:4310`): 기본은 **편집 모드**(모니터 하나 + 빈 + 컷편집 타임라인 V1/A1~A4 + 출력), 클립을 고르고 **복구**를 누르면 **복구 모드**(왼쪽 원본 | 오른쪽 복구, 도구마다 "자동 복구" 후 조정). FilmCraft 테마. Lumetri 스코프, BS.1770 라우드니스, 색상 범위 키 포함. 외부 저작물: `THIRD_PARTY_NOTICES.md`

복구 화면(같은 엔진): 서버 실행 후 `http://localhost:4310/restore` — 파일 열기·미디어 정보·원본 SHA-256 확인·프로젝트 저장/열기·음성 복구 미리듣기(원본/복구/제거된 성분 A/B, 파형·스펙트로그램)·인물 노출(수동 타원/다각형 마스크·키프레임)·영상 노이즈 감소·전역/영역별 화이트밸런스(회색 지점)·자이로 없는 영상 흔들림 보정, 프레임 원본/처리/분할 비교, 무손실 .mkv 렌더(병렬, `NRS_THREADS`)

흔들림 보정: **파일로 열기 → 미디어 열기…**에서 Windows 파일 선택창으로 영상을 고른 뒤 **흔들림 → 자동 복구**를 누른다. 저장한 복구 작업은 **프로젝트 열기…**에서 고른다. 분석이 끝나면 모드·평활 시간·최대 크롭을 조절하고 경로 그래프와 원본/처리 화면을 확인한다. 효과는 기본 OFF이며, 적용할 때 프로젝트를 저장하고 `.mkv`로 렌더한다. 새 픽셀 생성·테두리 채우기는 하지 않는다. 현재 VFR·회전 메타데이터·인터레이스 4:2:0은 지원하지 않는다.

명세: `DEVELOPMENT_SPEC.md`, `AGENTS.md`, `CLAUDE.md` / 진행: `docs/PROGRESS.md` / 결정: `docs/DECISIONS.md` / 시험: `docs/TEST_REPORT.md`

## 준비
1. Shotcut 설치 (`C:\Program Files\Shotcut`)
2. Node.js
3. 음성 복구 도구: `powershell -ExecutionPolicy Bypass -File tools\get-deep-filter.ps1`

## 실행
바탕화면 아이콘 "뉴스 원본 편집기" → `tools/launch.ps1`: 4310 포트의 예전 서버(node)를 끄고 이 폴더의 최신 코드로 서버를 다시 띄운 뒤 크롬으로 엽니다(서버 창은 최소화, 닫으면 종료).

`뉴스 원본 편집기.bat` → 브라우저에서 `http://localhost:4310`

## 구성
| 경로 | 내용 |
|---|---|
| `app/server.mjs` | 로컬 서버 (API, 분석·음성 복구 작업 대기열, Shotcut 실행) |
| `app/public/index.html`, `seq.js`, `restore.js`, `bin.js` | 화면(편집 모드: 모니터·컷편집 타임라인 / 복구 모드 / 빈·출력) |
| `app/lib/restore_api.mjs`, `restore_source.mjs` | 복구 API(engine/ 호출), 빈 샷 → 작업용 묶음 파일 |
| `engine/`, `cli/` | 비생성형 복구 엔진·CLI (GUI 독립) |
| `app/lib/library.mjs` | P2 + 일반 카메라 파일을 공통 샷 구조로 |
| `app/lib/p2.mjs` | P2 CONTENTS 파싱, 연결 클립 묶기 |
| `app/lib/analyzer.mjs` | 싱크/스케치, 흔들림, WB, 역광 분석 |
| `app/lib/voice.mjs` | DeepFilterNet3 음성 복구 |
| `app/lib/hdr.mjs` | HDR식 구역 노출 3D LUT |
| `app/lib/shotxml.mjs`, `project.mjs` | 샷·타임라인 MLT 생성, XDCAM 출력 |
| `tools/` | 비교 시험 스크립트, 도구 다운로드 |
| `research/` | DaVinci Resolve HDR·Voice Isolation 분석 요약(매뉴얼 기준) |
| `shotcut-patch/` | Shotcut 소스 직접 수정(C++) 버전 — 회사 백신 때문에 빌드 보류. `BASE_COMMIT.txt`의 커밋에 `git apply` |

자세한 사용법은 `사용설명서.md`, 개발 이력·설계는 `인수인계서.md`, `분석_및_개발계획.md`.
