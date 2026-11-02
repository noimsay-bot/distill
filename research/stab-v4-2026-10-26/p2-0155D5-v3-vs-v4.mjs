// 실제 P2 클립(E:CONTENTSVIDEO0155D5.MXF, 1440x1080 인터레이스)의 흔들림 분석을 앱(4310, 읽기만)에서 받아 v3·v4 계획의 남은 떨림·헤드룸을 비교한다. 원본은 읽지 않는다(분석값만).
import { planStabilizationV2 } from 'file:///C:/Users/Jnote/Desktop/news-editor/engine/stabilize_v2.mjs';
const s = await fetch('http://127.0.0.1:4310/api/restore/state').then((r) => r.json());
const { analysis: a, ...cur } = s.project.clips[0].filters.find((f) => f.id === 'stabilize').params; console.log('앱의 지금 설정', JSON.stringify(cur));
const params = { mode: 'smooth', smoothing: 3, max_crop: 12, vertical: 100, headroom_protect: true, auto_intent: true, exclude_ranges: [] };
const rate = (a.fps_num / a.fps_den) * (a.units === 'field' ? 2 : 1);
const hp = (x, r = Math.round(0.5 * rate)) => x.map((v, i) => { let s = 0, n = 0; for (let k = Math.max(0, i - r); k <= Math.min(x.length - 1, i + r); k++) { s += x[k]; n++; } return v - s / n; });
const rms = (x) => Math.sqrt(x.reduce((p, v) => p + v * v, 0) / x.length);
const cum = (d) => { let c = 0; return a.motion.map((m, i) => (i ? (c += m[d]) : 0)); };
const px = cum(0), py = cum(1);
for (const alg of ['nrs-stabilize-3', 'nrs-stabilize-4']) {
  const pl = planStabilizationV2(a, { ...params, algorithm: alg });
  const ry = py.map((v, i) => v - pl.corr[i][1]), rx = px.map((v, i) => v - pl.corr[i][0]);
  const { limited_ranges, ...h } = pl.headroom;
  console.log(alg, 'crop', pl.crop_pct, '남은 떨림 x', rms(hp(rx)).toFixed(2), 'y', rms(hp(ry)).toFixed(2), JSON.stringify({ rule: h.rule, limited: h.limited, reduced: h.reduced, violations: h.violations, min_top_px: h.min_top_px, cut_units: h.cut_units, lost_units: h.lost_units }));
}
console.log('원본 떨림 x', rms(hp(px)).toFixed(2), 'y', rms(hp(py)).toFixed(2));
