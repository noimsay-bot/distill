# R1(P1) 출력 재사용 확인 중 원본 변경 경합 — 수정·검증 (D-093)

작업일 2026-10-26, 이 PC `C:\Users\Jnote\Desktop\news-editor`, 기준 커밋 24d6a5b(`base-commit.txt`). 리뷰 원자료 `research/filmcraft-review-followup-2026-10-25/`는 수정하지 않았다(재현 스크립트는 이 폴더에 복사해 실행).

## 원인
`engine/render.mjs` `reusableRender`는 의존성 → 원본 deep 해시 → 출력 SHA-256 → 원본 deep:false(존재·크기만) → 성공 순서였다. 출력 해시를 읽는 동안 원본을 같은 크기로 바꾸면 마지막 확인이 크기만 봐서 통과했다. 톤 맞추기 기준 파일도 처음 해시 뒤 다시 보지 않았다.

## 수정
- 검사 시작(의존성 해시 전)과 성공 직전에 주 영상·별도 음성·(음성 효과가 켜졌을 때) 톤 맞추기 기준 파일의 상태 지문(`stat` bigint: dev·ino·size·mtimeNs·ctimeNs·birthtimeNs)을 비교. 하나라도 다르거나 없으면 `MEDIA_MISMATCH`(`SOURCE_CHANGED_DURING_CHECK`).
- 순서 변경: 출력 SHA-256 → 원본 SHA-256 → 기준 파일 다시 해시 → 지문. 원본을 읽은 뒤 성공까지 간격 축소. 해시 도중 사라진 파일 = `SOURCE_UNREADABLE` → MEDIA_MISMATCH.
- 각 단계와 성공 직전 취소 → `CANCELLED`.
- 검사 시작 2.5초 안(또는 미래)에 쓰인 파일은 시각 해상도 때문에 지문을 믿지 않는다: 확인은 그대로(바뀐 원본은 거부), 통과해도 재사용 대신 렌더(null).
- 프로젝트 해시 자동 갱신 없음, 실패 시 기존 출력·보고서·프로젝트 그대로.

## 보장 범위와 한계
- 범위: 주 영상, 별도 음성(P2 작업 음성), 톤 맞추기 기준 파일. 같은 크기 내용 변경·삭제·같은 내용 교체·여러 파일 순차 해시 중 앞서 확인한 파일의 변경.
- **출처(origin) 카드 파일은 지문·해시 모두 하지 않는다** — 카드 원본까지 검증했다고 보지 않는다.
- 막지 못하는 것: 시각(ChangeTime 포함)을 일부러 위조하는 프로그램, 메모리 매핑 쓰기의 시각 갱신 지연, 서버 시계가 어긋난 네트워크 드라이브의 '최근 쓰기' 판정, 성공 반환 뒤의 변경. 파일 잠금·스냅샷은 하지 않는다.

## 결과 파일
| 파일 | 내용 |
|---|---|
| `before-fix-repro-*.json/.log` | 수정 전: 엔진 primary·companion `reuse_accepted=true`, API `ok=true stage=reused` (종료 0 = 문제 존재) |
| `after-fix-repro-*.mjs/.json/.log` | 같은 시나리오, 정상 기대: MEDIA_MISMATCH, API `ok=false stage=reuse_check`, 출력·보고서 불변 (종료 0) |
| `after-fix-original-repro-*.log` | 원래 재현 스크립트는 이제 assertion 실패(정상) |
| `new-tests-against-old-render.log` | 새 `tests/reuse_race.test.mjs`를 수정 전 render.mjs로 → 4/4 실패 |
| `targeted-tests.log` | 집중 회귀 7개 파일 38/0/0 |
| `npm-test.log` | 263개 중 261/2/0 — 실패 FC-gui(부하 시간 초과, 단독 통과 `rerun-restore-api.log`), D080 VFR 취소 ABORT_ERR(단독 `rerun-d080.log`·기준 커밋 `base-commit-d080-vfr.log`에서도 같음 → 기존 문제). `npm-test-interrupted.log`는 세션 종료로 중단된 첫 실행 |
| `quality.log`, `quality-comparison.json` | 품질 3/5 불합격, 8항목 판정·측정값이 기존 기준과 같음(신규 회귀 없음) |
| `self-test.log` | 29/0 |
| `perf-reuse.mjs/.json/.log` | 308MB 1080p: 렌더 7.4초, 재사용 확인 중앙값 3.0초(출력 해시 1.3 + 원본 해시 1.3초) |
| `ntfs-stat-probe*.{mjs,log,txt}` | NTFS 지문 감지 확인, 같은 틱 쓰기 미감지 1회 사례 |

원본 무결성: 리뷰 시험 영상 SHA-256 b38b241d…4fd73 전후 동일, 의도적 변경은 시험 소유 복사본에만. 생성형 기능·외부 전송·모델 다운로드 없음, `auditRepository()` ok·findings 0.
