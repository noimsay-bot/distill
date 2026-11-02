import fs from 'node:fs';
import {renderChainPreview} from '../../engine/chain_preview.mjs';
import {sha256File} from '../../engine/hash.mjs';
import {inspect} from '../../engine/media_io.mjs';
import {run, requireTool} from '../../engine/tools.mjs';
const dir='research/playback-quality-2026-10-27';
const report=[];
for(const port of [4310,4330]) {
 const s=JSON.parse(fs.readFileSync(`${dir}/state-${port}.json`)); const p=s.project;
 const sha=await sha256File(p.sources[0].path);
 const out=`${dir}/after-${port}.mp4`;
 const start=port===4310?157:100;
 const r=await renderChainPreview(p,{start,count:6,maxWidth:960,output:out});
 const info=await inspect(out);
 const png=`${dir}/after-${port}.png`;
 const made=await run(requireTool('ffmpeg'),['-v','error','-y','-i',out,'-frames:v','1',png]);
 if(made.code) throw Error(made.stderr);
 report.push({port,start,preview:r,video:info.video[0],source_sha256:sha,unchanged:sha===await sha256File(p.sources[0].path)});
 console.log(JSON.stringify(report.at(-1)));
}
fs.writeFileSync(`${dir}/real-media.json`,JSON.stringify(report,null,2));
