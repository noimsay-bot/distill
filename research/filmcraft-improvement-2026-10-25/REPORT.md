# FilmCraft 분석 기반 통합 개선 — 구현·측정 기록

2026-10-25. 지시서: `CLAUDE_FILMCRAFT_IMPROVEMENT_TASK.md`. 근거: `research/filmcraft-2026-10-24/REPORT.md`, `research/filmcraft-performance-2026-10-25/REPORT.md`.
결정 기록은 `docs/DECISIONS.md` D-085 ~ D-089. 이 폴더의 측정 자료는 새로 만든 것이며 기존 FilmCraft 분석 근거는 덮어쓰지 않았다.

## 1. 측정 조건

- PC: Ryzen 5 5600(논리 12) · RAM 32GB · GTX 1660 SUPER · Windows 11 · Node 24.14.0 · Shotcut 동봉 FFmpeg.
- 변경 전 = `git archive HEAD`(bdbf340)로 꺼낸 앱·엔진 사본, 변경 후 = 작업 트리. 둘 다 실제 서버를 띄워 HTTP로 같은 순서·같은 설정으로 요청(`bench-preview.mjs`, `bench-import.mjs`). 사용자 데이터 폴더와 분리(`LOCALAPPDATA`를 임시 폴더로).
- 서버 이벤트 루프 지연·메모리는 측정 전용 preload(`eld-preload.mjs`, IPC)로 잰다. 처음 판은 0.1초마다 파일을 써서 백신 검사 때문에 250ms 튐이 생겼다(측정 오염) — IPC로 바꾼 뒤 전후를 모두 다시 쟀다.
- 보정 프레임: 예열 1회 뒤 5회, 중앙값. 불러오기: 전후를 번갈아 5회, 중앙값. OS 파일 캐시는 비우지 않았다(warm). 상태 요청 지연 = 20~25ms마다 `/api/restore/state?light=1`.
- 입력(모두 로컬 합성 시험 자료, 사용자 원본 아님): `common-1080p.mp4`(이전 연구, H.264 8bit 4:2:0 32프레임), `synth-1080i25-422p10-4ch.mov`(ProRes HQ 10bit 4:2:2 인터레이스, 4채널 24bit), `synth-2160p25-422p10.mov`(4K ProRes 10bit 4:2:2), `synth-1080p25-h264-10min.mp4`(10분), `synth-1080i2997-mpeg2-422-60s.mxf`(XDCAM 계열 MPEG-2 4:2:2 50Mbps 1080i MXF 60초).
- 실제 P2 AVC-Intra 1080i 카드, 느린 외장·네트워크 저장장치, 송출 장비 인수 검사는 자료가 없어 **미검증**.

요약 수치는 `SUMMARY.json`(`node summarize.mjs`), 원자료는 `bench-preview-*.json`, `import-runs/*.json`, 로그 `*.log`.

## 2. 보정 정지 프레임(`/api/restore/frame`) — 중앙값 ms, 상태 요청 p95 ms

| 입력 · 상황 | 변경 전 | 작업자만(재사용 끔) | 변경 후 | 픽셀 |
|---|---:|---:|---:|---|
| 1080p · 효과 끔 같은 프레임 | 287 (p95 71) | 219 (2.6) | **1.3** (1.4) | 같음 |
| 1080p · WB 같은 프레임 | 517 (349) | 506 (1.4) | **1.1** (1.1) | 같음 |
| 1080p · WB 이웃 프레임 | 521 (342) | 458 (1.7) | **231** (1.1) | 같음 |
| 1080p · WB 값 변경 | 500 (344) | 478 (1.5) | **221** (1.0) | 같음 |
| 1080p · 노출 마스크 이동 | 1768 (596) | 1639 (1.6) | **1180** (1.2) | 같음 |
| 1080p · 노출 같은 프레임 | 1805 (566) | 1647 (1.3) | **1.0** (0.8) | 같음 |
| 1080p · 노이즈(반경 1) 이웃 | 5027 (3750) | 4625 (1.0) | **3574** (1.0) | 같음 |
| 1080i 10bit · WB 이웃 | 491 (299) | — | **257** (1.1) | 같음 |
| 1080i 10bit · 노이즈 이웃 | 5278 (4084) | — | **4219** (1.1) | 같음 |
| 4K 10bit · WB 이웃 | 1215 (898) | — | **911** (1.2) | 같음 |
| 4K 10bit · 노출 같은 프레임 | 5903 (1673) | — | **1.0** (0.8) | 같음 |
| 4K 10bit · 노이즈 이웃 | 19031 (1463, 연결 끊김 발생) | — | **15000** (1.0) | 같음 |

- **작업자로 옮긴 효과(응답성)**: 서버 이벤트 루프 최대 지연 97~15,351ms → 15~20ms(Windows 타이머 해상도 수준). 4K 노이즈 미리보기 동안 예전 서버는 메인 스레드가 최대 15.4초 멈췄고 벤치의 상태 요청 연결이 끊겼다(ECONNRESET — 첫 4K 실행이 그래서 중단됨, 벤치를 고쳐 다시 잼).
- **재사용 효과(계산량)**: 같은 프레임·같은 설정 = 결과 재사용(디코드·처리·PNG 0회). 값만 바꿈 = 원본 디코드 0회 + 처리 + PNG 1장. 이웃 프레임 = 앞서 읽은 프레임 또는 같은 ffmpeg 이어 읽기. PNG는 같은 형식·크기면 지속 변환기(프로세스 시작 약 85ms → 그림 1장 8~9ms, 바이트 동일).
- 남은 비용은 보정 계산 자체(1080p WB 약 230ms, 4K 약 4배, 노이즈 v2·인물 기준 학습)다. 처리 결과가 원본 해상도 정밀 계산이므로 줄이지 않았다(축소 빠른 미리보기는 도입하지 않음 — §6).
- 4K 10bit 캐시: 최대 RSS 1.5GB(캐시 상한 1GB = RAM의 6%, `NRS_PREVIEW_CACHE_MB`로 조정).

## 3. 불러오기(5회 중앙값, ms — 요청 시작부터)

| 입력 | 단계 | 변경 전 | 변경 후 |
|---|---|---:|---:|
| MPEG-2 1080i MXF 60초(브라우저 프록시 생성) | 첫 API 응답 | 205 | 215 |
| | 첫 원본 스트림 바이트 | 636 | 614 |
| | 첫 보정 화면 | 729 | 733 |
| | **프록시 만드는 중 뒤쪽 탐색** | **1246** | **935** |
| | 원본 해시 완료 | 1325 | 1046 |
| | 개요(파형·썸네일) | 2523 | 2362 |
| | 프록시 완성 | 3525 | 3902 |
| | 상태 요청 p95 | 27.9 | 12.6 |
| H.264 10분 MP4(브라우저가 바로 재생) | 첫 API 응답 | 537 | 541 |
| | 첫 보정 화면 | 1077 | 1116 |
| | 뒤쪽 탐색 | 1461 | 1315 |
| | 원본 해시 완료 | 1678 | 1317 |
| | 개요 | 2761 | 3103 |

- 백그라운드(표시 프록시·개요 썸네일·파형) 외부 프로세스를 낮은 우선순위로 돌려(D-086) 사용자 탐색이 먼저 CPU를 쓴다. 대가로 프록시 완성·개요가 6~12% 늦다(의도한 교환).
- 일반 MP4 시간축 정밀 검사(전체 패킷 PTS)는 716MB 파일에서 0.36초(캐시 warm)라 첫 화면과 분리하지 않았다. 느린 저장장치에서는 파일 전체를 읽으므로 길어질 수 있다 — 미측정, 남은 후보.
- 불러오기 중 메인 스레드 최대 지연이 아직 약 100ms(개요 파형 계산·패킷 목록 해석) 남아 있다.

## 4. 출력

- **복구 렌더**(1080i 10bit 4:2:2 100프레임, 노이즈 반경 1, 실제 화면에서 실행): 100 = 100프레임, TFF 유지, PTS 최대 오차 0, 음성 패킷 188개 검증, 원본 SHA-256 변경 없음. 단계 분해(D-088): encode 66.1초 중 처리 작업자 대기 64.6초 · 디코더 대기 0.86초 · 인코더 대기 0.24초 · 조립 복사 791MB(= 7.9MB × 100, 프레임당 1회). 병목은 노이즈 처리 계산.
- 같은 원본·같은 설정으로 다시 렌더: **0.57초**(보고서·출력 SHA-256 확인 후 재사용, D-089). 값·마스크·원본·출력 파일이 바뀌면 재사용하지 않음(시험).
- 프레임 조립: 예전은 디코더 청크(파이프 단위)마다 `Buffer.concat`으로 누적 — 프레임 하나에 (프레임 크기/청크 크기)²에 비례하는 복사. 지금은 프레임 공유 메모리에 1회 복사(바이트 동일 — 렌더 통합 시험).
- 음성 렌더: 채널마다 인터리브 작업 파일 전체를 다시 읽던 것을 디코드 한 번에 채널별 파일로(표본 동일 — 시험).
- **타임라인 MPEG-2 출력**(실제 화면에서 실행, 작업 폴더 C:, 출력 D:): melt 인코드·마무리 결과를 출력 폴더에 숨김 이름으로 → 검증(17항목 통과, 최종 이름 전) → 같은 폴더 이름 바꾸기 0ms. 예전은 작업 폴더에 만든 뒤 다른 드라이브면 `copyFileSync` 전체 복사. 이 PC(NVMe, 캐시)에서 512MB 복사 118ms라 이득은 느린 대상(HDD·USB·네트워크)에서 크다 — 그 환경은 미측정.
- `finalizeMxf`는 영상 stream-copy다(MPEG-2를 두 번 인코드하지 않음).

## 5. 화면(레이아웃)

- 전후 캡처: `screens/before-*.jpg`, `screens/after-*.jpg`.
- 1600×1000 실측(변경 후, px): 소스 566 · 프로그램 566 · 속성 454 / 위 532 : 아래 401(57:43) / 빈 461 · 도구 64(간격 포함) · 타임라인 949 · 미터 116(간격 포함) — FilmCraft 관찰값 570 · 570 · 450 / 523 : 394 / 463 · 64 · 944 · 116과 같은 비율. 1920×1080: 680 · 680 · 545 / 577 : 436 / 566 · 64 · 1164 · 116. 1920×1080·1366×768에서 페이지 스크롤 없음, 핵심 조작부(재생·I/O·추가·스크럽·도구·출력) 모두 패널·화면 안.
- 실제 흐름 확인(브라우저): 빈 폴더 열기 → 클립 선택 → 소스 모니터 → 스크럽·I/O(10~60) → 타임라인 추가 → 되돌리기·다시 실행(버튼·Ctrl+Y) → 프로그램 스크럽 → C 자르기 → 속성에 고른 클립 → 도구 줄 "복구" → 복구 화면(원본/결과, 효과 컨트롤 탭) → 노이즈 켜고 값 연속 변경(마지막 값만 화면에) → 스코프 탭을 열 때만 계산 → A/B 재생 중 미터 −18.1 dBFS(사인 진폭 0.125 = −18.06 dBFS) → Alt+4 내보내기 → 복구 렌더 → 재렌더 재사용 → 타임라인 MPEG-2 출력. 분할 끌기·새로고침 뒤 유지·편집/복구 공유·기본 배치 복원 확인.
- 발견해서 고친 것: 영상이 아직 준비되지 않은 동안 I/O가 0으로 찍힘(소스 위치를 따로 기억), 분할값이 편집/복구에 따로 저장돼 새로고침 뒤 다르게 보임(공유로).
- 남은 것: 편집 타임라인·소스 시간코드가 29.97fps 가정(예전부터 — 25fps 원본에서 표시가 어긋남), FilmCraft의 자유 도킹·작업공간 프리셋 여러 개는 구현하지 않음(기본 배치·가져오기 배치만).

## 6. 검토했지만 하지 않은 것(근거)

- 축소/ROI 빠른 미리보기: 노이즈 반경·feather·필드 이웃·인물 기준 좌표의 해상도 의존 검증이 먼저 필요. 정확 결과와 캐시만으로 같은 프레임·값 변경이 크게 줄어 이번에는 도입하지 않음.
- 인물 기준 분석과 본 렌더 디코드 결합: 프레임 n 처리에 뒤쪽 기준(약 0.5초 뒤)이 필요해 4K 10bit에서 약 15프레임(≈500MB)을 붙잡아야 한다. 메모리 대비 이득이 불확실해 보류.
- 출력 후검증 축소: 하지 않음. 원본 패킷 수·사후 해시가 원본을 다시 읽지만 탐지 능력을 줄이지 않기 위해 유지.
- SIMD·네이티브·GPU: 남은 병목은 노이즈 v2·WB·인물 기준의 JS 픽셀 계산. GPU 디코드/인코드는 이 병목과 무관. 10bit 4:2:2 인터레이스의 하드웨어 경로는 FilmCraft에서도 확인되지 않음. 동일 신호·허용 오차 시험 설계가 먼저 — 다음 단계 후보로만 기록.

## 7. 실행 명령

```
node research/filmcraft-improvement-2026-10-25/bench-preview.mjs --root <before 사본> --label before --port 4351 [--media …]
node research/filmcraft-improvement-2026-10-25/bench-preview.mjs --root D:/news-editor --label after --port 4352 [--media …]
NRS_PREVIEW_REUSE=0 node research/filmcraft-improvement-2026-10-25/bench-preview.mjs --root D:/news-editor --label worker-only --port 4353
node research/filmcraft-improvement-2026-10-25/bench-import.mjs --root … --label before|after --media … --out import-runs/…
node research/filmcraft-improvement-2026-10-25/summarize.mjs
```

합성 시험 미디어(`media/`, 저장소에 넣지 않음 — `.gitignore`) 만들기(Shotcut 동봉 ffmpeg):

```
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=25:duration=4 -f lavfi -i sine=frequency=440:sample_rate=48000:duration=4 -f lavfi -i anoisesrc=color=pink:amplitude=0.05:sample_rate=48000:duration=4 -filter_complex "[1][2][1][2]amerge=inputs=4[a]" -map 0:v -map "[a]" -vf setparams=field_mode=tff:color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv -pix_fmt yuv422p10le -c:v prores_ks -profile:v 3 -flags +ilme+ildct -c:a pcm_s24le synth-1080i25-422p10-4ch.mov
ffmpeg -f lavfi -i testsrc2=size=3840x2160:rate=25:duration=2 -f lavfi -i sine=frequency=440:sample_rate=48000:duration=2 -map 0:v -map 1:a -vf setparams=field_mode=prog:color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv -pix_fmt yuv422p10le -c:v prores_ks -profile:v 2 -c:a pcm_s24le synth-2160p25-422p10.mov
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=25:duration=600 -f lavfi -i sine=frequency=330:sample_rate=48000:duration=600 -map 0:v -map 1:a -c:v libx264 -preset ultrafast -crf 30 -g 50 -pix_fmt yuv420p -c:a aac -b:a 128k synth-1080p25-h264-10min.mp4
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=30000/1001:duration=60 -f lavfi -i sine=frequency=440:sample_rate=48000:duration=60 -map 0:v -map 1:a -vf setparams=field_mode=tff:color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv -c:v mpeg2video -pix_fmt yuv422p -b:v 50M -minrate 50M -maxrate 50M -bufsize 17825792 -g 15 -bf 2 -flags +ilme+ildct -c:a pcm_s24le -ac 2 -f mxf synth-1080i2997-mpeg2-422-60s.mxf
```
SHA-256(앞 16자리): 15dec1f492aa2556 · 9be9a37898476498 · 3f5a2d5a90d47d51 · d8c6db4f663365fb. 모든 전후 실행에서 같음(원본 불변). 이전 연구 `common-1080p.mp4` = b38b241d8eece590…(이전 기록과 같음).
