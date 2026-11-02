#!/usr/bin/env bash
# FilmCraft 실험 사본(D:\filmcraft-aprime\src)에 A′ 공급자를 연결하는 최소 패치. 제품 저장소와 무관.
set -euo pipefail
cd /d/filmcraft-aprime/src
[ -d crates/aprime-ffsrc ] || mv ../aprime-ffsrc-staging crates/aprime-ffsrc
# 1) 작업공간 의존성 이름
grep -q '^filmcraft-aprime-ffsrc' Cargo.toml || sed -i 's#^filmcraft-media = { path = "crates/media" }#&\nfilmcraft-aprime-ffsrc = { path = "crates/aprime-ffsrc" }#' Cargo.toml
# 2) 엔진이 이 크레이트에 의존
grep -q 'filmcraft-aprime-ffsrc' crates/engine/Cargo.toml || sed -i 's#^filmcraft-codecs = { workspace = true }#&\nfilmcraft-aprime-ffsrc = { workspace = true }#' crates/engine/Cargo.toml
# 3) 미디어 풀 기본 opener 목록 끝에 manifest opener 추가(내장 opener가 먼저 시도됨)
grep -q 'aprime_ffsrc::opener' crates/engine/src/media_pool.rs || sed -i 's#openers: RwLock::new(filmcraft_codecs::openers()),#openers: RwLock::new({\n                let mut o = filmcraft_codecs::openers();\n                o.push(filmcraft_aprime_ffsrc::opener); // A′ experiment (news-editor research)\n                o\n            }),#' crates/engine/src/media_pool.rs
# 4) 가져오기 확장자에 ffsrc
grep -q '"ffsrc"' crates/media/src/lib.rs || sed -i 's#"3gp", "y4m", "apv",#"3gp", "y4m", "apv", "ffsrc",#' crates/media/src/lib.rs
# 5) 시작할 때 자동 업데이트 확인(GitHub 요청)을 환경 변수로 끈다(Codex 재검토 S3). 소스에는 끄는 스위치가 없다(main.rs가 항상 true)
grep -q 'FILMCRAFT_NO_UPDATE_CHECK' apps/filmcraft/src/main.rs || sed -i 's#app.set_startup_update_check(true);#app.set_startup_update_check(std::env::var_os("FILMCRAFT_NO_UPDATE_CHECK").is_none()); // A′ experiment: offline runs#' apps/filmcraft/src/main.rs
git diff --stat
