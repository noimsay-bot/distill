# FilmCraft EXE 2개 분석 및 뉴스 편집기 레이아웃 적용안

수집일: 2026-10-24. 최종 결과 확인: 2026-10-25. 대상: 설치된 FilmCraft 0.8.0. 비교 대상: `D:\news-editor`의 현재 소스.

## 1. 결론

**화면 구성과 조작 방식은 적극 참고하고, 미디어 처리 엔진은 현재 뉴스 편집기의 것을 유지하는 방향이 맞다.** 현재 앱에는 이미 FilmCraft 기반 색상·글꼴 테마가 있다. 가장 큰 차이는 프로젝트 빈의 위치, 모니터 구성, 속성 패널의 범위, 타임라인 높이와 도구 배치다. 테마를 다시 만드는 것보다 이 구조를 바꿔야 닮는다.

이번 작업은 분석과 적용 설계다. 앱 기능·레이아웃 구현은 변경하지 않았다. 설치 폴더의 두 EXE, 실제 실행 화면, CLI 출력만으로 이번 범위의 분석은 가능했다. 추가 폴더는 필수가 아니다. 사용자 지정 작업공간의 저장·복원 형식까지 재현하려면 실제 저장 파일을 별도로 확인해야 한다.

분석 범위와 확인 수준:

| 질문 | 결과 | 근거 및 한계 |
|---|---|---|
| 어떤 기능이 있는가 | 공개 명령·효과·프리셋 목록 확보 | CLI 실측. 각 처리 알고리즘의 완성도 검증과는 다름 |
| 두 EXE는 어떻게 나뉘는가 | GUI와 CLI, 공통 Rust 모듈 계층 추정 | REA Rust/PE 분석 + 파일 오프셋이 있는 문자열 + CLI 구조 |
| UI를 얼마나 비슷하게 만들 수 있는가 | 화면·탭·분할 비율과 수정 지점 확보 | 실행 중인 편집·효과 컨트롤·출력 화면 직접 관찰 |
| 함수 내부 알고리즘까지 복원했는가 | 미완료 | Ghidra 분석 데이터베이스·문자열 확보와 함수별 알고리즘 복원은 별개. 아래 상태 참조 |
| 현재 앱 엔진을 대체해도 되는가 | 이번 근거로는 정당화되지 않음 | 방송 원본·인터레이스·납품 규격 검증을 유지해야 함 |

## 2. 대상과 근거의 종류

| 대상 | 크기 | SHA-256 |
|---|---:|---|
| `C:\Program Files\FilmCraft\filmcraft.exe` | 84,761,456 bytes | `d8546153df3ce5b5cba158530a3c645dbf7e328ab0cf4b0f1018679eaa2f76e4` |
| `C:\Program Files\FilmCraft\filmcraft-cli.exe` | 68,561,776 bytes | `bb9c1fa77a5ad5d5ca1ba9cb64e1362ab36f88105825fd9c5366186c09c48e55` |

둘 다 x64 네이티브 PE다. .NET 관리 어셈블리로 해석하는 경로는 맞지 않는다.

- **REA 정적 근거:** Rust 메타데이터 검사, PE 리소스 트리 검사. [rea-static-evidence.json](rea-static-evidence.json) 및 [gui-rust-evidence.json](gui-rust-evidence.json).
- **REA/Ghidra 근거:** 분석된 함수·문자열 수, 세그먼트, 소스 모듈 경로 및 작업공간 문자열. [GUI 근거](filmcraft.exe.native-evidence.json), [CLI 근거](filmcraft-cli.exe.native-evidence.json)에 보관했다. 기본 분석의 시간 제한 후 분석 옵션을 조정한 실행에서 두 타깃 모두 확보했다.
- **런타임 직접 관찰:** GUI 스크린샷·접근성 트리, CLI의 JSON 출력. 원본은 `gui/`, `cli/`에 보관했다. 일반 실행으로 수집한 자료이며 REA Evidence 인증 레코드와 구분한다.
- **정적 추정:** 자체 바이트 스캐너의 `*.strings.json`. 문자열마다 원본 파일 오프셋과 PE 주소를 남겼다. 경로 이름이 존재한다는 사실을 확인할 수 있지만, 함수 호출 관계나 해당 기능의 실행 성공을 증명하지는 않는다.
- **과거 검증:** [2026-10-17 조사](../FilmCraft_분석.md)는 그 날짜의 기록이다. 이번 실행 결과처럼 표기하지 않는다.

REA 레코드 ID:

| 검사 | Evidence ID |
|---|---|
| GUI Rust | `ev_898244465f9ad3218ace60aa0f90aea5e60049a1c589eea1ae287d5b31078313` |
| CLI Rust | `ev_d538cd75346fcbf8cfd5ac6388c02c6b7b2f4100663d9ae1a47b1e3f374135e0` |
| GUI PE 리소스 | `ev_41680e07d58c8162e1785e295869f442ac3c68c25667fea7e3af9f968020be1a` |
| GUI Ghidra overview | `ev_c980ee6b074f79587582feb80014d3dd5584d4bc10721a73849542205fd79a80` |
| CLI Ghidra overview | `ev_3c2b93265a8d82462165766da292777f2dbcf7736e2b00544657b1b8b5330665` |

두 EXE 모두 `.dep-v0` Cargo auditable 의존성 목록은 발견되지 않았다. 이것은 의존성이 없다는 뜻이 아니다. 공통 `/rustc/b940084d7eb6a299eb4bfeb8e34901bc051e7ac4/` 경로는 컴파일러 계열을 추정하는 단서이며 인증된 빌드 정보가 아니다.

GUI의 PE 리소스는 11개(아이콘 9, 아이콘 그룹 1, 버전 1)다. 이 리소스 트리에는 Windows 대화상자 레이아웃이 없다. `ui-egui`·도킹 관련 문자열과 실제 UI를 함께 보면 코드에서 패널을 구성하는 구조로 보는 것이 타당하다.

## 3. 실제 공개 기능

CLI에서 **명령 701개, 효과 카탈로그 303개, 출력 프리셋 39개**를 얻었다. 집계 원본은 [catalog-summary.json](catalog-summary.json)이다. `enabled: false`는 검사 당시 빈 프로젝트 문맥에서 실행할 수 없다는 표시일 수 있으므로 미구현으로 판정하지 않았다.

| 기능군 | 관찰된 항목 | 우리 앱에서 참고할 부분 |
|---|---|---|
| 프로젝트·미디어 | 프로젝트/빈/시퀀스, 미디어 브라우저, 오프라인 미디어·메타데이터·캐시 명령 | 파일 트리와 프로젝트 항목 구분, 원본 참조 유지 |
| 편집 | clip 57, timeline 56, sequence 45, trim 24개 명령; 소스 인/아웃, 트랙, 마커, 멀티캠 35개 | 선택·컷·인/아웃·되돌리기를 공통 명령으로 연결 |
| 영상 조정 | Motion, Opacity, Lumetri, 키/마스크/추적, 영상 효과 130개 | 수치 입력·초기화·ON/OFF의 일관된 효과 컨트롤 |
| 오디오 | 오디오 효과 58개; DeNoise, DeReverb, DeHummer, DeClicker, DeEsser, EQ, Dynamics, Limiter, Loudness | 우리 신호 처리 기능을 사용자가 이해하는 그룹으로 묶기 |
| 전환 | 영상 전환 112개, 오디오 전환 3개 등록 | 첫 단계의 레이아웃 이식에는 불필요 |
| 자막·그래픽 | captions 22, graphics 82, transcript 14개 명령 | 현재 범위를 넘는 항목. 공간만 채우는 버튼으로 추가하지 않음 |
| 출력 | 프리셋 39개, 큐, 구간 출력, 프레임 렌더, 하드웨어/GPU 관련 옵션 | 별도 출력 화면, 사전 검사 요약, 작업 진행 표시 |
| 자동화 | CLI `exec`, JSONL `run`, stdio `mcp`, GUI `--bridge` | UI와 CLI가 같은 명령/검증 계층을 쓰는 설계 |
| 음성 생성 | `tts.*` 7개: voices, preview, create, edit, inspect, render, downloadVoices | **가져오지 않음. 프로젝트의 생성 금지 정책과 충돌** |

효과 이름만으로 알고리즘, 처리 품질, 지연, 비생성 여부를 알 수 없다. 특히 Enhance Speech·DeReverb·DeClick 등의 구현은 이번 조사에서 디컴파일·검증하지 않았다. 우리 앱에는 이미 검증한 보수적 처리를 연결해야 한다.

카탈로그 외에 내장 데모의 **실제 편집 상태**도 시험했다. 13개 JSONL 명령이 모두 성공했고, opacity 100→75→undo 100→redo 75의 값 변화를 확인했다. 첫 영상 클립을 자르면 연결된 오디오도 함께 잘려 V1/A1 항목 수가 각각 6→7이 되었고 전체 길이는 유지됐다. undo 후 영상·오디오 트랙 데이터가 초기 상태와 동일함을 비교했다. [behavior-probe.jsonl](cli/behavior-probe.jsonl), [behavior-output.jsonl](cli/behavior-output.jsonl)에 명령과 결과가 있다. 프로젝트 저장·출력은 하지 않았으므로 렌더 품질이나 A/V 출력 동기 검증을 대신하지 않는다.

`transcript.generate`는 모델·언어·화자 분리 파라미터를 공개한다. 음성 인식은 TTS와 다른 기능이지만 이번 이식 범위에는 포함하지 않는다. 자동으로 모델을 다운로드하거나 실행하지 않았다.

프리셋이 참조하는 18개 format ID는 aac, aiff, apv, bmp, dnxhr, dpx, exr, flac, gif, h264, jpg, mxf-op1a, mxf-opatom, png, prores, tga, tiff, wav다. **프리셋 목록과 전체 코덱 지원 목록은 다르다.** 예를 들어 CLI 도움말에는 HEVC도 나오므로 프리셋에 없다고 미지원이라 단정할 수 없다.

## 4. 내부 구조: 확인된 경계와 추정

바이너리의 `crates/<이름>/src/` 경로는 GUI 44종, CLI 43종이며 42종이 공통이다. GUI에만 `ui`, `ui-egui`, CLI에만 `automation`이 관찰된다. 컴파일된 모든 crate의 완전한 목록은 아니다.

```mermaid
flowchart TB
  GUI[filmcraft.exe: GUI / ui-egui] --> SHARED[공통 편집·프로젝트 모델 추정]
  CLI[filmcraft-cli.exe: CLI / automation] --> SHARED
  SHARED --> MODEL[project / edit / time / media]
  SHARED --> ENGINE[engine / render / export]
  ENGINE --> FX[color / audio-dsp / scopes / gpu]
  ENGINE --> IO[codecs / frame / format / 컨테이너 모듈]
  GUI --> DISPLAY[egui / winit / wgpu 경로 흔적]
```

이 그림은 모듈 경로와 공개 인터페이스를 종합한 **계층 추정**이다. 복원된 함수 호출 그래프가 아니다. 공통 모듈의 존재가 두 EXE의 모든 처리 경로가 동일하다는 뜻도 아니다.

Ghidra의 두 타깃 분석 결과는 다음과 같다. 함수 수는 식별된 로컬/외부 함수 인벤토리이며 모든 원래 소스 함수를 복원한 수가 아니다.

| 대상 | 식별 함수 | 정의된 문자열 | 메모리 세그먼트 |
|---|---:|---:|---:|
| GUI | 100,006 | 22,485 | 8 |
| CLI | 77,759 | 18,215 | 7 |

두 세션 모두 결과 내보내기와 종료를 확인했다. 아래 GUI 패널별 모듈 경로를 REA에서 주소와 함께 다시 확인했다. 이는 분리된 UI 책임을 추정하는 더 구체적인 단서다.

| 관찰된 문자열 | Ghidra 주소 |
|---|---|
| `crates\\ui-egui\\src\\panels\\timeline.rs` | `0x144720736` |
| `crates\\ui-egui\\src\\panels\\monitor_view.rs`를 포함한 문자열 | `0x144721dd8` |
| `crates\\ui-egui\\src\\panels\\effect_controls.rs` | `0x1447229ea` |
| `crates\\ui-egui\\src\\panels\\workspaces.rs` | `0x14471f06e` |
| `crates\\ui-egui\\src\\dock_ui.rs` | `0x14485f3d3` |
| `crates\\ui-egui\\src\\dock.rs` | `0x14486de87` |
| `workspaces.json` | `0x14485e9f8` |

원본은 [3-search_strings.json](3-search_strings.json), [4-search_strings.json](4-search_strings.json)이며 Evidence ID는 각각 `ev_8f960c6e3a03c1b966856b217dc4fbcfb5018090fe22f86ab53635740ba0cc10`, `ev_24398a7a528e15ddb0c827c0dcccb88fa73519bf86cb02541bb4a42f1b2c9168`이다. Ghidra의 정의된 문자열 검색에서는 `interlaced`가 0건이었지만 자체 원시 바이트 검색에는 관련 텍스트가 있다. 검색 0건을 바이너리 전체의 문자열 부재로 해석하면 안 된다.

GUI에는 egui 0.36.2, egui-wgpu 0.36.2, egui-winit 0.36.2, winit 0.30.13, wgpu 30.0.1 경로가 있다. CLI에도 GPU·렌더 계층 및 tokio 경로가 있다. GUI를 뜯어 별도 JS 번들로 가져오는 Electron식 접근은 맞지 않는다.

공통 모듈은 프로젝트/편집/시간, 디코딩·컨테이너, 색/오디오/렌더/출력으로 나뉜다. 예를 들어 `mxf`, `isobmff`, `matroska`, `mpegts`는 컨테이너 관련 후보이며 `h264`, `hevc`, `mpeg2v`, `prores`, `dnx`는 코덱 관련 후보다. 이름만으로 세부 프로파일·인터레이스 지원을 보장할 수 없다.

### 데모 프로젝트 JSON에서 직접 본 모델

- 프로젝트: root 빈 트리, 항목 ID, 활성 시퀀스, revision/dirty.
- 시퀀스: 유리수 프레임레이트(데모 24000/1001), 해상도, 48 kHz 오디오 설정, 색 공간 설정.
- 트랙: 비디오/오디오 구분, enabled/locked/muted/solo/syncLock.
- 클립: 소스 항목 참조, sourceIn/sourceOut, 타임라인 start/end, link, speed/gain, effects. 전환은 별도 데이터.
- CLI: `describe`가 명령 ID·파라미터·메뉴·단축키·현재 활성 여부를 반환한다.

참고할 설계는 **소스 자산·타임라인 인스턴스·효과 설정·작업공간 설정을 분리**하는 것이다. 현재 앱의 엔진/CLI 분리는 유지하고, UI 버튼과 단축키가 같은 작업 함수를 부르게 정리하는 편이 작고 현실적이다. FilmCraft 전체 명령 시스템을 한 번에 복제할 필요는 없다.

시간 단위는 도움말 기준 초당 254,016,000,000 tick이다. JavaScript `Number`에 그대로 누적하면 약 9.85시간을 넘어서는 구간에서 모든 정수 tick을 정확하게 표현할 수 없다. 우리 앱에는 현재 프레임·타임베이스 표현을 유지하고, 필요시 BigInt/유리수 경계를 명시해야 한다.

## 5. 레이아웃: 실제 화면 기준

아래 이미지는 실제 FilmCraft 창이다. 생성한 목업이 아니다. 데모 미디어를 관찰했으며 사용자 원본 영상을 편집하거나 출력하지 않았다.

![FilmCraft 실제 편집 화면](gui/edit-overview.jpg)

측정 기준은 1602 × 1012 px 캡처다. 맨 위 OS 제목 표시줄 약 30 px는 웹 앱 안에 중복해서 만들지 않는다. **관찰 당시 편집 작업공간**이며 공장 초기값으로 리셋해서 확인한 배치는 아니다.

| 영역 | 관찰 크기·위치(근사) | 구현에 사용할 기준 |
|---|---|---|
| 앱 상단 | y=30–69, 약 40 px | 가져오기/편집/내보내기 + 메뉴 + 프로젝트 이름 |
| 위쪽 작업행 | y=70–592, 약 523 px | 전체 작업영역 높이의 약 57% |
| 소스/효과 컨트롤 | x=1–571, 약 570 px | 위쪽 폭의 약 35.7% |
| 프로그램 모니터 | x=576–1145, 약 570 px | 위쪽 폭의 약 35.7% |
| 속성 패널 | x=1150–1600, 약 450 px | 위쪽 폭의 약 28.3% |
| 아래쪽 작업행 | y=596–989, 약 394 px | 전체 작업영역 높이의 약 43% |
| 프로젝트 빈 | x=1–464, 약 463 px | 아래쪽 폭의 약 29% |
| 세로 편집 도구 | x=468–531, 약 64 px | 좁은 고정 폭 |
| 타임라인 | x=536–1479, 약 944 px | 남은 너비 대부분, 약 59% |
| 오디오 미터 | x=1484–1600, 약 116 px | 오른쪽 좁은 고정 폭 |
| 상태줄 | y=991–1011, 약 20 px | 선택 안내/처리 상태 |

접근성 트리도 높이 521.55, 위쪽 내부 너비 1144/570, 아래쪽 462.26/64/943.74의 분할값을 반환했다. 좌표와 UIA 논리 크기에는 경계선·반올림 차이가 있다. 비율은 출발점이며 해상도별 픽셀 고정값이 아니다.

**위·아래 행의 열 경계가 서로 다르다.** 전체 화면을 한 개의 동일한 3열 그리드로 만들면 FilmCraft와 다른 모습이 된다. 상위 세로 분할 안에 위쪽 3패널과 아래쪽 4패널을 각각 배치해야 한다.

```text
가져오기  편집  내보내기     메뉴들       프로젝트 이름      작업공간
┌────────────────┬────────────────┬─────────────┐
│ 소스 / 효과     │ 프로그램      │ 속성        │
│ 컨트롤 / 정보   │ 모니터        │ 선택 항목   │
│                │ 재생·시간코드  │ 조정        │
├─────────────┬──┴┬───────────────┴─────────┬───┤
│ 프로젝트 빈 │도구│ 타임라인               │미터│
│ / 브라우저  │   │ 트랙 헤더 + 클립·파형   │   │
└─────────────┴───┴─────────────────────────┴───┘
상태 / 안내
```

### 닮는 정도를 좌우하는 세부

1. **탭으로 패널을 바꾼다.** 소스와 효과 컨트롤은 같은 왼쪽 위 자리를 공유한다. 프로젝트·브라우저·효과도 왼쪽 아래 탭 그룹이다. 항상 모든 설정을 세로로 늘어놓는 형태와 차이가 크다.
2. **모니터 아래 조작부가 작고 밀집되어 있다.** 파란 시간코드, 배율·재생 해상도, 스크럽 바, 작은 재생 버튼을 일정한 줄에 둔다.
3. **타임라인은 클립만이 아니다.** 시간 눈금·마커·파란 플레이헤드, 별도 트랙 헤더, V/A 타깃, 선택 테두리, 영상 필름스트립과 오디오 파형이 함께 보인다. 기능이 없는 트랙 버튼은 넣지 않는다.
4. **큰 카드 대신 작은 행을 쓴다.** 어두운 패널, 가는 구분선, 작은 탭, 짧은 숫자 필드, 파란 활성 값이 밀도를 만든다. 현재 테마 토큰을 재사용한다.
5. **분할선과 포커스가 보인다.** 패널 경계는 약 3–4 px, 선택 패널은 가는 파란 테두리다. 패널별 스크롤을 사용하고 전체 페이지가 길어지는 것을 피한다.

### 효과 컨트롤

![FilmCraft 실제 효과 컨트롤](gui/effect-controls.jpg)

효과별 접기, 활성 스위치, 파라미터 이름·값·초기화, 애니메이션 조작과 작은 키프레임 영역이 묶여 있다. 우리 앱에서는 우선 음성 복구/노출/노이즈/WB/흔들림 등의 기존 조정을 같은 행 스타일로 표시한다. 지원하지 않는 키프레임 UI를 작동하는 것처럼 넣으면 안 된다. 오른쪽 속성에는 선택 클립·원본 정보와 간단한 설정, 왼쪽 효과 컨트롤에는 세부 복구 설정을 두는 안이 적합하다.

### 출력 작업공간

![FilmCraft 실제 출력 화면](gui/export.jpg)

편집 화면에서 출력 화면으로 바뀌며 왼쪽 대상·큐 약 19%, 중앙 설정 약 41%, 오른쪽 미리보기·요약 약 40%다. 우리 앱에서도 출력 설정을 긴 복구 팔레트 맨 아래에 묻어두기보다 이 구성을 참고할 수 있다. 단, 실제 엔진이 지원하는 형식만 노출하고 원본 해시·A/V 동기·색/필드·출력 경로 검증을 요약에 유지한다. 화면에서 본 Progressive 기본값을 방송 원본에 일괄 적용해서는 안 된다.

작업공간 메뉴에는 Editing, Color, Audio, Effects 등의 프리셋과 저장·복원·초기화가 있었다. `workspaces.json`, `dock_ui.rs`, `dock.rs` 문자열도 확인했다. 다만 실제 작업공간 파일의 스키마·드래그 도킹·세션 간 복원은 시험하지 않았다. 첫 이식은 고정된 기본 구획과 크기 조절·초기화부터 만들면 충분하다.

## 6. 현재 앱과 차이, 바꿀 위치

실제 읽은 구현은 `app/public/index.html`, `fc-theme.css`, `seq.js`, `bin.js`, `restore.js`, `app/server.mjs`, `app/lib/restore_api.mjs`, `engine/project_store.mjs`다.

| 항목 | 현재 구현 | 권장 변화 |
|---|---|---|
| 편집 기본 배치 | `index.html:17`: 큰 모니터 + 오른쪽 410 px 사이드, 아래 300 px 시퀀스 | 위쪽 3패널, 아래쪽 빈/도구/타임라인/미터의 독립 분할 |
| 복구 배치 | `index.html:18`: 원본/결과 + 오른쪽 사이드, 아래 260 px | 두 모니터 의미를 유지하면서 FilmCraft 패널 규칙으로 정렬 |
| 프로젝트 빈 | `#pBin`이 오른쪽 `#side` 안 | 왼쪽 아래로 이동. 현재 파일 트리·선택·드래그 동작 유지 |
| 설정 | `#pPalette`가 빈과 오른쪽 높이를 나눔 | 세부 효과 탭과 선택 속성의 구분, 과도한 세로 폼 축소 |
| 테마 | `fc-theme.css`에 Inter/JetBrains Mono, #1d1d1d, 파란 포커스·시간코드 | 그대로 재사용. 중복 CSS 추가 최소화 |
| 타임라인 | `seq.js`의 현재 컷편집/선택/undo·redo 및 저장 | 엔진과 데이터 유지, 주변 레이아웃과 도구 표현부터 변경 |
| 작은 화면 | 1200 px 이하에서 세로 스크롤과 큰 패널 최소 높이 | 데스크톱 최소 패널 너비·접기·탭 넘침 처리로 작업영역 유지 |
| 출력 | 기존 UI/API의 출력 설정 | 별도 출력 뷰로 기존 컨트롤을 옮기고 실제 처리 함수를 공유 |

현재 레이아웃은 과거 D-014의 EDIUS식 배치 선택과 연결된다. 이번 사용자의 “FilmCraft와 최대한 비슷하게” 요청을 새 시각 기준으로 삼되, 원본/복구 비교와 생성 금지 같은 기능 요구는 유지한다.

### 구현 순서

**1차: 화면 골격.** `index.html`의 구획만 재배치하고 기존 DOM ID·이벤트·API를 유지한다. 빈을 왼쪽 아래, 속성을 오른쪽 위로 옮기고 아래쪽 타임라인을 넓힌다. 소스/결과 모니터의 실제 재생·선택 의미를 보존한다. 57:43 높이와 위쪽 약 36:36:28 비율에서 시작한다.

**2차: 탭과 조작 밀도.** 소스/효과 컨트롤 전환, 빈/브라우저 전환, 작은 재생·시간코드 줄, 지원하는 도구의 세로 배치, 선택·포커스 상태를 적용한다. 기능 없는 아이콘을 채우지 않는다.

**3차: 레이아웃 저장.** 분할값·활성 탭·패널 표시를 버전 있는 별도 설정으로 저장하고 기본 배치 복원을 제공한다. 클립/효과/프로젝트 원본 데이터와 섞지 않는다. 자유 드래그 도킹은 필요성을 확인한 다음 단계다.

**4차: 출력 화면.** 실제 내보내기 API를 그대로 쓰며 지원 형식·검증 결과·진행률을 명확히 표시한다.

수용 기준: 1600×1000 및 1920×1080에서 관찰 화면과 패널 상대 위치·비율 대조, 1366×768에서 주요 조작부 가려짐 확인, 빈 선택→소스 보기→인/아웃→타임라인→복구 비교→출력의 실제 미디어 흐름, 키보드 포커스·되돌리기·분할 저장/초기화, 원본 SHA-256 불변, 복구 효과 기본 OFF. 스크린샷 유사성만으로 기능 완료를 판정하지 않는다.

## 7. 가져오지 말아야 할 동작과 주의점

- **TTS·음성 복제·영상/이미지 생성·프레임 생성·없는 정보 복원은 제외한다.** 모델 다운로드도 이번 작업에서 실행하지 않았다.
- CLI 도움말은 오프라인 미디어를 placeholder 프레임으로 출력한 뒤 경고·실패 코드를 반환할 수 있다고 설명한다. 우리 앱의 원본 검증 실패 차단을 그 동작으로 바꾸면 안 된다.
- 2026-10-17 조사에는 AVC-Intra 계열 인터레이스 H.264 디코드 실패와 출력 progressive 전환이 기록돼 있다. 이번에는 해당 미디어 시험을 재실행하지 않았다. 현재 바이너리에도 `FilmCraft's encoders write progressive frames` 문자열이 있으며 방송 필드 처리의 안전성을 새로 입증하는 근거는 없다.
- 모든 효과를 옮기지 않는다. 이름이 비슷해도 원본 신호를 보존하는 처리인지 검증해야 한다. 스코프·색 관리도 원본 행렬/범위/필드를 다루는 현재 엔진 정책을 우선한다.
- 기존 `THIRD_PARTY_NOTICES.md`의 출처 표기를 유지한다. 설치된 제품의 전체 알고리즘을 복원했다거나 공개 저장소와 바이너리가 완전히 일치한다고 주장하지 않는다.

## 8. 검증·변경·남은 범위

실행 명령 및 결과:

```powershell
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' --version
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' --help
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' commands --json
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' export --list-presets
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' exec effects.list
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' --demo inspect
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' describe effects.setParam
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' describe masks.track
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' describe transcript.generate
& 'C:\Program Files\FilmCraft\filmcraft-cli.exe' --demo --compact run 'D:\news-editor\research\filmcraft-2026-10-24\cli\behavior-probe.jsonl'
node research/filmcraft-2026-10-24/scan-binaries.mjs
node --test --test-reporter=spec tests/sequence.test.mjs tests/source_browser.test.mjs tests/workspace.test.mjs
node research/filmcraft-2026-10-24/verify-evidence.mjs
```

CLI 열거 명령과 바이트 스캔은 성공했다. 기존 관련 테스트는 **7개 통과 / 0개 실패**이며 로그는 [baseline-tests.log](baseline-tests.log)다. 테스트 범위는 시퀀스 MLT 구간/순서, 파일 탐색·선택·중복 방지, 작업 목록·설정 저장/복원·원본 불변이다. 전체 `npm test`는 분석 문서만 추가한 이번 작업에서는 실행하지 않았다. GUI 레이아웃을 변경하지 않았으므로 새 레이아웃의 동작 검증도 아직 없다.

무결성 확인 결과는 [verification.json](verification.json)에 저장한다. 설치된 두 EXE 및 비교한 앱 소스 8개를 전후 SHA-256으로 확인한다. 생성 기능은 구현·활성화하지 않았다. 미디어 생성 테스트는 기존 테스트의 로컬 시험 신호 범위이며 제품의 생성 기능을 추가한 것이 아니다.

추가한 파일은 `research/filmcraft-2026-10-24/` 아래 보고서·증거 JSON·캡처·수집/검증 스크립트·로그다. 사용자 작업이 있던 `docs/PROGRESS.md`, `DECISIONS.md`, `TEST_REPORT.md` 및 기존 테스트 파일은 수정하지 않았다. M0–M5의 새 기능 마일스톤을 완료했다고 표시하지 않는다.

네이티브 분석의 최종 상태는 [NATIVE_STATUS.md](NATIVE_STATUS.md)에 별도로 기록했다. 최초 Ghidra 전체 자동 분석은 330초 시간 제한에 걸렸고, 프로세스별로 시작 제한을 900초로 늘리고 비용이 큰 분석기 4개를 비활성화한 재시도에서 **두 EXE의 인벤토리·문자열 분석이 성공**했다. Java/Ghidra 연결 장애는 남아 있지 않다. 함수별 알고리즘·호출 그래프의 미확인 부분은 남긴다.

다음 구체 작업은 **현재 엔진과 DOM 동작을 유지한 채 기본 편집 화면을 FilmCraft의 위/아래 독립 분할 구조로 변경하고, 실제 원본/복구 미디어 흐름으로 회귀 검증하는 것**이다. 화면을 닮게 만드는 데 전체 코덱 디컴파일이 선행조건은 아니다.
