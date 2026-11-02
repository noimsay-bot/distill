// 시험 프로젝트(기존 프로젝트 스키마 그대로) 만들기 — 연구 폴더 work/ 아래에만 쓴다. 사용자 프로젝트는 건드리지 않는다.
// 효과: 화이트밸런스 +20 하나(나머지 기본 OFF). 색 행렬·전송 특성 표기가 없는 원본은 BT.709 간주(assume_color)를 프로젝트에 명시한다.
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from '../../../engine/media_io.mjs';
import { sha256File } from '../../../engine/hash.mjs';
import { createProject, addSource, saveProject } from '../../../engine/project_store.mjs';
export const MEDIA = {
  mp4_720p: 'C:/Users/Jnote/Downloads/얼굴은 갈치, 몸은 삼치_ 요리 인생 처음 보는 생선이 올라왔습니다.mp4',
  xdcam_1080i: 'D:/[정제본_영상취재] 20261026 두산 양현진 선수 방출 관련 인터뷰 sk_이희정 정철원.MXF',
  synth_avci: path.join(import.meta.dirname, '..', 'media', 'synth_avci_1080i_422p10.mxf'),
  avsync_720p: path.join(import.meta.dirname, '..', 'media', 'avsync_720p_flash_beep.mov'),
};
if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const out = {};
  for (const [label, file] of Object.entries(MEDIA)) {
    const info = await inspect(file), v = info.video[0];
    const sha = await sha256File(file);
    const p = createProject(`aprime_${label}`);
    await addSource(p, file, { info, sha256: sha });
    const wb = p.clips[0].filters.find((x) => x.id === 'white_balance');
    wb.enabled = true; wb.params = { ...wb.params, temperature: 20, ...(v.color_space && v.color_transfer ? {} : { assume_color: 'bt709' }) };
    const f = path.join(import.meta.dirname, 'work', `${label}.project.json`);
    saveProject(p, f);
    out[label] = { file, sha256: sha, project: f, frames: p.clips[0].out_frame_exclusive, color_space: v.color_space ?? null, assume709: !(v.color_space && v.color_transfer) };
  }
  fs.writeFileSync(path.join(import.meta.dirname, 'work', 'media.json'), JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out, null, 1));
}
