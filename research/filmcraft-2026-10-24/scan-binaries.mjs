import fs from 'node:fs';
import crypto from 'node:crypto';
const root = 'D:/news-editor/research/filmcraft-2026-10-24';
for (const name of ['filmcraft.exe','filmcraft-cli.exe']) {
 const p='C:/Program Files/FilmCraft/'+name, b=fs.readFileSync(p), pe=b.readUInt32LE(0x3c), opt=pe+24, n=b.readUInt16LE(pe+6), os=b.readUInt16LE(pe+20), base=b.readBigUInt64LE(opt+24), sections=[];
 for(let i=0;i<n;i++){const x=opt+os+i*40;sections.push({name:b.subarray(x,x+8).toString().replace(/\0/g,''),rva:b.readUInt32LE(x+12),raw:b.readUInt32LE(x+20),size:b.readUInt32LE(x+16)});}
 const addr=off=>{const s=sections.find(s=>off>=s.raw&&off<s.raw+s.size);return s?'0x'+(base+BigInt(s.rva+off-s.raw)).toString(16):null;};
 const text=b.toString('latin1'), rows=[];
 for(const m of text.matchAll(/[\x20-\x7e]{6,}/g)){if(/crates[\\/]|egui|wgpu|dock|workspace|timeline|filmcraft|whisper|kokoro|interlaced|progressive frames|Decode|Color Management/i.test(m[0]))rows.push({offset:m.index,address:addr(m.index),text:m[0]});}
 const crates=[...new Set([...text.matchAll(/crates[\\/]([a-z0-9_-]+)[\\/]src[\\/]/g)].map(m=>m[1]))].sort();
 const registries=[...new Set([...text.matchAll(/[\\/]([a-z][a-z0-9_-]+-\d+\.\d+\.\d+)[\\/]src[\\/]/g)].map(m=>m[1]))].sort();
 const result={path:p,sha256:crypto.createHash('sha256').update(b).digest('hex'),sections,crates,registries,rows};
 fs.writeFileSync(root+'/'+name+'.strings.json',JSON.stringify(result,null,2));
 console.log(JSON.stringify({name,sha256:result.sha256,crates,registries:registries.filter(x=>/egui|wgpu|winit|symphonia|tokio|rayon|serde/.test(x)),matchedStrings:rows.length}));
}
