// Production-shaped RC3 composition. No trial routes or test provider are built in.
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {boot,loadLayeredEnv} from '@deepseek-ai/dsh-app-boot'
import {KEY_PROVIDERS} from './deepkode-provider-credentials.js'
const base=import.meta.dirname
const state=join(base,'.state')
process.env.DSH_HOME ??= join(state,'dsh-home')
loadLayeredEnv('deepkode')
process.env.DEEPKODE_WEB_DIST ??= resolve(base,'../../web/dist')
process.env.DEEPKODE_AUTH_FILE ??= join(state,'.deepkode-auth.json')
process.env.DEEPKODE_DB ??= join(state,'deepkode.sqlite')
process.env.DEEPKODE_SESSIONS_ROOT ??= join(state,'sessions')
if(!existsSync(process.env.DEEPKODE_AUTH_FILE) && !process.env.DEEPKODE_PASSWORD) {
 throw Error('[deepkode-auth] no credential at the configured path; run dsh/auth-setup.mjs with DEEPKODE_AUTH_FILE first')
}
const port=Number(process.env.DEEPKODE_PORT??3081)
if(!Number.isInteger(port)||port<1||port>65535)throw Error('Invalid DEEPKODE_PORT')
const providerConfig=process.env.DEEPKODE_PROVIDER_CONFIG
const providers=providerConfig?JSON.parse(readFileSync(providerConfig,'utf8')):null
const rows=[]
const add=(id,name,config)=>rows.push({id,name,config})
const dsh=(id,config)=>add(id,'@deepseek-ai/dsh-'+id,config)
const hm=(id,config)=>add(id,'./deepkode-'+id+'.js',config)
dsh('host-webserver',{host:'127.0.0.1',port})
dsh('client-connection',{trustedHosts:(process.env.DEEPKODE_TRUSTED_HOSTS??'').split(',').map(s=>s.trim()).filter(Boolean)})
hm('auth'); hm('static')
dsh('llm'); dsh('credentials-local'); hm('provider-credentials')
const piProfiles = Object.fromEntries(['openai', 'anthropic'].map(id => [id, { apiKeyEnv: KEY_PROVIDERS[id].ref }]))
dsh('llm-pi-ai',{providers:{...piProfiles,...providers?.providers}})
if(!providers||providers.deepseek!==false){dsh('deepseek-auth');dsh('llm-deepseek-api-key',{models:[{id:'deepseek-v4-flash',contextWindow:128000},{id:'deepseek-v4-pro',contextWindow:128000}]})}
dsh('session-store');dsh('session-persistence-jsonl',{root:resolve(process.env.DEEPKODE_SESSIONS_ROOT??'.sessions'),compression:'none'});
for(const id of ['session-data-persisted','session-projection','system-prompt','tools','tool-registry-native','agent','agent-loop','user-approval'])dsh(id)
dsh('session-title',{fallbackMaxWords:5,fallbackMaxBytes:40,maxTitleBytes:60})
for(const id of ['board','persist','worktree','acceptance','approval','kb'])hm(id)
hm('tasks',{defaultRoute:providers?.defaultRoute})
add('model-routes','./model-routes.js');hm('api')
// app-boot resolves relative plugins from the config's directory. Keep the
// generated file with the runtime modules, and delete it on orderly shutdown.
const runtime=mkdtempSync(join(base,'.runtime-'))
const filename=join(runtime,'composition.yml')
let ctx, closing=false
const close=async()=>{if(closing)return;closing=true;try{await ctx?.fiber.dispose()}finally{rmSync(runtime,{recursive:true,force:true})}}
try{
 if(process.env.DEEPKODE_DB===join(state,'deepkode.sqlite')) mkdirSync(state,{recursive:true,mode:0o700})
 const shared=['board','projection','storage','worktree','acceptance','approval','embedding','static'].map(name=>`deepkode-${name}.js`)
 shared.push('task-worktree-path.js')
 for(const file of shared) copyFileSync(resolve(base,'..',file),join(runtime,file))
 for(const row of rows.filter(row=>row.name.startsWith('./'))) {
   const file=row.name.slice(2)
   if(!shared.includes(file)) copyFileSync(join(base,file),join(runtime,file))
 }
 writeFileSync(filename,JSON.stringify(rows),{mode:0o600,flag:'wx'})
 ctx=await boot('deepkode',filename)
 for(const name of ['deepkodeBoard','deepkodeStorage','deepkodeTasks','deepkodeKb','sessionTitle','llm'])if(!ctx.get(name))throw Error(`Missing service: ${name}`)
 process.once('SIGTERM',()=>void close());process.once('SIGINT',()=>void close());
}catch(error){await close();throw error}
