# FilmCraft 엔진 재사용 구조 재검토 · 작은 통합 실험 · 권고안

2026-10-28. 이 PC(아래 환경)에서 실제로 실행한 결과만 썼다. 다른 PC의 과거 측정값(2026-10-24·25 보고서의 Ryzen 5600 수치)은 현재 결과로 쓰지 않았다.

## 0. 결론 요약

- **현재 앱에서 FilmCraft 코드는 한 줄도 실행되지 않는다.** 화면 배치와 몇몇 상수만 참고했고, 디코드·탐색·캐시·재생·렌더·출력은 모두 우리 Node 엔진 + Shotcut FFmpeg/melt다(1절).
- **통합 실험은 성공했지만 조건부다.** FilmCraft 0.6.0 MCP 지속 세션에서 실제 파일을 열어 여러 시각을 탐색했고, 그 프레임에 기존 복구 효과(WB·잡음 감소)를 적용해 결과를 냈다. 다만 프레임이 R'G'B' PNG로만 오가므로 비트 동일하지 않다(4절 E5·E6).
- **방송 원본은 못 쓴다.** FilmCraft는 판과 상관없이 P2 AVC-Intra·인터레이스·10bit 4:2:2 디코드와 MPEG-2/MXF 출력을 못 한다. 게다가 P2 계열 원본을 열면 **오류 없이 엉뚱한 그림**을 낸다(E7). 중간 파일(ProRes)로 우회하면 손실과 6배 용량이 생겨 실익이 없다(E8).
- **같은 조건 측정에서 병목은 디코드가 아니었다.** 현재 탐색은 0.35~0.44초, 반복 3~5ms, 취소 9~18ms다. FilmCraft는 MP4 첫 프레임만 빨랐고 XDCAM 탐색은 30~40배 느렸다. 느린 곳은 복구 계산(MXF 잡음 감소 프레임당 15~17초)과 브라우저용 다시 인코딩이다(5절).
- **권고는 C′다**: 미디어 백엔드 경계를 우리 쪽에 정식화하고 FFmpeg/MLT를 기본(바이트 동일)으로 둔다. FilmCraft는 형식별로 측정해 이길 때만 실험 플래그로 꽂는다. 지금 조건을 만족하는 형식은 없다. 포크와 전면 교체는 근거가 없다(7절).
- 이번 단계에서 앱 코드는 바꾸지 않았다. 원본 SHA-256은 모든 실험에서 그대로이고, 안전 감사도 통과했다.

## 1. 조사 범위·근거 수준·환경

| 항목 | 내용 |
|---|---|
| PC | Intel i7-4720HQ(4코어 8스레드), RAM 16GB, GeForce GT 750M + HD 4600, Windows 11 Enterprise |
| 런타임·도구 | Node 24.22.0, Shotcut FFmpeg/ffprobe n9.0.2-12-gc867e13549, melt(Shotcut 동봉) |
| FilmCraft 설치본 | `C:\Program Files\FilmCraft` **0.6.0**(파일 날짜 2026-10-11, `filmcraft-cli --version` = 0.6.0). 이전 보고서의 0.8.0은 다른 PC(`D:\news-editor`)의 설치본이었다 |
| FilmCraft 소스 | `github.com/storytold/filmcraft` HEAD `176e6a9c585fd29e4b18d691663fe88a936c5b37`(2026-10-27, 작업공간 판 0.13.0) 얕은 복제 + 태그 `v0.6.0` = `2ff3f5e266838700c292a35aaf762e3d4dcef980`(2026-10-10, 설치본과 같은 판). 저장소 밖 임시 폴더에 받아 읽기만 했다(빌드 안 함) |
| 빌드 가능 여부 | **이 PC에서 불가**: Rust(요구 1.95)·cargo·rustup·MSVC 빌드 도구 모두 없음. 의존성 `craft-libs`는 GitHub git 의존(빌드 때 네트워크 필요). 도구를 설치하지 않았다(설치·백신 이력 — D-001) |
| 시험 자료 | ① 8분 H.264 MP4(1280×720p 29.97, AAC 2ch, 525.7초 — 사용자 다운로드 파일, 현재 복구 세션에 열려 있는 파일) ② **실제 XDCAM HD422 MXF**(D:, EDIUS 출력, MPEG-2 4:2:2 1080i TFF 50Mbps, 모노 PCM 2트랙, 41.7초 1,250프레임) ③ P2 계열 **합성** AVC-Intra형 MXF(1440×1080i TFF, H.264 High 4:2:2 Intra 10bit, SAR 4:3, 모노 PCM 2트랙, TC 01:00:00:00, 4초 — 이 실험에서 FFmpeg로 만든 시험 패턴) |
| 없는 자료 | **E:\CONTENTS\VIDEO\0153K1.MXF, 0155D5.MXF(실제 P2 카드)는 이 PC에 연결돼 있지 않다**(E: 드라이브 크기 0). 실제 P2 AVC-Intra는 이번에 시험하지 못했다 → 미검증. 0153K1 별도 음성(`restore-src/0153K1.audio.wav`)만 있고 영상 원본은 없다 |

근거 수준 표기: **[실행]** = 이 PC에서 실제로 실행해 결과를 확인, **[소스]** = FilmCraft 소스 코드를 읽어 확인(실행 안 함), **[이전]** = 이전 보고서(다른 PC·다른 판).

## 1-1. 현재 앱의 실제 처리 경로(코드·호출 관계)

FilmCraft 코드는 **어느 단계에서도 실행되지 않는다**. `engine/`·`app/`·`cli/`·`tools/`에서 FilmCraft 실행 파일·라이브러리를 부르는 코드는 0곳이고, `filmcraft`라는 단어는 주석(옮겨 온 값·방식의 출처 표기)에만 있다 [실행: grep]. `THIRD_PARTY_NOTICES.md`의 항목(테마 색, BS.1770 필터 원형값, 스코프 표본 방식, HSL 키 계산 방식, 화면 배치)은 모두 **값·방식을 참고해 JavaScript로 다시 쓴 것**이다.

| 단계 | 실제 함수(호출 관계) | FilmCraft 코드 실행 | FilmCraft 방식·화면 참고 | 자체 구현 | FFmpeg/Shotcut/MLT |
|---|---|---|---|---|---|
| 파일 불러오기 | 화면 `restore.js`/`bin.js` → `POST /api/restore/add`·`new-shot`(`app/lib/restore_api.mjs`) → P2면 `shotWorkingSource`(`app/lib/restore_source.mjs`: 한 조각은 카드 MXF 직접, 음성은 채널 합친 작업 WAV), Windows 선택창 `file_dialog.mjs` | 없음 | 빈·소스 브라우저 배치(D-089) | 프로젝트 JSON·원본 참조·지연 SHA-256(`project_store.mjs` `addSource`, D-054) | 작업 WAV 생성에 ffmpeg |
| 메타데이터 검사 | `inspect`/`inspectSource`(`engine/media_io.mjs`) → ffprobe 인수 배열, VFR 판정(MXF 앞 64패킷, MP4 전체 패킷), 필드·SAR·색·TC·채널 | 없음 | 없음 | 판정 규칙·캐시 | ffprobe |
| 디코딩 | `decodeFrame`/`decodeFrames`/`decodeFramesVfrSeek`(`engine/video_render.mjs`), 지속 세션 `DecoderSession`(`engine/preview_cache.mjs`) — 원래 픽셀 형식 raw 파이프, CFR ¼프레임 앞 seek(D-098) | 없음 | 디코더 재사용·캐시 **착상**(D-085, FilmCraft 캐시 관찰에서) | 캐시 키·세션 수명·바이트 LRU | ffmpeg(프로세스) |
| 원본 재생·탐색 | 브라우저 `<video>` ← `GET /api/restore/video` → `serveProxy`/`proxyState`(`app/lib/browser_proxy.mjs`): 브라우저 재생 가능 progressive H.264면 원본 그대로(D-100), 아니면 **표시용 H.264 다시 인코딩**(첫 필드·limited·SAR, CRF 15, 조각 MP4). 편집 모드는 P2 PROXY·LRV 등 카메라 프록시 | 없음 | 모니터 조작부 모양 | 동기·표시 규칙 | ffmpeg libx264 |
| 복구 정지 미리보기 | `POST /api/restore/frame` → `createFramePreviewClient`(`engine/frame_client.mjs`) → 작업자 `frame_worker.mjs` → `createFramePreview`(`frame_preview.mjs`) → `previewSetup`(**`io` 경계**) → `processChainFrame` → `PngPipe` | 없음 | 계측 항목·캐시 구조 착상 | 복구 체인 전부(노출·노이즈·WB·흔들림), 스코프 | ffmpeg(디코드·PNG) |
| 복구 영상·음성 재생 | 영상: `pv-build` → `renderChainPreviewIsolated`(`engine/chain_preview.mjs`, D-094) 작업 구간 ≤15초를 렌더와 같은 체인으로 처리해 960폭 H.264로. 음성: `createAudioPreviewClient`(`engine/preview.mjs`, D-087) 작업자, WAV 3종(원음·처리·제거 성분) | 없음 | 없음 | 체인·음성 DSP 전부 | ffmpeg(인코드·PCM 디코드) |
| 타임라인 | 편집 `app/public/seq.js`(자체 웹 타임라인, 재생은 프록시), 복구 타임라인 `restore.js`, 표시 축 `timeline_view.js`. 출력 때 `/api/sequence/build` → `shotxml.mjs`가 **MLT XML** 생성(Shotcut으로 열 수도 있음) | 없음 | 눈금자·V1/A1·재생 헤드 모양 | 웹 타임라인 데이터·되돌리기 | MLT XML(출력용) |
| 복구 렌더 | `POST /api/restore/render` → `renderProjectIsolated`(`engine/render.mjs`) → `renderVideoChain`(`video_render.mjs`: ffmpeg 디코드 → 작업자 풀 → **FFV1 무손실 MKV**, PTS·필드·색·SAR 유지) + 음성 처리 → 사후 검증·원본 해시 | 없음 | 단계 계측 항목 | 체인·검증·재사용 판정(D-089~D-093) | ffmpeg |
| 방송용 출력 | `POST /api/export` → `startExport`(`app/server.mjs`) → `exportXdcam`(**melt**, MPEG-2 4:2:2 인터레이스 MXF, `export_preset.mjs`) → `finalizeMxf`(ffmpeg 영상 copy·트랙·TC) → ffprobe 검증 → 이름 바꾸기 | 없음 | 출력 화면 배치(D-089) | 프리셋 검증·보고서 | **melt(MLT)** + ffmpeg |

"FilmCraft 기반"이라고 부를 수 있는 실행 경로는 현재 없다. 정확한 표현은 "FilmCraft식 화면 + FilmCraft에서 참고한 일부 계산 방식 + 자체 Node 엔진 + FFmpeg/MLT"다.

## 1-2. 현재 구조가 원래 의도에서 벗어난 부분

1. **FilmCraft를 쓰겠다는 의도가 화면 모방으로 바뀌었다.** D-013(2026-10-17)에서 "포크하지 않고 화면을 FilmCraft 구성으로 바꾸고 쓸 만한 기능을 옮긴다"로 정했고, 이후 D-089의 작업공간·D-085의 캐시 착상까지 모두 **방식 참고**였다. 엔진 재사용 가능성은 실행 실험으로 검토된 적이 없다(이번이 처음).
2. **명세 §5.1·F-06의 "기존 Shotcut/MLT가 있으면 MLT 타임라인/프리뷰를 재사용하고 경쟁 타임라인을 만들지 않는다"와 다르다.** 편집·복구 타임라인과 재생은 브라우저 자체 구현이고, MLT는 출력용 XML·melt 인코드에만 쓰인다.
3. **재생이 브라우저 코덱에 묶여 있다.** 브라우저가 못 여는 인터레이스·10bit·4:2:2·MPEG-2 원본은 재생하려면 표시용 H.264를 다시 만들어야 한다(D-097·D-100). 원래 목표인 "원본 재생·탐색"이 원본 디코더가 아니라 재인코딩 결과에 의존한다.
4. **복구 계산이 실시간 재생 경로가 아니다.** 효과 ON 재생은 작업 구간(≤15초)을 미리 렌더한 영상(D-094)이고, 프레임당 계산이 수백 ms~십수 초(아래 측정)라 실시간 재생 엔진을 바꿔도 이 부분은 그대로다.

## 2. FilmCraft에서 실제 재사용 가능한 부분과 불가능한 부분

### 2-1. 라이선스·빌드·배포

| 항목 | 결과 | 근거 |
|---|---|---|
| 라이선스 | MIT OR Apache-2.0(코드). ArtCraft 이름·로고(`docs/brand/`)는 상표·별도 조건. 글꼴 OFL. 소스 공개·수정·재배포 가능, 고지 의무만 | [소스] `Cargo.toml`·`NOTICE`·`LICENSE-*` |
| 빌드 요구 | Rust 1.95(edition 2024), Windows는 MSVC 링커, `craft-libs`(GitHub git 의존, 고정 rev) | [소스] `Cargo.toml` |
| 이 PC 빌드 | **불가·미시도**(Rust·MSVC 없음). 따라서 모듈 직접 재사용(안 B)·포크(안 A)는 이번에 **실행 검증할 수 없었다** | [실행] 도구 탐지 |
| 배포 부담 | 포크하면 Rust 툴체인·CI·서명·업데이트 추적을 우리가 맡는다. 저장소는 하루 수십 PR 속도로 바뀌는 중(HEAD 0.13.0, 설치본 0.6.0과 7판 차이) | [소스] 태그 목록·커밋 |

### 2-2. 모듈별 재사용 가능성

| 영역 | 재사용 가능한 것 | 불가능하거나 불확실한 것 | 근거 |
|---|---|---|---|
| 미디어 불러오기·컨테이너 | MXF OP1a/OP-Atom·MP4/MOV·MKV 등 읽기, `MediaSource` 트레잇(영상 프레임·채널별 음성 스트림), 타임코드 시작값 | `VideoStreamInfo`·`VideoFrame`에 **필드 순서 필드가 없다**(MPEG-2만 `pixel_format` 문자열에 "interlaced (upper field first)"). XDCAM MXF의 모노 2트랙을 probe가 "2채널 한 스트림"으로 보고(MOV에선 트랙별 유지). 색 표기 없는 MPEG-2를 Bt709로 보고 | [소스] `crates/media/src/lib.rs`·`crates/frame/src/lib.rs`, [실행] probe |
| **P2 AVC-Intra 디코드** | **없음** | H.264 소프트웨어 디코더가 ① 인터레이스(field/MBAFF) ② 4:2:0 이외 ③ 8bit 이외를 각각 `unsupported`로 거부 — P2 AVC-Intra 100(1080i 10bit 4:2:2)은 세 조건 모두 해당. 하드웨어 경로(`codecs/src/hw.rs`)는 MP4/MOV의 `avcC`만 받으므로 MXF AVC-Intra는 소프트웨어 디코더로만 감 | [소스] `crates/h264/src/params.rs:526-534`(HEAD)·v0.6.0 동일, [실행] 0.6.0 `bench-decode` → "unsupported media: H.264: interlaced (field / MBAFF) coding" |
| MPEG-2(XDCAM) 디코드 | 자체 MPEG-2 디코더, 실제 EDIUS XDCAM 1080i 프레임이 FFmpeg 결과와 RGB 왕복 오차 범위 안에서 같음(필드를 섞지 않은 짠 프레임) | 이 파일에서 탐색할 때마다 처음부터 디코드(색인의 키프레임을 1개로 인식, 소프트웨어 82fps) → 중간·끝 탐색 13~17초, 같은 프레임 재요청도 캐시가 밀려 10초 | [실행] 아래 5장 |
| H.264 8bit progressive | Media Foundation 하드웨어 디코드(자기 보고 323프레임 HW), 지속 디코더·프레임 캐시 동작 | — | [실행] `perf.stats` |
| ProRes·DNx | 10bit 4:2:2·인터레이스 ProRes 디코드(필드 짜기), PAR 유지 | — | [소스] `crates/prores/src/decode.rs`, [실행] 중간 파일 시험 |
| 지속 재생·탐색·캐시 | 바이트 상한 LRU `FrameCache`(`crates/media/src/cache.rs`), 우선순위 프레임 작업자(`ui-egui/src/frames.rs`), 오디오 주 시계(`apps/filmcraft/src/audio.rs`, cpal) | **재생 스케줄러·오디오 시계는 GUI 계층**(ui-egui·앱)에 있다. 엔진 라이브러리만 가져오면 실시간 재생 루프는 따로 만들어야 한다 | [소스] |
| 타임라인·렌더 그래프·GPU | 프로젝트/시퀀스 모델, `render` 크레이트(CPU 기준 구현), `gpu`(wgpu) 합성·스코프 | 효과는 **닫힌 열거형 `EffectKind`**(`crates/project/src/effect.rs`) + `render/effects.rs`의 CPU 구현. **플러그인·외부 효과 확장 지점 없음**(OFX·frei0r·외부 프로세스 효과 검색 0건). 효과 작업 형식은 **선형 premultiplied RGBA f32** — 원본 Y'CbCr·필드 단위·전송 곡선별로 계산하는 우리 체인과 맞지 않는다 | [소스] |
| 원본 픽셀·음성 버퍼 교환 | Rust 안에서는 `VideoFrame`이 **원래 Y'CbCr 평면(8/16bit)** 을 그대로 준다(빌드·FFI가 있으면 RGB 변환 없이 받을 수 있음) | 빌드 없이 쓸 수 있는 경계는 CLI(`exec`·`probe`·`bench-decode`), `run`(입력을 끝까지 모았다가 실행 — 지속 세션 아님), **`mcp`(stdio JSON-RPC 지속 세션)**, GUI `--control` 브리지뿐. 프레임은 파일(PNG/JPEG/TIFF/BMP 8·16bit **RGB**)로만 나온다. 공유 메모리·YUV 평면 출력 없음 | [실행] probe_stream·probe_mcp |
| GUI·엔진 분리 | `engine` 크레이트는 egui 의존이 없다. CLI·MCP가 같은 명령 계층 | 재생 루프는 GUI 쪽(위) | [소스] `crates/engine/Cargo.toml` |
| 출력 | ProRes·DNxHR·H.264, MXF OP1a(DNxHR/ProRes/H.264)·OP-Atom | **프로그레시브만**(Upper/Lower First 지정 시 "FilmCraft's encoders write progressive frames" 오류), **MPEG-2 인코더 없음**(mpeg2v는 디코더 전용) → XDCAM HD422 MPEG-2 1080i 납품 불가 | [소스] `crates/export/src/format.rs:529-530`, `crates/mpeg2v/README.md` |
| 기존 FFmpeg/MLT 병행 | 파일 경계(중간 파일·프로젝트 교환 AAF/FCPXML/OTIO)로 병행 가능 | 같은 프로세스 안 결합은 빌드 필요 | [소스]·[실행] |

### 2-3. 생성형 기능과 제품 경로에서 빼기

| 기능 | 위치 | 끌 수 있나 |
|---|---|---|
| 신경망 TTS(Kokoro-82M) | `crates/tts` feature `kokoro`(엔진 `neural-voices`) | 기본 꺼짐(빌드 기능) |
| 음성 인식(Whisper) | `crates/speech` feature `whisper` | 기본 꺼짐. 생성은 아니지만 이번 범위 밖 |
| **포먼트 TTS(기본 음성)** | `crates/tts/src/formant.rs` — "built-in voices … need no download" | **항상 컴파일됨**, 엔진이 `filmcraft-tts`에 무조건 의존. 0.6.0 CLI에 `tts.render` 명령 존재 → 앱 기반(안 A)이면 코드에서 제거·명령 차단이 필요 |
| **광류 프레임 보간** | `crates/render/src/flow.rs`("in-between frame … synthesised"), 클립 `timeInterpolation.opticalFlow` | **항상 컴파일됨**. 속도 변경 클립에서 없는 프레임을 만든다(명세 금지) → 제거·차단 필요. Frame Blending도 두 프레임을 섞은 새 프레임이라 제외 대상 |

엔진 하위 크레이트(media·codecs·mxf·frame·color·time)만 쓰는 구조(안 B·C)에서는 TTS·광류가 실행 경로에 들어오지 않는다. 앱 전체를 기반으로 하면(안 A) 소스에서 빼고 시험으로 고정해야 한다.

## 3. 구조안 비교

기준: 현재 구조(0), FilmCraft 앱 기반(A), FilmCraft 엔진 모듈 직접 재사용(B), 혼합(C — 이번 실험), 그리고 실험 결과로 다듬은 권장 변형(C′).

| 항목 | 0. 현재 유지 | A. FilmCraft 앱 + 복구 효과 모듈 | B. FilmCraft 엔진 모듈 직접(FFI) | C. 혼합(FilmCraft 지속 세션 + 기존 FFmpeg/MLT) | C′. 미디어 백엔드 경계 + FFmpeg 기본 · FilmCraft 선택 백엔드 |
|---|---|---|---|---|---|
| 실제 재사용 | FFmpeg·melt만 | FilmCraft 전체(GUI·타임라인·재생·캐시·출력) | media·codecs·mxf·frame·cache(Rust 라이브러리) | `filmcraft-cli mcp`의 디코더·프레임 캐시·탐색(설치본 그대로) | C와 같음 + 경계는 우리 코드(`io` 일반화). FilmCraft는 형식별로 검증된 경우에만 |
| 새 연결 코드 | — | Rust로 복구 체인 전부 재작성(또는 프로세스 효과 연결 수단 신설), `EffectKind`·프로젝트 스키마·UI 확장, TTS·광류 제거 | N-API/C ABI 바인딩, Rust 빌드·배포, 필드 순서·색 표기 보완 | MCP 클라이언트, PNG16→Y'CbCr 변환, 프레임 시각 매핑(이번 실험 ≈300줄) | 백엔드 인터페이스(열기·프레임·음성·통계·취소) + FFmpeg 구현(지금 코드 이동) + FilmCraft 구현(실험 코드) + 형식별 허용 목록·동등성 시험 |
| 유지되는 기존 기능 | 전부 | 복구 알고리즘은 다시 써야 유지(재현성 판 깨짐) | 복구·출력·P2 경로 유지(디코드만 교체 가능 범위) | 전부(FilmCraft는 미리보기 입력에만) | 전부 |
| 손실·불확실 | 브라우저 재생 한계 그대로 | **P2 디코드 불가, 인터레이스·MPEG-2 출력 불가, 필드 정보 없음, 효과가 선형 RGB f32**, 색 미기재를 Bt709로 간주 | P2 디코드 불가(같은 디코더), 필드 정보 없음, MXF 장GOP 탐색 느림(0.6.0 실측) | **RGB 파일 교환이라 비트 동일 아님**(루마 최대 4~29코드), 필드 정보 없음, MXF 탐색 13~17초, 프로세스 460~690MB | 기본 경로 손실 없음. FilmCraft 백엔드는 미리보기 전용·형식 제한 |
| 재생·미리보기 이점(근거) | — | 네이티브 GPU 재생·프록시 불필요(**우리 측정 없음**, P2는 열리지 않음) | H.264 HW 디코드·평면 직접(빌드 못 해 **미측정**) | MP4: 같은 프레임 재요청 81ms(현재 3ms 결과 캐시보다 느림), 차가운 탐색 0.27~0.70초(현재 0.35초). **XDCAM: 현재보다 30~40배 느림**. 효과 ON은 복구 계산이 지배해 차이 없음 | 기본은 현재와 같음. 백엔드 교체 실험을 같은 시험으로 잴 수 있게 됨 |
| 버퍼 복사·변환·IPC | ffmpeg 파이프 1회 + 작업자 전달 | 프로세스 안 공유(Arc) — 최소 | 프로세스 안 복사 1회(바인딩) | **매 프레임 PNG 인코드→디스크→읽기→inflate→RGB→Y'CbCr**(1080p 8bit 변환 중앙값 532ms, 720p 221ms) | 기본은 현재와 같음 |
| 프로젝트 호환 | 그대로 | 변환기 필요(.fcproj ↔ 우리 JSON, 마스크·키프레임·채널별 음성 설정 대응 없음) | 그대로 | 그대로 | 그대로 |
| 라이선스·빌드·배포 | 현재 | MIT 고지 + 포크 유지보수·Rust CI·서명 | Rust 빌드·네이티브 모듈 배포·Node ABI 맞춤 | 설치본(0.6.0) 별도 설치 필요·판 고정 어려움(설치 판마다 동작 다름) | C와 같음(선택 설치) |
| 단계 도입·되돌리기 | — | 한 번에 바꿔야 의미, 되돌리기 어려움 | 백엔드 하나로 넣으면 단계적·되돌리기 쉬움 | 실험 경로라 언제든 끔 | 경계 도입은 바이트 동일 리팩터링 → 커밋 하나로 되돌림, 백엔드는 설정 하나로 끔 |

## 4. 통합 실험 — 성공과 실패

모든 실험은 이 폴더(`research/filmcraft-integration-2026-10-28/`) 안 스크립트로만 했고, 앱 코드(`app/`·`engine/`)는 바꾸지 않았다. FilmCraft는 이 PC에 설치된 **0.6.0**(`filmcraft-cli`, 2026-10-10 태그 `2ff3f5e`)을 그대로 실행했다. 소스 검토는 HEAD `176e6a9`(0.13.0)와 v0.6.0 둘 다 했다.

| # | 실험 | 결과 | 근거 |
|---|---|---|---|
| E1 | `filmcraft-cli run -` 표준입력 일괄 실행을 지속 세션으로 쓰기 | **실패** — EOF까지 기다린 뒤 한꺼번에 실행(대화형 아님) | `probe_stream.mjs` |
| E2 | `filmcraft-cli mcp`(JSON-RPC, stdio) 지속 세션 | **성공** — 시작 176ms, 명령 왕복 ≈0.1초, 한 프로세스로 열기·여러 시각 탐색·프레임 내보내기·`perf.stats` | `probe_mcp.mjs`, `fc_session.mjs` |
| E3 | 실제 파일(8분 720p H.264 MP4)을 한 세션에서 시작·중간·끝·중간 반복 탐색 | **성공** — 프레임 위치 정확(n-1/n+1보다 n에 가장 가까움), 하드웨어 디코드(Media Foundation) | `out/mp4_8min/result.json` |
| E4 | 같은 세션에서 XDCAM MPEG-2 4:2:2 1080i MXF 탐색 | **성공하지만 느림** — 중간·끝 탐색 13~17초, 같은 프레임 재요청 10.5초(캐시 밀려남). 필드는 섞지 않고 엮은 채로 나옴(짝·홀 행 오차 같음) | `out/xdcam_mxf_1080i/result.json` |
| E5 | FilmCraft가 디코드한 실제 프레임에 **기존 복구 효과** 적용 (`previewSetup`의 `io` 경계에 FilmCraft 어댑터 꽂음 → `processChainFrame` → `PngPipe`) | **성공** — MP4 WB +20, MXF 잡음 감소. 처리 결과 A/B 차이: MXF 루마 MAE 0.032·최대 3코드 | `experiment.mjs` 경로 B, `out/*/B_mid_processed.png` |
| E6 | 결과 비트 동일성 | **실패(설계상)** — FilmCraft는 R'G'B' PNG만 내보냄 → Y'CbCr로 되돌릴 때 색차 보간·반올림 차이. MP4 루마 MAE 0.52~0.86·최대 20~29(8bit), FFmpeg만으로 같은 왕복을 해도 0.79~1.03·최대 20~29 → **오차는 디코더가 아니라 RGB 교환 탓** | `fidelity_baseline.mjs` |
| E7 | P2 계열(AVC-Intra 1080i 10bit 4:2:2, SAR 4:3, 모노 PCM 2트랙, TC) 직접 열기 | **실패 + 조용한 실패** — `bench-decode`는 "interlaced (field / MBAFF)"로 거부하지만, MCP `openInSource`·`exportFrame`은 **성공으로 응답하고 원본과 무관한 그림**을 냄(10bit 루마 MAE 327·최대 813). 오류를 알리지 않으므로 그대로 붙이면 "지원하지 않는 형식은 분명히 알린다" 원칙을 어긴다 | `bridge.mjs`, `out/p2like_bridge/x.png` 검사 |
| E8 | P2 계열 → FFmpeg 디코드 → ProRes 422 HQ 중간 파일 → FilmCraft | **연결은 됨, 쓸모는 낮음** — 4초 인코드 14.4초(0.28× 실시간), 37.9MB(원본 6.2MB의 6.1배). ProRes 손실 루마 MAE 0.35~0.95·**최대 244코드(10bit)**. FilmCraft 프레임 대 원본 MAE 0.39~1.01. 필드 순서 표기가 `tt`→`tb`로 바뀜(감지는 TFF로 유지). 원본을 바꾸지 않지만 **원본 대신 손실 사본을 보는 셈**이라 복구 판단 근거로 쓸 수 없음 | `out/p2like_bridge/bridge.json` |
| E9 | Y4M(무손실 원래 평면) 중간 파일 | **실패** — 0.6.0이 "unrecognised format"(HEAD에는 Y4M 읽기 있음) | `media/bridge_y4m_422p10.y4m` 시도 |
| E10 | FFmpeg 프레임·PTS를 FilmCraft에 직접 넣기 | **불가(0.6.0 설치본 기준)** — CLI·MCP에 원시 프레임 입력 명령이 없음. 길은 (a) Rust 라이브러리로 `VideoFrame`을 직접 만들기(빌드 필요, 필드 순서 필드 없음) 또는 (b) 중간 파일(E8·E9). 둘 다 이번 단계에선 이득이 없음 | 소스 `crates/frame`, `crates/mcp` |
| E11 | 파일 전환·취소 | 현재 앱: 취소 9~18ms. FilmCraft MCP: 요청이 직렬이고 취소 명령이 없어 XDCAM에서 파일 전환 5.7초(앞 요청이 끝날 때까지 대기) | `result.json` `switch`·`cancel` |
| E12 | 프레임마다 CLI를 새로 띄우는 방식 | 쓰지 않음(요청 조건) — 모든 FilmCraft 프레임은 한 지속 MCP 세션에서 얻음 | — |

"FilmCraft 단독 재생"은 통합으로 세지 않았다. 통합으로 센 것은 E5 하나(FilmCraft 디코드 → 우리 복구 체인 → 결과 출력)뿐이다.

## 5. 같은 PC·같은 파일·같은 설정 성능

환경: i7-4720HQ(8스레드), 16GB, GeForce GT 750M + HD 4600, Windows 11, Node 24.22, FFmpeg n9.0.2(Shotcut 동봉), FilmCraft 0.6.0. 사용자 서버(PID 18452)는 켜진 채 측정(손대지 않음). 다른 PC의 과거 수치(이전 보고서 0.8.0 등)는 쓰지 않았다.

A = 현재 앱 경로(`createFramePreviewClient` 지속 작업자, FFmpeg). B = FilmCraft MCP 지속 세션 + 우리 복구 체인. 단위 ms, "첫"=캐시 없는 첫 요청, "반복"=같은 요청 재사용.

### 5-1. 8분 720p H.264 MP4 (yuv420p, 하드웨어 디코드 가능)

| 단계 | A 현재 | B FilmCraft |
|---|---|---|
| 열기(검사·세션) | inspect 644 | 세션 176 + 열기 21 |
| 효과 OFF 시작 프레임(첫) | 710 | 272 |
| 중간 탐색 / 끝 탐색 | 361 / 345 | 411 / 719 |
| 중간 반복 | **3**(결과 캐시) | 94 |
| 효과 ON(WB +20) 중간 첫 | 510(처리 447) | 1,408(디코드 831) |
| 효과 ON 반복 | **3** | 573(결과 캐시 없음) |
| 값 변경 → 새 프레임 | 365 | 351 |
| ON 시작 / 끝 | 428 / 433 | 722 / 328 |
| RGB→Y'CbCr 변환(B만) | — | 중앙값 221/프레임 |
| 취소 | 18 | 취소 명령 없음 |
| 연속 디코드 300프레임 | FFmpeg null 579fps · 원시 파이프 377fps | `bench-decode` 372.8fps |
| 원본 재생 준비 | 브라우저 재생 가능 → 원본 그대로(3ms, 다시 인코딩 없음) | (GUI 재생 미측정) |
| 보정 재생 미리보기 5초(WB+20, 폭 960) | 17.0초(0.29× 실시간), 첫 진행 1.7초, 2.3MB | — |
| 자원 | Node 200MB RSS, ffmpeg 작업자 21MB×2 | filmcraft-cli 464MB(최대 499), 캐시 402MB |

### 5-2. XDCAM MPEG-2 4:2:2 1080i MXF (1,250프레임, 색 행렬 표기 없음)

| 단계 | A 현재 | B FilmCraft |
|---|---|---|
| 효과 OFF 시작(첫) | 1,073 | 125 |
| 중간 탐색 / 끝 탐색 | **438 / 371** | 17,417 / 13,293 |
| 반복 | **4** | 10,474(캐시 밀려남) |
| 효과 ON(잡음 감소) 중간 첫 | 17,152(처리 16.7초) | 14,900 |
| ON 반복 | **5** | 13,900 |
| 값 변경 | 14,700 | 12,800 |
| ON 시작 / 끝 | 6,800 / 17,100 | 9,200 / 33,900(디코드 21초) |
| RGB→Y'CbCr(B만) | — | 중앙값 532/프레임 |
| 파일 전환 | 취소 9ms 후 바로 | 5.7초(직렬 대기) |
| 연속 디코드 300프레임 | FFmpeg null 174fps · 원시 파이프 217fps | 82.1fps(소프트웨어, 이상한 "½ 해상도 변환 3,752ms" 포함) |
| 원본 재생 준비 | 인터레이스 → H.264 다시 인코딩: 첫 512KB 818ms, 전체 27.1초(41.7초 분량, 1.54× 실시간), 22.2MB | — |
| 보정 재생 미리보기 5초(WB+20, BT.709 간주, 폭 960) | 31.0초(0.16× 실시간), 첫 진행 2.3초, 1.8MB | — |
| 자원 | Node 407MB(최대 471), CPU 73.7초 | filmcraft-cli 605MB(최대 691), **CPU 177.5초**, 프레임 3,126장 디코드 |

### 5-3. P2 계열 합성(AVC-Intra 1080i 10bit 4:2:2, 4초)

| 단계 | A 현재 | B FilmCraft |
|---|---|---|
| 연속 디코드 120프레임 | FFmpeg null 217fps · 원시 파이프 167fps | **거부**(interlaced field/MBAFF) |
| 원본 재생 준비 | H.264 다시 인코딩 3.8초(1.05× 실시간), 3.8MB | 원본 직접: 엉뚱한 그림(E7) |
| 보정 재생 미리보기 4초(WB+20, BT.709 간주) | 26.4초(0.15× 실시간), 첫 진행 1.9초, 2.2MB | — |
| 중간 파일 경유 | — | ProRes 인코드 14.4초 + 프레임당 내보내기 176~256ms |

### 5-4. 읽은 것

- **디코드는 병목이 아니다.** 현재 FFmpeg 경로의 차가운 탐색 0.35~0.44초, 반복 3~5ms. FilmCraft가 빠른 곳은 "첫 프레임"(MP4 272 vs 710, MXF 125 vs 1,073 — 우리 쪽은 작업자·디코더 기동 비용)뿐이고, 장GOP MPEG-2 탐색은 30~40배 느렸다.
- **진짜 병목은 두 곳**: (1) 복구 계산(MXF 잡음 감소 프레임당 15~17초, 보정 재생 미리보기 0.15~0.29× 실시간) — 어느 디코더를 써도 같다. (2) 브라우저가 못 트는 원본(인터레이스·10bit·MXF)은 원본 재생 전에 H.264로 다시 인코딩(MXF 1.54× 실시간).
- **불필요한 반복 계산**: 보정 재생 미리보기는 같은 구간을 프레임 미리보기가 이미 처리했어도 체인을 처음부터 다시 돌린다(결과 캐시 공유 없음). 원본 재생 프록시와 보정 미리보기는 같은 디코드를 따로 한다. B 경로는 매 프레임 PNG 인코드→디스크→inflate→RGB→Y'CbCr라는 순수 낭비가 붙는다.
- **화질 차이**: 같은 해상도(원본 크기)로 비교. B는 R'G'B' 교환 오차가 있음(5-1·E6). 재생 미리보기는 폭 960·H.264라 원본보다 낮다(두 경로 공통).
- **미측정**: 연속 재생 중 끊김·A/V 동기(FilmCraft GUI 재생은 자동화 수단이 없어 재지 않음), GPU 사용률 카운터, 첫 소리까지 시간, 실제 P2 카드(E: 없음).

## 6. 복구 기능·방송 형식 보존 여부와 미검증 항목

| 조건 | 현재 구조 | 권장안 C′(기본 경로) | FilmCraft 경로(A·B·C)의 위험 |
|---|---|---|---|
| 원본 불변 | SHA-256 전후 같음(모든 실험) | 같음 | FilmCraft도 원본을 쓰지 않음(확인) — 단 중간 파일 방식은 손실 사본 생성 |
| 비파괴 프로젝트·로컬 처리 | 유지 | 유지(프로젝트 형식 그대로) | A는 `.fcproj` 변환 필요 |
| 효과 기본 OFF | 유지 | 유지 | — |
| 생성형 처리 없음 | `auditRepository` 통과 | 통과 | FilmCraft에 포먼트 TTS(항상 빌드), 광류 보간(항상 빌드), Kokoro·Whisper(기능 플래그) — **설치본을 쓰면 실행 파일에 들어 있음**. 우리 쪽에서 해당 명령을 부르지 않는 허용 목록으로만 막을 수 있다. 포크·라이브러리 사용 시 빌드에서 뺄 수 있음(광류·TTS는 코드 수정 필요) |
| 음성 복구·마스크 노출·잡음·영역 WB·흔들림 | 유지 | 유지 | A는 Rust로 재작성 필요 |
| 화면 고정 노출 영역·부드러운 보정 변화 | 유지 | 유지 | — |
| 기존 프로젝트·마스크·설정·컷 | 유지 | 그대로 읽음(변환 없음) | A만 변환기 필요 |
| P2 AVC-Intra MXF | FFmpeg로 디코드 | 유지 | **FilmCraft 0.6.0·HEAD 모두 디코드 불가**, MCP는 조용히 엉뚱한 그림 |
| 인터레이스·필드 순서 | 감지·보존(TFF) | 유지 | FilmCraft 프레임 구조에 필드 순서 없음, 내보내기 프로그레시브 전용 |
| 10bit·4:2:2 | 원래 평면 그대로 처리 | 유지 | H.264 디코더 8bit 4:2:0만, 효과는 선형 RGB f32 |
| 비정방 화소(SAR) | 보존 | 유지 | ProRes 중간 파일은 4:3 유지 확인, FilmCraft 쪽 SAR 처리 미검증 |
| 별도 모노 다채널 음성 | 트랙별 유지 | 유지 | FilmCraft probe가 모노 2트랙을 2ch 한 스트림으로 보고(합쳐 버림) |
| 프레임 순서·수·PTS·A/V 동기 | 유지 | 유지 | 프레임 위치는 정확(E3·E4), A/V 동기 미측정 |
| 색 범위·메타데이터 | 표기 없으면 묻고 가정하지 않음(COLOR_ASSUMPTION_REQUIRED) | 유지 | FilmCraft는 표기 없는 원본을 **Bt709로 간주**(정책과 다름) |
| 타임코드 | 보존 | 유지 | ProRes 중간 파일은 유지, FilmCraft 출력 쪽 미검증 |
| MPEG-2/MXF 방송 출력 | melt(MLT) XDCAM | 유지 | FilmCraft에 MPEG-2 인코더·인터레이스 출력 없음 |
| 지원하지 않는 형식 알림 | 분명히 거부 | 유지 | E7처럼 조용히 실패 — 붙이려면 우리가 앞단에서 형식 허용 목록으로 막아야 함 |

**미검증**: 실제 P2 카드(E: 드라이브 없음 — 합성 파일로만), 연속 재생 A/V 동기, GPU 사용률, FilmCraft 최신판(0.13.0) 실행 성능(빌드하지 않음, 소스만 검토), 다른 PC.

## 7. 권장 구조: C′ — 미디어 백엔드 경계를 우리 쪽에 두고 FFmpeg/MLT를 기본으로, FilmCraft는 선택 백엔드

한 가지만 고른다면 **C′**다.

1. **측정으로 본 이유**: 현재 앱이 느린 이유는 디코더가 아니다. 탐색은 이미 0.35~0.44초, 반복은 3~5ms다. 느린 곳은 복구 계산(프레임당 0.45초~17초)과 브라우저용 다시 인코딩이다. FilmCraft로 바꿔도 이 둘은 줄지 않았고, 장GOP MXF에서는 오히려 30~40배 느려졌다.
2. **방송 형식 이유**: 이 앱의 존재 이유인 P2 AVC-Intra·인터레이스·10bit 4:2:2·MPEG-2 MXF 출력을 FilmCraft는 판(0.6.0, HEAD) 상관없이 못 한다. A(앱 기반)는 이걸 다 잃고, B(엔진 직접)도 디코더가 같아 P2를 못 연다.
3. **원래 의도와의 관계**: "FilmCraft 엔진 재사용"의 실익은 *재생 엔진 구조*(지속 디코더 세션·프레임 캐시·탐색 계획·취소)다. 그 구조는 이미 우리 쪽에 FFmpeg 기반으로 있다(`DecoderSession`, `frame_worker`, 결과 캐시, 취소 9~18ms). 따라서 FilmCraft 코드를 부르는 대신 **경계(`io`)를 정식 인터페이스로 만들고**, FilmCraft는 그 경계 뒤에 형식별로 검증된 경우에만 꽂는다.
4. **"FilmCraft를 포크하지 않는다" 결정**: 이번 측정으로는 포크·전면 교체의 근거가 없다. 다만 결정을 "영구 금지"가 아니라 "조건부"로 바꾼다 — FilmCraft가 (a) 인터레이스·10bit 4:2:2 디코드, (b) Y'CbCr 평면 그대로 넘기는 API(FFI 또는 공유 메모리), (c) 형식 거부를 오류로 알림 — 세 가지를 갖추고, 같은 PC 같은 시험에서 우리 백엔드보다 빠르면 그 형식에 한해 켠다.
5. **재생 쪽 개선 방향**: 실제 재생 체감을 바꾸려면 (i) 보정 재생 미리보기가 프레임 미리보기 결과 캐시를 공유, (ii) 인터레이스 원본 재생용 다시 인코딩을 앞부분 우선·구간 단위로, (iii) 복구 계산 자체(잡음 감소)의 속도 — 순서로 손대는 것이 디코더 교체보다 효과가 크다(5-4).

## 8. 앱을 계속 쓸 수 있게 하는 단계별 이행

| 단계 | 내용 | 사용자 영향 | 완료 조건 | 되돌리기 |
|---|---|---|---|---|
| 0 | (이번) 조사·실험·권고 — 앱 코드 변경 없음 | 없음 | 이 보고서 | — |
| 1 | `engine/media_backend.mjs`: 백엔드 인터페이스(`open`·`frames(start,count)`·`decode(n)`·`stats`·`cancel`·`close`) + **FFmpeg 백엔드**(지금 `previewSetup`의 기본 io·`DecoderSession`을 그대로 옮김). `previewSetup`·`frame_worker`가 백엔드 객체를 받게 함 | 없음(바이트 동일) | 기존 시험 전부 + 새 동등성 시험(아래 9) | 커밋 하나 되돌림 |
| 2 | 형식 허용 목록·조용한 실패 방지 계층: 백엔드가 열 수 있다고 한 형식도 첫 프레임을 FFmpeg 참조와 비교해 다르면 거부 | 없음(FilmCraft 꺼짐) | 합성 AVC-I로 E7 재현 → 거부 확인 | 설정 끔 |
| 3 | 재생 쪽 실익 작업: 보정 재생 미리보기 ↔ 프레임 결과 캐시 공유, 인터레이스 원본 재생 프록시 구간 우선 | 체감 개선 | 5절 같은 시험으로 전후 수치 | 기능 플래그 |
| 4 | (선택) FilmCraft 백엔드 실험 플래그 — `NEWS_EDITOR_EXPERIMENTAL_FC=1`일 때만, 표시 전용, 허용 형식은 측정으로 이긴 것만(지금은 없음) | 기본 꺼짐 | 형식별 동등성·속도 시험 통과 | 플래그 끔 |
| 5 | (조건 충족 시) FFI 바인딩으로 Y'CbCr 평면 직접 교환 — 4절 조건 (a)(b)(c) | 미정 | 비트 동일 | 백엔드 제거 |

복구 렌더·방송 출력(melt XDCAM, `finalizeMxf`)은 모든 단계에서 그대로 둔다.

## 9. 첫 단계(1단계)의 범위·시험·되돌리기

- **범위**: 새 파일 `engine/media_backend.mjs`(인터페이스 + FFmpeg 구현). `engine/video_render.mjs`의 `previewSetup`에서 이미 있는 `io` 매개변수를 백엔드 객체로 일반화(기본값 = FFmpeg 백엔드). `engine/frame_preview.mjs`·`frame_worker`는 백엔드를 한 번 만들어 재사용. 화면·API·프로젝트 형식은 바꾸지 않음. FilmCraft 코드는 이 단계에 넣지 않음.
- **주의**: `engine/frame_preview.mjs`·`video_render.mjs`·`preview_cache.mjs` 등은 지금 **커밋되지 않은 다른 작업 변경이 있다**(git status). 1단계는 그 변경이 커밋된 뒤, 최신 코드를 다시 읽고 시작해야 한다.
- **시험**:
  1. 동등성: 시험 원본(MP4 720p, XDCAM 1080i, 합성 AVC-I 10bit + 기존 시험 픽스처) × 프레임 {0, 중간, 끝, 키프레임 직후} × 효과 {OFF, WB, 잡음, 노출 마스크, 흔들림} — 바꾸기 전 출력 버퍼 SHA-256과 **바이트 동일**.
  2. 기존 `npm test` 전부 통과.
  3. 취소·파일 전환: 지금 수치(9~18ms) 이하 유지.
  4. 5절 같은 시험(`experiment.mjs` 경로 A)으로 시간 회귀 없음(±10%).
  5. `auditRepository` 통과, 원본 SHA-256 전후 같음.
- **되돌리기**: 변경을 커밋 하나로 묶어 `git revert` 한 번으로 원상 복구. 프로젝트 파일·사용자 데이터는 건드리지 않으므로 데이터 되돌리기는 필요 없음.

## 10. 실행한 명령·바꾼 파일·검증

**실행한 명령(요지)**

```
node research/filmcraft-integration-2026-10-28/probe_stream.mjs
node research/filmcraft-integration-2026-10-28/probe_mcp.mjs
node research/filmcraft-integration-2026-10-28/experiment.mjs mp4_8min <MP4>
node research/filmcraft-integration-2026-10-28/experiment.mjs xdcam_mxf_1080i <MXF> --denoise
node research/filmcraft-integration-2026-10-28/fidelity_baseline.mjs <원본> <프레임>
node research/filmcraft-integration-2026-10-28/bench_playback.mjs <label> <원본> [300] [--assume709 --chain-only]
node research/filmcraft-integration-2026-10-28/bridge.mjs
filmcraft-cli bench-decode <원본> --frames N      (bench_playback 안에서)
ffmpeg … -f null - / -f rawvideo NUL              (같은 프레임 수 비교)
ffmpeg … -c:v prores_ks …                        (합성 AVC-I·중간 파일 생성, media/ 아래)
git -C <scratchpad>/src/fc log / show v0.6.0     (FilmCraft 소스 판 확인)
```

**바꾼 파일**: 앱 코드 없음. 새 폴더 `research/filmcraft-integration-2026-10-28/`(스크립트 7개, `REPORT.md`, `.gitignore`, `out/*.json`). `docs/DECISIONS.md`(D-102), `docs/PROGRESS.md`, `docs/TEST_REPORT.md`에 맨 위 항목 추가. 큰 시험 매체(`media/`)와 PNG·MP4·MOV는 `.gitignore`로 제외.

**검증**: 모든 실험 원본 SHA-256 전후 같음(`source_unchanged: true`). 사용자 데이터 폴더(`%LOCALAPPDATA%\NewsEditor`)와 사용자 서버(PID 18452)는 건드리지 않음. 생성형 기능은 부르지 않았다(FilmCraft MCP에서 쓴 명령: `mediaBrowser.openInSource`, `file.exportFrame`, `source.inspect`, `perf.stats`뿐). 안전 검사와 프로세스 정리 결과는 아래 11절.

## 11. 정리·안전 검사

- `node --check` 새 스크립트 7개 통과.
- `auditRepository()` → `{"ok":true,"findings":[]}`.
- 실험 종료 후 filmcraft-cli·ffmpeg·melt 프로세스가 남아 있지 않음을 확인했다(Win32_Process). 사용자 서버 PID 18452는 그대로 실행 중이다.
- 만든 큰 중간 파일(Y4M 373MB, ProRes 2개 55.9MB)과 재생 프록시 캐시는 지웠다. 재현용 합성 원본 `media/synth_avci_1080i_422p10.mxf`(6.2MB)만 남겼다(.gitignore 대상).
- FilmCraft 소스 사본은 세션 임시 폴더(scratchpad)에만 있고 저장소에는 넣지 않았다.

## 12. 남은 일

- 1단계(9절)는 사용자 승인 후 시작한다. 미커밋 engine 변경을 먼저 정리해야 한다.
- 실제 P2 카드(E:)를 연결하고 4·5절 시험을 다시 해야 한다(`experiment.mjs`, `bench_playback.mjs`에 경로만 바꿔서).
- FilmCraft 최신판(0.13.0) 설치본이 생기면 E4·E7을 다시 재 본다. 소스상으로는 인터레이스·10bit 거부가 그대로다.
- `bridge.json`의 `wb_on_bridge_vs_direct`는 **근거로 쓰지 않는다**: 합성 원본 MXF에 색 표기가 남지 않아 WB가 건너뛰어졌고(`wb_effect_size` 0), 처리 전 프레임끼리 비교한 값이다. 색 표기를 남기거나 BT.709 간주를 켜고 다시 재야 한다.
- 외부 검토 요청: [REVIEW_REQUEST.md](REVIEW_REQUEST.md)(Codex 검토 → `REVIEW_CODEX.md`).
