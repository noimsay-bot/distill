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

## 글꼴 (SIL Open Font License 1.1)
- Inter (Regular, Medium, SemiBold) — `app/public/fonts/OFL-Inter.txt`
- JetBrains Mono (Regular) — `app/public/fonts/OFL-JetBrainsMono.txt`

FilmCraft 배포본(`assets/fonts/`)에서 가져왔다.
