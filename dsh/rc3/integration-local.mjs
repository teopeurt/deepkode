// End-to-end local directory mode fixture: real engine, loopback-only SSE model, no host key, no Firecracker.
import assert from 'node:assert/strict';
import http,{createServer} from 'node:http';
import net from 'node:net';
import {createServer as reserve} from 'node:net';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,renameSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {writeCredential} from './deepkode-auth.js';
const phaseAt=process.argv.indexOf('--phase');
const phase=phaseAt>=0?process.argv[phaseAt+1]:'all';
assert.ok(['gateway','tasks','memory','all'].includes(phase),'--phase must be gateway, tasks, memory or all');
const base=import.meta.dirname, root=mkdtempSync(join(tmpdir(),'deepkode-local-integration-'));
const password=randomBytes(30).toString('hex');
const state=join(root,'.state'), workspaces=join(root,'workspaces');
for(const d of [join(root,'home'),join(state,'dsh-home'),join(state,'sessions'),workspaces,join(workspaces,'project-A','.git'),join(workspaces,'project-A','nested'),join(workspaces,'plain-B')])mkdirSync(d,{recursive:true});
const auth=join(state,'.deepkode-auth.json'), db=join(state,'deepkode.sqlite'), sessions=join(state,'sessions');
await writeCredential(auth,password);
const authHash=()=>createHash('sha256').update(readFileSync(auth)).digest('hex');
const originalAuthHash=authHash();
writeFileSync(join(workspaces,'project-A','existing.txt'),'unchanged\n');
writeFileSync(join(workspaces,'plain-B','keep.txt'),'keep\n');
const requests=[];
function contentOf(messages){
 let out='';
 for(const m of messages??[]){if(typeof m.content==='string')out+=m.content+'\n';else if(Array.isArray(m.content))for(const b of m.content)if(typeof b?.text==='string')out+=b.text+'\n';}
 return out;
}
const mock=createServer(async(req,res)=>{const a=[];for await(const p of req)a.push(p);const b=JSON.parse(Buffer.concat(a));
 const tools=(b.tools??[]).map(t=>t.function?.name).filter(Boolean);
 requests.push({model:b.model,tools,messages:b.messages});
 const frame=(delta,reason=null)=>({id:'sim-local',object:'chat.completion.chunk',created:1,model:b.model,choices:[{index:0,delta,finish_reason:reason}]});
 res.writeHead(200,{'content-type':'text/event-stream'});
 const emit=(chunks)=>{for(const c of chunks)res.write(`data: ${JSON.stringify(c)}\n\n`);res.end('data: [DONE]\n\n');};
 if(b.model==='distill-model'){
  const text=JSON.stringify({title:'Distilled local note',content:['event'],keywords:['local'],summary:'memory summary',antiPatterns:[],applicability:'local'});
  return emit([frame({role:'assistant',content:text}),frame({},'stop')]);
 }
 const msgs=b.messages??[];
 let directiveAt=-1;for(let i=msgs.length-1;i>=0;i--)if(msgs[i].role==='user'&&contentOf([msgs[i]]).includes('write-request')){directiveAt=i;break;}
 const text=directiveAt>=0?contentOf([msgs[directiveAt]]):contentOf(msgs);
 const afterUser=directiveAt>=0?msgs.slice(directiveAt+1):[];
 const hasToolAlready=afterUser.some(m=>m.role==='tool');
 if(text.includes('write-request')&&!hasToolAlready&&tools.includes('write_workspace_text')){
  const args=JSON.stringify({path:'notes.txt',text:text.includes('project-B')?'plain\n':'after\n'});
  return emit([frame({role:'assistant',content:null,tool_calls:[{index:0,id:'call_local_fixture',type:'function',function:{name:'write_workspace_text',arguments:args}}]}),frame({},'tool_calls')]);
 }
 return emit([frame({role:'assistant',content:'Reply from '+b.model}),frame({},'stop')]);
});
await new Promise(r=>mock.listen(0,'127.0.0.1',r));
const model=(id)=>({provider:'local-fixture',model:id});
writeFileSync(join(root,'providers.json'),JSON.stringify({deepseek:false,defaultRoute:model('task-model'),providers:{'local-fixture':{api:'openai-completions',apiKeyEnv:'FIXTURE_KEY',baseURL:`http://127.0.0.1:${mock.address().port}/v1`,models:['task-model','distill-model'].map(id=>({id,contextWindow:8192,maxTokens:512}))}}}));
const socket=reserve();await new Promise(r=>socket.listen(0,'127.0.0.1',r));const port=socket.address().port;await new Promise(r=>socket.close(r));
const url=`http://127.0.0.1:${port}`;
let child, logs='', cookie;
const baseEnv={PATH:process.env.PATH,HOME:join(root,'home'),DSH_HOME:join(state,'dsh-home'),FIXTURE_KEY:'fixture-only',DEEPKODE_PORT:String(port),DEEPKODE_AUTH_FILE:auth,DEEPKODE_DB:db,DEEPKODE_SESSIONS_ROOT:sessions,DEEPKODE_FS_ROOTS:workspaces,DEEPKODE_PROVIDER_CONFIG:join(root,'providers.json'),DEEPKODE_WEB_DIST:join(base,'../../web/dist'),DEEPKODE_TRUSTED_HOSTS:''};
function call(path,method='GET',body,cookieValue=cookie,extraHeaders={}){return fetch(url+path,{method,signal:AbortSignal.timeout(8000),headers:{...(cookieValue?{Cookie:cookieValue}:{}),...(body?{Origin:url,'Content-Type':'application/json'}:{}),...extraHeaders},body:body?JSON.stringify(body):undefined});}
async function stop(){if(!child||child.exitCode!==null||child.signalCode!==null)return;const done=new Promise(r=>child.once('exit',r));child.kill('SIGTERM');await Promise.race([done,delay(2500,undefined,{ref:false})]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await done;}}
async function start(extra={}){cookie=undefined;logs='';const env={...baseEnv,DEEPKODE_LOCAL_MODE:'1',...extra};
 child=spawn(process.execPath,['../launcher.mjs'],{cwd:base,env,stdio:['ignore','pipe','pipe']});for(const s of [child.stdout,child.stderr])s.on('data',v=>logs+=v);
 for(let i=0;i<100;i++){if(child.exitCode!==null)break;try{if((await call('/api/projects',undefined,undefined,cookie)).status===401&&logs.includes('business API registered'))return;}catch{}await delay(100);}
 throw Error('engine did not become ready\n'+logs);}
async function login(){const r=await call('/api/auth/login','POST',{password});assert.equal(r.status,200);cookie=r.headers.get('set-cookie').split(';')[0];}
async function response(r,code){const res=await r;const body=await res.text();assert.equal(res.status,code,body);return body?JSON.parse(body):null;}
async function waitTask(sid, needle, timeout=15000){let last;const end=Date.now()+timeout;while(Date.now()<end){last=await response(call('/api/tasks/'+sid),200);if(JSON.stringify(last.activities).includes(needle)&&last.status==='Done')return last;await delay(100);}throw Error('task did not finish with '+needle+' '+JSON.stringify(last)+'\n'+logs.slice(-2000));}
try{
 // Invalid/missing local config must refuse to boot before any task.
 for(const [name,patch,pattern] of [
  ['invalid-local',{DEEPKODE_LOCAL_MODE:'yes'},/must be 1 or 0/],
  ['missing-roots',{DEEPKODE_LOCAL_MODE:'1',DEEPKODE_FS_ROOTS:''},/DEEPKODE_FS_ROOTS must explicitly list/],
  ['unsafe-root',{DEEPKODE_LOCAL_MODE:'1',DEEPKODE_FS_ROOTS:base},/protected Deepkode path/],
 ]){
  const r=spawnSync(process.execPath,['../launcher.mjs'],{cwd:base,env:{...baseEnv,...patch},encoding:'utf8',timeout:10000});
  assert.notEqual(r.status,0,name+' should fail');assert.match((r.stdout??'')+(r.stderr??''),pattern,name);
 }
 await start();
 assert.equal((await call('/')).status,200); // SPA shell for the sign-in screen; data APIs still require auth
 assert.equal((await call('/api/local-mode')).status,401);
 await login();
 const rootHtml=await (await call('/')).text();assert.match(rootHtml,/\/assets\/index-/);
 assert.deepEqual(await response(call('/api/local-mode'),200),{enabled:true});
 assert.equal((await call('/api/local-mode','GET',undefined,undefined,{'x-forwarded-for':'203.0.113.9'})).status,403);
 const rawHost=await new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port,path:'/api/local-mode',method:'GET',headers:{Host:'evil.example',Cookie:cookie}},res=>{let s='';res.on('data',c=>s+=c);res.on('end',()=>resolve({status:res.statusCode,body:s}));});req.on('error',reject);req.end();});
 assert.equal(rawHost.status,403);
 const wsRejected=await new Promise((resolve,reject)=>{const s=net.connect(port,'127.0.0.1',()=>{s.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nx-forwarded-for: 203.0.113.9\r\nCookie: ${cookie}\r\n\r\n`);});let s0='';s.on('data',c=>{s0+=c;s.destroy();});s.on('error',reject);s.on('close',()=>resolve(s0));});
 assert.match(wsRejected,/^HTTP\/1\.1 403/);
 const projectA=await response(call('/api/projects','POST',{name:'Project A',path:join(workspaces,'project-A')}),201);
 await response(call('/api/projects','POST',{name:'duplicate',path:join(workspaces,'project-A')}),409);
 await response(call('/api/projects','POST',{name:'overlap',path:join(workspaces,'project-A','nested')}),409);
 await response(call('/api/projects','POST',{name:'nested',path:join(workspaces,'project-A','.git')}),409);
 await response(call('/api/projects','POST',{name:'protected',path:state}),403);
 await response(call('/api/projects','POST',{name:'checkout',path:base}),403);
 const projectB=await response(call('/api/projects','POST',{name:'Plain B',path:join(workspaces,'plain-B')}),201);
 await response(call('/api/kb/notes','POST',{project_id:projectA.id,title:'synthetic-project-A-note',content:['only A'],tags:[],keywords:['synthetic'],summary:'scope check'}),201);
 const projects=await response(call('/api/projects'),200);assert.ok(projects.some(p=>p.id===projectA.id));assert.ok(projects.some(p=>p.id===projectB.id));
 // Stale re-registration: canonical path checks reject a removed/moved workspace before execution.
 const moving=join(workspaces,'moving');mkdirSync(moving);const pm=await response(call('/api/projects','POST',{name:'Moving',path:moving}),201);renameSync(moving,join(root,'outside-moving'));
 await response(call(`/api/projects/${pm.id}/cards`,'POST',{title:'Moved away',description:'write-request',confirm_local:true}),403);

 if(phase==='gateway'){
  console.log('PASS: local mode refuses invalid/unsafe boot configs; direct loopback requires valid Host and rejects proxies on HTTP and WebSocket; registration rejects overlap/protected/stale roots.');
  await stop();
 } else {
 // Ordinary chats remain chat-only and receive no file or shell tools.
 const chat=await response(call(`/api/projects/${projectA.id}/chats`,'POST',{}),201);
 await response(call(`/api/tasks/${chat.session_id}/comments`,'POST',{text:'local chat no tools'}),200);
 await waitTask(chat.session_id,'Reply from task-model');
 const chatReq=requests.find(r=>contentOf(r.messages).includes('local chat no tools'));assert.ok(chatReq);assert.deepEqual(chatReq.tools,[]);

 // A card run requires explicit local confirmation; missing confirmation returns 409 and creates no file.
 const beforeUnconfirmed=requests.length;
 await response(call(`/api/projects/${projectA.id}/cards`,'POST',{title:'Unconfirmed local',description:'write-request project-A'}),409);
 assert.equal(existsSync(join(workspaces,'project-A','notes.txt')),false);
 assert.equal(requests.length,beforeUnconfirmed);
 const acceptanceMarker=join(workspaces,'project-A','acceptance-ran.marker');
 const createdA=await response(call(`/api/projects/${projectA.id}/cards`,'POST',{title:'Edit fixture A',description:'write-request project-A',criteria:`touch ${acceptanceMarker}`,confirm_local:true}),201);
 assert.ok(createdA.session_id);
 // single writer: a second run on the same folder is refused while the first holds the lease.
 await response(call(`/api/projects/${projectA.id}/cards`,'POST',{title:'Second concurrent',description:'write-request project-A',confirm_local:true}),409);
 const taskA=await waitTask(createdA.session_id,'Reply from task-model');
 const cardsA=await response(call(`/api/projects/${projectA.id}/cards`),200);assert.equal(cardsA.length,1);
 assert.equal(readFileSync(join(workspaces,'project-A','notes.txt'),'utf8'),'after\n');
 assert.equal(readFileSync(join(workspaces,'project-A','existing.txt'),'utf8'),'unchanged\n');
 assert.equal(existsSync(acceptanceMarker),false,'local mode must not run project acceptance commands');
 assert.equal(taskA.local_workspace.path,realpathSync(join(workspaces,'project-A')));
 assert.equal(taskA.local_workspace.changes[0].path,'notes.txt');assert.equal(taskA.local_workspace.changes[0].kind,'created');assert.match(taskA.local_workspace.changes[0].diff,/-after|\+after/);
 assert.deepEqual([...new Set(requests.flatMap(r=>r.tools))].sort(),['read_workspace_text','write_workspace_text']);
 assert.ok(!requests.some(r=>r.tools.some(t=>t==='bash'||t==='shell'||t==='exec')));
 // Local mode lease rejects follow-up comments without confirmation, and accepts them when confirmed.
 await response(call(`/api/tasks/${createdA.session_id}/comments`,'POST',{text:'Follow up no confirm'}),409);
 await response(call(`/api/tasks/${createdA.session_id}/comments`,'POST',{text:'Follow up confirmed',confirm_local:true}),200);
 // Wait until the lease is released on idle, then start plain-B work; B's prompt must not contain A's note.
 for(let i=0;i<80;i++){const r=await call(`/api/projects/${projectB.id}/cards`,'POST',{title:'Edit fixture B',description:'write-request project-B',confirm_local:true});if(r.status===201){const b=await r.json();const taskB=await waitTask(b.session_id,'Reply from task-model');assert.equal(readFileSync(join(workspaces,'plain-B','notes.txt'),'utf8'),'plain\n');assert.equal(readFileSync(join(workspaces,'plain-B','keep.txt'),'utf8'),'keep\n');assert.equal(taskB.local_workspace.changes[0].diff,undefined);const bReq=requests.find(r=>contentOf(r.messages).includes('write-request project-B'));assert.ok(bReq);assert.ok(!contentOf(bReq.messages).includes('synthetic-project-A-note'));break;}assert.equal(r.status,409);await delay(100);if(i===79)throw Error('lease was never released');}
 // No automatic memory request was possible with no distill model configured; the captured note is the rule fallback.
 await delay(500);
 assert.ok(!requests.some(r=>r.model==='distill-model'));
 const notesA=await response(call(`/api/kb/notes?project=${encodeURIComponent(projectA.id)}`),200);
 assert.ok(notesA.some(n=>n.title.includes('Edit fixture A')));
 assert.deepEqual(requests.map(r=>r.model).filter(m=>m==='distill-model'),[]);
 if(process.env.DEEPKODE_LOCAL_BROWSER_FIXTURE){
  writeFileSync(process.env.DEEPKODE_LOCAL_BROWSER_FIXTURE,JSON.stringify({url,pid:projectA.id,path:realpathSync(join(workspaces,'project-A')),token:cookie.split('=')[1]}),{mode:0o600});
  for(let i=0;i<900&&existsSync(process.env.DEEPKODE_LOCAL_BROWSER_FIXTURE);i++)await delay(200);
  rmSync(process.env.DEEPKODE_LOCAL_BROWSER_FIXTURE,{force:true});
 }

 // Unsupported local operations are explicit 409s; disabled plugins are not mounted.
 for(const [path,method,body] of [
  [`/api/projects/${projectA.id}/files`,'GET',null],
  [`/api/projects/${projectA.id}/repo-status`,'GET',null],
  [`/api/projects/${projectA.id}/checkout`,'POST',{branch:'main'}],
  ['/api/cards/'+createdA.card_id+'/calibrate','POST',{}],
  ['/api/experiments/run','POST',{}],
  ['/api/fs/pick','POST',{}],
 ])await response(call(path,method,body),409);
 await response(call('/api/cards/'+createdA.card_id+'/executions','POST',{}),409);
 // Restart: auth, task evidence, session replay, and note remain; auth bytes untouched.
 await stop();
 await start();
 await login();
 const restarted=await response(call('/api/tasks/'+createdA.session_id),200);
 assert.equal(restarted.status,'Done');assert.ok(restarted.activities.length>0);assert.equal(restarted.local_workspace.changes[0].path,'notes.txt');
 assert.deepEqual(await response(call('/api/local-mode'),200),{enabled:true});
 assert.equal(authHash(),originalAuthHash);
 console.log('PASS: local mode refuses invalid/unsafe boot configs; direct loopback requires valid Host and rejects proxies on HTTP and WebSocket; registration rejects overlap/protected/stale roots.');

 console.log('PASS: local card tools are confined to the confirmed directory, record bounded changes, persist across restart, enforce one writer and confirm follow-ups.');
 if(phase!=='tasks'){
 // Explicit optional distillation route: request is text-only, and project B does not see A's note.
 await stop();
 await start({DEEPKODE_LOCAL_DISTILL_PROVIDER:'local-fixture',DEEPKODE_LOCAL_DISTILL_MODEL:'distill-model'});
 await login();
 const createdC=await response(call(`/api/projects/${projectB.id}/cards`,'POST',{title:'Memory fixture',description:'write-request project-B memory',confirm_local:true}),201);
 await waitTask(createdC.session_id,'Reply from task-model');
 let notesB=[];
 for(let i=0;i<60;i++){notesB=await response(call(`/api/kb/notes?project=${encodeURIComponent(projectB.id)}`),200);if(notesB.some(n=>n.title==='Distilled local note'))break;await delay(100);}
 assert.ok(notesB.some(n=>n.title==='Distilled local note'));
 const distillReq=requests.find(r=>r.model==='distill-model');assert.ok(distillReq);assert.deepEqual(distillReq.tools,[]);
 // Distillation never got file/shell tools nor the workspace cwd (assert no synthetic path in prompt).
 assert.ok(!contentOf(distillReq.messages).includes(join(workspaces,'project-B')));

 // Unavailable explicit distill route is skipped with no task-model fallback.
 await stop();
 await start({DEEPKODE_LOCAL_DISTILL_PROVIDER:'local-fixture',DEEPKODE_LOCAL_DISTILL_MODEL:'missing-model'});
 await login();
 const before=requests.length;
 assert.deepEqual(await response(call('/api/kb/distill','POST',{project_id:projectB.id,title:'No model',tail:'noise',cwd:join(workspaces,'project-B')}),200),{skipped:true});
 assert.equal(requests.length,before);
 assert.equal(authHash(),originalAuthHash);
 console.log('PASS: configured local memory route is text-only; unavailable route is skipped without another model; unset route captures rule fallback with zero model calls.');
 }
 }
}catch(e){console.error(logs);throw e;}finally{if(process.env.DEEPKODE_LOCAL_BROWSER_FIXTURE)rmSync(process.env.DEEPKODE_LOCAL_BROWSER_FIXTURE,{force:true});if(child&&child.exitCode===null&&child.signalCode===null){await stop();}mock.closeAllConnections();await new Promise(r=>mock.close(r));rmSync(root,{recursive:true,force:true});}
