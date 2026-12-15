// Shotcut 프로젝트(.mlt) 생성과 JTBC 규격 MPEG-2 출력.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MELT } from './paths.mjs';
import { PROFILE_XML } from './p2.mjs';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const fwd = (p) => path.resolve(p).replace(/\\/g, '/');

// 클립에 붙일 자동 보정 필터. Shotcut 필터 패널에서 일반 필터로 보이고 켜고 끌 수 있다.
export function clipFiltersXml(a, kind, opts, lutPath) {
  const x = [];
  if (!a?.done) return '';
  if (opts.wb && a.wbNeeded) {
    x.push('    <filter mlt_service="frei0r.colgate">');
    x.push(`      <property name="0">${a.wbNeutral}</property>`);
    x.push('      <property name="1">0.433333</property>'); // 6500K
    x.push('      <property name="threads">0</property>');
    x.push('      <property name="news:auto">wb</property>');
    x.push('    </filter>');
  }
  if (opts.exposure && a.exposureNeeded && lutPath) {
    // HDR식 구역 노출 3D LUT (lib/hdr.mjs). Shotcut 필터 패널에 '3D LUT'로 보인다.
    x.push('    <filter mlt_service="avfilter.lut3d">');
    x.push(`      <property name="av.file">${esc(fwd(lutPath))}</property>`);
    x.push('      <property name="av.interp">tetrahedral</property>');
    x.push('      <property name="news:auto">hdr</property>');
    x.push('    </filter>');
  }
  // 복구 음성(DeepFilterNet)이 연결된 클립은 RNNoise를 걸지 않는다. DFN이 없을 때만 대체 체인을 쓴다.
  if (opts.noise && kind === 'sync' && !opts.voiceRestored) {
    // 보이스 아이솔레이션 (Resolve 매뉴얼의 Voice Isolation 동작을 오픈소스로 구현):
    // 1) 80Hz 고역통과로 바람·차량·공조 저역 잡음 제거  2) RNNoise(음성 학습 신경망)로 배경음 분리
    // Amount = 원본과 분리된 음성을 섞는 비율 (매뉴얼 권장 70~80)
    const amount = Math.max(0, Math.min(100, opts.voiceAmount ?? 100)) / 100;
    x.push('    <filter mlt_service="ladspa.1890">');
    x.push('      <property name="0">80</property>');
    x.push('      <property name="1">1</property>');
    x.push('      <property name="wetness">1</property>');
    x.push('      <property name="news:auto">voice</property>');
    x.push('    </filter>');
    x.push('    <filter mlt_service="rnnoise">');
    x.push(`      <property name="mix">${amount.toFixed(2)}</property>`);
    x.push('      <property name="news:auto">noise</property>');
    x.push('    </filter>');
  }
  return x.length ? x.join('\n') + '\n' : '';
}

// items: [{ shot, kind: 'sync'|'sketch', analysis, mltPath }]
// V1 싱크는 0부터, V2 스케치는 싱크가 끝난 뒤부터 → 재생하면 싱크 → 스케치 순서로 다 보인다.
export function buildProject(items, opts) {
  const range = (it) => {
    if (it.range) return it.range; // 컷편집 시퀀스: 사용자가 정한 in/out(프레임, 포함)
    let inP = 0;
    let outP = it.shot.frames - 1;
    if (opts.shake && it.kind === 'sketch' && it.analysis?.done) {
      inP = it.analysis.trimHead || 0;
      outP = it.shot.frames - 1 - (it.analysis.trimTail || 0);
    }
    return [inP, outP];
  };
  const sync = items.filter((i) => i.kind === 'sync');
  const sketch = items.filter((i) => i.kind === 'sketch');
  const len = (list) => list.reduce((s, it) => {
    const [a, b] = range(it);
    return s + b - a + 1;
  }, 0);
  const syncLen = len(sync);
  const total = Math.max(1, syncLen + len(sketch));

  const x = [];
  x.push('<?xml version="1.0" encoding="utf-8"?>');
  x.push('<mlt LC_NUMERIC="C" version="7.40.0" title="DISTILL" producer="main_bin">');
  x.push(PROFILE_XML);
  x.push('  <playlist id="main_bin">', '    <property name="xml_retain">1</property>', '  </playlist>');
  x.push(`  <producer id="black" in="0" out="${total - 1}">`);
  x.push(`    <property name="length">${total}</property>`);
  x.push('    <property name="eof">pause</property>');
  x.push('    <property name="resource">0</property>');
  x.push('    <property name="aspect_ratio">1</property>');
  x.push('    <property name="mlt_service">color</property>');
  x.push('    <property name="mlt_image_format">rgba</property>');
  x.push('    <property name="set.test_audio">0</property>');
  x.push('  </producer>');
  x.push('  <playlist id="background">', `    <entry producer="black" in="0" out="${total - 1}"/>`, '  </playlist>');

  // 같은 샷을 여러 번 쓰면(자르기) producer는 한 번만. 샷 MLT가 다르면(조각마다 뺀 채널이 다름, D-143) producer도 따로 — 예전에는 첫 조각의 채널이 모두에 쓰였다(D-154)
  const emitted = new Map(); // 샷 MLT 경로 → producer id
  const track = (id, name, list, blank) => {
    const entries = [];
    if (blank > 0) entries.push(`    <blank length="${blank}"/>`);
    for (const it of list) {
      const known = emitted.get(it.mltPath);
      let pid = known || `clip_${it.shot.name}`;
      if (!known) for (let n = 2, used = new Set(emitted.values()); used.has(pid); n++) pid = `clip_${it.shot.name}_${n}`;
      const [a, b] = range(it);
      entries.push(`    <entry producer="${pid}" in="${a}" out="${b}"/>`);
      if (known) continue;
      emitted.set(it.mltPath, pid);
      x.push(`  <producer id="${pid}" in="0" out="${it.shot.frames - 1}">`);
      x.push(`    <property name="length">${it.shot.frames}</property>`);
      x.push(`    <property name="resource">${esc(fwd(it.mltPath))}</property>`);
      x.push('    <property name="mlt_service">xml</property>');
      x.push(`    <property name="shotcut:caption">${esc(it.caption || `${it.kind === 'sync' ? '싱크' : '스케치'} ${it.shot.label}`)}</property>`);
      const filters = clipFiltersXml(it.analysis, it.kind, { ...opts, voiceRestored: it.voiceRestored }, it.lutPath);
      if (filters) x.push(filters.trimEnd());
      x.push('  </producer>');
    }
    x.push(`  <playlist id="${id}">`);
    x.push('    <property name="shotcut:video">1</property>');
    x.push(`    <property name="shotcut:name">${name}</property>`);
    x.push(...entries, '  </playlist>');
  };
  track('playlist0', 'V1 싱크', sync, 0);
  track('playlist1', 'V2 스케치', sketch, syncLen);

  x.push(`  <tractor id="tractor0" title="DISTILL" in="0" out="${total - 1}">`);
  x.push('    <property name="shotcut">1</property>');
  x.push('    <property name="shotcut:projectAudioChannels">2</property>');
  x.push('    <track producer="background"/>', '    <track producer="playlist0"/>', '    <track producer="playlist1"/>');
  for (const b of [1, 2]) {
    x.push('    <transition mlt_service="mix">');
    x.push('      <property name="a_track">0</property>');
    x.push(`      <property name="b_track">${b}</property>`);
    x.push('      <property name="always_active">1</property>');
    x.push('      <property name="sum">1</property>');
    x.push('    </transition>');
  }
  x.push('    <transition mlt_service="qtblend">');
  x.push('      <property name="a_track">1</property>');
  x.push('      <property name="b_track">2</property>');
  x.push('      <property name="compositing">0</property>');
  x.push('      <property name="distort">0</property>');
  x.push('      <property name="threads">0</property>');
  x.push('    </transition>');
  x.push('  </tractor>', '</mlt>', '');
  return { xml: x.join('\n'), total, syncCount: sync.length, sketchCount: sketch.length };
}

// 실제 인제스트된 JTBC 정제본(EDIUS 출력)과 같은 영상 인코드 값(D-031): XDCAM HD422 + 1080i TFF + GOP 15(B 2) + VBV 17,825,792bit.
// melt 단계는 PCM 16bit 스테레오 한 트랙으로 쓰고, 모노 트랙 2개·타임코드는 export_preset.mjs finalizeMxf가 마무리한다.
export const XDCAM_ARGS = [
  'f=mxf', 'vcodec=mpeg2video', 'top_field_first=1', 'progressive=0', 'pix_fmt=yuv422p',
  'minrate=50M', 'maxrate=50M', 'vb=50M', 'intra_dc_precision=2', 'alternate_scan=1', 'intra_vlc=1', 'non_linear_quant=1', // DC 10비트·교차 스캔(D-168 — melt는 'dc=10'을 무시했다)
  'lmin=1*QP2LAMBDA', 'rc_max_vbv_use=1', 'rc_min_vbv_use=1', 'qmin=1', 'qmax=12',
  'bufsize=17825792', 'g=15', 'bf=2', 'vtag=xd5e',
  'acodec=pcm_s16le', 'channels=2', 'ar=48000',
  // width/height를 지정하면 melt가 끝에서 멈춘다(실측). 해상도는 프로젝트 프로파일(1920x1080)을 따른다.
];

// melt의 진행 글을 읽는다. melt는 stderr에 한두 글자씩 끊어 쓰므로 조각을 이어 붙여 다 온 줄(\r로 끝남)만 본다(D-160 — 조각마다 찾으면 대부분 놓쳐 진행률이 몇십 초씩 멈췄다)
export function meltProgress(onProgress) {
  let tail = '';
  return (text) => {
    tail += text;
    const m = [...tail.matchAll(/Current Frame:\s*(\d+), percentage:\s*(\d+)[\r\n]/g)].at(-1);
    if (m) onProgress?.(Number(m[2]), Number(m[1]));
    tail = tail.slice(m ? m.index + m[0].length : -200);
  };
}

// melt로 출력. onProgress(percent, 처리한 프레임 수) 호출, 완료 시 { ok, log } 반환. opts.args = 프리셋 인수(export_preset.mjs presetArgs, 없으면 XDCAM_ARGS)
export function exportXdcam(projectPath, target, onProgress, opts = {}) {
  return new Promise((resolve) => {
    const args = [
      projectPath,
      ...(opts.in != null ? [`in=${opts.in}`] : []),
      ...(opts.out != null ? [`out=${opts.out}`] : []),
      '-progress',
      // terminate_on_pause: 타임라인 끝(일시정지)에서 melt가 끝나도록 (없으면 마지막에 멈춤)
      '-consumer', `avformat:${target}`, ...(opts.args || XDCAM_ARGS), 'real_time=-3', 'threads=0', 'terminate_on_pause=1',
    ];
    // stdin을 닫아야 한다: melt는 stdin에서 조작 키를 읽어서, 열려 있으면 끝에서 멈춘다.
    const p = spawn(MELT, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    const readProgress = meltProgress(onProgress);
    const onData = (d) => {
      const s = d.toString();
      log = (log + s).slice(-20000);
      readProgress(s);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('close', (code) => resolve({ ok: code === 0 && fs.existsSync(target), code, log }));
    p.on('error', (e) => resolve({ ok: false, code: -1, log: String(e) }));
    opts.onSpawn?.(p);
  });
}
