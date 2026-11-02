import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const root=path.resolve('research/playback-quality-2026-10-27');
const html=`<!doctype html><meta charset="utf-8"><title>재생 색 범위 검증</title><style>body{background:#222;color:white;font:16px sans-serif}section{display:inline-block;margin:16px}canvas,video,img{width:320px;height:180px;display:block}</style><button id="play">재생 검증</button><pre id="result">대기</pre><div id="panels"></div><script>
const panels=document.querySelector('#panels');
for(const name of ['old','fixed']) {const s=document.createElement('section');s.innerHTML='<h3>'+name+'</h3><video muted loop playsinline src="ramp-'+name+'.mp4"></video><canvas width="160" height="90"></canvas>'; panels.append(s)}
document.querySelector('#play').onclick=async()=>{const results={}; for(const s of panels.children){const v=s.querySelector('video'),c=s.querySelector('canvas');await v.play();await new Promise(r=>v.requestVideoFrameCallback(r));c.getContext('2d').drawImage(v,0,0);const p=c.getContext('2d').getImageData(0,0,160,90).data;results[s.querySelector('h3').textContent]=[20,60,100,140].map(x=>p[(45*160+x)*4]);v.pause()} document.querySelector('#result').textContent=JSON.stringify(results)};
</script>`;
http.createServer((req,res)=>{if(req.url==='/'){res.setHeader('content-type','text/html;charset=utf-8');return res.end(html)}const file=path.join(root,path.basename(req.url)); if(!fs.existsSync(file)){res.writeHead(404).end();return}res.setHeader('content-type','video/mp4');res.end(fs.readFileSync(file))}).listen(4337,'127.0.0.1',()=>console.log('http://127.0.0.1:4337'));
