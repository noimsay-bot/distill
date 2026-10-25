# FilmCraft 성능 구조 근거 노트

수집일: 2026-10-25. 대상: `C:\Program Files\FilmCraft\filmcraft-cli.exe` 0.8.0 및 전날 확보한 두 EXE의 정적 근거. 제품 코드·기존 문서 변경 없음. 새 Ghidra 세션이나 사용자 미디어 렌더는 실행하지 않았다.

## 확인 수준

1. **실행 관찰:** 아래 JSON은 설치된 CLI의 읽기 전용 명령이 반환한 원본이다. 등록된 인터페이스가 실행되는 것은 확인했으나 카운터가 0인 상태를 처리 성능 검증으로 해석하지 않는다.
2. **정적 관찰:** 전날 REA/Ghidra가 정의된 문자열로 식별한 소스 경로·주소 및 바이트 스캔 오프셋이다. 경로만으로 알고리즘·스케줄링·제로 카피를 확인할 수 없다.
3. **적용 제안:** 우리 앱에 필요한 계측·캐시·버퍼 재사용·작업 우선순위를 제안할 수 있지만 이것을 FilmCraft에서 디컴파일해 검증한 구현이라고 부르면 안 된다.

## 1. 단계별 계측이 가장 강한 참고점

명령: `filmcraft-cli.exe --demo exec perf.stats`.

원본: [perf-stats-empty-demo.json](perf-stats-empty-demo.json). 실행 파일 SHA-256과 정확한 argv/종료코드/파일 해시는 [read-only-cli-manifest.json](read-only-cli-manifest.json)에 보관했다.

- decode: requests, samplesDecoded, samplesSkipped, framesDecoded, seeks, decodeMs, decodeMsPerSample.
- decode 캐시: cacheHits, cacheMisses, cacheHitRate, cacheMB, cacheBudgetMB, evicted.
- 디코더/메모리: liveDecoders, planePoolMB, planesReused, h264Threads.
- hardware: enabled, backend, sessions, frames, softwareFrames, declined, fallbacks.
- export.stages: setupMs, renderMs, waitMs, convertMs, encodeMs, muxMs, audioMs, loudnessMs, finishMs.
- export.hardware: sessions, frames, declined.
- jobs: running/total, media: openSources.

관찰 당시 decode/export 시간과 횟수는 0이었다. hardware.backend는 `Media Foundation`, enabled=true, h264Threads=12, cacheBudgetMB=1073.741824, openSources=10이었다. **하드웨어가 실제 프레임을 처리했다거나 캐시 히트가 발생했다고 주장하지 않는다.** 내장 데모의 열린 소스 10개/디코더 0개만으로 사용자 파일의 지연 디코딩 전체를 입증할 수도 없다.

우리 앱에 적용할 핵심: 단일 `처리 중` 시간 대신 원본 검사/메타데이터/첫 프레임/프록시/보정/프레임 변환/인코딩/후검증을 나눠 계측한다. 벤치마크는 최종 출력 전체 시간과 미리보기 지연을 구분하고, 반복 요청에서 cacheHit·seek·할당량·CPU/GPU 사용 경로가 실제로 바뀌는지 본다.

## 2. 프레임 캐시와 메모리 예산

명령: `filmcraft-cli.exe exec prefs.schema category=memory`.

원본: [prefs-schema-memory.json](prefs-schema-memory.json).

| 설정 | 반환값 | wired |
|---|---:|---|
| memory.frameCacheMb | 768 MB | true |
| memory.ramReservedGb | 4 GB | false |

프레임 캐시의 설명은 `Frame cache for monitors and thumbnails`다. UI 설정과 계측 필드가 함께 존재하는 점은 메모리 예산을 둔 프레임 재사용의 강한 설계 단서다. 그러나 이 실행에서 실프레임 재사용은 시험하지 않았다. 특히 schema의 768 MB와 새 headless `perf.stats`의 약 1 GiB 예산이 달랐다. GUI 설정과 새 headless 프로세스의 적용 경계를 확인하지 않고 숫자를 그대로 이식해서는 안 된다.

우리 앱 적용: 디코딩 결과를 원본 identity·stream·frame index·pixel format·해상도로 키를 잡아 재사용하고, 원본 디코드 캐시와 파라미터별 보정 결과 캐시를 분리한다. 엔진/필드·색 메타데이터와 소스 변경을 키에 포함해야 잘못된 프레임을 재사용하지 않는다. 버퍼 pool은 크기/형식별로 제한하고 전체 메모리 상한과 eviction/히트율을 계측한다. 이 자료는 FilmCraft의 실제 LRU 알고리즘이나 reference-count 방식까지 확인한 근거는 아니다.

## 3. 프록시가 명시적인 프로젝트 기능이다

명령: `filmcraft-cli.exe exec media.proxyPresets`.

원본: [proxy-presets.json](proxy-presets.json).

- 프록시용 ProRes 422 Proxy ¼/½, ProRes LT ½, H.264 ¼/½ (scale=0.25/0.5).
- 프록시가 아닌 full-size ProRes LT/HQ 및 H.264도 같은 프리셋 목록에 포함된다.
- 등록 명령 `media.createProxies`: items/preset/destination/attach/wait. 프리셋은 위 proxy 5종이며 기본 attach=true, wait=false.
- `media.attachProxies`, `media.detachProxies`, `media.reconnectFullRes`, `media.toggleProxies`가 별도 명령이다.
- `prefs.schema category=media`: media.enableProxies=false, wired=true.

원본 참조와 프록시 참조를 구분하고, 사용자가 상태를 알 수 있게 하는 구조는 참고할 수 있다. 프록시 생성이나 full-resolution 최종 출력 전환은 이번 읽기 전용 조사에서 실행하지 않았다. 현재 앱에 이미 프록시가 있다면 새 기능을 중복 구현하지 말고, 첫 재생을 전체 프록시 완성에 묶는지·선택 구간만 우선 처리할 수 있는지·프록시 재생성 캐시 키가 과도하게 바뀌는지를 먼저 확인해야 한다.

## 4. 재생 해상도에 따른 디코딩 속도/품질 교환

원본: [prefs-schema-playback.json](prefs-schema-playback.json).

- playback.draftDecode=false, wired=true. 설명: `Draft decoding at reduced playback resolution (H.264: faster, some frames less filtered)`.
- playback.hardwareDecoding=auto, wired=true, 선택지는 auto/off.
- playback.prerollSeconds=3, postrollSeconds=2, stepManyFrames=5는 wired=true.

`Draft`는 품질 교환을 명시한다. 방송 원본의 보정 판단·색/노이즈 평가·최종 출력에 같은 생략을 무표시로 적용하면 안 된다. 우리 앱에서는 탐색용 미리보기와 정밀 판단/최종 렌더 경로를 구분하고, 축소 미리보기 상태를 표시하는 설계만 참고하는 것이 안전하다. preroll은 사용자 인터페이스의 재생 전후 구간이며 디코더 prefetch를 입증하는 항목으로 부르면 안 된다.

## 5. UI 항목 중 연결되지 않은 설정이 있다

`prefs.schema`는 필드마다 wired 플래그를 반환한다. 따라서 표면상의 옵션을 성능 구현의 증거로 취급하면 안 된다.

- wired=false: playback.pauseEncoderQueue(재생 중 인코더 큐 중지), playback.disableVideoInBackground, playback.enableTransmit.
- wired=false: memory.ramReservedGb, media.hardwareDecoding(별도의 media 범주 설정), media.proresHardwareEncoding.
- wired=false: mediaCache.saveNextToMedia, mediaCache.databaseLocation.
- wired=true: mediaCache.location, management, olderThanDays, maxSizeGb.

특히 `pauseEncoderQueue=true`라는 값만 보고 FilmCraft가 재생 중 출력 작업을 자동 중지한다고 쓰면 틀릴 수 있다. 우리 앱에 foreground 작업 우선순위를 제안한다면 자체 설계 제안으로 적는다. wired=true 자체도 CLI의 연결 여부 자기보고이므로 실제 동작 벤치마크와 구분한다.

## 6. 디스크 캐시의 상태와 정책

명령: `filmcraft-cli.exe exec mediaCache.info`; `exec prefs.schema category=mediaCache`.

원본: [media-cache-info-empty.json](media-cache-info-empty.json), [prefs-schema-mediaCache.json](prefs-schema-mediaCache.json).

현재 headless 실행은 bytes=0, files=0, location=null, policy=never였다. 정책 schema는 never/olderThan/exceedsSize, olderThanDays=90, maxSizeGb=92를 반환했다. 실제 디스크 캐시 생성·재사용·삭제는 실행하지 않았다. `.cfa/.pek`를 원본 옆에 쓰는 옵션은 wired=false다.

우리 앱의 해시·metadata·thumbnail·waveform·proxy 캐시는 재사용 가능하지만 원본 변경 확인 및 동작 버전과 분리할 수 없다. 사용자 원본 폴더를 변경하는 FilmCraft식 선택지는 현재 앱의 원본 불변 원칙상 그대로 가져올 이유가 없다.

## 7. 출력: GPU 렌더와 하드웨어 인코딩을 구분한다

전날 수집한 [CLI 도움말](../filmcraft-2026-10-24/cli/help.txt)은 `--gpu-rendering auto|off`, scale, quality, --queue를 명시한다. EXE 바이트 문자열에는 `hardwareEncoding: off | auto`, `gpuRendering: off | auto`가 별도 설정으로 나타난다(GUI 파일 오프셋 46900746 부근, 키 gpuRendering 첫 관찰 오프셋 46874362).

`perf.stats`도 render/convert/encode/mux를 별도로 계측한다. GPU로 효과/합성을 처리하는 것, 하드웨어로 디코딩하는 것, 하드웨어 인코딩을 쓰는 것은 각각 다르며 한 옵션을 켠다고 전체 경로가 GPU가 되는 것이 아니다. 이번에는 실제 GPU 또는 하드웨어 인코더 세션을 실행하지 않았으므로 지원 코덱/가속 성공/속도 배수는 미확인이다.

## 8. 실행 파일의 모듈 경계

전날 Ghidra 정의 문자열 결과 [3-search_strings.json](../filmcraft-2026-10-24/3-search_strings.json), Evidence `ev_8f960c6e3a03c1b966856b217dc4fbcfb5018090fe22f86ab53635740ba0cc10`:

| GUI 문자열 | 주소 |
|---|---|
| crates\\engine\\src\\previews.rs | 0x142cbb56d |
| crates\\engine\\src\\perf.rs | 0x142cbd559 |
| crates\\engine\\src\\proxies.rs | 0x142cbe466 |
| crates\\engine\\src\\media_pool.rs | 0x142cc0c45 |
| crates\\engine\\src\\media_watch.rs | 0x142cc0e98 |
| crates\\export\\src\\pipeline.rs | 0x142ceae32 |
| crates\\gpu\\src\\export_renderer.rs | 0x142d04ba6 |
| crates\\codecs\\src\\gop.rs | 0x142c9d36b |

CLIにも対応する経路がある。例: previews 0x14209a06d、perf 0x14209be99、proxies 0x14209cda6、media_pool 0x14209f585、pipeline 0x1420c9092、GPU export_renderer 0x1420e2cb6 ([10-search_strings.json](../filmcraft-2026-10-24/10-search_strings.json), Evidence `ev_702de9d49828b2037cb0c04a8ef8533e940f7619aaac29c061cb45b218258ddd`).

이 경로들은 미디어 관리·미리보기·프록시·렌더·출력의 책임 분리를 추정하는 단서다. 호출 순서·복사 횟수·병렬도를 복원한 것은 아니다. `rayon`/`wgpu` 의존 경로나 Vulkan memory-budget/prefetch 문자열은 의존 라이브러리에도 포함되므로 앱 자체의 프레임 선행 읽기·제로 카피 구현 근거로 사용하지 않는다.

## 9. 루트의 같은 프로세스 벤치마크에 사용할 정확한 명령

701개 명령 목록에서 `perf.stats` 외의 reset/bench 명령은 관찰하지 못했다. `bench-decode`는 최상위 CLI 서브커맨드다. 새 프로세스마다 캐시·디코더가 초기화될 수 있으므로 반복 프레임의 메모리 재사용은 JSONL `run` 한 프로세스 안에서 시험해야 한다.

```json
{"id":"file.import","params":{"paths":["<test-media>"]}}
{"id":"mediaBrowser.openInSource","params":{"path":"<test-media>"}}
{"id":"file.exportFrame","params":{"target":"source","path":"<output-1.png>","format":"png","time":0}}
{"id":"perf.stats","params":{}}
{"id":"file.exportFrame","params":{"target":"source","path":"<output-2.png>","format":"png","time":0}}
{"id":"perf.stats","params":{}}
```

이것은 실제로 검증한 시험 결과가 아닌 루트 작업자를 위한 호출 예시다. 명령 스키마 원본은 전날 `cli/commands.json`에 있다. file.exportFrame는 path/format/depth/import/target/item/sequence/time을 받으며 초당 tick은 254016000000이다. 소스 열기가 이미 가져오기를 수행한다면 file.import는 생략 가능하므로 실제 반환값을 확인한 뒤 구성한다.

## 10. 미확인 사항

캐시 키/eviction 알고리즘, 프레임 풀의 동기화·버퍼 수명, 디코드 prefetch·비동기 큐/스레드 수, CPU→GPU 복사/다운로드 횟수, no-effect pass-through/smart render, 렌더 중간결과 재사용, 파라미터 변경에 따른 최소 무효화, AVC-Intra/인터레이스 가속 지원, 품질 동등성은 이번 하위 작업에서 확인하지 않았다. 설정이나 경로의 존재를 근거로 이 항목들을 구현 완료로 쓰면 안 된다.
