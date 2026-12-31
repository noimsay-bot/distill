// 인터레이스 원본을 첫 필드로 보이기(D-138). 옮겨 담은 원본(D-137 — P2 AVC-Intra 1080i)은 브라우저가 두 필드(약 1/60초 다른 순간)를
// 겹친 그대로 보여 움직이는 곳에 빗살 줄무늬가 생긴다. 복구 화면(D-097)처럼 먼저 기록된 필드의 줄만 쓰고, 그 사이 줄은 위아래 같은 필드 줄을
// 섞어 채운다(공간 크기 맞춤 — 다른 순간·다른 프레임을 섞지 않음). 영상 위에 같은 자리·같은 맞춤(contain)의 캔버스를 겹쳐 프레임마다 그린다.
// 가로로 눌러 담은 원본(1440×1080, 화소비 4:3)은 브라우저가 텍스처를 담긴 폭(1440)으로 올리므로 캔버스 폭(1920)까지 가로로 늘려 그린다(D-177).
// 표시 전용이다. 출력·렌더는 두 필드의 원래 화소 그대로다. WebGL2가 없으면 아무것도 하지 않는다(예전처럼 겹친 그대로)
(function () {
  const VS = `#version 300 es
in vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }`;
  // par = 먼저 보이는 필드의 첫 줄(0 = 위 필드, 1 = 아래 필드). 출력 화소 → 영상 줄 위치 → 그 필드의 위아래 줄 두 개를 거리로 섞는다
  const FS = `#version 300 es
precision highp float;
uniform sampler2D t; uniform int par; uniform vec2 outSize;
out vec4 o;
void main() {
  ivec2 sz = textureSize(t, 0);
  float y = (outSize.y - gl_FragCoord.y) * float(sz.y) / outSize.y;
  float fx = gl_FragCoord.x * float(sz.x) / outSize.x - 0.5;
  float xl = floor(fx);
  int x0 = clamp(int(xl), 0, sz.x - 1), x1 = clamp(int(xl) + 1, 0, sz.x - 1);
  float f = (y - 0.5 - float(par)) * 0.5;
  float fl = floor(f);
  int last = ((sz.y - 1 - par) / 2) * 2 + par;
  int r0 = clamp(int(fl) * 2 + par, par, last), r1 = clamp(r0 + 2, par, last);
  float wx = fx - xl;
  vec4 a = mix(texelFetch(t, ivec2(x0, r0), 0), texelFetch(t, ivec2(x1, r0), 0), wx);
  vec4 b = mix(texelFetch(t, ivec2(x0, r1), 0), texelFetch(t, ivec2(x1, r1), 0), wx);
  o = mix(a, b, clamp(f - fl, 0.0, 1.0));
}`;
  const views = new Map(); // video → { canvas, gl, ... }

  function make(video) {
    const canvas = document.createElement('canvas');
    canvas.className = 'fieldview';
    canvas.style.display = 'none';
    video.after(canvas);
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: false });
    if (!gl) { canvas.remove(); return null; }
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { canvas.remove(); return null; }
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const v = { video, canvas, gl, tex: null, par: 0, on: false, cb: 0, misses: [], lastPf: 0, yield: false, uPar: gl.getUniformLocation(prog, 'par'), uSize: gl.getUniformLocation(prog, 'outSize') };
    // 두 프로그램 영상(seq.js)은 visibility로 바꿔 보인다 — 캔버스도 따라간다
    new MutationObserver(() => sync(v)).observe(video, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    const redraw = () => draw(v);
    video.addEventListener('seeked', () => resume(v));
    video.addEventListener('pause', () => resume(v));
    video.addEventListener('loadeddata', redraw);
    return v;
  }
  function sync(v) {
    v.canvas.style.display = v.on && !v.yield ? '' : 'none';
    if (v.canvas.style.visibility !== v.video.style.visibility) {
      v.canvas.style.visibility = v.video.style.visibility;
      draw(v);
    }
  }
  function draw(v) {
    const { video, canvas, gl } = v;
    // 숨은 영상(다음 클립을 미리 재생해 두는 쪽, seq.js)은 그리지 않는다 — 보이게 되면 sync가 바로 그린다
    if (!v.on || video.readyState < 2 || !video.videoWidth || video.style.visibility === 'hidden') return;
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
    }
    if (!v.tex) {
      // 색 관리 변환 없이 올린다 — 이 PC에서 프레임당 8.0 → 4.3ms, 화소는 같음(실측)
      v.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, v.tex);
      for (const [k, x] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, x);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    }
    try {
      // 텍스처 크기는 올리는 그림에 맡긴다: videoWidth(1920)로 미리 잡으면 1440 폭 그림이 왼쪽 75%에만 들어가 4:3으로 눌려 보였다(D-177)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    } catch { return; }
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform1i(v.uPar, v.par);
    gl.uniform2f(v.uSize, canvas.width, canvas.height);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  // 재생 중 프레임마다 영상을 올리는 비용(이 PC 프레임당 약 4ms)이 재생을 밀어 프레임을 놓치기 시작하면(최근 60장 중 3번 넘게 건너뜀)
  // 그 재생 동안은 영상을 그대로 보인다(멈추거나 찾으면 다시 첫 필드). 멈춘 화면·프레임 이동·편집점 확인은 언제나 첫 필드다
  function loop(v) {
    if (!v.on || !v.video.requestVideoFrameCallback) return;
    v.cb = v.video.requestVideoFrameCallback((now, md) => {
      if (!v.video.paused && v.video.style.visibility !== 'hidden') {
        const gap = v.lastPf ? md.presentedFrames - v.lastPf : 1;
        v.misses = v.misses.filter((n) => md.presentedFrames - n < 60);
        if (gap > 1) v.misses.push(md.presentedFrames);
        if (v.misses.length > 3 && !v.yield) { v.yield = true; v.canvas.style.display = 'none'; }
      }
      v.lastPf = md.presentedFrames;
      if (!v.yield) draw(v);
      loop(v);
    });
  }
  function resume(v) {
    v.misses = [];
    v.lastPf = 0;
    if (v.yield) { v.yield = false; sync(v); }
    draw(v); // 멈춘 채 옮긴 프레임도 바로(D-178)
  }

  // fields = 'tff' | 'bff' (먼저 보이는 필드) | null(끔 — 영상을 그대로 보인다)
  window.fieldView = (video, fields) => {
    let v = views.get(video);
    if (!fields) {
      if (v?.on) { v.on = false; if (v.cb) video.cancelVideoFrameCallback?.(v.cb); v.cb = 0; sync(v); }
      return;
    }
    if (!v) {
      if (views.has(video)) return; // WebGL2 없음
      v = make(video);
      views.set(video, v);
      if (!v) return;
    }
    v.par = fields === 'bff' ? 1 : 0;
    if (!v.on) { v.on = true; v.yield = false; v.misses = []; v.lastPf = 0; sync(v); loop(v); }
    draw(v);
  };
  window.fieldViewOn = (video) => !!views.get(video)?.on;
})();
