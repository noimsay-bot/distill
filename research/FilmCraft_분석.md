# FilmCraft 0.8.0 분석 (2026-10-17)

대상: `C:\Program Files\FilmCraft` (MSI 설치, 2026-10-17). 실행 파일 2개만 있는 단일 바이너리 배포.

## 방법
- 파일 버전 정보·Authenticode 서명·설치 레지스트리 확인
- 바이너리 문자열 추출(디컴파일 안 함). 라이선스 표기가 "MIT OR Apache-2.0"이라 분석 제한 없음
- `filmcraft-cli`로 직접 시험: `--help`, `export --list-presets`, `probe`, `bench-decode`, 가져오기→내보내기, `describe`(다운로드 명령은 실행 안 함)
- 시험 파일은 ffmpeg로 만든 합성 영상(방송 원본 아님)

## 기본 정보
| 항목 | 값 |
|---|---|
| 파일 | `filmcraft.exe` 84.8MB(GUI), `filmcraft-cli.exe` 68.6MB(헤드리스 엔진·자동화) |
| 버전 | 0.8.0 |
| 서명 | 유효, Learning Machines Inc (Atlanta, GA, US). 설치 게시자 표기 "Learning Machines LLC" |
| 라이선스 표기 | Copyright (c) the FilmCraft contributors. MIT OR Apache-2.0 |
| 소개 URL | https://getartcraft.com/apps/filmcraft, 바이너리 안 저장소 표기 github.com/storytold/filmcraft |
| 언어·구조 | Rust. 자체 작업 공간 크레이트 44개 + egui/wgpu(GPU 화면), symphonia(음성 디코드), rayon, tokio |
| 데이터 폴더 | `%APPDATA%\FilmCraft` (Logs, Recovery). 모델 파일 없음(받은 적 없음) |

## 구성 (자체 크레이트)
- 코덱 직접 구현: H.264 디코드/인코드, HEVC·AV1·VP8·VP9 디코드, ProRes·DNxHD/HR·APV 디코드/인코드, **MPEG-2 비디오 디코드**, AAC 디코드/인코드, AC-3/E-AC-3, Opus, FLAC, MP3
- 컨테이너: MP4/MOV, MKV/WebM, **MXF(OP1a·OP-Atom 읽기/쓰기)**, MPEG-TS/PS, Ogg, Y4M, DNG·EXR·TIFF 등 정지 영상
- 편집: 타임라인·트림·멀티캠·마스크·키프레임·Lumetri식 색보정(LUT, 로그 감마 프리셋)·스코프·자막(SRT/SCC/TTML/STL/MCC, 번인)·그래픽 템플릿
- 교환: AAF, OMF, EDL, FCP7 XML, FCPXML, OTIO
- 음성 효과(`audio-dsp`): EQ·다이내믹스·멀티밴드·**DeNoise·DeHum·DeReverb·DeClick·DeEsser·Enhance Speech**·라우드니스·리샘플. 모델 파일을 쓰는 흔적은 없어 신호 처리로 보이나 알고리즘은 확인하지 않음
- 하드웨어: Media Foundation, NVENC(내보내기), wgpu GPU 렌더
- 자동화: GUI를 `filmcraft --control PORT`로 띄우면 localhost JSON-lines 제어 서버, CLI `--bridge`로 조작, `mcp`로 MCP 서버(stdio). 명령마다 id·파라미터·단축키가 있어 스크립트로 전부 조작 가능

## AI 기능 · 네트워크
| 기능 | 내용 | 이 빌드 상태 |
|---|---|---|
| 합성 음성 내레이션(TTS) | Kokoro-82M(hexgrad) 음성 모델 + CMUdict를 HuggingFace·GitHub에서 받음. "Download the natural voices?" 확인 후 다운로드 | `tts.downloadVoices` 활성(기능 포함됨). 아직 받지 않음 |
| 음성 인식(전사) | Whisper tiny/base/small(OpenAI)을 HuggingFace에서 받음, 화자 분리 옵션 | GUI 문자열에 "This build has no speech-to-text"가 있어 빠진 것으로 보임(확정 못 함) |
| 그 밖의 생성형(이미지·영상 생성, 인페인팅, 업스케일, 프레임 보간) | 흔적 없음. "Frame Blending / Frame Sampling"만 있음(광류 보간 문자열 없음) | — |
| 네트워크 | 위 모델 다운로드 URL만 확인됨. 원격 측정·업데이트 확인 문자열은 찾지 못함 | 다운로드는 사용자 동작 시 |

## 직접 시험 결과 (합성 파일)
| 시험 | 결과 |
|---|---|
| MPEG-2 4:2:2 50Mbps 1080i TFF MXF OP1a (XDCAM HD422 형태) `probe` | 정상. "MPEG-2 Video (4:2:2@High)", "interlaced (upper field first)", 타임코드·인덱스 표시 |
| 같은 파일 `bench-decode` 30프레임 | 초당 319프레임 |
| H.264 High 4:2:2 Intra 10bit 1080i TFF MXF (AVC-Intra 형태, P2 원본과 같은 계열) | `probe`는 "AVC-Intra"로 인식, **디코드 실패: "unsupported media: H.264: interlaced (field / MBAFF) coding"** |
| 1080i TFF 원본 → 시퀀스 → "MXF OP1a DNxHR HQ" 내보내기 | 성공(60프레임, 2.4초). **출력은 progressive** (interlaced_frame=0). 바이너리 문자열 "FilmCraft's encoders write progressive frames"와 일치 |
| 내보내기 프리셋 39개 | H.264, ProRes, DNxHR, APV, MXF OP1a(DNxHR/ProRes/H.264), MXF OP-Atom(DNxHR), 이미지 시퀀스, WAV/AIFF/AAC/FLAC. **MPEG-2·XDCAM 출력 없음** |
| 색 메타데이터 없는 MPEG-2 파일 | `probe`가 Bt709로 표시(미기재를 709로 간주하는 것으로 보임) |

## 이 프로젝트(뉴스 원본 편집기)에 대한 의미
- **P2 원본(AVC-Intra 1080i)을 읽지 못한다.** 인터레이스 H.264를 지원하지 않아 주 소스를 열 수 없다. 이것만으로 지금은 대체 편집기로 쓸 수 없다.
- **인터레이스 출력이 없고 MPEG-2/XDCAM 출력도 없다.** 1080i 송출 납품 형식(XDCAM HD422 MPEG-2 MXF)을 만들 수 없다.
- **합성 음성(TTS) 기능이 들어 있다.** 명세 P0(생성 금지: TTS·대사 재생성 금지)와 맞지 않는다. 쓰더라도 이 기능은 쓰지 않아야 하고, 우리 도구에 통합하면 안 된다.
- 참고할 만한 점: MIT/Apache 라이선스, 자체 MXF 읽기/쓰기(OP1a·OP-Atom), 빠른 MPEG-2 4:2:2 디코드, AAF/FCPXML 교환, 스크립트 가능한 CLI·MCP. 프로그레시브 소스 정리나 교환 파일 변환 보조 도구로는 쓸 수 있다.
- 음성 복구(DeNoise·Enhance Speech 등)는 알고리즘을 확인하지 않았다. 비교하려면 같은 시험 신호로 무음→무음(T-02)·증폭 없음 시험을 먼저 해야 한다.

## 확인하지 못한 것
- 소스 저장소(github.com/storytold/filmcraft) 공개 여부와 내용
- Enhance Speech·DeNoise의 실제 알고리즘, Kokoro/Whisper 실행 방식(어떤 추론 엔진인지)
- 실제 P2 카드(폴더 구조, 연결 클립, 채널별 오디오 MXF) 가져오기
