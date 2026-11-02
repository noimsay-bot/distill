# 격리 빌드: 이 셸에서만 환경 변수 설정. 공식 release 프로필(thin LTO·codegen-units=1)은 이 PC에서 반복 빌드가 너무 느려
# LTO 끔·codegen-units 16으로만 바꾼다(최적화 opt-level 3은 그대로) — 보고서에 차이를 적는다.
param([string]$Log = 'D:\filmcraft-aprime\build.log', [string[]]$Pkgs = @('filmcraft','filmcraft-cli'), [switch]$Unlocked)
$env:RUSTUP_HOME='D:\filmcraft-aprime\rustup'; $env:CARGO_HOME='D:\filmcraft-aprime\cargo'; $env:CARGO_TARGET_DIR='D:\filmcraft-aprime\target'
# windows-gnu: raw-dylib가 dlltool.exe(+as.exe)를 쓴다 — Rust 묶음엔 as가 없어 WinLibs 16.2.0 r2 binutils를 이 셸 PATH에만 더한다
$env:PATH="D:\filmcraft-aprime\cargo\bin;D:\filmcraft-aprime\winlibs\mingw64\bin;$env:PATH"
$env:CARGO_PROFILE_RELEASE_LTO='false'; $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS='16'
Set-Location 'D:\filmcraft-aprime\src'
$t = Get-Date
$args2 = @('build','--release'); if (-not $Unlocked) { $args2 += '--locked' }; foreach ($p in $Pkgs) { $args2 += @('-p', $p) }
& cargo @args2 *> $Log
"exit=$LASTEXITCODE sec=$([int]((Get-Date)-$t).TotalSeconds)" | Tee-Object -FilePath $Log -Append
