const fs=require('node:fs'),path=require('node:path');
const modules='C:/Users/noims/AppData/Local/npm-cache/_npx/a1722018f28f9df2/node_modules/';
const {Client}=require(modules+'@modelcontextprotocol/client');
const {StdioClientTransport}=require(modules+'@modelcontextprotocol/client/dist/stdio.cjs');
const {parse}=require(modules+'smol-toml');
const config=parse(fs.readFileSync('C:/Users/noims/.codex/config.toml','utf8')).mcp_servers.rea;
const env={...process.env,...config.env,REA_GHIDRA_STARTUP_TIMEOUT_MS:'900000',REA_GHIDRA_DISABLED_ANALYZERS:'Decompiler Switch Analysis,Decompiler Parameter ID,Stack,Call Convention ID'};
const client=new Client({name:'filmcraft-investigation',version:'1.0'});
const transport=new StdioClientTransport({command:config.command,args:config.args,env,stderr:'pipe'});
const stderr=fs.createWriteStream(path.join(__dirname,'native-stderr.log'));if(transport.stderr)transport.stderr.pipe(stderr);
let sequence=0;
async function call(name,args){const r=await client.callTool({name,arguments:args},{timeout:1000000});const d=r.structuredContent??JSON.parse(r.content.find(x=>x.type==='text').text);fs.writeFileSync(path.join(__dirname,`${++sequence}-${name}.json`),JSON.stringify(d,null,2));if(r.isError||d.error)throw new Error(d.error?.message??JSON.stringify(d));return d;}
(async()=>{let opened=false;try{await client.connect(transport);for(const target of ['filmcraft.exe','filmcraft-cli.exe']){console.log('Opening '+target);await call('open_binary',{path:'C:/Program Files/FilmCraft/'+target,provider_id:'ghidra'});opened=true;console.log(JSON.stringify(await call('binary_overview',{})));for(const pattern of ['crates','workspace','interlaced']){const r=await call('search_strings',{pattern});console.log(JSON.stringify({target,pattern,evidence:r.evidence_id,rows:r.normalized_result?.length}));}await call('export_evidence_bundle',{path:path.join(__dirname,target+'.native-evidence.json')});await call('close_binary',{});opened=false;}}finally{if(opened)await call('close_binary',{});await client.close();stderr.end();}})().catch(e=>{console.error(e.message);process.exitCode=1});
