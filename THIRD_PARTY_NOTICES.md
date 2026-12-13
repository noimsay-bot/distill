# 외부 저작물 고지

## FilmCraft (MIT License 선택 — 원본은 MIT OR Apache-2.0)
출처: https://github.com/storytold/filmcraft (커밋 09aaf9bf15d510eda1c413c0ccabb1d7e08b41c5, 2026-10-16)

이 저장소에서 FilmCraft를 참고해 JavaScript로 옮기거나 값을 가져온 부분:
| 이 저장소 | FilmCraft 원본 | 내용 |
|---|---|---|
| `app/public/fc-theme.css` | `crates/ui-egui/src/theme.rs`, `crates/project/src/lib.rs` | 다크 테마 색 값, 라벨 색 |
| `engine/loudness.mjs` | `crates/audio-dsp/src/loudness.rs` | BS.1770 K-가중 필터 아날로그 원형 값, 게이트 방식 |
| `engine/scopes.mjs` | `crates/scopes/src/lib.rs` | 스코프 종류·표본 솎기(480×270)·벡터스코프 범위·피부색 선 각도 |
| `engine/colorkey.mjs` | `crates/render/src/effects.rs` (`hsl_key`) | 색상·채도·밝기 범위 키와 부드러움 계산 방식 |
| `app/public/index.html`, `restore.js` | `crates/ui-egui` 화면 구성 | 패널·탭·모니터·타임라인 표현 방식(배치 자체는 EDIUS 기본 배치를 참고) |

ArtCraft 이름·로고(FilmCraft `docs/brand/`)는 상표이며 오픈소스 라이선스 대상이 아니므로 쓰지 않았다.

```
MIT License

Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Shotcut 26.9.27 — FFmpeg·MLT 포함 (GNU GPL 버전 3)
- 설치 파일·배포본의 `runtime/shotcut/`에 고치지 않고 그대로 들어 있다. 이 앱은 그 안의 `ffmpeg.exe`·`ffprobe.exe`·`melt.exe`를 따로 실행해서 쓴다.
- 라이선스 전문: `runtime/shotcut/COPYING.txt`.
- 같은 버전의 소스 코드 받는 곳: `licenses/소스코드_받는곳.txt`(저장소 `tools/licenses/`) — https://github.com/mltframework/shotcut/releases/tag/v26.9.27 의 `shotcut-src-26.9.27.txz`.

## Node.js 24.22.0 (MIT License 및 포함된 라이브러리 각각의 라이선스)
- 설치 파일·배포본의 `runtime/node.exe`. Copyright Node.js contributors.
- 라이선스 전문: `licenses/Node-LICENSE.txt`(저장소 `tools/licenses/`). 소스 코드: https://github.com/nodejs/node/tree/v24.22.0

## Microsoft WebView2 SDK 1.0.4370.26 (BSD 3-Clause, Microsoft Corporation)
- 프로그램 창(`DISTILL.exe`, D-153)이 화면을 그리는 데 쓴다: `Microsoft.Web.WebView2.Core.dll`, `Microsoft.Web.WebView2.WinForms.dll`, `WebView2Loader.dll` — NuGet `Microsoft.Web.WebView2` 1.0.4370.26에서 그대로 가져옴(Microsoft 서명 확인). 저장소 `tools/launcher/webview2/`, 배포본 맨 위 폴더.
- 라이선스 전문·고지: `tools/launcher/webview2/LICENSE.txt`·`NOTICE.txt`(배포본 `licenses/WebView2-LICENSE.txt`·`WebView2-NOTICE.txt`). 실제 화면 엔진(WebView2 런타임)은 Windows에 들어 있는 것을 쓰며 함께 배포하지 않는다.

## DeepFilterNet3 — deep-filter 0.5.6 (MIT License 선택 — 원본은 MIT OR Apache-2.0)
- 출처: https://github.com/Rikorose/DeepFilterNet (v0.5.6), Copyright (c) 2021 Hendrik Schröter. 배포 저장소 README가 코드와 모델 가중치 모두 같은 이중 라이선스라고 밝힌다(2026-12-13 확인).
- 쓰는 곳: 소리 나누기·음성 분리(D-145·D-155). `app/bin/deep-filter.exe`를 고치지 않고 그대로 넣는다(SHA-256은 `app/bin/README.txt`).
- 라이선스 전문: `app/bin/DeepFilterNet-LICENSE-MIT.txt`.
- 실행에 필요한 Microsoft Visual C++ 런타임(VCRUNTIME140.dll)은 함께 배포하지 않는다.

## 글꼴 (SIL Open Font License 1.1)
- Inter (Regular, Medium, SemiBold) — `app/public/fonts/OFL-Inter.txt`
- JetBrains Mono (Regular) — `app/public/fonts/OFL-JetBrainsMono.txt`

FilmCraft 배포본(`assets/fonts/`)에서 가져왔다.
