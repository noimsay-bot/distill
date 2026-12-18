// 구간 내보내기(D-154): 편집 타임라인의 In~Out 구간 하나 또는 여러 개를 순서대로 파일 하나씩으로 출력한다.
// - 화면이 구간마다 그때의 클립(In~Out으로 잘린 것)과 트랙 상태를 담아 보낸다. 서버는 구간마다 출력용 MLT를 따로 만들어
//   타임라인 출력과 같은 인코드·마무리·검증·보고서(server.mjs beginExport)를 차례로 돌린다. 동시에 둘을 돌리지 않는다.
// - 시작하기 전에 모두 확인한다: 이름(빈 이름·목록 안 같은 이름·이미 있는 파일)과 구간(빈에 없는 클립·잘못된 구간). 하나라도 문제면 아무것도 출력하지 않는다.
// - 출력이 시작된 뒤 하나가 실패하면 그 이유를 남기고 다음 구간으로 넘어간다. 중지하면 지금 것과 남은 것을 모두 멈춘다.
// 파일·프로세스를 다루는 일은 deps로 받는다(시험에서 바꿔 끼움).
//   targetOf(outDir, filename) → { name, path } · exists(path) · prepare(item, i) → 출력용 프로젝트 · run(project, { filename, outDir, presetId, overwrite }) → { job, done } · busy()
const MAX_ITEMS = 100;
const fail = (message, extra) => { throw Object.assign(new Error(message), extra); };

export function createExportBatch({ targetOf, exists, prepare, run, preflight, approvalOf, busy = () => false }) {
  let cur = null;
  const running = () => !!cur && !cur.finished;

  async function start(body) {
    if (running() || busy()) fail('이미 출력 중입니다. 끝난 뒤 다시 하세요.', { code: 'BUSY' });
    const items = Array.isArray(body?.items) ? body.items : [];
    if (!items.length) fail('내보낼 구간이 없습니다.');
    if (items.length > MAX_ITEMS) fail(`한 번에 ${MAX_ITEMS}개까지 내보낼 수 있습니다.`);
    if (!String(body.outDir || '').trim()) fail('저장 위치를 고르세요(폴더 선택…).');
    const seen = new Map();
    const targets = items.map((it, i) => {
      const t = targetOf(body.outDir, it.filename);
      if (!t.name) fail(`${i + 1}번째 구간의 파일 이름이 비어 있습니다.`);
      const k = t.path.toLowerCase(); // Windows는 대소문자를 가리지 않는다
      if (seen.has(k)) fail(`${seen.get(k) + 1}번째와 ${i + 1}번째 구간의 파일 이름이 같습니다: ${t.name}`, { code: 'DUPLICATE_NAME' });
      seen.set(k, i);
      return t;
    });
    // 확인 창에 주 출력과 보고서를 함께 표시하고, 사용자가 확인한 파일만 교체한다.
    const plans = targets.map((t) => preflight?.(t.path, { ...body, overwrite: true }));
    const taken = preflight ? plans.flat().filter(p => p.stamp).map(p => p.file) : targets.filter(t => exists(t.path)).map(t => t.path);
    const approval = approvalOf?.(plans);
    if (body.approval && body.approval !== approval) fail('기존 파일이나 저장 위치가 바뀌었습니다. 다시 확인하세요.', { code: 'OUTPUT_CHANGED' });
    if (taken.length && !body.overwrite) fail(`같은 이름의 파일이 있습니다(${taken.length}개).`, { code: 'EXISTS', target: taken.join('\n'), approval });

    const batch = { phase: 'prepare', index: 0, finished: false, cancelled: false, startedAt: Date.now(),
      items: items.map((it, i) => ({ id: it.id ?? null, filename: targets[i].name, target: targets[i].path, status: 'waiting' })) };
    cur = batch; // 준비하는 동안에도 다른 출력이 시작되지 않게 먼저 잡는다
    const projects = [];
    try {
      for (const [i, it] of items.entries()) {
        batch.index = i;
        try {
          const project = await prepare(it, i);
          if (plans[i]) project.outputPlan = plans[i];
          projects.push(project);
        } catch (e) { fail(`${i + 1}번째 구간(${targets[i].name}): ${e.message}`, { code: e.code }); }
        if (batch.cancelled) fail('내보내기를 멈췄습니다.', { code: 'CANCELLED' });
      }
    } catch (e) {
      cur = null;
      throw e;
    }
    batch.items.forEach((it, i) => { it.frames = projects[i].total; }); // 예상 남은 시간(D-160)
    batch.phase = 'export';
    batch.done = work(batch, projects, body);
    return view();
  }

  async function work(batch, projects, body) {
    for (const [i, it] of batch.items.entries()) {
      if (batch.cancelled) break;
      batch.index = i;
      it.status = 'running';
      try {
        const r = await run(projects[i], { filename: it.filename, outDir: body.outDir, presetId: body.presetId, overwrite: !!body.overwrite });
        // 시작을 기다리는 사이에 중지를 눌렀으면 방금 시작한 것도 멈춘다
        if (batch.cancelled) { r.job.abort?.abort(); r.job.proc?.kill(); }
        await r.done;
        const verified = r.job.ok && !r.job.verify?.fails && !r.job.verify?.error;
        it.status = verified ? 'done' : batch.cancelled ? 'cancelled' : 'failed';
        it.seconds = r.job.seconds;
        it.verify = r.job.verify;
        it.reportPath = r.job.reportPath;
        if (r.job.rejected) it.rejected = r.job.rejected;
        if (!verified && !batch.cancelled) it.error = `출력에 실패했습니다: ${String(r.job.log || '').trim().split('\n').pop().slice(-200) || '이유를 알 수 없음'}`;
      } catch (e) {
        it.status = batch.cancelled ? 'cancelled' : 'failed';
        it.error = e.message;
      }
    }
    batch.phase = undefined;
    batch.finished = true;
    batch.seconds = (Date.now() - batch.startedAt) / 1000;
  }

  // 화면에 보낼 모양(약속 객체는 빼고)
  const view = () => cur && { ...cur, done: undefined };
  // 남은 구간을 시작하지 않게 한다. 지금 도는 인코드는 부른 쪽(server.mjs)이 멈춘다
  const cancel = () => { if (running()) cur.cancelled = true; };
  return { start, view, running, cancel, wait: () => cur?.done };
}
