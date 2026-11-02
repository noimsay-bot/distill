#!/bin/bash
# build.ps1과 같은 격리 환경(bash판). rustup 대리 실행 파일(cargo/bin/cargo.exe)이 이 PC에서 멈춰서(2026-10-28 11:5x, 원인 미확인) 툴체인 bin을 PATH 앞에 둔다. 사용: build.sh <log> [--unlocked] -p pkg ...
LOG="$1"; shift
export RUSTUP_HOME='D:\filmcraft-aprime\rustup' CARGO_HOME='D:\filmcraft-aprime\cargo' CARGO_TARGET_DIR='D:\filmcraft-aprime\target'
export PATH="/d/filmcraft-aprime/rustup/toolchains/stable-x86_64-pc-windows-gnu/bin:/d/filmcraft-aprime/cargo/bin:/d/filmcraft-aprime/winlibs/mingw64/bin:$PATH"
export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
LOCK=--locked; if [ "$1" = "--unlocked" ]; then LOCK=; shift; fi
cd /d/filmcraft-aprime/src
t=$(date +%s)
cargo build --release $LOCK "$@" > "$LOG" 2>&1
echo "exit=$? sec=$(( $(date +%s) - t ))" >> "$LOG"
tail -15 "$LOG"
