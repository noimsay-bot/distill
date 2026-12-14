// 작업공간 배치(패널 분할 비율·활성 탭·접힌 설정 묶음) 저장 형식 — 화면 전용.
// 프로젝트(원본·클립·효과·마스크)와 섞지 않는다: 이 브라우저의 localStorage 'nrs.layout' 한 곳에만, 버전과 값 범위를 검사해 읽는다.
// 버전이 다르거나 값이 범위 밖이면 그 항목만 기본값으로 되돌린다(잘못된 저장값 때문에 패널이 사라지지 않게).
// 기본 비율은 FilmCraft 0.8.0 실제 편집 화면(1602×1012) 관찰값: 위 57% · 아래 43%, 위쪽 35.7 : 35.7 : 28.3,
// 아래쪽 빈 약 29%(고정 폭 도구 64px·미터 116px를 뺀 나머지의 32.7%) — research/filmcraft-2026-10-24/REPORT.md §5.
window.LayoutStore = (() => {
  const VERSION = 1;
  const KEY = 'nrs.layout';
  const FC = { top: [0.3, 0.8, 0.57], tl: [0.15, 0.6, 0.357], tc: [0.2, 0.65, 0.357], bin: [0.12, 0.7, 0.327] };
  // 작업공간마다 [최소, 최대, 기본]. 편집·복구는 같은 값(edit)을 함께 쓴다. 가져오기는 빈을 넓게(같은 패널, 비율만 다름)
  const SPLITS = {
    edit: FC,
    import: { ...FC, top: [0.3, 0.8, 0.4], bin: [0.12, 0.8, 0.62] },
    export: { l: [0.12, 0.4, 0.19], c: [0.25, 0.6, 0.41] },
  };
  // 오른쪽(남는) 칸이 너무 좁아지지 않게: 위쪽 tl + tc, 출력 l + c의 합 상한
  const SUM_MAX = { edit: ['tl', 'tc', 0.85], import: ['tl', 'tc', 0.85], export: ['l', 'c', 0.85] };
  // side = 오른쪽 위 묶음(복구: 효과 컨트롤 | 속성·스코프·라우드니스). 예전 저장값 src='fx'는 범위 밖 → 기본값(원본은 늘 보임)
  const TABS = { src: ['src'], side: ['fx', 'info'], fx: ['audio', 'expo', 'dn', 'stab', 'wb'], prop: ['info', 'scope', 'loud'], xtarget: ['timeline', 'restore'] };
  const DEFAULT_TABS = { src: 'src', side: 'fx', fx: 'audio', prop: 'info', xtarget: 'timeline' };
  const MAX_FOLDS = 200;
  // 패널 경계(D-163) — 끌어서 바꾼 크기. [최소, 최대, 기본]. drawer·side·meter = px, 나머지 = 그 칸에서 차지하는 %
  //   drawer 파일 서랍 폭 · side 오른쪽 패널 폭 · bot 타임라인 높이 · tree 폴더 트리 높이 · mon 복구 화면 왼쪽(원본) 폭 · meter 음량 미터 폭 · xl·xc 내보내기 왼쪽·가운데 폭
  const SIZES = { drawer: [220, 900, 330], side: [260, 900, 340], bot: [18, 75, 36], tree: [12, 82, 38], mon: [20, 80, 50], meter: [56, 320, 92], xl: [12, 40, 18], xc: [22, 62, 43] };
  const X_MAX = 80; // 내보내기 오른쪽 칸은 20% 아래로 좁아지지 않는다
  const sizeDefaults = () => Object.fromEntries(Object.entries(SIZES).map(([k, r]) => [k, r[2]]));

  const splitDefaults = (ws) => Object.fromEntries(Object.entries(SPLITS[ws]).map(([k, r]) => [k, r[2]]));
  function defaults() {
    return { version: VERSION, splits: Object.fromEntries(Object.keys(SPLITS).map((ws) => [ws, splitDefaults(ws)])), sizes: sizeDefaults(), tabs: { ...DEFAULT_TABS }, folds: {}, fxDesc: false };
  }
  // raw(JSON에서 읽은 값) → { layout, issues }. 고칠 수 없는 항목은 기본값으로, 바꾼 이유는 issues에
  function validate(raw) {
    const out = defaults(), issues = [];
    if (!raw || typeof raw !== 'object') return { layout: out, issues: raw == null ? [] : ['형식이 객체가 아님'] };
    if (raw.version !== VERSION) return { layout: out, issues: [`버전 ${raw.version} ≠ ${VERSION}`] };
    for (const ws of Object.keys(SPLITS)) {
      const src = raw.splits?.[ws];
      for (const [k, [min, max]] of Object.entries(SPLITS[ws])) {
        const v = src?.[k];
        if (src && k in src) {
          if (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max) out.splits[ws][k] = v;
          else issues.push(`${ws}.${k} 범위 밖(${v})`);
        }
      }
      const [a, b, lim] = SUM_MAX[ws];
      if (out.splits[ws][a] + out.splits[ws][b] > lim) { issues.push(`${ws}.${a}+${b} > ${lim}`); out.splits[ws][a] = SPLITS[ws][a][2]; out.splits[ws][b] = SPLITS[ws][b][2]; }
    }
    for (const [k, [min, max]] of Object.entries(SIZES)) {
      const v = raw.sizes?.[k];
      if (v === undefined) continue;
      if (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max) out.sizes[k] = v; else issues.push(`크기 ${k}=${v}`);
    }
    if (out.sizes.xl + out.sizes.xc > X_MAX) { issues.push('크기 xl+xc'); out.sizes.xl = SIZES.xl[2]; out.sizes.xc = SIZES.xc[2]; }
    for (const [g, allowed] of Object.entries(TABS)) {
      const v = raw.tabs?.[g];
      if (v === undefined) continue;
      if (allowed.includes(v)) out.tabs[g] = v; else issues.push(`탭 ${g}=${v}`);
    }
    if (raw.folds && typeof raw.folds === 'object') {
      const keys = Object.keys(raw.folds).filter((k) => typeof k === 'string' && k.length <= 120 && raw.folds[k] === true);
      if (keys.length > MAX_FOLDS) issues.push('접힌 묶음이 너무 많음');
      for (const k of keys.slice(0, MAX_FOLDS)) out.folds[k] = true;
    }
    if (typeof raw.fxDesc === 'boolean') out.fxDesc = raw.fxDesc;
    return { layout: out, issues };
  }
  function load(storage) {
    let raw = null;
    try { raw = JSON.parse(storage.getItem(KEY)); } catch { raw = { version: -1 }; }
    return validate(raw);
  }
  function save(storage, layout) {
    const { layout: clean } = validate(layout); // 쓰기 전에도 같은 검사
    try { storage.setItem(KEY, JSON.stringify(clean)); return true; } catch { return false; }
  }
  // 한 값만 바꾸기(범위로 자름). 반환: 실제로 쓴 값
  function clampSplit(ws, k, v) {
    const r = SPLITS[ws]?.[k];
    if (!r || !Number.isFinite(v)) return null;
    return Math.min(r[1], Math.max(r[0], v));
  }
  // 끌어 놓은 크기를 쓸 수 있는 범위로(sizes = 지금 크기들 — 내보내기 두 칸은 서로를 본다)
  function clampSize(k, v, sizes = {}) {
    const r = SIZES[k];
    if (!r || !Number.isFinite(v)) return null;
    const max = k === 'xl' ? Math.min(r[1], X_MAX - (sizes.xc ?? 0)) : k === 'xc' ? Math.min(r[1], X_MAX - (sizes.xl ?? 0)) : r[1];
    return Math.min(max, Math.max(r[0], v));
  }
  return { SIZES, sizeDefaults, clampSize, VERSION, KEY, SPLITS, TABS, defaults, validate, load, save, clampSplit, splitDefaults };
})();
