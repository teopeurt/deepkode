import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createServer as reserve} from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {writeCredential} from './deepkode-auth.js';
import {isTaskWorktreePath} from '../task-worktree-path.js';
const base=import.meta.dirname, root=mkdtempSync(join(tmpdir(),'deepkode-rc3-integrated-'));
const password=randomBytes(30).toString('hex'), requests=[];
// Optional source checkout from before the rename: seed state with that engine,
// then reopen it with the renamed engine using the new environment names.
const previous = process.env.DEEPKODE_RENAME_BASELINE;
const statePaths = { auth: join(root,'.helmsman-auth.json'), db: join(root,'helmsman.sqlite'), sessions: join(root,'sessions') };
for(const p of ['home','project','sessions']) mkdirSync(join(root,p));
await writeCredential(statePaths.auth,password);
const mock=createServer(async(req,res)=>{const a=[];for await(const p of req)a.push(p);const b=JSON.parse(Buffer.concat(a)); requests.push(b.model);
const frame=(delta,reason=null)=>({id:'sim-rc3',object:'chat.completion.chunk',created:1,model:b.model,choices:[{index:0,delta,finish_reason:reason}]});
res.writeHead(200,{'content-type':'text/event-stream'});for(const chunk of [frame({role:'assistant',content:'Reply from '+b.model}),frame({},'stop')])res.write(`data: ${JSON.stringify(chunk)}\n\n`);res.end('data: [DONE]\n\n');});
await new Promise(r=>mock.listen(0,'127.0.0.1',r));
const model=(model)=>({provider:'local-fixture',model});
writeFileSync(join(root,'providers'),JSON.stringify({deepseek:false,defaultRoute:model('first'),providers:{'local-fixture':{api:'openai-completions',apiKeyEnv:'FIXTURE_KEY',baseURL:`http://127.0.0.1:${mock.address().port}/v1`,models:['first','second'].map(id=>({id,contextWindow:8192,maxTokens:512}))}}}));
const socket=reserve();await new Promise(r=>socket.listen(0,'127.0.0.1',r));const port=socket.address().port;await new Promise(r=>socket.close(r));
const url=`http://127.0.0.1:${port}`;
let child, logs='', cookie;
function call(path,method='GET',body,cookieValue=cookie){return fetch(url+path,{method,signal:AbortSignal.timeout(3500),headers:{...(cookieValue?{Cookie:cookieValue}:{}),...(body?{Origin:url,'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});}
async function stop(){if(!child||child.exitCode!==null||child.signalCode!==null)return;const done=new Promise(r=>child.once('exit',r));child.kill('SIGTERM');await Promise.race([done,delay(2500,undefined,{ref:false})]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await done;}}
async function start(oldTree){cookie=undefined;logs='';
const vars={PATH:process.env.PATH,HOME:join(root,'home'),DSH_HOME:join(root,'home'),FIXTURE_KEY:'fixture-only',DEEPKODE_PORT:String(port),DEEPKODE_AUTH_FILE:statePaths.auth,DEEPKODE_DB:statePaths.db,DEEPKODE_FS_ROOTS:root,DEEPKODE_SESSIONS_ROOT:statePaths.sessions,DEEPKODE_PROVIDER_CONFIG:join(root,'providers'),DEEPKODE_WEB_DIST:process.env.DEEPKODE_WEB_DIST??join(base,'../../web/dist')};
const env=oldTree?Object.fromEntries(Object.entries(vars).map(([k,v])=>[k.replace(/^DEEPKODE_/, 'HELMSMAN_'),v])):vars;
child=spawn(process.execPath,[oldTree?join(oldTree,'dsh/launcher.mjs'):'../launcher.mjs'],{cwd:oldTree?join(oldTree,'dsh/rc3'):base,env,stdio:['ignore','pipe','pipe']});for(const s of [child.stdout,child.stderr])s.on('data',v=>logs+=v);
for(let i=0;i<60;i++){if(child.exitCode!==null)break;try{if((await call('/api/projects')).status===401&&logs.includes('business API registered'))return;}catch{}await delay(100);}throw Error('engine did not become ready');}
async function login(){const r=await call('/api/auth/login','POST',{password}); assert.equal(r.status,200);cookie=r.headers.get('set-cookie').split(';')[0];}
async function response(r,code){const res=await r;const body=await res.text();assert.equal(res.status,code,body);return JSON.parse(body);}
async function waitForReply(sid,reply){for(let i=0;i<60;i++){const t=await response(call('/api/tasks/'+sid),200);if(JSON.stringify(t.activities).includes(reply))return t;await delay(100);}throw Error('reply was not projected');}
try{
 assert.ok(isTaskWorktreePath('/repo/.helmsman/worktrees/task-1'));
 assert.ok(isTaskWorktreePath('/repo/.deepkode/worktrees/task-2'));
 assert.ok(!isTaskWorktreePath('/repo/.deepkode-notes/worktrees/project'));
 await start(previous); assert.match(await (await call('/')).text(),/\/assets\/index-/); assert.equal((await call('/api/models')).status,401);await login();
 assert.deepEqual((await response(call('/api/models'),200)).models.filter(x=>x.provider==='local-fixture').map(x=>x.model).sort(),['first','second']);
 const project=await response(call('/api/projects','POST',{name:'Integrated fixture',path:join(root,'project')}),201);
 const chats=`/api/projects/${project.id}/chats`;
 const defaults=`/api/projects/${project.id}/default-model`;
 if(process.env.DEEPKODE_BROWSER_FIXTURE){
  writeFileSync(process.env.DEEPKODE_BROWSER_FIXTURE,JSON.stringify({url,pid:project.id,token:cookie.split('=')[1]}),{mode:0o600});
  if(process.env.DEEPKODE_CREDENTIAL_BROWSER==='1') {
   let configured=false;
   for(let i=0;i<450&&!configured;i++){const result=await response(call('/api/provider-credentials/openai'),200);configured=result.configured; if(!configured)await delay(200);}
   assert.equal(configured,true);assert.equal(requests.length,0);
   console.log('PASS: browser saved a fixture credential; no inference request was sent.');
  }else{
  await new Promise((resolve,reject)=>{const done=()=>{clearInterval(check);clearTimeout(limit);resolve();};const check=setInterval(()=>{if(requests.length){if(requests[0]==='second')done();else {clearInterval(check);clearTimeout(limit);reject(Error('Browser used the wrong first model'));}}},100);const limit=setTimeout(()=>{clearInterval(check);reject(Error('No browser request received'));},90000);});
  console.log('PASS: the browser-selected model handled the first request.');
  }
  rmSync(process.env.DEEPKODE_BROWSER_FIXTURE,{force:true});
 }else{
 const credential='/api/provider-credentials/deepseek';
 const openai='/api/provider-credentials/openai', anthropic='/api/provider-credentials/anthropic';
 assert.deepEqual((await response(call('/api/provider-credentials'),200)).providers.map(p=>p.id),['deepseek','openai','anthropic']);
 await response(call('/api/provider-credentials/unsupported','PUT',{apiKey:'synthetic-fixture-key'}),404);
 assert.deepEqual(await response(call(openai,'PUT',{apiKey:'synthetic-openai-key'}),200),{configured:true});
 assert.deepEqual(await response(call(anthropic),200),{configured:false});
 assert.deepEqual(await response(call(anthropic,'PUT',{apiKey:'synthetic-anthropic-key'}),200),{configured:true});
 const catalog=(await response(call('/api/models'),200)).models;
 for(const provider of ['openai','anthropic']) assert.ok(catalog.some(m=>m.provider===provider),`missing ${provider} catalog`);
 const fixtureKey='fixture-deepseek-key-do-not-echo';
 assert.equal((await call(credential,'PUT',{apiKey:fixtureKey},'')).status,401);
 assert.deepEqual(await response(call(credential),200),{configured:false});
 assert.equal((await fetch(url+credential,{method:'PUT',headers:{Cookie:cookie,Origin:'https://foreign.invalid','Content-Type':'application/json'},body:JSON.stringify({apiKey:fixtureKey})})).status,403);
 await response(call(credential,'PUT',{apiKey:'with spaces'}),400);
 assert.deepEqual(await response(call(credential,'PUT',{apiKey:fixtureKey}),200),{configured:true});
 assert.deepEqual(await response(call(credential),200),{configured:true});
 assert.deepEqual(await response(call(defaults),200),{selected:null});
 await response(call(defaults,'PUT',{selected:model('unlisted')}),400);
 assert.deepEqual(await response(call(defaults,'PUT',{selected:model('second')}),200),{selected:model('second')});
 await response(call(chats,'POST',{modelSelection:model('unlisted')}),400);
 assert.deepEqual(await response(call(chats),200),[]);
 const {session_id:sid}=await response(call(chats,'POST',{modelSelection:model('second')}),201);
 assert.deepEqual((await response(call(`/api/sessions/${sid}/model`),200)).selected,model('second'));
 await response(call(`/api/sessions/${sid}/model`,'PUT',model('unlisted')),400);
 await response(call(`/api/tasks/${sid}/comments`,'POST',{text:'Integrated fixture turn'}),200);
 await waitForReply(sid,'Reply from second');assert.deepEqual(requests,['second']);
 await stop();await start();await login();const replay=await waitForReply(sid,'Reply from second');assert.equal(replay.recovered,true);assert.ok(replay.diagnostics.entries.some(e=>e.kind==='completed'));
 assert.match(cookie,/^deepkode_session=/);
 assert.deepEqual(await response(call(credential),200),{configured:true});
 assert.ok(!logs.includes(fixtureKey));
 for(const endpoint of [openai,anthropic]) assert.deepEqual(await response(call(endpoint),200),{configured:true});
 console.log('PASS: owner-only credential writes, cross-origin rejection, status-only responses and persistence after restart.');
 assert.deepEqual((await response(call(`/api/sessions/${sid}/model`),200)).selected,model('second'));
 assert.deepEqual(await response(call(defaults),200),{selected:model('second')});
 const inherited=await response(call(chats,'POST',{}),201);
 await response(call(`/api/tasks/${inherited.session_id}/comments`,'POST',{text:'Use project default'}),200);
 await waitForReply(inherited.session_id,'Reply from second');
 const overridden=await response(call(chats,'POST',{modelSelection:model('first')}),201);
 await response(call(`/api/tasks/${overridden.session_id}/comments`,'POST',{text:'Override project default'}),200);
 await waitForReply(overridden.session_id,'Reply from first');
 assert.deepEqual(requests,['second','second','first']);
 assert.deepEqual(await response(call(defaults,'PUT',{selected:null}),200),{selected:null});
 console.log('PASS: project default validates, persists after restart, routes new chats, permits explicit override, and resets.');
 console.log('PASS: integrated SPA, authentication, Projects API, chat creation, model validation and switching, actual simulated request, and persisted Session Log after restart.');
 if(previous) console.log('PASS: reopened state seeded by the pre-rename engine (owner auth, project and model defaults, provider keys, session and diagnostics).');
 }
}catch(e){console.error(logs);throw e;}finally{if(process.env.DEEPKODE_BROWSER_FIXTURE)rmSync(process.env.DEEPKODE_BROWSER_FIXTURE,{force:true});await stop();mock.closeAllConnections();await new Promise(r=>mock.close(r));rmSync(root,{recursive:true,force:true});}
