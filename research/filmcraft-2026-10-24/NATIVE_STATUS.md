# REA / Ghidra 분석 상태

수집: 2026-10-24. 최종 결과 확인: 2026-10-25.

## 환경과 범위

- REA 6.7.0, Ghidra 12.1.4, Java 21.0.12.1+1.
- 원본 두 EXE를 읽기 전용 임시 프로젝트로 분석했다. 대상 원본 파일에 분석 주석이나 이름을 기록하지 않았다.
- 최초 GUI 전체 분석은 330,000 ms 시작 제한으로 실패했다. [native-first-timeout.json](native-first-timeout.json).
- 재시도는 같은 REA 서버 패키지를 별도 stdio 클라이언트에서 호출했다. 사용자 전역 설정은 바꾸지 않고 해당 프로세스에만 시작 제한 900,000 ms와 비활성 분석기 목록을 적용했다.
- 비활성화한 분석기: `Decompiler Switch Analysis`, `Decompiler Parameter ID`, `Stack`, `Call Convention ID`. 따라서 기본 전체 분석과 동일한 분석 품질·타입 추론을 주장하지 않는다.
- `node research/filmcraft-2026-10-24/native-analysis.cjs`가 수집 스크립트다. 임시 데이터베이스는 `close_binary`에서 제거되는 구조다.

## GUI EXE: 성공

`binary_overview` 및 세 가지 `search_strings` 호출이 성공했고 Evidence bundle을 내보낸 뒤 세션을 닫았다.

- 분석기가 식별한 함수: 100,006개.
- 정의된 문자열: 22,485개.
- 메모리 세그먼트: 8개.
- `crates` 문자열: 1,429건, `workspace`: 15건, `interlaced`: 0건.
- overview Evidence: `ev_c980ee6b074f79587582feb80014d3dd5584d4bc10721a73849542205fd79a80`.
- 근거: [2-binary_overview.json](2-binary_overview.json), [filmcraft.exe.native-evidence.json](filmcraft.exe.native-evidence.json).

이 성공은 REA→Ghidra→Java의 실제 대형 EXE 분석 경로가 연결되어 있음을 확인한다. 함수 수에는 분석기의 로컬/외부 함수 인벤토리가 포함되며 모든 원래 소스 함수가 정확히 복원됐다는 뜻은 아니다. PDB 참조는 있지만 원래 심볼·타입의 완전한 로드를 확인하지 못했다.

## CLI EXE: 성공

같은 프로파일에서 `binary_overview` 및 세 가지 `search_strings` 호출이 성공했다. Evidence bundle을 내보내고 `close_binary`가 반환한 것까지 확인했다.

- 분석기가 식별한 함수: 77,759개.
- 정의된 문자열: 18,215개.
- 메모리 세그먼트: 7개.
- `crates` 문자열: 1,228건, `workspace`: 5건, `interlaced`: 0건.
- overview Evidence: `ev_3c2b93265a8d82462165766da292777f2dbcf7736e2b00544657b1b8b5330665`.
- 근거: [9-binary_overview.json](9-binary_overview.json), [filmcraft-cli.exe.native-evidence.json](filmcraft-cli.exe.native-evidence.json), [14-close_binary.json](14-close_binary.json).

두 타깃 모두 읽기 전용 가져오기, 분석 결과 열람, 근거 내보내기, 세션 종료를 확인했다. 최초 기본 설정의 시간 제한은 재시도에서 해소됐으며 현재 남아 있는 연결 장애로 보고하지 않는다. 개별 알고리즘 복원 범위는 아래와 같다.

## 남은 범위

효과/DSP/코덱 함수의 의사코드, 호출 그래프, UI 명령에서 렌더 결과까지의 함수별 연결은 이번 보고서의 확인 범위에 포함하지 않는다. 문자열·명령 카탈로그를 디컴파일된 알고리즘으로 부르지 않는다.

별도로 `inspect_binary_layout`를 두 PE에 호출했으나 현재 도구가 Linux x64 pwntools 프로파일만 지원해 거부했다. Windows 파일에 대해 이 경로를 반복하지 않았다. 설치된 REA의 Windows PTY 캡처도 지원되지 않아 CLI 런타임 자료는 일반 프로세스 실행으로 수집했다.
