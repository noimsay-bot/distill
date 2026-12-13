// 예상 남은 시간(D-160) — 이미 처리한 양의 실제 속도로만 계산한다. 잰 것이 모자라면 null(화면은 '계산 중').
// 앞부분 속도에 끝까지 매이지 않게 최근 구간(30초, 오래 걸리는 출력은 지난 시간의 절반)만 보고,
// 진행이 잠깐 멈추면 남은 시간이 0으로 떨어지지 않고 늘어난다.
const MIN_MS = 3000, MIN_WINDOW = 30000;

export function createEta({ total, now = Date.now } = {}) {
  let pts = [], firstAt = null;
  const api = {
    total,
    // done: 지금까지 처리한 프레임 수. 줄어들면(단계가 바뀜) 처음부터 다시 잰다
    update(done) {
      const t = now(), last = pts.at(-1);
      if (!Number.isFinite(done) || (last && done === last.n)) return;
      firstAt ??= t;
      if (last && done < last.n) pts = [];
      pts.push({ n: done, t });
      const from = t - Math.max(MIN_WINDOW, (t - pts[0].t) / 2);
      while (pts.length > 2 && pts[1].t <= from) pts.shift();
    },
    firstAt: () => firstAt, // 처음 진행이 온 때(그 앞은 준비 시간)
    // 프레임 하나에 걸리는 시간(ms). 3초는 재야 믿을 만하다
    perFrame() {
      const a = pts[0], b = pts.at(-1);
      if (!a || b.n <= a.n || now() - a.t < MIN_MS) return null;
      const quiet = now() - b.t;
      return ((quiet > 5000 ? now() : b.t) - a.t) / (b.n - a.n);
    },
    remaining() {
      const per = api.perFrame();
      if (per == null) return null;
      const b = pts.at(-1), quiet = now() - b.t, left = Math.max(0, total - b.n) * per;
      return quiet > 5000 ? left : Math.max(0, left - quiet);
    },
  };
  return api;
}

// 출력 하나: 인코드(잰 속도) + 마무리·검증·보고서(지난 출력에서 잰 속도, 없으면 이 앱에서 잰 기본값)
// postLikeEncode: 마무리가 전체 프레임을 다시 읽는 출력(복구 렌더). 지난 속도가 없으면 인코드와 같은 속도로 본다
const POST_PER_FRAME = 1.5;
const postMs = ({ eta, postPerFrame, postLikeEncode }) => 500 + eta.total * (postPerFrame ?? (postLikeEncode ? eta.perFrame() : null) ?? POST_PER_FRAME);
export function exportRemaining(clock, now = Date.now()) {
  const { eta, postStartedAt } = clock, post = postMs(clock);
  if (postStartedAt) return Math.max(0, post - (now - postStartedAt));
  const r = eta.remaining();
  return r == null ? null : r + post;
}

// 구간 하나마다 프레임 수와 상관없이 드는 시간: 준비(첫 프레임까지) + 마무리
export const overheadMs = (clock, startedAt) => Math.max(0, (clock.eta.firstAt() ?? startedAt) - startedAt) + postMs(clock);

// 여러 구간: 지금 것 + 아직 시작하지 않은 것(이번 내보내기에서 실제로 걸린 프레임당 시간으로)
// items: [{ status, frames, seconds }] · current: { elapsed_ms, remaining_ms, per_frame_ms, overhead_ms(준비 + 마무리) } | null
export function batchRemaining(items, current) {
  const ended = items.filter((x) => x.status === 'done' && x.frames && x.seconds);
  const n = ended.reduce((s, x) => s + x.frames, 0);
  const past = n ? (ended.reduce((s, x) => s + x.seconds, 0) * 1000) / n : null;
  const waiting = items.filter((x) => x.status === 'waiting');
  const each = (x) => (past != null ? x.frames * past : current?.per_frame_ms != null ? x.frames * current.per_frame_ms + (current.overhead_ms || 0) : null);
  const running = items.find((x) => x.status === 'running');
  const cur = !running ? 0 : current?.remaining_ms ?? (past == null ? null : Math.max(0, running.frames * past - (current?.elapsed_ms || 0)));
  return waiting.reduce((s, x) => { const ms = each(x); return s == null || ms == null ? null : s + ms; }, cur);
}
