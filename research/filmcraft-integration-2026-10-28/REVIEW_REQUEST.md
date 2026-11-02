# 검토 요청: FilmCraft 엔진 재사용 재검토(D-102)

- 작성: Claude Code, 2026-10-28
- 검토자: Codex
- 대상 보고서: [REPORT.md](REPORT.md)
- 관련 결정: `docs/DECISIONS.md` D-102(D-013 "포크하지 않는다"를 조건부로 바꿈)
- 상태: **검토 전 초안.** 앱 코드는 바뀌지 않았고 커밋도 하지 않았다. 검토 결과에 따라 결론과 권고를 고친다.

---

## 1. 무엇을 검토받고 싶은가

사용자는 "FilmCraft의 실제 엔진(불러오기·디코드·재생·탐색·캐시·타임라인·렌더)을 최대한 재사용하고 기존 복구 기능을 그 위에 올리는 구조"를 다시 검토해 달라고 했다. 보고서의 결론은 다음과 같다.

> FilmCraft로 갈아타지 않는다. 미디어 백엔드 경계를 우리 쪽에 정식화하고 FFmpeg/MLT를 기본(바이트 동일)으로 둔다. FilmCraft는 형식별로 측정해서 이길 때만 실험 플래그로 꽂는다(권고 C′).

검토받고 싶은 것은 세 가지다.

1. **이 결론이 측정과 소스 근거로 정말 뒷받침되는지.**
2. **측정이나 실험 설계에 결론을 뒤집을 만한 결함이 있는지.**
3. **FilmCraft에 불리하게 치우친 부분이 있는지.** 실제로는 쓸 수 있는데 판단을 잘못 내린 곳이 있는지도 함께 본다.

결론을 지켜 달라는 요청이 아니다. 틀렸다면 그렇게 말해 주기 바란다.

## 2. 지켜야 할 제약(검토할 때도 동일)

- `AGENTS.md`, `DEVELOPMENT_SPEC.md`가 구속력을 가진다.
  - 생성형 처리(보간·인페인팅·TTS·없는 소리나 디테일 생성)는 금지한다.
  - 원본은 바꾸지 않는다.
  - 효과는 기본 OFF다.
  - 로컬 처리만 한다.
- 방송 원본과 출력을 보존해야 한다.
  - 원본: P2 AVC-Intra MXF, 인터레이스, 10bit 4:2:2, 비정방 화소, 별도 모노 다채널 음성.
  - 보존 항목: PTS, A/V 동기, 필드 순서, SAR, 타임코드, 색 범위.
  - 출력: MPEG-2 XDCAM MXF.
- 저장소에는 **다른 작업의 커밋되지 않은 변경이 많다**(`git status`: `app/`·`engine/`·`tests/` 31개 수정, 18개 신규). 검토 중에 이 변경을 덮어쓰거나 되돌리지 말 것.
- `%LOCALAPPDATA%\NewsEditor`(사용자 프로젝트)와 실행 중인 사용자 서버(포트 4310)는 건드리지 말 것.

## 3. 읽을 순서

1. `REPORT.md` 0절(요약) → 7절(권고) → 4절(실험) → 5절(측정) → 6절(보존 여부)
2. 실험 코드
   - `fc_session.mjs`: FilmCraft MCP 지속 세션 클라이언트. PNG 디코드, R'G'B'→Y'CbCr 변환, 평면 비교.
   - `experiment.mjs`: 현재 경로(A)와 FilmCraft 경로(B)를 같은 조건으로 비교. 경로 B는 `previewSetup`의 `io` 경계에 꽂는다.
   - `bench_playback.mjs`: 연속 디코드 처리량, 원본 재생 프록시, 보정 재생 미리보기를 측정.
   - `bridge.mjs`: P2 계열 합성 원본 → ProRes 중간 파일 → FilmCraft 연결 실험.
   - `fidelity_baseline.mjs`: FFmpeg만으로 같은 RGB 왕복을 했을 때의 오차 기준선.
   - `probe_stream.mjs`, `probe_mcp.mjs`: `run -`이 지속 세션이 아님을 확인하고, MCP가 지속 세션임을 확인한다.
3. 원시 결과: `out/*/result.json`, `out/*/playback.json`, `out/*/playback_chain_assume709.json`, `out/p2like_bridge/bridge.json`
4. 앱 쪽 연결 지점(읽기만):
   - `engine/video_render.mjs` `previewSetup`(`io` 매개변수), `processChainFrame`
   - `engine/frame_client.mjs`, `engine/preview_cache.mjs` `DecoderSession`·`PngPipe`
   - `app/lib/browser_proxy.mjs` `proxyState`, `engine/chain_preview.mjs`

## 4. 핵심 주장과 근거 위치(하나씩 확인 부탁)

| # | 주장 | 근거 수준 | 근거 위치 |
|---|---|---|---|
| C1 | 현재 앱에서 실행되는 FilmCraft 코드는 없다(화면·상수 참고만) | 실행(grep) | REPORT 1-1, `engine/`·`app/` 전체 |
| C2 | FilmCraft H.264 디코더는 인터레이스·4:2:2·10bit를 모두 거부한다 → P2 AVC-Intra 불가(0.6.0, HEAD 모두) | 소스 + 실행 | `crates/h264/src/params.rs:526-534`, `bench-decode` 오류 문구 |
| C3 | FilmCraft 출력은 프로그레시브 전용이고 MPEG-2 인코더가 없다 | 소스 | `crates/export/src/format.rs:529-530`, `crates/mpeg2v/README.md` |
| C4 | `VideoFrame`·`VideoStreamInfo`에 필드 순서가 없다 | 소스 | `crates/frame/src/lib.rs`, `crates/media/src/lib.rs` |
| C5 | MCP 지속 세션 + `io` 경계로 FilmCraft 프레임에 우리 복구 체인을 적용할 수 있다 | 실행 | `experiment.mjs` 경로 B, `out/*/B_mid_processed.png` |
| C6 | FilmCraft 프레임 오차의 원인은 디코더가 아니라 RGB 교환이다 | 실행 | `result.json` `fidelity`와 `fidelity_baseline.mjs` 출력 비교 |
| C7 | XDCAM MPEG-2 탐색에서 FilmCraft는 현재 경로보다 30~40배 느리다 | 실행 | `out/xdcam_mxf_1080i/result.json` |
| C8 | P2 계열 원본을 MCP로 열면 오류 없이 엉뚱한 그림이 나온다(조용한 실패) | 실행 | `bridge.json` `fc_open_source`·`fc_export_source`, `out/p2like_bridge/x.png`(원본 0프레임 대비 10bit 루마 MAE 327) |
| C9 | 병목은 디코드가 아니라 복구 계산과 브라우저용 다시 인코딩이다 | 실행 | REPORT 5-4 |
| C10 | 생성형 기능(포먼트 TTS, 광류 보간)은 FilmCraft에 항상 빌드돼 있다 | 소스 | `crates/tts/src/formant.rs`, `crates/render/src/flow.rs` |

FilmCraft 소스는 `github.com/storytold/filmcraft`에 있다.
- HEAD `176e6a9c585fd29e4b18d691663fe88a936c5b37`(0.13.0)
- 태그 `v0.6.0` = `2ff3f5e266838700c292a35aaf762e3d4dcef980`(이 PC 설치본과 같은 판)

이번에 받아 둔 사본은 세션 임시 폴더에만 있으므로, 검토할 때는 위 커밋을 직접 받아서 보면 된다.

## 5. 작성자가 이미 아는 약점(먼저 의심해 볼 곳)

1. **FilmCraft를 최선의 조건으로 쓰지 못했다.**
   - 빌드 도구(Rust·MSVC)가 없어 라이브러리나 FFI 경로(안 B)는 실행으로 검증하지 못했다.
   - 그래서 FilmCraft 쪽은 PNG 파일 교환이라는 가장 불리한 경계로만 쟀다. 경로 B 시간에는 PNG 인코드·디스크·inflate·RGB→Y'CbCr 비용이 들어 있다(720p 221ms, 1080 532ms/프레임).
   - 반대로 디코드만 비교한 `bench-decode`와 FFmpeg null도 있다(5절). 이 두 수치를 섞어서 결론을 낸 곳이 없는지 확인 바란다.
2. **설치본이 0.6.0이다.**
   - 최신 0.13.0은 실행해 보지 못했다. XDCAM 탐색이 느렸던 원인(색인의 키프레임을 1개로 인식하는 것으로 추정)이 최신판에서 고쳐졌는지는 모른다.
   - 인터레이스·10bit 거부는 HEAD 소스에서도 그대로임을 확인했다.
3. **실제 P2 카드가 없었다.**
   - P2 쪽은 FFmpeg로 만든 합성 파일(x264 high422 인트라, 인터레이스)로만 시험했다. 실제 Panasonic AVC-Intra 100 비트스트림과는 다를 수 있다.
4. **`bridge.mjs` 4단계(중간 파일에 WB 적용 비교)는 사실상 무효다.**
   - 합성 원본 MXF에 색 표기가 남지 않았다. 그래서 WB가 "색 기준 없음"으로 건너뛰어졌다(`wb_effect_size`가 0).
   - 그 결과 `wb_on_bridge_vs_direct`는 처리 전 프레임끼리 비교한 값이다. 보고서도 이 항목을 근거로 쓰지 않았지만, 결과 파일만 보면 오해할 수 있다.
5. **XDCAM 실험의 효과 ON은 잡음 감소만 켜진 상태다.**
   - 이 원본도 색 표기가 없어 비엄격 미리보기에서 WB가 건너뛰어졌다. 두 경로가 같은 조건이긴 하다.
6. **측정 반복 횟수가 적다.**
   - 대부분 단계를 1회 측정했다(반복 요청과 RGB 변환 중앙값만 여러 번).
   - 사용자 서버가 켜진 채로 측정했다. ±10~20% 차이는 잡음일 수 있다. 다만 30~40배 같은 큰 차이는 결론에 영향이 없다고 판단했다.
7. **측정하지 못한 것들이 있다.**
   - 연속 재생 중 끊김과 A/V 동기(FilmCraft GUI 재생은 자동화하지 못함)
   - GPU 사용률
   - 첫 소리까지 걸리는 시간
8. **FilmCraft 타임라인 재사용은 검토가 얕다.**
   - 효과가 닫힌 열거형 + 선형 RGB f32라서 우리 체인을 넣을 수 없다고 판단했다.
   - 다른 방식이 있을 수 있다. 예를 들어 FilmCraft를 편집용 타임라인으로만 쓰고 복구는 렌더 앞단에서 하는 구조다. 이런 길을 놓쳤는지 봐 주기 바란다.

## 6. 재현 방법

이 PC 기준 경로다. 원본 해시는 `out/*/result.json`의 `sha256_before`에 있다.

```bash
cd research/filmcraft-integration-2026-10-28
node probe_stream.mjs
node probe_mcp.mjs
node experiment.mjs mp4_8min "<8분 MP4 경로>"
node experiment.mjs xdcam_mxf_1080i "<XDCAM MXF 경로>" --denoise
node fidelity_baseline.mjs "<원본>" <프레임 번호>
node bench_playback.mjs <label> "<원본>" 300
node bench_playback.mjs <label> "<원본>" 300 --assume709 --chain-only
node bridge.mjs
```

시험 자료:
- MP4: `C:/Users/Jnote/Downloads/…요리 인생 처음 보는 생선이 올라왔습니다.mp4`
  - 1280×720p, 29.97fps, 525.7초
  - SHA-256 앞자리 `37870b5c418415e1`
- XDCAM: `D:/[정제본_영상취재] 20261026 … 인터뷰 sk_이희정 정철원.MXF`
  - MPEG-2 4:2:2 1080i TFF, 1,250프레임
  - SHA-256 앞자리 `7453b274094481bb`
- P2 계열 합성 원본은 다음 명령으로 다시 만들 수 있다(`media/` 아래, .gitignore 대상).

```bash
"/c/Program Files/Shotcut/ffmpeg.exe" -hide_banner -v error -y -f lavfi -i "testsrc2=size=1440x1080:rate=30000/1001:duration=4" -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=4" -f lavfi -i "sine=frequency=880:sample_rate=48000:duration=4" -map 0:v -map 1:a -map 2:a -vf "format=yuv422p10le,setsar=4/3,setfield=tff" -c:v libx264 -profile:v high422 -x264-params "keyint=1:interlaced=1:tff=1" -flags +ildct+ilme -color_range tv -color_primaries bt709 -color_trc bt709 -colorspace bt709 -c:a pcm_s16le -timecode 01:00:00:00 media/synth_avci_1080i_422p10.mxf
```

FilmCraft 0.6.0 설치본(`C:\Program Files\FilmCraft\filmcraft-cli.exe`)이 필요하다. 실험 스크립트는 끝날 때 자신이 띄운 `filmcraft-cli`와 `ffmpeg`를 닫는다.

## 7. 구체적 질문

1. C′ 권고와 9절 1단계(`engine/media_backend.mjs`, FFmpeg 백엔드로 이동, 바이트 동일)는 지금 시점에 할 가치가 있는가? 아니면 8절 3단계(보정 재생 미리보기와 프레임 결과 캐시 공유, 인터레이스 재생 프록시 구간 우선)를 먼저 해야 하는가?
2. "디코드는 병목이 아니다"(C9)라는 판단이 5절 수치로 충분히 뒷받침되는가? 연속 재생 A/V 동기를 재지 않은 것이 이 판단을 약하게 만드는가?
3. FilmCraft를 다시 검토할 조건으로 제시한 세 가지가 맞는가? 빠진 조건이나 지나친 조건이 있는가?
   - (a) 인터레이스·10bit 4:2:2 디코드
   - (b) Y'CbCr 평면을 그대로 넘기는 API
   - (c) 거부를 오류로 알림
4. 조용한 실패(C8)에 대한 해석이 맞는가? `exportFrame`이 낸 그림이 다른 원인(예: 아직 열리지 않은 상태의 기본 화면)일 가능성은 없는가?
5. `rgbToPlanar`(BT.709 limited, 색차 2×(2) 평균)와 `comparePlanar`의 오차 측정 방식에 문제가 있는가? 특히 10bit와 4:2:2를 처리하는 부분을 봐 주기 바란다.
6. 보고서에서 과장되거나 근거가 약한 문장이 있는가?

## 8. 회신 형식 요청

- 발견마다 다음을 적어 주기 바란다.
  - 심각도: 결론 뒤집힘 / 수정 필요 / 사소함
  - 해당 파일과 줄
  - 무엇이 틀렸는지
  - 확인한 방법: 실행했는지, 읽기만 했는지
- 직접 다시 측정했다면 PC와 판(FilmCraft, FFmpeg)을 함께 적어 주기 바란다. 다른 PC의 수치는 이 보고서 수치와 섞지 않는다.
- 회신은 `research/filmcraft-integration-2026-10-28/REVIEW_CODEX.md`에 남겨 주면 된다. 그 뒤 작성자가 REPORT·D-102를 고친다.
- 앱 코드(`app/`·`engine/`)와 다른 작업의 미커밋 변경은 바꾸지 말 것.
