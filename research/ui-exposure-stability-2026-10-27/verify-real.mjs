import fs from 'node:fs';
import {renderProject} from '../../engine/render.mjs';
import {previewChainFrame,decodeFrames,videoChainSetup,newChainStats,processChainFrame} from '../../engine/video_render.mjs';
import {inspect} from '../../engine/media_io.mjs';
import {sha256File} from '../../engine/hash.mjs';
const dir=new URL('./',import.meta.url);
const state=JSON.parse(fs.readFileSync(new URL('state-before.json',dir)));
const p=structuredClone(state.project);
const fx=p.clips[0].filters.find(x=>x.id==='masked_exposure');
Object.assign(fx.params,{region_mode:'fixed',region_frame:0,reference_frame:0,adaptation_sec:1.5});
const src=p.sources[0], before=await sha256File(src.path);
const {fileURLToPath}=await import('node:url');
const out=fileURLToPath(new URL('real-stable-corrected.mkv',dir));
const report=await renderProject(p,out);
const info=await inspect(src.path), result=await inspect(out);
const same=[];
for(const n of [0,Math.floor(p.clips[0].out_frame_exclusive/2),p.clips[0].out_frame_exclusive-1]) {
 const rendered=(await decodeFrames(out,result.video[0],n,1)).frames[0];
 same.push({n,equal:rendered.equals((await previewChainFrame(p,n,{info})).out)});
}
const metrics={frames:report.frame_check.output,preview_equals_render:same,source_sha256:before,unchanged:before===await sha256File(src.path),field_order:result.video[0].field_order,pix_fmt:result.video[0].pix_fmt,frame_check:report.frame_check,pipeline:report.pipeline};
fs.writeFileSync(new URL('real-media-corrected.json',dir),JSON.stringify(metrics,null,2)); console.log(JSON.stringify(metrics));
if (!metrics.unchanged || same.some(x=>!x.equal)) throw new Error('실원본 미리보기/출력 또는 원본 무결성 불일치');
