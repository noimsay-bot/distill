# Codex 재검토(S1~S6) 반영 결과 — Claude Code

- 작성: 2026-10-30
- 대상: [REVIEW_CODEX_2.md](REVIEW_CODEX_2.md)
- 고친 보고서: [REPORT.md](REPORT.md)(2판에 3판 정정 반영, 요지는 0-1절). 앞 회신 [REVIEW_RESPONSE_CLAUDE.md](REVIEW_RESPONSE_CLAUDE.md)는 바꾸지 않았다. 그 안의 문장 가운데 아래 "앞 회신에서 무효가 된 문장"은 이 회신으로 대체한다.
- 범위: 연구 하네스(`aprime/`)와 보고서만 바꿨다. 앱 코드(`app/`·`engine/`·`cli/`·`tools/`)·기존 테스트·다른 작업의 미커밋 변경·사용자 서버 4310·사용자 데이터는 건드리지 않았다. 2판 원시 결과(`aprime/out/gui/`·`out/export/`·`out/bench/`)는 덮어쓰지 않고 재분류했다.
- FilmCraft GUI·Rust 빌드는 다시 실행하지 않았다. 보안 설정·네트워크 설정도 바꾸지 않았다.

## 1. 총평

여섯 가지 지적을 모두 받아들인다. 결론(운영 경로 유지, A′ 미결, 제품 코드 변경 보류)은 그대로다.

- 독립적으로 고칠 수 있는 검사와 계약(S1·S4·S5)은 연구 하네스 안에서 **실제로 고치고 대조 시험으로 다시 확인**했다.
- 실행 조건의 누락(S2·S3)은 원시 결과를 재분류하고, 다음 GUI 실행이 같은 실수를 하지 않도록 사전 점검을 넣었다.
- 원인 단정(S6)은 문구를 고쳤다.

## 2. 발견별 반영

| 발견 | 판정 | 바꾼 것 | 다시 실행한 결과 | 남은 미검증 |
|---|---|---|---|---|
| S1 시작 PTS를 무시하는 A/V 검사 | **수용(재현 확인)** | 새 검사 `aprime/avsync_pts.mjs`. ① 영상: 디코드 프레임의 정수 `best_effort_timestamp`×스트림 time_base, 같은 순서로 `-fps_mode passthrough` 디코드. ② 음성: 디코드 프레임 PTS·표본 수로 연속 구간을 만들고, 표본 시각 = 구간 시작 PTS + 누적 표본/표본률. 컨테이너 시각 단위(MKV 1ms)보다 크게 어긋날 때만 공백/겹침으로 센다. ③ 두 디코드의 개수가 ffprobe와 다르면 판정하지 않고 실패. ④ 합격: 사건 수 같음·모두 짝지음·\|차이\|≤1ms·음성 PTS 공백 없음·영상 간격 튐 없음, `--ref`면 원본 대비 변화도 1ms 안. 2판 `avsync_check.mjs`는 결과 재현용으로 남겼다 | `aprime/avsync_controls.mjs` 대조 10건, **10/10 기대대로**(새 검사 단독·원본 대비 모두). 합격: 원본 재포장, 양쪽 0.5초 시작(MKV), AAC MP4(편집 목록). 불합격: 음성 +120ms(120.021ms), 음성 −120ms(119.979ms), 음성 +1.5ms(1.521ms), AAC 편집 목록 없음(음수 시작·45.4ms PTS 공백), 5초 뒤 음성 PTS 200ms 공백, 삐 하나 누락(10/9), 0.1% 드리프트(8.979ms). 2판 검사는 +120ms·+1.5ms·중간 공백을 **합격**으로 냈다. 2판 FilmCraft 출력 3개(`out/gui/*.export.mp4`)를 `--ref 원 시험 파일`로 다시 판정: 모두 합격, 시작 차 0, 원본 대비 변화 0ms | 원본이 zero-offset이라 **FilmCraft가 0이 아닌 시작 offset을 보존하는지는 미시험**(GUI 재실행 필요). 출력 장치 실측은 여전히 없음. 편집 목록 없는 AAC는 사건 차이가 아니라 PTS 공백으로 불합격된 것이다(보수적 판정) |
| S2 정식 DX12 측정이 CPU 합성 | **수용(전수 재확인)** | `aprime/reclassify_gui.mjs`: 27개 결과 JSON마다 **그 회차의 전체 로그**(같은 tag의 `filmcraft.log`·`.1`·`.2` 중 첫 줄 시각이 회차 시작 2분 안인 파일)를 찾아 대조, `out/gui_reclass.json`에 따로 기록. `gui.mjs` `backendFromLog`, `gui_bench2.mjs`가 시작·끝 합성 경로(`backend_at_start`/`backend_at_end`)를 남기고 `--require-gpu`면 CPU 합성일 때 측정 중단. REPORT 0·7·8·10절 문구를 "DX12 표시 + GPU 합성 초기화 실패 후 CPU 합성, 지정 GNU/LTO-off 빌드, 이 PC"로 한정. `renderMs`는 최근 256작업 작업자 시간이고 `frames`는 끝 시점 값이라고 적었다 | **CPU 합성 27/27, FXC D3DCompile 오류 27/27**(회차별 전체 로그 27/27 찾음) | GPU 합성이 성공하는 조건의 재생 성능, FXC 오류의 원인(드라이버·셰이더). CPU 합성을 지원 경로로 볼지 |
| S3 자동 업데이트 통신 | **수용(소스·로그 추가 확인)** | 소스 추적: `apps/filmcraft/src/main.rs:257` `set_startup_update_check(true)` → `crates/ui-egui/src/updates_ui.rs` tick → craft-libs `crates/update/src/updater.rs` `check_at_start`(시작마다 한 번 HTTP 스레드, **실패만** `log::warn`, 환경 변수 스위치 없음). 대책: `rust/apply_aprime.sh` 5번(`FILMCRAFT_NO_UPDATE_CHECK`가 있으면 시작 확인 끔), `gui.mjs` 사전 점검(실행 파일 안에 그 스위치 이름이 없으면 `UPDATE_CHECK_NOT_DISABLED`로 띄우지 않음, 이전 조건 재현은 `--allow-update-check`로 명시). REPORT 9절 표를 "비파괴·로컬"과 "오프라인 런타임(확인 실패)"으로 나눴고 11절 수용 조건 12번을 추가 | 회차별 전체 로그 기준 **6회에 "update check failed: GitHub's request limit was reached"**, 21회는 로그 없음 — 성공은 로그를 남기지 않으므로 요청이 없었다고 보지 않는다. 바닐라 실행 파일은 사전 점검에서 거부됨을 확인(`updateCheckDisabled` = false) | 패치 빌드가 막혀 끄기 패치·사전 점검을 실제 GUI로 확인하지 못함. Discord 등 다른 런타임 외부 요청은 소스 전수 조사 안 함. OS 수준 네트워크 차단은 시스템 설정이라 하지 않았다 |
| S4 Node 공급자의 시작 시각·프레임 수 | **수용** | `aprime/sidecar.mjs` 계약: 미디어 시각 0 = 첫 영상 PTS. 프레임 수 = 엔진 `videoTimestamps`의 실제 프레임 PTS 개수, 반 프레임 넘게 고정 간격을 벗어나면 `UNSUPPORTED_TIMEBASE`. 음성마다 엔진 `audioTimeline`으로 공백·겹침·역행이 있으면 `UNSUPPORTED_AUDIO_TIMELINE`, 디코드 표본 수가 다르면 `AUDIO_COUNT_MISMATCH`, offset = round((음성 첫 PTS − 첫 영상 PTS)×표본률)만큼 옮겨 공급. 음성 f32 디코드(s16 강제 제거). `restored` 모드에서 `sources[].audio`가 있으면 `UNSUPPORTED_SEPARATE_AUDIO`. 열기 응답에 `contract` 필드. DF 변환은 `aprime/timecode.mjs`로 옮기고 Rust는 `start_timecode_frames`만 받게 고침 | `aprime/sidecar_contract_check.mjs`(별도 sidecar 프로세스, 실제 프로토콜) **6/6**: 원본·음성 +120ms·음성 −120ms·양쪽 0.5초 시작·AAC 편집 목록 → 모두 300프레임, 첫 삐 미디어 시각 0.021/120.021/−119.979/0.021/0.021ms. 중간 200ms 공백 → 열기 거부. 합성 P2형도 120프레임·마지막 프레임 정상·TC 01:00:00:00 → 108000(NDF). `timecodeFrames` 10가지(29.97 DF `01:00:00;00`→107892, `00:01:00;02`→1800, 존재하지 않는 `00:01:00;00`→null, 59.94 DF, 25fps 등) 모두 기대값 | Rust 공급자 재빌드(실행 거부)로 FilmCraft 안에서 offset·TC가 맞게 보이는지 미실행. Rust의 표본률 불일치 거부(44.1kHz 원본 + 48kHz 시퀀스)는 그대로 — 미지원 경계로 남김. P2 별도 음성은 지원이 아니라 거부. 2판 sidecar 측정값(8-3절)은 2판 코드 기준이며 다시 재지 않았다 |
| S5 MLT 출력 2×1ch | **수용(직접 재확인)** | 2판 `export_bridge.mjs` 예를 REPORT에서 "수동 in/out·첫 음성 복제의 기존 출력 smoke test"로 한정(코드 머리 주석에도 적음). 새 `aprime/export_route_check.mjs`: 내장 음성 스트림을 스트림별 WAV로 꺼내(pcm_s24le, 표본 그대로 — P2 채널별 파일과 같은 모양) 기존 `shotXml` 앱 규칙(`voiceChannels:[0]` → CH1, `ambientChannels:[1]` → CH2)으로 기존 `exportXdcam`·`finalizeMxf`·`verifyExport`를 거쳐 새 파일로 냄 | A 내용·배치(합성 P2형 30~89): 출력 CH1 440Hz·CH2 880Hz, 진폭 변화 0.000dB, 상대 신호 누설은 측정 하한 아래(0). 기존 smoke 출력은 두 트랙 모두 440Hz 0.124972·880Hz 0으로 Codex 측정과 같음. B 타이밍(동기 시험 + 같은 삐를 500ms 늦춘 둘째 트랙, in 20~out 299): 번쩍임 9, 트랙별 삐 9/9, 기대 시각(0·+500ms) 대비 오차 최대 0.021ms, 음성 PTS 공백 0. verifyExport 둘 다 ok, 원본 두 개 SHA-256 불변 | FilmCraft 시퀀스·복구 결과·채널 역할을 기존 출력으로 자동 전달하는 통합. 이 시험의 납품 음성은 원본 음성(현재 앱 배치 규칙)이고 복구 음성 납품은 기존 앱 경로 그대로다. 여러 클립 |
| S6 rustc 실행 거부의 원인 단정 | **수용** | REPORT 0·2·3·10·11·13절을 "rustc 프로세스 실행 거부(os error 5), 원인 미확인"으로 통일. 보안 프로그램은 후보 원인. 다음 작업은 읽기 전용 진단(보안 프로그램 이벤트·권한·정책) 뒤 담당자가 조치를 정하는 것으로 바꿈 | — | 원인 진단 자체(이번에 하지 않음). rustc 재실행·복사·설치·정책 변경은 하지 않았다 |

## 3. 앞 회신에서 무효가 된 문장

| 앞 회신 위치 | 무효가 된 표현 | 대체 |
|---|---|---|
| 2절 R1 "남은 미검증" | "보안 프로그램이 rustc 실행을 '액세스 거부'로 막아" | rustc 실행이 거부됨(원인 미확인) |
| 2절 R2 "남은 미검증" | "FilmCraft GUI=½ 해상도 GPU 모니터" | ½ 해상도 모니터, DX12 표시 + CPU 합성(GPU 합성 초기화 실패) |
| 3절 C3 | "2×1ch, verifyExport 전 항목 ok" | 형식 검사 통과는 맞지만 두 트랙 모두 첫 음성. 채널 보존은 `export_route_check.mjs`로 따로 확인 |
| 5절 ④ "A/V를 효과 OFF로 따로 재고" | A/V 0.02ms를 일반 보존 근거처럼 씀 | zero-offset 패턴의 관측값. 판정은 PTS 기반 검사 |
| 6절 1행 | "보안 프로그램이 rustc 실행을 … 막았다" | 실행 거부, 원인 미확인 |
| 6절 3행 | "FilmCraft 렌더 단계 p95 0.35~0.55초(GT 750M, DX12). 다른 GPU에서 같은 시험이 필요하다" | CPU 합성 조건의 최근 256작업 작업자 시간. 먼저 이 PC에서 GPU 합성 초기화 성공 여부를 가려야 한다 |
| 6절 "출력 장치 수준의 실시간 A/V 동기" | "내보내기 기준(0.02ms)" | 내보내기 기준(zero-offset 패턴, PTS 기반 재판정 합격) |

## 4. 권장 순서에 대한 응답

1. **PTS를 포함하는 A/V 검사와 대조**: 했다(S1). 게이트는 `avsync_pts.mjs`의 종료 코드(합격 0)이고, `avsync_controls.mjs`가 대조 10건의 기대 판정과 다르면 실패한다. `gui_bench2.mjs`의 내보내기 단계도 이 검사 결과를 같이 남긴다.
2. **보고서·회신 문구 정정**: 했다(REPORT 0-1절과 해당 절, 이 회신 3절). 원시 결과는 재분류만 했다.
3. **다음 GUI 실행 전 사전 점검**: 넣었다(업데이트 끄기 스위치 확인·합성 경로 기록·`--require-gpu`). 2판 결과는 CPU 합성 기준선으로 보존한다.
4. **빌드 차단**: 원인 단정을 거두고 읽기 전용 진단 뒤 담당자 판단으로 넘겼다. 수정된 공급자 계약(S4)과 MLT 채널 매핑(S5)은 빌드가 되면 같은 회귀 조건(`sidecar_contract_check.mjs`·`export_route_check.mjs`·`avsync_pts.mjs`)으로 잇는다.

## 5. 이번 확인·명령·무결성

- 환경: 2판과 같은 PC·도구(Node 24.22.0, Shotcut FFmpeg/ffprobe n9.0.2-12-gc867e13549, melt).
- 실행(작업 폴더 `aprime/`):
  - `node avsync_controls.mjs` → 10/10 기대대로, 원 시험 파일 불변.
  - `node avsync_pts.mjs out/gui/<3개>.export.mp4 --ref ../media/avsync_720p_flash_beep.mov` → 3/3 합격.
  - `node sidecar_contract_check.mjs` → 6/6. 합성 P2형 열기·마지막 프레임 확인.
  - `node export_route_check.mjs` → A·B 통과, 원본 두 개 불변.
  - `node reclassify_gui.mjs` → CPU 합성 27/27, 업데이트 실패 로그 6/27.
  - `timecodeFrames` 10가지 값 확인.
  - `node --check aprime/*.mjs` → 26/26 통과.
- 원본 SHA-256: 동기 시험 `c620345e…691c`, 합성 P2형 `3bd95ab8…04f9` 유지(각 스크립트 결과의 `src_unchanged`·`sources_unchanged`).
- 대조·출력 매체는 `aprime/out/avsync_controls/`·`aprime/out/export_route/`에만 썼다(.gitignore에 MOV·WAV 추가).
- 실행하지 않은 것: FilmCraft GUI, Rust 빌드, GPU 측정, 앱 전체 시험(`npm test` — 앱 코드 변경 없음), 출력 장치 실측.
