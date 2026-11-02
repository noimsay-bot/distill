import fs from 'node:fs';
import {run,requireTool} from '../../engine/tools.mjs';
const ff=requireTool('ffmpeg');
const raw=async f=>{const r=await run(ff,['-v','error','-ss','5.238566','-i',f,'-vf','scale=640:360:flags=area','-frames:v','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{binary:true});if(r.code)throw Error(r.stderr);return r.stdout};
const a=await raw('E:/CONTENTS/VIDEO/0153K1.MXF'),b=await raw('E:/CONTENTS/PROXY/0153K1.MOV');
let sx=0,sy=0,sxx=0,sxy=0,n=0,err=0;
for(let i=0;i<a.length;i+=3){const x=b[i],y=a[i];sx+=x;sy+=y;sxx+=x*x;sxy+=x*y;err+=Math.abs(x-y);n++}
const slope=(sxy-sx*sy/n)/(sxx-sx*sx/n);
const result={slope,offset:sy/n-slope*sx/n,mae:err/n,sourceMean:sy/n,proxyMean:sx/n,description:'Red-channel fit: decoded source = slope * camera proxy + offset; same nominal timestamp, no restoration applied. Not a color calibration.'};
fs.writeFileSync(new URL('./source-proxy-comparison.json',import.meta.url),JSON.stringify(result,null,2));
console.log(JSON.stringify(result));
