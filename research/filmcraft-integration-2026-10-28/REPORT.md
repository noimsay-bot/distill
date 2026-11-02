# FilmCraft 엔진 재사용 구조 재검토 · 통합 실험 · 권고안 (2판 · 3판 정정)

- 2판 작성: 2026-10-28. Codex 검토 회신([REVIEW_CODEX.md](REVIEW_CODEX.md))을 반영하고 A′ 구조를 실제로 검증했다.
- 3판 정정: 2026-10-30. Codex 재검토([REVIEW_CODEX_2.md](REVIEW_CODEX_2.md)) S1~S6을 반영했다. 요지는 0-1절, 항목별 판정은 [REVIEW_RESPONSE_CLAUDE_2.md](REVIEW_RESPONSE_CLAUDE_2.md). 2판 원시 결과는 덮어쓰지 않고 재분류했다.
- 1판은 [REPORT_v1.md](REPORT_v1.md)에 바꾸지 않고 남겼다. 항목별 반영 내역은 [REVIEW_RESPONSE_CLAUDE.md](REVIEW_RESPONSE_CLAUDE.md)에 있다.
- 이 PC(1절 환경)에서 실제로 실행한 결과만 썼다. 다른 PC의 과거 측정값은 쓰지 않았다.
- 근거 수준은 세 가지로 적는다.
  - **[실행]** 이 PC에서 실제로 실행해 결과를 확인했다.
  - **[소스]** FilmCraft 소스를 읽어 확인했다(실행 안 함).
  - **[이전]** 이전 보고서(다른 PC·다른 판)의 값이다.
- A′ 실험 결과는 세 단계로 적는다.
  - **가능성 확인**: 소스로만 확인했다.
  - **빌드 성공**: 컴파일까지 됐다.
  - **실행 성공**: 실제로 화면에 표시하고 재생했다.

## 0. 결론 요약

1. **두 판단을 나눈다.** 지금 운영 경로는 그대로 쓴다(동의·유지). FilmCraft 재사용 여부는 **미결**로 되돌렸다. 1판의 "재사용 실익 없음"은 0.6.0 MCP/PNG 어댑터 측정을 FilmCraft 전체로 넓힌 것이었다(Codex R1·R2).
2. **1판 정정**: P2형 원본에서 나온 그림은 "엉뚱한 그림"이 아니라 **MEDIA UNREADABLE 안내 화면**이다. 프레임 응답은 성공이고 응답에는 읽기 불가 표시가 없으며, 요청 뒤 `media.status`가 unreadable로 바뀐다(0.6.0 직접 재현, 0.13.0 GUI에서도 같음). "디코드는 병목이 아니다"는 효과 ON 정지 프레임으로 한정했다. RGB 왕복 오차는 디코더 무죄의 증명이 아니다. 1판 자원 수치는 A·B가 섞인 값이었다.
3. **A′를 실제로 시험했다.** FilmCraft 0.13.0을 격리 환경에서 **빌드 성공**했다. FFmpeg 원래 평면(10bit 4:2:2 인터레이스 포함)과 기존 복구 결과(WB)를 바이트 동일로 FilmCraft GUI에 넣어 소스 모니터·단일 클립 타임라인에 표시하고 탐색·재생·내보내기까지 **실행 성공**했다(Y4M+WAV 파일 경계). A/V는 내보낸 파일에서 **시작 시각이 0인 시험 패턴으로만** 확인했다(0.02ms). 2판 검사기는 시작 PTS를 보지 못해 1ms 게이트 근거가 아니었고, PTS 기반 검사로 다시 판정해도 같은 출력은 원본 대비 변화 0ms다(0-1절). 무효화(파일 갱신)와 기존 MLT 방송 출력 연결도 실행했다.
4. **막힌 곳**: 공급자를 넣은 FilmCraft 재빌드는 rustc 프로세스 실행이 "액세스 거부(os error 5)"로 거부돼 **미실행**이다. **원인은 확인하지 못했다**(보안 프로그램은 후보 원인일 뿐, 차단 이벤트·정책 근거 없음). 그래서 사이드카 → 프로세스 안 공급자 경로는 Node 쪽만 실행했다(바이트 동일, 1080i 8bit 초당 43장, 10bit 4:2:2 초당 28장).
5. **측정 결과**(같은 PC·같은 파일·반복 중앙값):
   - 720p는 FilmCraft GUI에서 대체로 실시간 재생됐다.
   - **1080 방송 형식은 미리 푼 평면을 넘겨도 이 PC에서 실시간 재생이 안 됐다**(누락 32~58%, FilmCraft 렌더 단계 p95 0.35~0.55초). **조건: DX12 표시 + GPU 합성 초기화 실패 후 CPU 합성**(정식 27회 모두). 정상 GPU 합성의 성능 근거가 아니다.
   - FilmCraft 자체 MPEG-2 디코드는 XDCAM 탐색 7~40초로 여전히 느리다.
   - 기본 그래픽(Vulkan)에서는 프로그램 모니터가 실제 화면에 검게 나와 DX12로 다시 쟀다.
6. **권고**: 운영은 현재 경로 유지. 앱 코드 변경·`media_backend.mjs` 도입은 하지 않는다. A′는 "공급자 빌드 → 같은 측정"이라는 다음 PoC 한 단계가 남은 미결 후보다(10·11절).
7. 앱 코드·기존 테스트·사용자 서버·사용자 데이터는 바꾸지 않았다. 모든 원본 SHA-256은 전후 같다.

## 0-1. 3판 정정(Codex 재검토 S1~S6)

결론(운영 경로 유지, A′ 미결, 제품 코드 변경 보류)은 그대로다. 2판의 근거 중 여섯 가지를 고치고, 고칠 수 있는 검사·계약은 연구 하네스(`aprime/`) 안에서 실제로 고쳐 다시 실행했다.

| # | 2판에서 틀린 점 | 3판에서 한 일 | 결과 |
|---|---|---|---|
| S1 | A/V 검사(`avsync_check.mjs`)가 영상·음성을 각자 0부터 센 인덱스로 시각을 만들어 시작 PTS·편집 목록·중간 공백을 보지 못했다. "1ms 이하 보존" 근거가 아니었다 | 새 검사 `avsync_pts.mjs`: 디코드 프레임의 정수 PTS×time_base로 공통 시간축을 만들고, 음성은 연속 구간 시작 PTS + 누적 표본으로 시각을 잰다. 디코드 개수가 ffprobe와 다르면 판정하지 않고 실패. `--ref`로 원본 대비 변화도 본다. 대조 10건(`avsync_controls.mjs`) | **대조 10/10 기대대로**(원본·양쪽 0.5초 시작·AAC 편집 목록은 합격, 음성 ±120ms·+1.5ms·편집 목록 없는 AAC·중간 200ms 공백·삐 누락·0.1% 드리프트는 불합격). 2판 검사는 +120ms·+1.5ms·중간 공백·양쪽 0.5초를 모두 합격으로 냈다(마지막은 맞는 판정). 2판 FilmCraft 출력 3개는 새 검사로도 합격(원본 대비 변화 0ms) — 단 zero-offset 원본 한정 |
| S2 | 정식 DX12 GUI 27회가 모두 GPU 합성 초기화 실패(FXC D3DCompile 내부 오류) 뒤 **CPU 합성**이었는데 "GPU 모니터"로 적었다. `renderMs` p95는 최근 256작업의 작업자 시간이다 | `reclassify_gui.mjs`로 27개 결과를 회차별 전체 로그와 대조해 재분류(원시 결과는 그대로). `gui.mjs`·`gui_bench2.mjs`가 앞으로 시작 시 실제 합성 경로·초기화 오류를 결과에 남기고, `--require-gpu`면 CPU 합성일 때 측정을 멈춘다 | **27/27 CPU 합성, 27/27 FXC 오류**. 8절 재생 수치는 "DX12 표시 + CPU 합성" 조건의 관측으로 한정. 정상 GPU 경로 성능은 미검증 |
| S3 | "네트워크 기능을 부르지 않음 → 오프라인 [실행] 유지"라고 했지만 FilmCraft는 시작할 때마다 GitHub에 업데이트를 묻는다 | 소스 추적(`main.rs:257` → `updates_ui.rs` → craft-libs `updater.rs` `check_at_start`: 시작마다 HTTP, 실패만 경고 로그, 끄는 스위치 없음). `apply_aprime.sh` 5번 패치(`FILMCRAFT_NO_UPDATE_CHECK`)와, 그 스위치가 없는 실행 파일은 띄우지 않는 `gui.mjs` 사전 점검을 넣었다 | 회차별 로그로 **6회 실패 로그**(요청 한도), 나머지 21회도 요청했을 가능성이 높다. 오프라인 조건 **확인 실패**로 정정. 미디어 업로드 증거는 아님. 패치는 빌드 미실행이라 다음 GUI 실행은 패치 빌드 뒤에만 한다 |
| S4 | Node 공급자가 음성 시작 offset을 버리고(0.120초 음성을 0초부터) 프레임 수를 컨테이너 길이×fps로 냈다(300 대신 303). 음성 s16 강제, 별도 음성 미지원, Rust DF TC 계산 오류 | 공급자 계약: 미디어 시각 0 = 첫 영상 PTS, 프레임 수 = 실제 영상 PTS 개수(`videoTimestamps`), 음성은 첫 PTS 차이만큼 옮김(`audioTimeline`), 음성 f32, 음성 PTS 공백·비고정 간격 영상·별도 음성은 열 때 거부. DF 변환을 `timecode.mjs`로 옮김 | `sidecar_contract_check.mjs` **6/6**(300프레임, 첫 삐 0.021·120.021·−119.979ms, 중간 공백 거부). DF `01:00:00;00`(29.97) → 107892 등 10가지 확인. Rust 쪽은 여전히 미빌드 |
| S5 | MLT 출력 "2×1ch"가 원본 두 음성 보존처럼 읽혔지만 두 트랙 모두 첫 음성(440Hz)이었다 | 2판 예를 smoke test로 한정. `export_route_check.mjs`: 서로 다른 신호의 두 트랙을 스트림별 WAV로 꺼내(표본 그대로) 앱 규칙(음성 → CH1, 현장음 → CH2)으로 내보내고 트랙별 내용·시각을 대조 | 합성 P2형: CH1 440Hz·CH2 880Hz, 진폭 변화 0dB, 다른 신호 누설은 측정 하한 아래. 동기 2트랙 대조(in 20~299): 트랙별 삐 시각 오차 최대 0.021ms(9/9). 기존 smoke 출력은 두 트랙 모두 440Hz로 재확인. FilmCraft 쪽 채널 역할을 넘기는 통합은 미검증 |
| S6 | 요약·다음 작업에서 rustc 실행 거부를 보안 프로그램(V3) 차단으로 단정했다 | 확인된 사실만 남김: "프로세스 실행 거부(os error 5), 원인 미확인". 보안 프로그램은 후보 원인. 읽기 전용 진단 뒤 조치는 담당자 결정 | 보안 설정 변경·우회 실행·rustc 재실행은 하지 않았다 |

남은 제한: 지금 검증은 **CFR·내장 음성·PTS 공백 없음·zero-offset 출력**의 제한된 경우다. FilmCraft가 0이 아닌 시작 offset을 보존하는지, 실제 P2 별도 음성·24bit·44.1↔48kHz 경계, GPU 합성 성공 조건의 재생은 아직 실행하지 못했다. 원래 형식·PTS·다채널을 "그대로 넘긴다"는 넓은 표현은 쓰지 않는다.

## 1. 조사 범위·환경

| 항목 | 내용 |
|---|---|
| PC | Intel i7-4720HQ(4코어 8스레드), RAM 16GB, GeForce GT 750M + HD 4600, Windows 11 Enterprise. 보안 프로그램 AhnLab V3 실행 중 |
| 런타임·도구 | Node 24.22.0, Shotcut FFmpeg/ffprobe n9.0.2-12-gc867e13549, melt(Shotcut 동봉) |
| FilmCraft 설치본 | `C:\Program Files\FilmCraft` **0.6.0**(1판 실험·R3 재현에 사용) |
| FilmCraft 격리 빌드(2판 신규) | 소스 `github.com/storytold/filmcraft` 커밋 `176e6a9c585fd29e4b18d691663fe88a936c5b37`(0.13.0)을 `D:\filmcraft-aprime\src`에 받음. 공식 rustup-init 1.29.2로 Rust 1.99.1 `x86_64-pc-windows-gnu`를 `D:\filmcraft-aprime`에만 설치(시스템 PATH·레지스트리 변경 없음, 빌드 셸 안에서만 환경 변수). windows-gnu의 `dlltool`이 부르는 `as.exe`가 Rust 묶음에 없어 WinLibs 16.2.0 r2(GitHub 배포본, SHA-256 `53fb6773…00d2`)의 binutils를 같은 셸 PATH에만 추가. **release 프로필을 LTO 끔·codegen-units 16으로 바꿈**(공식은 thin LTO·codegen-units 1. 이 PC에서 반복 빌드 시간을 줄이려고. 실행 속도가 공식 배포본보다 다소 느릴 수 있다) |
| 빌드 결과 | **수정 없는 0.13.0 `filmcraft`(GUI)·`filmcraft-cli` 빌드 성공**, 33분 31초(`D:\filmcraft-aprime\build_vanilla_ok.log`). 실행 파일은 `D:\filmcraft-aprime\vanilla_bin\`에 보존 |
| A′ 공급자 재빌드 | **막힘**. FilmCraft에 공급자 크레이트를 넣은 뒤 다시 빌드하려 하자 rustc 실행이 "액세스가 거부되었습니다(os error 5)"로 거부되고, rustup 대리 실행 파일(cargo·rustc)도 멈췄다. 이미 빌드한 FilmCraft 실행 파일은 그대로 실행된다(시작 약 3.2초). 보안 프로그램 설정은 건드리지 않았다(7-1절) |
| 시험 자료 | ① 8분 H.264 MP4(1280×720p 29.97, AAC 2ch) ② 실제 XDCAM HD422 MXF(MPEG-2 4:2:2 1080i TFF, 모노 PCM 2트랙, 1,250프레임) ③ P2형 **합성** AVC-Intra MXF(1440×1080i TFF, H.264 High 4:2:2 Intra 10bit, SAR 4:3, 모노 PCM 2트랙, TC 01:00:00:00, 120프레임) ④ **A/V 동기 시험 파일**(2판 신규, 720p H.264 + PCM, 1.001초마다 흰 번쩍임 1프레임과 같은 표본 시각의 1kHz 삐 33ms, 10초) |
| 없는 자료 | 실제 Panasonic P2 카드(E: 드라이브 연결 안 됨) — 합성 파일로만 시험 |

## 1-1. 현재 앱의 실제 처리 경로

1판 1-1절의 표는 그대로 유효하다. 고친 점은 한 가지다.

- 1판은 "FilmCraft 코드는 한 줄도 실행되지 않는다"고 썼다.
- 정확히는 **현재 앱은 FilmCraft 엔진·바이너리를 실행하지 않는다.** 화면 배치와 일부 계산 방식(테마 색, BS.1770 필터 원형값, 스코프 표본 방식, HSL 키 계산)은 값·방식을 참고해 JavaScript로 다시 썼고, 출처는 `THIRD_PARTY_NOTICES.md`에 있다(C1).
- 재생은 브라우저 `<video>`이고, 브라우저가 못 여는 인터레이스·10bit·MXF 원본은 표시용 H.264를 다시 만든다(D-097·D-100).

## 2. FilmCraft 재사용 가능·불가능 부분(정정본)

1판 2절에서 바꾼 부분만 적는다.

| 영역 | 1판 표현 | 2판 정정 | 근거 |
|---|---|---|---|
| 빌드 | "이 PC에서 불가" | 격리 설치로 **빌드 성공**(수정 없는 0.13.0). 공급자를 넣은 재빌드는 rustc 실행 거부(원인 미확인)로 미실행 | [실행] |
| P2 AVC-Intra 디코드 | "FilmCraft는 판과 상관없이 못 연다" | **내장 소프트웨어 H.264 디코더**가 인터레이스·비420·비8bit를 거부한다(0.6.0·0.13.0). 외부 공급자(FFmpeg)로 원래 평면을 넘기면 0.13.0 GUI가 그대로 표시한다(7·8절) | [소스] `crates/h264/src/params.rs`, [실행] |
| 필드 순서 | "FilmCraft 프레임 구조에 필드 순서 없음" | 상위 `VideoFrame`·`VideoStreamInfo`에 구조화된 필드 순서가 없다. 저수준 MPEG-2 Picture에는 있다. Y4M 읽기는 `I` 매개변수를 해석하지 않는다 | [소스] `crates/frame/src/lib.rs:62`, `crates/codecs/src/y4m.rs` |
| 출력 | "MXF 출력 불가" | 내장 exporter는 프로그레시브 전용이고 MPEG-2 인코더가 없어 **MPEG-2 XDCAM 인터레이스 MXF를 내장 exporter로는 못 낸다**. 기존 MLT 출력에 소스·in/out을 넘기는 연결은 된다(7-7절) | [소스] `crates/export/src/format.rs`, [실행] |
| 외부 공급 경계 | 언급 없음 | `MediaSource` 트레잇, `MediaPool`의 열기 함수 목록(`openers` 공개 필드·`register_opener`)과 `insert`/`insert_file`, `SourceProvider`, `Session.media`가 외부에서 만든 소스를 받는다(6절) | [소스] |
| 재생·캐시·취소 | "GUI 계층에 있어 엔진만 가져오면 다시 만들어야 함" | 맞다. 그래서 A′는 **GUI·타임라인·재생 스케줄러까지 그대로 쓰고** 공급자만 바꾸는 구조로 잡았다 | [소스] |
| 생성형 기능 | 포먼트 TTS·광류 보간 항상 빌드 | 그대로 유효(C10). 이번 실행은 그 기능을 부르지 않았다(12절 명령 목록) | [소스] |

## 3. 구조안 비교(A′ 포함)

- **0** = 현재 유지.
- **A** = FilmCraft 앱 + 복구 효과를 FilmCraft 효과로 재작성.
- **B** = FilmCraft 엔진 모듈 직접 연결(FFI).
- **C** = FilmCraft 0.6.0 MCP 지속 세션 + 기존 FFmpeg/MLT(1판 실험).
- **C′** = 우리 쪽 미디어 백엔드 경계 + FFmpeg 기본, FilmCraft 선택(1판 권고).
- **A′** = FilmCraft GUI·타임라인·재생 + FFmpeg 공급자 + 기존 복구 엔진/결과 캐시 + 기존 MLT 출력(2판 신규).

| 항목 | 0 | A | B | C | C′ | A′ |
|---|---|---|---|---|---|---|
| 실제로 쓰는 FilmCraft | 없음 | 전체 | media·codecs·cache 라이브러리 | 0.6.0 CLI 디코더·캐시 | C와 같음(선택) | **GUI·타임라인·재생 스케줄러·캐시·오디오 시계·내보내기 외 기능**. 디코더·효과·방송 출력은 안 씀 |
| 새 연결 코드 | — | 복구 체인 Rust 재작성 | 바인딩 | MCP+PNG 변환 | 백엔드 경계 | 공급자 크레이트(약 280줄 Rust) + 엔진 기본 열기 목록 1줄 + 사이드카/결과 캐시(Node) + 타임라인 → MLT 변환 |
| 원본 평면 보존 | 그대로 | FilmCraft 디코더 | FilmCraft 디코더 | RGB 왕복(손실) | 기본 그대로 | **바이트 동일**(사이드카·Y4M·결과 캐시 [실행]) |
| P2·인터레이스·10bit 4:2:2 입력 | 됨 | 안 됨(슬레이트) | 안 됨 | 안 됨 | 기본 됨 | **됨(합성, 파일 경계)**, 필드 단위 표시는 없음 |
| MPEG-2 XDCAM MXF 출력 | 됨 | 안 됨 | 기존 유지 | 기존 유지 | 기존 유지 | 기존 MLT로 됨 [실행] |
| 복구 기능 유지 | 전부 | 재작성 필요 | 유지 | 유지 | 유지 | 유지(엔진 그대로 import). 효과 ON 실시간 재생은 안 됨(초당 10장) → 결과 캐시 필요 |
| 원본 탐색(1080, 이 PC) | 정지 프레임 0.3~0.44초, 재사용 1~2ms | — | — | XDCAM 13~17초 | 0과 같음 | Y4M 0.11~0.21초 표시 / 사이드카 공급 0.27~0.45초(표시 미포함) |
| 원본 연속 재생(1080, 이 PC) | 브라우저 + 프록시(준비 시간 필요) | XDCAM 사실상 멈춤 | 미측정 | 없음 | 0과 같음 | 프록시 없이 표시되나 **누락 32~58%**(FilmCraft 렌더 단계) |
| A/V 동기 | (재생 측정 없음) | 내보내기 0.02ms(zero-offset 패턴) | — | — | — | 내보내기 0.02ms(zero-offset 패턴, PTS 검사 재판정 합격), 재생 중 음성 부족 0 |
| 취소·전환·무효화 | 취소 3~6ms | — | — | 취소 명령 없음 | 0과 같음 | 사이드카 재연결 4~11ms, 파일 갱신·다시 잇기 동작 |
| 생성형 기능 | 없음 | TTS·광류 들어 있음 | 빼고 빌드 가능 | 설치본에 들어 있음 | 0과 같음 | **FilmCraft 빌드에 들어 있음 — 제거·차단 필요** |
| 빌드·배포 | 현재 | Rust 포크 | Rust·네이티브 모듈 | 설치본 판 고정 | C와 같음 | Rust 포크(작은 패치) + 이 PC에서 rustc 실행 거부(원인 미확인) |
| 되돌리기 | — | 어려움 | 쉬움 | 쉬움 | 쉬움 | 별도 앱이라 쉬움(현재 앱을 바꾸지 않음) |
| 이번 판정 | 운영 유지 | 버림 | 보류 | 버림(어댑터 비용·RGB 손실·슬레이트) | **보류**(경계만 만드는 것은 실익 없음) | **추가 PoC 필요(미결)** |

## 4. 1판 실험(E1~E12) — 정정한 항목

1판 4절의 표는 그대로 두고, 아래 다섯 항목만 고친다.

| # | 1판 | 2판 정정 |
|---|---|---|
| E6 | "오차는 디코더가 아니라 RGB 교환 탓" | **RGB 왕복 자체가 무손실이 아니다**는 것만 보였다. 디코더 원래 평면의 차이는 따로 떼어 보지 못했다(R5). FFmpeg 왕복 오차와 크기가 비슷하다는 것은 디코더가 같다는 증명이 아니다 |
| E7 | "성공으로 응답하고 원본과 무관한 그림(조용한 실패)" | **"MEDIA UNREADABLE" 안내 화면(슬레이트)**이다. 직접 재현(0.6.0, 격리 데이터 폴더): 열기 성공 → 내보내기 전 `media.status`=online → `file.exportFrame` 성공 응답(1440×1080 16bit, 응답에 읽기 불가 표시 없음) → 내보내기 뒤 `media.status`=**unreadable**. PNG에는 파일 이름과 "File ▸ Link Media… reconnects it"가 보인다(`aprime/out/r3/`). MAE 327은 슬레이트와 원본의 비교값이라 근거에서 뺐다 |
| E10 | "FFmpeg 프레임을 FilmCraft에 직접 넣기 불가" | **0.6.0 설치본의 CLI·MCP 기준으로만** 맞다. 0.13.0 소스에는 외부 공급 경계가 있고(6절), 파일 경계(Y4M)로는 0.13.0 GUI에 실제로 넣었다(7절) |
| E11 | "FilmCraft는 취소 명령이 없음" | **MCP 직렬 요청에 취소 명령이 없다**는 뜻이다. 엔진·GUI에는 협력 취소(`media/cancel.rs`)와 재생 작업자 취소가 있다. 1판의 "파일 전환 5.7초"는 같은 파일 재열기 대기였다 |
| 성능 표 | "같은 조건" | "현재 앱 경로 대 0.6.0 MCP/PNG 실험 어댑터"로 한정(5절) |

## 5. 1판 측정의 범위 한정(현재 앱 경로 대 0.6.0 MCP/PNG 어댑터)

1판 5절의 수치는 다시 재지 않았고, 아래 조건의 값으로만 읽는다.

- **A** = 현재 앱 정지 프레임 경로(`createFramePreviewClient`, 지속 디코더 + **결과 캐시**, 표시 PNG **960폭**).
- **B** = FilmCraft **0.6.0 설치본 MCP** 세션에서 **원본 크기 PNG 파일 내보내기** → 읽기 → RGB→Y'CbCr 변환 → 우리 복구 체인. **결과 캐시 없음.**
- 그래서 "반복 3ms 대 573ms", "4ms 대 10,474ms"는 엔진끼리 같은 캐시 조건 비교가 아니다(R2). B의 효과 ON 반복이 느린 것은 디코드가 아니라 결과 캐시가 없어 이미 얻은 프레임을 다시 복구했기 때문이다.
- XDCAM 중간·끝 탐색이 A보다 36~40배 느렸다는 값은 **그 어댑터 경로**의 수치다. 네이티브 GUI 수치는 8절에 따로 있다.
- 효과 OFF MP4 중간 탐색은 361ms 중 디코드 318ms(88%), 끝 탐색 345ms 중 319ms(92%)다. **효과 OFF 탐색에서는 디코드·탐색이 큰 몫이다**(R4). "디코드는 병목이 아니다"는 효과 ON 정지 프레임(복구 계산 지배)으로 한정한다.
- `ffmpeg_rawpipe`는 JS 파이프로 받지 않고 `NUL`에 쓴 값이다(정확한 이름: raw→NUL). 프록시 첫 512KB 도달 시간은 첫 화면·첫 소리 시간이 아니다.
- 자원 행(“Node 407MB, CPU 73.7초” 등)은 **A·B를 같이 돌린 공통 호스트 Node의 누적·최대값**이다(R6). 경로별 자원은 8절에 별도 프로세스로 다시 쟀다.

## 6. A′ 구조 — 설계와 소스 확인

A′는 "FilmCraft의 재생·타임라인·캐시·스케줄러를 실제로 쓰고, 미디어 공급·복구·방송 출력은 기존 경로"다. 화면 모방이나 디코더만 바꾸는 것이 아니다.

```
기존 프로젝트 JSON·원본 참조(바꾸지 않음)
  → 지속 FFmpeg 공급자(우리 DecoderSession: 원래 픽셀 형식 raw 파이프)
  → Y'CbCr 평면 + PTS + PAR + 색 정보(+ 필드 순서·TC는 옆 메타데이터)
  → (효과 OFF) 그대로 / (효과 ON) 기존 복구 엔진 결과, 또는 검증된 결과 캐시
  → FilmCraft MediaSource → MediaPool → 소스 모니터·타임라인·재생 스케줄러·오디오 시계
  → 타임라인의 소스·in/out → 기존 MLT/FFmpeg 방송 출력(MPEG-2 XDCAM MXF)
```

### 6-1. 소스에서 확인한 경계 [소스, 커밋 176e6a9]

| 경계 | 위치 | 확인한 내용 | A′에서의 의미 |
|---|---|---|---|
| `MediaSource` | `crates/media/src/lib.rs:211` | `info()`, `video_frame(FrameRequest{time: Tick, scale})`, `audio(start, frames, sample_rate)`, `audio_stream(stream, …)` | 공급자가 구현할 트레잇. 프레임은 시각(Tick, 1초=254,016,000,000)으로 요청된다 |
| `VideoFrame`·`PixelData` | `crates/frame/src/lib.rs:50,62` | `PixelData::Yuv8{planes, chroma, alpha}`·`Yuv16{planes, chroma, bits, alpha}`, `color: ColorInfo{matrix, transfer, primaries, range}`, `par`, `pts` | 10bit 4:2:2를 RGB로 바꾸지 않고 넘길 수 있다. 필드 순서 필드는 없다 |
| `MediaInfo` | `crates/media/src/lib.rs` | `video: VideoStreamInfo{frame_rate, par, pixel_format(문자열), color, …}`, `audio_streams: Vec<…>`(스트림별), `start_timecode`(프레임 수) | 모노 다채널을 스트림별로 둘 수 있다. TC를 넘길 자리가 있다 |
| `MediaPool` 열기 함수 | `crates/engine/src/media_pool.rs:58,73,149` | `openers`(공개 필드)·`register_opener`. 기본값은 `filmcraft_codecs::openers()` | 공급자를 열기 함수로 등록하면 가져오기·다시 열기·다시 잇기 모두 같은 길을 탄다. 기본 GUI 앱에 끼우려면 엔진 기본값에 한 줄을 더하는 패치가 필요했다(`D:\filmcraft-aprime\aprime_patch.diff`, 8줄) |
| `insert`·`insert_file` | `media_pool.rs:154,164` | `insert_file`은 소스를 `UnsupportedAsSlate`로 감싸 지원하지 않는 프레임을 슬레이트로 바꾸고 상태를 unreadable로 기록(`:509`) | 공급자는 거부를 오류 코드로 분명히 돌려줘야 하고, 복구 입력 쪽은 슬레이트를 받아들이지 않게 상태를 함께 봐야 한다(9절) |
| `SourceProvider` | `crates/render/src/lib.rs:49` | 렌더가 클립의 소스를 얻는 트레잇 | 내보내기·프레임 렌더도 같은 공급자를 쓴다 |
| `Session.media` | `crates/engine/src/lib.rs:441` | `pub media: Arc<MediaPool>` | 세션 밖에서 공급자를 꽂을 수 있다 |
| 협력 취소 | `crates/media/src/cancel.rs:87,95` | `with_cancel(&Arc<AtomicBool>, f)`, `cancelled()`(스레드별) | 공급자가 긴 디코드 중 `cancelled()`를 보고 멈출 수 있다(작성한 공급자는 20ms마다 확인하고 연결을 끊는다) |
| 프레임 작업자 | `crates/ui-egui/src/frames.rs:499` | 작업자 수 = CPU 수를 2~6으로 제한, 미리 가져오기·바이트 상한 캐시 | 이 PC에서 6개 |
| 오디오 주 시계 | `apps/filmcraft/src/audio.rs` | cpal 출력이 재생 주 시계, 재생 표본 수(`played`)로 화면을 맞춤 | 음성은 공급자의 `audio_stream`에서 표본 정확하게 와야 한다 |
| 파일 변경 갱신 | `crates/engine/src/media_watch.rs:63` | `media.refreshChanged`: 크기·수정 시각이 바뀐 파일을 다시 열어 소스를 바꿔 끼움 | 결과 캐시를 다시 만들었을 때의 무효화 수단 |
| 다시 잇기 | `crates/engine/src/relink.rs:406` | `media.relink{item, path, force}` | 새 결과 파일로 바꿔 잇는 수단 |

이 경계가 있다는 것은 **통합 성공이 아니다**. 반대로 `EffectKind`가 닫혀 있거나 내장 디코더가 P2를 못 연다는 것도 A′가 불가능하다는 뜻이 아니다. A′는 FilmCraft 효과를 쓰지 않고, 복구는 공급자 앞에서 끝낸다.

### 6-2. 기존 복구 결과를 넘기는 네 가지 방법

| 방법 | 복사·변환 | 취소 | 수명 | 메모리 상한 | 이번 상태 |
|---|---|---|---|---|---|
| **(1) 지속 Node DSP 사이드카**(`aprime/sidecar.mjs`) | ffmpeg 파이프 → Node 버퍼(원래 평면) → 복구 체인 → TCP 127.0.0.1 한 번 → FilmCraft `Vec<u8>`/`Vec<u16>`. RGB 변환 없음. 1080i 10bit 4:2:2 한 장 6.2MB를 루프백으로 복사 | 연결마다 AbortController. FilmCraft 쪽은 `cancelled()`를 20ms마다 보고 연결을 끊음 → 사이드카가 그 연결 작업을 멈춤 | 사이드카 1개 프로세스, 표준입력이 닫히면 종료. 원본별 핸들·디코더 세션 | `APRIME_CACHE_MB`(기본 768MB) 바이트 LRU, 원본·결과 프레임 공유 | Node 쪽 **실행 성공**(원래 평면 바이트 동일, 8-3절 시간). FilmCraft 쪽 공급자 크레이트는 소스 작성까지(**재빌드 차단으로 빌드 미실행**). 효과 ON 계산은 Node 주 스레드에서 돌아 다른 연결을 막는다(실험 한계) |
| **(2) 결과 파일·프레임 캐시**(`make_result_cache.mjs`) | 복구 결과를 무손실 FFV1 MKV로 한 번 씀. FilmCraft가 그 파일을 원본처럼 읽음(이번에는 FFV1을 못 읽어 Y4M로 한 번 더 풂) | 만드는 동안만 취소 대상. 재생 중엔 일반 파일 | 설정(효과 값·마스크)의 해시로 파일 이름을 정함. 설정이 바뀌면 새 파일 → `media.relink` 또는 같은 경로 덮어쓰기 + `media.refreshChanged` | 디스크(720p 10초 FFV1 1.5MB, Y4M 415MB). FilmCraft 쪽은 자체 캐시 상한 | **실행 성공**(바이트 동일 확인, FilmCraft 0.13.0 GUI에서 재생·내보내기). 효과 값을 바꿀 때마다 구간 전체를 다시 계산해야 한다 |
| **(3) 원시 버퍼 IPC·공유 메모리** | 공유 메모리면 복사 0~1회. 같은 PC 안 두 프로세스가 링 버퍼 공유 | 슬롯 단위 세대 번호로 취소 | 별도 수명 관리(프로세스 하나가 죽으면 정리) | 링 크기로 고정 | **가능성 확인만**. Node에 표준 공유 메모리 API가 없어 네이티브 애드온이 필요. (1)에서 IPC 비용이 실제로 문제인지 먼저 재야 한다 |
| **(4) Rust 재작성** | 프로세스 안, 복사 최소 | FilmCraft 취소 그대로 | FilmCraft와 같음 | FilmCraft 캐시와 같음 | **전제로 삼지 않음**. 복구 체인 전체(노출·잡음·WB·흔들림·음성)를 옮겨야 하고 결과 재현성을 다시 검증해야 한다. A′의 필수 조건이 아니다 |

## 7. A′ 실험 결과

### 7-1. 빌드 단계와 막힌 곳

| 단계 | 결과 | 근거 |
|---|---|---|
| Rust 격리 설치(rustup-init 1.29.2, Rust 1.99.1 windows-gnu) | **성공**. bash에서는 첫 실행이 28초 뒤 "Permission denied"로 실패, PowerShell에서 다시 실행해 40초에 설치(보안 프로그램 검사 지연으로 보임) | `D:\filmcraft-aprime\rustup` |
| `dlltool`·`as` 부족 | Rust 묶음에 `as.exe`가 없어 raw-dylib 링크 단계 실패 → msys2 저장소는 시간 초과 → WinLibs 16.2.0 r2(GitHub 배포, 2026-09-29 게시)를 받아 빌드 셸 PATH에만 추가 | `build_vanilla_try*.log` |
| 수정 없는 FilmCraft 0.13.0 빌드 | **빌드 성공**, 33분 31초, `--locked` | `build_vanilla_ok.log` |
| A′ 공급자 적용(엔진 기본 열기 목록에 1줄, 가져오기 확장자에 `ffsrc` 1개, 작업공간에 크레이트 1개) | 소스 적용 완료(`aprime_patch.diff`, 8줄 추가·2줄 삭제) | `D:\filmcraft-aprime\apply_aprime.sh` |
| A′ 공급자 포함 재빌드 | **막힘**. ① PowerShell 백그라운드 실행에서 출력 전환 오류로 cargo가 돌지 않음(363초 뒤 실패) ② bash로 다시 실행하자 rustup 대리 실행 파일(`cargo`·`rustc`)이 0% CPU로 멈춤(`cargo --version`도 4분 넘게 응답 없음) ③ 툴체인 실행 파일을 직접 부르자 `cargo`는 동작하지만 `rustc -vV`가 **"액세스가 거부되었습니다(os error 5)"** | `build_aprime.log`, `build_probe.log` |
| 판단 | 앞의 빌드에서는 같은 rustc가 정상 실행됐으므로 도구 자체 문제는 아니다. 실행 중인 보안 프로그램(AhnLab V3)의 실행 차단으로 보이나 **원인은 확인하지 못했다**. 지시대로 우회(복사본 실행·설정 변경)하지 않고 여기서 멈췄다. 이것은 "미실행"이지 "구조적으로 불가능"이 아니다 | — |

### 7-2. 시도 1~7

| # | 시도 | 결과 표기 | 내용 |
|---|---|---|---|
| 1 | FFmpeg 원본 프레임·메타데이터 → FilmCraft 공급자 | **Node 쪽 실행 성공 / FilmCraft 쪽 빌드 미실행**. 파일 경계 변형 **실행 성공** | (가) 사이드카(`aprime/sidecar.mjs`): 우리 `DecoderSession`으로 읽은 원래 평면을 TCP로 넘김. 합성 P2형 0·60·119·1번 프레임이 현재 엔진 `decodeFrames`와 **바이트 동일**(yuv422p10le, 6,220,800바이트). 정보에 필드 tt·PAR 4:3·TC 01:00:00:00·모노 2스트림이 실린다. (나) FilmCraft 쪽 공급자(`D:\filmcraft-aprime\aprime-ffsrc-staging` → `crates/aprime-ffsrc`): `MediaSource` 구현, Yuv8/Yuv16, 색 표기 없는 원본은 manifest의 표시용 가정이 있어야 열기, HDR 거부, 협력 취소 → 재빌드 차단으로 컴파일 못 함. (다) 같은 평면을 Y4M(무압축)+WAV로 씀: 4개 원본 모두 프레임 바이트 동일 확인(처음·중간·끝) |
| 2 | 소스 모니터·단일 클립 타임라인 표시 | **실행 성공**(파일 경계·FilmCraft 자체 디코드) | FilmCraft 0.13.0 GUI(격리 데이터 폴더, `--control`)에서 가져오기 → `source.open` → `file.newSequenceFromClip` → WAV를 오디오 트랙에 따로 배치. 소스 모니터·프로그램 모니터가 실제 화면에 그려진 것을 OS 화면 캡처로 확인(`--graphics dx12` — 표시는 DX12였지만 **GPU 합성은 compute shader 컴파일(FXC D3DCompile) 내부 오류로 초기화에 실패해 CPU 합성**으로 그렸다, 0-1절). **기본 그래픽(Vulkan, GT 750M)에서는 프로그램 모니터가 실제 화면에서 검게 나왔다**(소스 모니터는 정상, 프레임 번호 카운터는 움직임) — 이 회차 측정은 표시 근거에서 뺐다 |
| 3 | 처음·중간·끝 탐색, 짧은 연속 재생 | **실행 성공** | 8-1절. 탐색 시간 = `playhead.set`부터 `perf.stats.monitor.frame`이 그 프레임이 될 때까지. 재생 10초 동안 표시·누락 프레임, 음성 부족 횟수 |
| 4 | 기존 효과 하나의 실제 결과를 같은 경계로 | **실행 성공**(결과 파일 방법) | WB +20(BT.709 간주)을 사이드카 `restored` 모드로 계산 → 무손실 FFV1 MKV(`make_result_cache.mjs`) → Y4M → FilmCraft. 결과 바이트가 사이드카 결과와 동일(0·150·299). **1차 시도는 불일치**였다: FFmpeg가 입력·출력 색 표기 차이 때문에 몰래 색 변환을 끼워 흰 번쩍임 Y 235→231이 됐다. 입력에도 같은 색 표기를 주어 고쳤다(`out/rescache/failed_v1/`에 보관). 결과 파일 만들기는 720p 300프레임 41.6초(프레임당 139ms, 그중 복구 계산 35.8초) |
| 5 | 음성 연결·A/V 동기 | **실행 성공(내보내기 기준)** | 동기 시험 파일(원본·복구 결과)을 FilmCraft 타임라인에 놓고 내장 H.264+AAC로 내보낸 뒤 번쩍임·삐 시각 차: 10/10, 최대 0.02ms(8-2절). **시작 시각이 0인 패턴 한정**: 2판 검사기는 두 스트림을 각각 0부터 세어 +120ms 지연 대조 파일도 0.02ms로 보고했다. PTS 기반 `avsync_pts.mjs`로 다시 판정해 원본 대비 변화 0ms(0-1절). 재생 중 음성 부족 0회는 정렬의 증거가 아니다. 출력 장치에서 실제로 나는 소리와 화면의 차이는 재지 않았다 |
| 6 | 취소·파일 전환·캐시 무효화 | **일부 실행 성공** | 파일 전환: 다른 원본(Y4M)을 가져와 새 시퀀스 첫 표시까지 121ms(시험 회차 1번, 기본 그래픽 — 반복 측정 아님). 무효화: 같은 경로를 다른 결과로 덮어쓰고 `media.refreshChanged` → `{refreshed:[1]}`, 같은 프레임(150)의 내보낸 그림이 바뀜(`png_changed: true`). 다만 **한 번은 Windows에서 FilmCraft가 연 파일 덮어쓰기가 실패**("UNKNOWN") — 그 경우 `media.relink`로 새 결과 파일에 다시 잇는 길을 넣었다. 사이드카 취소(연결 끊기 → 작업 중단)는 Node 쪽에서만 시험(8-3절) |
| 7 | 타임라인 소스·in/out → 기존 방송 출력 | **실행 성공(수동 in/out, 클립 1개)** | `aprime/export_bridge.mjs`: 기존 `shotXml` → `exportXdcam`(melt) → `finalizeMxf` → `verifyExport`. 합성 P2형 30~89프레임 → MPEG-2 4:2:2 1920×1080 tff 29.97, 60프레임, 2×1ch PCM, verifyExport 17항목 모두 ok, 원본 불변. **단 두 트랙 모두 원본 첫 음성(440Hz)이고 둘째 음성(880Hz)은 없다** — 첫 음성만 현장음으로 넣은 매핑이라 이 예는 **수동 in/out·첫 음성 복제의 기존 출력 smoke test**다. 채널별 내용·타이밍 보존은 3판 `export_route_check.mjs`로 따로 확인했다(0-1절). in/out은 손으로 넣었고 FilmCraft `sequence.inspect` 결과에서 자동으로 읽는 연결은 아직 없다 |

### 7-3. P2(합성)와 출력

- **FilmCraft 자체 디코드(0.13.0 GUI)**: 열기는 되지만 `media.status`=unreadable, 소스·프로그램 모니터에 MEDIA UNREADABLE 슬레이트. 재생 카운터는 정상처럼 늘어난다 — "재생 성공"으로 세면 안 된다.
- **FFmpeg 공급(Y4M 경계)**: 원래 10bit 4:2:2 평면 바이트 동일, PAR 4:3을 16:9로 표시, 모노 2트랙을 각각의 오디오 트랙에 따로 둠. 필드 순서는 FilmCraft가 쓰지 않는다(짠 프레임 그대로 표시).
- **출력**: FilmCraft exporter는 쓰지 않았다(MPEG-2·인터레이스 불가). 기존 MLT 경로로 위 7번처럼 낸다.

## 8. 공정 측정

### 8-0. 측정 조건

- 같은 PC(1절), 같은 원본 파일, 같은 효과 설정(WB +20, 색 표기 없는 원본은 BT.709 간주), 2026-10-28 13:00~13:25 KST(빌드·인코딩이 돌지 않을 때만 — `bench_runner.mjs`가 cargo·rustc·melt가 있으면 시작하지 않는다). 사용자 서버(PID 18452)는 켜진 채 건드리지 않았다.
- 회차마다 **새 프로세스**로 띄우고(차가운 시작 같게), 조건 순서를 회차마다 뒤집어 번갈아 돌렸다. 현재 앱·사이드카 5회, FilmCraft GUI 3회. 값은 **중앙값 [최소–최대]**.
- **처음 요청과 재사용을 나눴다**: "중간 다시"는 같은 프레임 재요청(결과 캐시·디코더 캐시 적중), "중간+1"은 이웃 프레임(디코더 이어 읽기).
- **표시 경로가 다르다**(같게 만들 수 없어 그대로 적는다):
  - 현재 앱 = 정지 프레임 작업자가 **960폭 PNG**를 만들 때까지(브라우저에 그리는 시간 제외).
  - FilmCraft GUI = `playhead.set`부터 **프로그램 모니터가 그 프레임을 표시**했다고 보고할 때까지(`perf.stats.monitor`, ½ 해상도, `--graphics dx12`, 1600×1000 창). **27회 모두 GPU 합성 초기화 실패 → CPU 합성**(`aprime/out/gui_reclass.json`). 제어 채널 왕복과 10ms 폴링 간격이 들어 있다.
  - 사이드카 = FilmCraft 공급자가 할 요청을 Node 클라이언트가 보내 **원래 평면 전체를 받을 때까지**(표시 없음).
- Y4M 경계는 FFmpeg가 **미리 풀어 둔** 평면을 읽는다. 그래서 탐색 값에 디코드 비용이 거의 없다(디코드 비용은 파일 만들기로 옮겨 감: XDCAM 300프레임 3.6초, 합성 P2형 120프레임 2.3초, 720p 300프레임 0.9~1.2초). 사이드카 경로의 실제 탐색 비용은 8-3절 사이드카 값이 더 가깝다.
- 무효로 돌린 회차(보관만): ① FilmCraft 기본 그래픽(Vulkan, GT 750M)에서 프로그램 모니터가 실제 화면에 검게 나온 27회(`aprime/out/bench/vulkan_program_black/`) ② 다른 측정과 겹친 현재 앱 회차(`aborted_overlap/`) ③ 시험 클라이언트 수신 버퍼가 제곱 비용이던 사이드카 회차(`client_quadratic/`).

### 8-1. 탐색·연속 재생(ms, 효과 OFF)

| 원본 | 경로 | 첫 표시(처음) | 중간 탐색 | 끝 탐색 | 중간 다시 | 중간+1 | 10초 재생 표시/누락(회차별) | 음성 부족 |
|---|---|---|---|---|---|---|---|---|
| MP4 720p 8분 | 현재 앱 정지 프레임 | 736 [649–1104] | 383 [379–507] | 339 [297–484] | **1.9** | — | (브라우저 `<video>`가 원본 그대로 재생 — 이번에 재지 않음) | — |
| | FilmCraft 자체(HW H.264) | 83 | 485 [362–657] | 114 [102–157] | 51 | 190 | 238/22, 249/7, 147/107 | 0 |
| | A′ Y4M 구간(300프레임) | 52 | 119 [107–127] | 130 | 67 | 122 | 244/5, 260/4, 154/105 | 0 |
| XDCAM 1080i MXF | 현재 앱 정지 프레임 | 806 [627–937] | 317 [246–355] | 295 [208–315] | **1.6** | — | (재생 전 표시용 H.264 다시 인코딩 필요: 1판 단일 측정 전체 27.1초) | — |
| | FilmCraft 자체(MPEG-2 소프트웨어) | 4,067 | **18,969** [17,385–40,261] | 9,348 [6,794–13,704] | 75 | 9,107 | **6/252, 4/236, 5/243** | 0 |
| | A′ Y4M 구간(300프레임) | 99 | 137 [111–210] | 137 | 68 | 158 | 74/175, 79/169, 108/144 | 23, 0, 0 |
| 합성 P2형 1080i 10bit 4:2:2 | 현재 앱 정지 프레임 | 1,054 [816–1265] | 443 [347–502] | 384 [285–411] | **1.2** | — | (재생 전 H.264 다시 인코딩: 1판 3.8초) | — |
| | FilmCraft 자체 | 51 | 133 | 184 | 58 | 121 | 101/19, 119/1, 68/52 — **화면은 MEDIA UNREADABLE 슬레이트**(`media.status`=unreadable) | 0 |
| | A′ Y4M(120프레임 전체) | 50 | 137 [112–148] | 147 | 50 | 122 | 73/47, 82/38, 63/57(120프레임 중) | 0 |
| A/V 시험 720p | 현재 앱 정지 프레임 | 766 | 243 | 245 | 0.9 | — | — | — |
| | FilmCraft 자체 | 54 | 121 | 228 | 52 | 131 | 61/192, 247/5, 237/3 | 0 |
| | A′ Y4M 원본 | 54 | 135 | 118 | 49 | 119 | 260/9, 255/3, 158/106 | 0 |
| | A′ Y4M **복구 결과(WB)** | 57 | 130 | 143 | 70 | 121 | 197/27, 245/13, 149/105 | 0 |

- 10초 재생의 기대 표시 수는 약 300장이다(시작 지연 약 0.8초 포함, 합성 P2형은 120프레임 전체).
- 720p는 대부분 회차에서 실시간에 가깝다(누락 1~3%). 다만 조건마다 한 회차씩 누락이 100장 안팎으로 튀었다(같은 회차에서 UI 갱신 12~16fps). 원인은 확인하지 못했다.
- **1080 방송 형식은 미리 푼 평면을 넘겨도 실시간 재생이 안 됐다.** XDCAM 구간 누락 48~58%, 합성 P2형 32~48%. FilmCraft 통계로 보면 원본 읽기(`decodeMs` p95 34~52ms)가 아니라 **렌더 단계(`renderMs` p95 348~552ms)**가 느렸다. 이 PC(GT 750M)에서 **DX12 표시 + CPU 합성(GPU 합성 초기화 실패)** 조건의 값이다. `renderMs`는 FilmCraft가 **최근 256개 작업**(앞선 탐색·미리 읽기·취소 포함)으로 낸 작업자 시간(원본 요청 시간 제외)이라 10초 재생 구간만의 값도, GPU 처리 시간도 아니다. GPU를 바꾸면 해결된다는 추론의 근거도 아니다. 결과 JSON의 `frames` 통계는 재생 전후 차이가 아니라 끝 시점 값이다.
- FilmCraft 자체 MPEG-2(XDCAM)는 탐색 7~40초, 재생은 사실상 멈춤(250장 중 4~6장 표시)이다. 1판의 0.6.0 MCP 결과(13~17초)보다 나아지지 않았다.

### 8-2. A/V 동기(번쩍임·삐, 내보내기 기준)

| 경로 | 번쩍임/삐 | 차이(삐−번쩍임) 최대 |
|---|---|---|
| 시험 파일 자체(기준) | 10/10 | 0.02ms |
| FilmCraft 자체 → 타임라인 → 내장 H.264+AAC 내보내기 | 10/10(3회) | 0.02ms |
| A′ Y4M 원본 + WAV 별도 트랙 → 내보내기 | 10/10(3회) | 0.02ms |
| A′ Y4M **복구 결과** + WAV → 내보내기 | 10/10(3회) | 0.02ms |

- 위 값은 2판 검사기(`avsync_check.mjs`) 값이다. 이 검사기는 두 스트림을 각각 0부터 센 인덱스로 시각을 만들어 **시작 PTS 차이·중간 공백을 보지 못한다**(Codex S1, 3판 대조에서 +120ms·+1.5ms·중간 200ms 공백을 모두 합격 처리). 그래서 이 표는 "zero-offset 시험 패턴에서 디코드 배열의 상대 사건이 겹쳤다"는 관측값으로만 쓴다.
- 3판 PTS 기반 재판정(`avsync_pts.mjs --ref 원 시험 파일`): 세 출력 모두 합격 — 시작 차 0, 음성 PTS 공백 0, 번쩍임/삐 10/10, 최대 0.021ms, 원본 대비 변화 0ms. 원본 자체가 zero-offset이라 **FilmCraft가 0이 아닌 시작 offset을 보존하는지는 시험하지 않았다**.

출력 장치에서 실제로 나는 소리와 화면의 차이는 재지 않았다(오디오 출력 캡처 수단 없음). 재생 중 FilmCraft 오디오 통계의 음성 부족은 XDCAM Y4M 한 회차 23회 말고는 0이었다.

### 8-3. 사이드카 공급자 쪽(표시 없음, 5회 중앙값)

| 원본 | 열기 | 처음 | 중간 탐색 | 끝 탐색 | 중간 다시 | 중간+1 | 이어 읽기(프레임/초) | 음성 1초 | 취소 후 재연결 |
|---|---|---|---|---|---|---|---|---|---|
| MP4 720p | 2,037 | 240 | 382 | 388 | 5.3 | 4.8 | 108 (95–129) | 16 | 11 |
| XDCAM 1080i | 1,018 | 255 | 269 | 198 | 25 | 12 | 43 (38–45) | 9 | 8 |
| 합성 P2형 10bit | 1,340 | 425 | 454 | 322 | 30 | 32 | **28 (23–30)** | 11 | 9 |
| A/V 720p 원본 | 697 | 188 | 218 | 184 | 5.2 | 4.7 | 134 (110–143) | 9 | 7 |
| A/V 720p **복구(WB)** | 768 | 410 | 418 | 314 | 4.2 | 123 | **10 (8–12)** | 9 | 4 |

- 위 표는 **2판 공급자**로 잰 값이다. 열기에는 모든 음성 스트림을 한 번에 s16으로 디코드하는 시간이 들어 있다(실험 단순화 — 8분 MP4가 2초인 이유). 3판 공급자는 f32 디코드와 영상·음성 시간축 검사(`videoTimestamps`·`audioTimeline`)를 더해 열기가 더 걸린다 — 다시 재지 않았다.
- 원본 모드 이어 읽기는 XDCAM 1080i 8bit에서 실시간(29.97)을 넘고, 합성 P2형 10bit 4:2:2는 **실시간에 조금 못 미친다**(요청 1개씩, 디코더 1개 기준).
- 복구(WB) 모드는 초당 10장이라 실시간 재생 공급원이 될 수 없다. 효과 ON 재생은 결과 파일 캐시(7-2절 4번)처럼 미리 만들어야 한다.
- 탐색 비용은 현재 앱과 같은 디코더라 비슷하다(MP4 중간 382 대 383, XDCAM 269 대 317). FilmCraft 공급자로 넣으면 여기에 FilmCraft 표시 비용이 더해진다(예상 — 측정 아님).

### 8-4. 효과 ON(WB +20) 정지 프레임 — 현재 앱

| 원본 | 첫 요청 | 같은 프레임 다시 | 값 변경 | 이웃 프레임 | 취소 정리 |
|---|---|---|---|---|---|
| MP4 720p | 367 [260–459] | 3.2 | 356 | 311 | 3.6 |
| XDCAM 1080i | 639 [470–857] | 2.3 | 726 | 689 | 4.7 |
| 합성 P2형 | 620 [515–673] | 1.5 | 559 | 669 | 5.9 |

A′의 효과 ON 값 변경은 결과를 다시 계산해야 하므로(사이드카 결과 캐시는 설정 해시로 키를 바꿈) 적어도 이 계산 시간이 든다. 결과 파일 방법은 구간 전체(720p 300프레임 41.6초)를 다시 만든다.

### 8-5. 경로별 자원(별도 프로세스, 같은 시점 스냅샷)

| 경로 | 프로세스 | 작업 집합(최대) | CPU |
|---|---|---|---|
| 현재 앱 정지 프레임(한 회차 전체) | Node(작업자 포함) | 99~157MB | 0.6~2.2초 |
| | 자식 ffmpeg(지속 디코더) | 21~33MB(최대 45MB) | 0.1~0.4초 |
| 사이드카(한 회차, 캐시 상한 768MB) | Node | 164~783MB(원본 크기·캐시에 비례) | — |
| FilmCraft GUI 자체 디코드 | filmcraft.exe | MP4 ~1,015MB, XDCAM 1,011~1,234MB(최대 1,289MB), 합성 P2형 ~560MB | MP4 20~31초, **XDCAM 193~292초** |
| FilmCraft GUI + Y4M | filmcraft.exe | 720p 550~566MB, XDCAM 구간 750~884MB, 합성 P2형 ~500MB | 17~69초 |

GPU 사용률은 재지 않았다. FilmCraft GUI 회차는 모두 CPU 합성 상태였다.

### 8-6. 브라우저 H.264 프록시를 건너뛸 수 있나

- **FilmCraft GUI로 원본 평면을 보는 한 건너뛸 수 있다.** 인터레이스 10bit 4:2:2(합성 P2형)와 XDCAM 1080i를 표시용 H.264 없이 FilmCraft 모니터에 바로 그렸다(Y4M 경계, 실행 성공).
- 그러나 이 PC에서는 1080 형식 실시간 재생이 안 됐으므로, **"프록시 없이 실시간 재생"은 아직 증명되지 않았다.**
- 현재 앱의 프록시 준비 시간(XDCAM 41.7초 분량에 27.1초, 합성 4초 분량에 3.8초)은 1판 단일 측정이며 다시 재지 않았다.

## 9. 보존 조건 점검

표의 "A′(이번 실험)"은 이번에 실제로 확인한 범위다. "현재 구조"는 1판과 같다(모두 유지).

| 조건 | A′(이번 실험)에서 확인한 것 | 상태 |
|---|---|---|
| 원본 불변 | 모든 실행 전후 원본 SHA-256 같음(MP4·XDCAM·합성 P2형·동기 시험 파일, GUI 시험의 입력 파일 포함) | [실행] 유지 |
| 비파괴·로컬 | 사이드카는 127.0.0.1에서만 듣고 연결마다 토큰 확인. FilmCraft 앱 데이터는 `aprime/work/fcdata/`로 격리 | [실행] 유지 |
| 오프라인 런타임 | **FilmCraft는 시작할 때마다 GitHub에 업데이트를 자동으로 묻는다**: [소스] `apps/filmcraft/src/main.rs:257` `set_startup_update_check(true)`(끄는 스위치 없음) → `updates_ui.rs` tick → craft-libs `updater.rs` `check_at_start`가 HTTP 요청 스레드를 띄우고 실패만 경고 로그. [실행] 정식 27회 중 6회의 회차별 전체 로그에 "update check failed: GitHub's request limit was reached". 나머지 21회는 로그가 없지만 성공은 로그를 남기지 않아 **요청이 없었다고 볼 수 없다**. 수동 업데이트 명령을 부르지 않은 것과 무관하다. 방송 원본·음성이 올라갔다는 증거는 아니다(업데이트 확인 요청). 저장소만 검사하는 `auditRepository` findings 0은 별도 FilmCraft 바이너리의 외부 통신을 인증하지 못한다 | **확인 실패**. 3판: `apply_aprime.sh` 5번 패치(환경 변수로 끔) + `gui.mjs` 사전 점검(실행 파일에 그 스위치가 없으면 띄우지 않음) 준비, 빌드 미실행 |
| 효과 기본 OFF | 공급자 기본은 원본 모드(`orig`). 복구 결과는 프로젝트 설정을 읽어 따로 요청(`restored`)하거나 결과 파일로 따로 만든다 | [실행] 유지 |
| 생성형 처리 없음 | 우리 쪽은 기존 엔진만 import. FilmCraft에서는 가져오기·시퀀스·재생 헤드·재생·캡처·프레임 내보내기·H.264 내보내기·상태·갱신·다시 잇기만 불렀다. FilmCraft 빌드에는 포먼트 TTS·광류 보간이 들어 있다(C10) — 제품에 쓰려면 빌드에서 빼거나 명령을 막아야 한다 | 위험 남음 |
| 음성 복구·마스크 노출·영역 WB·잡음·흔들림 | 이번에는 WB(+20, BT.709 간주)만 A′로 넘겼다(결과 파일, 바이트 동일). 나머지는 같은 `previewSetup`→`processChainFrame` 경로를 쓰므로 입력 형식은 같지만 **미시험** | 부분 |
| 기존 프로젝트·마스크·컷 | 공급자는 기존 프로젝트 JSON을 읽기만 하고, 원본 경로가 다르면 `MEDIA_MISMATCH`로 거부 | [실행] 유지 |
| P2 AVC-Intra MXF | FilmCraft 자체 디코드: 0.13.0 GUI에서도 `media.status`=unreadable, 화면은 MEDIA UNREADABLE 슬레이트(재생 카운터는 늘어난다 — 슬레이트를 "재생"한다). FFmpeg 공급(Y4M 경계): 원래 10bit 4:2:2 평면 바이트 동일, GUI 표시·재생 | 합성으로만 [실행] |
| 인터레이스·필드 순서 | 원래 짠 프레임을 바이트 동일로 넘김. FilmCraft는 필드 순서를 모른 채 짠 프레임으로 표시한다(Y4M `It`를 해석하지 않음). 출력은 기존 MLT가 원본에서 다시 읽어 tff 유지(verifyExport ok) | 표시는 필드 단위 아님 |
| 10bit 4:2:2 | Yuv16(10bit) 평면 그대로 표시·재생 | [실행] |
| SAR | Y4M `A4:3`를 FilmCraft가 읽어 1440×1080을 16:9로 표시(DX12 화면 캡처) | [실행] |
| 별도 모노 다채널 | GUI: WAV 2개를 오디오 트랙 2개에 따로 놓음(합치지 않음). 사이드카 공급자는 **내장 음성 스트림만** 스트림별로 넘긴다. P2 `sources[].audio` 같은 별도 음성 파일은 읽지 않으며 3판부터 `restored` 모드에서 `UNSUPPORTED_SEPARATE_AUDIO`로 거부. 합성 원본 내장 2트랙 성공은 실제 P2 별도 음성 지원과 다르다. 2판 공급자는 음성을 s16으로 낮췄고, 3판은 f32(24bit 이하 표본 값 그대로). Rust 공급자는 원본 표본률과 요청 표본률이 다르면 거부한다(44.1kHz 원본 + 48kHz 시퀀스 경계는 미검증) | 파일 경계 [실행], 공급자는 내장·같은 표본률만 |
| 프레임 순서·수·PTS | **2판 공급자 결함(Codex S4 재현)**: 프레임 수를 컨테이너 길이×fps로 내 음성이 긴 +120ms 파일에서 300 대신 303, 음성 시작 offset을 버려 0.120초 음성을 0초부터 공급. **3판 공급자**: 미디어 시각 0 = 첫 영상 프레임 PTS, 프레임 수 = 실제 영상 PTS 개수, 음성은 자기 첫 PTS와의 차이만큼 옮겨 공급, 고정 간격이 아닌 영상 PTS·음성 PTS 공백/겹침은 열 때 거부. `sidecar_contract_check.mjs` 6/6(원본·음성 ±120ms·양쪽 0.5초 시작·AAC 편집 목록 → 300프레임·첫 삐 0.021/120.021/−119.979ms, 중간 200ms 공백 → `UNSUPPORTED_AUDIO_TIMELINE`). 지원 범위: CFR·내장 음성·PTS 공백 없음 | Node 공급자 [실행], Rust 쪽 미빌드 |
| A/V 동기 | FilmCraft 타임라인을 H.264+AAC로 내보낸 파일에서 번쩍임·삐 10/10, 최대 차 0.02ms(원본·복구 결과 모두). 3판 PTS 기반 검사(`avsync_pts.mjs`, 대조 10/10 기대대로)로 다시 판정해 합격·원본 대비 변화 0ms. **zero-offset 패턴 한정**, 재생 중 음성 부족 0회는 정렬 증거 아님 | 파일 [실행](zero-offset), 시작 offset 보존은 Node 공급자만, 출력 장치 실측 미실행 |
| 색 범위·메타데이터 | 공급자는 limited만 받고 full·VFR·비평면은 거부. 색 행렬 표기 없는 원본은 manifest의 `display_color_assumption`이 있어야 열림(복구 쪽 COLOR_ASSUMPTION_REQUIRED 정책과 같게). Y4M 경계는 행렬 표기를 못 실어 FilmCraft가 크기로 추정한다 | Y4M 경계는 표기 손실 |
| 타임코드 | 사이드카 공급자는 `start_timecode`로 넘김(빌드 미실행). 2판 Rust 소스는 `:`·`;`를 같게 나눠 29.97 DF `01:00:00;00`을 108000으로 셌다(정답 107892, 소스상 결함). 3판은 DF 변환을 사이드카(`timecode.mjs`, 10가지 값 확인)로 옮기고 Rust는 그 프레임 번호만 받는다. Y4M 경계는 TC 없음. MLT 출력은 납품 프리셋의 시작 TC(00:00:00;00)를 쓴다 — 현재 앱의 출력도 같은 규칙이다(`app/lib/export_preset.mjs` `startTimecode`). 원본 TC는 소스 쪽 메타데이터로만 남는다 | 출력은 현재와 같음, 공급자 경로 미실행 |
| MPEG-2 XDCAM MXF 출력 | 기존 MLT 출력으로 60프레임 MPEG-2 4:2:2 tff MXF, 2×1ch PCM, verifyExport 전 항목 ok. **2판 예는 첫 음성만 양쪽(둘째 음성 누락, smoke test)**. 3판 `export_route_check.mjs`: 원본 두 트랙을 서로 다른 신호로 두고 앱 규칙(음성 → CH1, 현장음 → CH2)으로 내보내 트랙별 진폭 변화 0dB·다른 신호 누설 측정 하한 아래(합성 P2형 440/880Hz), in 20~299 출력에서 번쩍임 대비 트랙별 삐 시각 오차 최대 0.021ms(9/9, 둘째 트랙은 기대 +500ms). FilmCraft 시퀀스·복구 결과·채널 역할을 자동으로 넘기는 통합은 미검증. 이 시험의 납품 음성은 원본 음성(현재 앱 배치 규칙)이며, 복구 음성 납품은 기존 앱 경로 그대로다 | 출력 경로 [실행], FilmCraft 연결 미검증 |
| 지원하지 않는 형식 | 공급자: `UNSUPPORTED_PIX_FMT`·`UNSUPPORTED_VFR`·`UNSUPPORTED_RANGE`·`MEDIA_MISMATCH`·표본률 변환 요청 거부(`RATE`), 3판 추가 `UNSUPPORTED_TIMEBASE`·`UNSUPPORTED_AUDIO_TIMELINE`·`AUDIO_COUNT_MISMATCH`·`UNSUPPORTED_SEPARATE_AUDIO`. FilmCraft 자체 디코드는 슬레이트+unreadable | [실행] |

**슬레이트가 복구 입력으로 들어가지 않게 하는 조건**

1. 복구 입력은 FilmCraft 디코더가 아니라 **FFmpeg 공급자에서만** 받는다. 공급자는 디코드 실패를 슬레이트로 바꾸지 않고 오류 코드로 돌려준다.
2. FilmCraft 쪽 프레임을 쓸 일이 있으면, 프레임 요청 **뒤** `media.status`를 확인해 `online`이 아니면 버린다. 요청 전 확인만으로는 부족하다(0.6.0·0.13.0 모두 요청 뒤에 unreadable로 바뀜).
3. 이 두 조건을 자동 시험으로 고정한다(합성 P2형 원본: FilmCraft 자체 열기 → unreadable 확인, 공급자 열기 → 바이트 동일 확인).

## 10. 결론

### 10-1. 지금 적용할 것

- **현재 운영 경로를 그대로 쓴다.** 원본 불변·복구·방송 출력이 모두 검증돼 있고, 이번 측정에서 정지 프레임 탐색 0.3~0.44초·재사용 1~6ms·취소 3~6ms로 안정적이다.
- 앱 코드는 바꾸지 않는다. `media_backend.mjs` 도입도 지금은 하지 않는다(그 자체로 성능이나 재사용을 주지 않음).

### 10-2. 추가 PoC가 필요한 것 — A′(미결)

A′가 지금 구조보다 낫다는 것은 **증명되지 않았다**. 그렇다고 불가능하다는 증거도 없다.

- 됨: FFmpeg 원래 평면을 바이트 동일로 FilmCraft에 넣어 표시·탐색·재생·내보내기(파일 경계). 복구 결과(WB)도 같은 길로. A/V 정렬(zero-offset 패턴, PTS 검사 재판정 합격). 무효화. MLT 출력 연결(smoke test + 3판 채널 검사).
- 안 됨(이 PC, **CPU 합성 조건**): 1080 방송 형식의 실시간 재생. 미리 푼 평면을 줘도 FilmCraft 렌더 단계에서 32~58%가 누락됐다. GPU 합성은 초기화부터 실패했다. 기본 그래픽(Vulkan)에서는 프로그램 모니터가 실제 화면에서 검게 나왔다.
- 못 함: 공급자를 넣은 FilmCraft 빌드(rustc 실행 거부, 원인 미확인). 그래서 사이드카 → FilmCraft 프로세스 안 공급 경로의 표시·재생은 재지 못했다.

다음 PoC에서 판정할 질문:

1. 공급자 빌드가 되면, 사이드카 경로의 1080 탐색·재생이 현재 앱(정지 프레임+프록시)보다 나은가.
2. 이 PC에서 GPU 합성이 초기화되지 않은 원인(FXC D3DCompile 내부 오류)은 무엇이고, GPU 합성이 성공한 조건에서 1080 재생은 어떤가. 측정 전에 실제 합성 경로·어댑터·초기화 오류를 기록하고(`gui_bench2.mjs --require-gpu`), CPU 합성이 지원 경로라면 그것은 따로 평가한다.
3. 효과 ON 재생을 결과 캐시로 처리할 때, 만들기 시간(720p 프레임당 139ms)과 디스크 사용을 사용자가 받아들일 수 있는가.

### 10-3. 버릴 것과 이유

- **A(FilmCraft 앱 + 효과 재작성)**: 복구 체인 전체를 Rust로 다시 써야 하고, FilmCraft 자체 디코더는 P2를 슬레이트로 바꾸며 XDCAM 재생이 사실상 멈춘다(8-1절).
- **C(0.6.0 MCP+PNG)**: RGB 왕복 손실, 프레임 응답이 슬레이트를 성공으로 돌려줌, 프레임마다 PNG 파일 비용.
- **FilmCraft 자체 디코더로 방송 원본을 대체하는 모든 안**: 0.13.0 GUI에서도 P2형은 unreadable, XDCAM 탐색 7~40초.

### 10-4. 보류

- **B(FFI)·C′(경계만 도입)**: A′ PoC 결과가 나오기 전에는 실익을 판단할 근거가 없다.

## 11. 제품 변경 전 수용 조건

A′를 제품 쪽으로 한 걸음이라도 옮기기 전에 아래를 **모두** 실행으로 확인해야 한다. 지금은 일부만 확인됐다(표 오른쪽).

| # | 조건 | 지금 |
|---|---|---|
| 1 | FilmCraft에 FFmpeg 공급자를 넣은 빌드가 **이 PC에서** 만들어지고 실행된다(rustc 실행 거부의 원인을 읽기 전용 진단으로 가린 뒤, 조치는 사용자·관리자 결정) | 막힘(원인 미확인) |
| 2 | 공급자 프레임이 현재 엔진 디코드와 바이트 동일(원본·복구 결과, 8/10bit·420/422, 프로그레시브·인터레이스) | Node 쪽·파일 경계 동일 / 프로세스 안 경로 미실행 |
| 3 | 필드 순서·PAR·색 범위·행렬·TC(DF 포함)가 공급자 → FilmCraft → MLT 출력까지 보존되거나, 보존 못 하면 거부된다 | PAR·출력 필드 순서 확인, DF 변환 Node 확인, 소스 TC 표시 미실행, 필드 단위 표시 없음 |
| 4 | 별도 모노 다채널을 합치지 않고 다룬다(채널별 내용·타이밍·배치 대조) | 파일 경계·MLT 출력 채널 검사 확인 / P2 별도 음성 공급 미지원(거부), 24bit 경로·표본률 변환 미검증 |
| 5 | A/V 동기: 공통 시간축(PTS) 기준 1ms 이하 + 원본 대비 변화, ±고정 지연·다른 시작 PTS·AAC priming·중간 공백·사건 누락·드리프트 대조가 실패하는 검사, 재생 중 음성 부족 0, 출력 장치 실측 | 검사기·대조 10/10, zero-offset 출력 합격, 시작 offset 보존은 Node 공급자만, 출력 장치 실측 미실행 |
| 6 | 탐색·연속 재생이 현재 앱보다 나쁘지 않다(같은 파일, 반복 측정 분포, 표시 경로 차이 명시) | 8절 |
| 7 | 취소·파일 전환·효과 값 변경 뒤 무효화가 동작하고, 메모리 상한이 지켜진다(장시간) | 짧은 시험만 |
| 8 | 지원하지 않는 형식은 분명히 거부하고, 슬레이트가 복구 입력으로 들어가지 않는다 | 공급자 거부 확인 |
| 9 | FilmCraft의 포먼트 TTS·광류 보간을 빌드에서 빼거나 명령을 막고, 시험으로 고정 | 미착수 |
| 10 | 기존 프로젝트를 그대로 열고, 타임라인의 소스·in/out을 기존 MLT 출력으로 넘긴다(여러 클립) | 클립 1개 수동 예만 |
| 11 | 배포: Rust 빌드·서명·FilmCraft 판 고정·업데이트 추적 비용을 받아들일 수 있다 | 미평가 |
| 12 | 격리 실행에서 자동 업데이트·다운로드 등 런타임 외부 요청이 꺼져 있음을 소스와 실행으로 확인한다(로컬 TCP와 외부 통신 구분, 빌드 의존성 다운로드와 제품 런타임 분리) | **실패**(2판 GUI 회차에 업데이트 확인 로그 6회). 끄는 패치·사전 점검 준비, 빌드 미실행 |

## 12. 실행한 명령·바꾼 파일·검증

**버전**: Node 24.22.0 · FFmpeg/ffprobe n9.0.2-12-gc867e13549(Shotcut) · melt(Shotcut) · FilmCraft 0.6.0 설치본 · FilmCraft 0.13.0 `176e6a9` 격리 빌드 · Rust 1.99.1 windows-gnu · WinLibs 16.2.0 r2 binutils.

**실행한 명령(요지, 작업 폴더 `research/filmcraft-integration-2026-10-28/aprime`)**

```
# 격리 빌드(D:\filmcraft-aprime, 이 셸 안에서만 환경 변수)
rustup-init.exe -y --no-modify-path --default-host x86_64-pc-windows-gnu   (RUSTUP_HOME·CARGO_HOME = D:\filmcraft-aprime\…)
git clone https://github.com/storytold/filmcraft.git src ; git -C src checkout 176e6a9c585fd29e4b18d691663fe88a936c5b37
build.ps1 -Log build_vanilla.log          # cargo build --release --locked -p filmcraft -p filmcraft-cli → 성공 33분 31초
bash apply_aprime.sh                       # 공급자 크레이트 적용(aprime_patch.diff)
bash build.sh build_aprime.log --unlocked --offline -p filmcraft -p filmcraft-cli   # rustc "액세스 거부" → 실패
# A′ 실험
node prepare.mjs                           # 시험 프로젝트 JSON·manifest·원본 해시
node smoke.mjs <원본>                      # 사이드카 원본 모드 = decodeFrames 바이트 동일
node r3_status.mjs                         # R3 재현(0.6.0, 격리 데이터 폴더)
node make_result_cache.mjs avsync_720p     # 복구 결과 → FFV1 MKV(바이트 대조)
node lossless_probe.mjs … / node diag_color_conversion.mjs …   # 1차 불일치 진단
node make_y4m.mjs <label> <orig|rescache> [start count]        # 원래 평면 → Y4M+WAV(바이트 대조)
node export_bridge.mjs work/tl_manual_synth.json               # 타임라인 in/out → 기존 MLT XDCAM 출력
node bench_runner.mjs 3 gui_bench2.mjs "<tag>|<파일>|--wav|…|--export|--graphics|dx12" …   # FilmCraft GUI
node summarize_gui.mjs out/bench/gui_bench2_<시각>.json
node bench_runner.mjs 5 bench_current.mjs "<label> 960" …      # 현재 앱 정지 프레임 경로
node bench_runner.mjs 5 bench_sidecar.mjs "<label> orig|restored" …   # 사이드카 공급자 쪽
node avsync_check.mjs <파일>               # 번쩍임·삐 시각 차(2판 검사기 — 시작 PTS를 못 봄, 비교용으로만)
# 3판(Codex 재검토 반영)
node avsync_pts.mjs <파일> [--ref <원본>] [--tol-ms 1]   # 공통 PTS 시간축 A/V 판정(종료 코드 = 합격 여부)
node avsync_controls.mjs                   # 양성/음성 대조 10건 → out/avsync_controls/report.json
node sidecar_contract_check.mjs            # 공급자 시간축 계약 6건 → out/avsync_controls/sidecar_contract.json
node export_route_check.mjs                # MLT 출력 채널 내용·타이밍 → out/export_route/export_route.json
node reclassify_gui.mjs                    # 2판 GUI 27회 합성 경로·업데이트 로그 재분류 → out/gui_reclass.json
```

**FilmCraft에서 부른 명령**

- 0.13.0 GUI: `file.import`, `media.status`, `source.open`, `file.newSequenceFromClip`, `timeline.place`, `sequence.inspect`, `playhead.set`, `perf.stats`, `ui.playback`, `ui.screenshot`, `ui.resize`, `file.exportFrame`, `file.exportMedia`(H.264+AAC), `media.refreshChanged`, `media.relink`, `app.quit`.
- 0.6.0 MCP: `mediaBrowser.openInSource`, `media.status`, `file.exportFrame`.
- TTS·광류·생성형 명령은 부르지 않았다.

**바꾼·만든 파일**

- 수정: `REPORT.md`(2판), `.gitignore`(A′ 산출물 제외 규칙).
- 새로 만듦:
  - `REPORT_v1.md`(1판 사본, 내용 동일), `REVIEW_RESPONSE_CLAUDE.md`.
  - `aprime/` 스크립트: `sidecar.mjs`, `client.mjs`, `smoke.mjs`, `prepare.mjs`, `fc_mcp.mjs`, `r3_status.mjs`, `gui.mjs`, `gui_bench.mjs`(사이드카 경로용, 빌드 차단으로 미실행), `gui_bench2.mjs`, `bench_current.mjs`, `bench_sidecar.mjs`, `bench_runner.mjs`, `summarize_gui.mjs`, `procs.mjs`, `make_result_cache.mjs`, `make_y4m.mjs`, `lossless_probe.mjs`, `diag_color_conversion.mjs`, `export_bridge.mjs`, `avsync_check.mjs`.
  - `aprime/rust/`: 공급자 크레이트 소스·패치·빌드 스크립트·빌드 기록.
  - `aprime/out/**`: 원시 결과 JSON·캡처. `aprime/work/`: 시험 프로젝트·manifest·`media.json`.
  - `media/avsync_720p_flash_beep.mov`: 시험 파일(저장소 제외 대상).
- 저장소 밖: `D:\filmcraft-aprime\`(Rust·WinLibs·FilmCraft 소스·빌드 산출물). FilmCraft 소스 사본에는 A′ 패치가 적용된 상태로 남아 있다.
- docs: `docs/DECISIONS.md`(D-103), `docs/PROGRESS.md`, `docs/TEST_REPORT.md` 맨 위 항목 추가.
- **3판(2026-10-30)**:
  - 새로 만듦: `REVIEW_RESPONSE_CLAUDE_2.md`, `aprime/avsync_pts.mjs`, `aprime/avsync_controls.mjs`, `aprime/sidecar_contract_check.mjs`, `aprime/export_route_check.mjs`, `aprime/reclassify_gui.mjs`, `aprime/timecode.mjs`. 결과 `aprime/out/avsync_controls/`(report.json·sidecar_contract.json, 대조 매체는 .gitignore), `aprime/out/export_route/export_route.json`, `aprime/out/gui_reclass.json`.
  - 수정: `REPORT.md`(이 정정), `aprime/sidecar.mjs`(시간축 계약·f32 음성·거부 코드), `aprime/rust/aprime-ffsrc/src/lib.rs`(TC는 사이드카 값만 받음 — 미빌드), `aprime/rust/apply_aprime.sh`(5번 업데이트 확인 끄기), `aprime/gui.mjs`(업데이트 끄기 사전 점검·합성 경로 읽기), `aprime/gui_bench2.mjs`(합성 경로 기록·`--require-gpu`·`--allow-update-check`·PTS 기반 A/V 판정 추가), `aprime/export_bridge.mjs`(smoke test 한계 주석), `.gitignore`(MOV·WAV). 경로의 역슬래시가 제어 문자로 깨졌던 세 곳(7-1절)도 고쳤다.
  - 2판 원시 결과(`aprime/out/gui/`·`out/export/`·`out/bench/`)는 덮어쓰지 않았다. docs는 D-104.
- **앱 코드(`app/`·`engine/`·`cli/`·`tools/`)·기존 테스트·다른 작업의 미커밋 변경은 바꾸지 않았다.** 기존 `out/*` 결과도 덮어쓰지 않았다.

**검증**

- 원본 SHA-256이 모든 실행 전후 같다(각 결과 JSON의 `source_unchanged`·`sources_unchanged`).
  - MP4 `37870b5c…9f80`
  - XDCAM `7453b274…0d6c`
  - 합성 P2형 `3bd95ab8…04f9`
  - 동기 시험 `c620345e…691c`
- 사용자 서버(PID 18452)·사용자 데이터 폴더(`%LOCALAPPDATA%\NewsEditor`)는 건드리지 않았다. FilmCraft 앱 데이터는 `aprime/work/fcdata/`로 격리했다.

- 생성 금지 감사: `auditRepository` → ok, findings 0. A′ 경로가 하는 일은 디코드 평면을 그대로 옮기는 것(바이트 대조), 기존 복구 체인(WB) 결과를 무손실로 담는 것, 기존 MLT/FFmpeg 출력뿐이다. 프레임 보간·생성형 기능은 부르지 않았다.
- 문법: `node --check aprime/*.mjs` → 2판 20개 모두 통과, 3판 26개 모두 통과.
- 정리: 실험이 끝난 뒤 filmcraft·ffmpeg·ffprobe·melt·cargo·rustc·rustup 프로세스와 사이드카 node 프로세스가 남아 있지 않음을 확인했다. 사용자 서버 PID 18452는 그대로 실행 중이다.
- 앱 경로 git 상태: `app/`·`engine/`·`cli/`·`tools/`·`tests/` 항목 39개(수정 26·미추적 13)로, 작업 시작 때와 같다.
- 남겨 둔 것:
  - `aprime/work/y4m/`(3.1 GB, .gitignore 대상): `make_y4m.mjs`로 다시 만들 수 있고, 지워도 된다.
  - `D:\filmcraft-aprime\`(격리 빌드 환경, vanilla 바이너리 포함): 공급자 재빌드 때 다시 쓴다.

## 13. 남은 일

1. **다음 한 가지 작업**: `D:\filmcraft-aprime` 아래 rustc 프로세스 실행이 거부되는 **원인을 읽기 전용 진단**(보안 프로그램 이벤트 기록·실행 권한·정책)으로 가리고, 조치 여부는 사용자(또는 관리자)가 정한다. 보안 설정 변경·우회 실행은 하지 않는다. 빌드가 가능해지면 `apply_aprime.sh`(5번 업데이트 확인 끄기 포함)를 적용해 `bash D:/filmcraft-aprime/build.sh … --unlocked --offline -p filmcraft -p filmcraft-cli`로 공급자 크레이트를 넣은 빌드를 만들고, 실행 파일에 업데이트 끄기 스위치가 있는지(`gui.mjs` 사전 점검)와 실제 합성 경로(GPU/CPU)를 기록한 뒤 `aprime/gui_bench.mjs`(사이드카 경로)로 8절과 같은 측정과 `avsync_pts.mjs` 판정을 한다. 이 작업이 끝나야 A′의 "프로세스 안 공급자" 경로를 판정할 수 있다.
2. 실제 Panasonic P2 카드(E:)로 공급자·Y4M 경계·MLT 출력 재시험.
3. TC: 사이드카 공급자가 넘기는 `start_timecode`가 FilmCraft 소스 모니터·타임라인 표시에 맞게 나오는지(공급자 빌드 뒤). 출력 TC는 현재 앱과 같은 납품 프리셋 규칙이다.
4. 노출 마스크·흔들림·음성 복구 결과를 A′로 넘기는 시험.
5. FilmCraft의 필드 단위 표시(짠 프레임을 그대로 보여 주는 점)가 인터레이스 원본 검토에 충분한지 판단.
