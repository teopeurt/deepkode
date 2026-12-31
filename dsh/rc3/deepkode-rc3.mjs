// Production-shaped RC3 composition. No trial routes or test provider are built in.
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {delimiter,join,resolve} from 'node:path'
import {boot,loadLayeredEnv} from '@deepseek-ai/dsh-app-boot'
import {KEY_PROVIDERS} from './deepkode-provider-credentials.js'
import {createLocalWorkspacePolicy,isDeepkodeLocalMode,localRootsFromEnv} from './local-workspace-policy.js'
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
const localMode=isDeepkodeLocalMode(process.env)
let localRoots
let localProtectedPaths
if(localMode){
 localRoots=localRootsFromEnv(process.env,delimiter)
 const distillProvider=process.env.DEEPKODE_LOCAL_DISTILL_PROVIDER
 const distillModel=process.env.DEEPKODE_LOCAL_DISTILL_MODEL
 if(Boolean(distillProvider)!==Boolean(distillModel)) throw Error('DEEPKODE_LOCAL_DISTILL_PROVIDER and DEEPKODE_LOCAL_DISTILL_MODEL must be set together')
 localProtectedPaths=[base,resolve(base,'..'),resolve(base,'../..'),state,process.env.DSH_HOME,process.env.DEEPKODE_AUTH_FILE,process.env.DEEPKODE_DB,process.env.DEEPKODE_SESSIONS_ROOT,...(providerConfig?[providerConfig]:[]),process.env.DEEPKODE_MODEL_FILE].filter(Boolean)
 // Fail before boot when local mode has unsafe/overlapping roots or missing protected state.
 createLocalWorkspacePolicy({roots:localRoots,protectedPaths:localProtectedPaths})
}
const localConfig={localMode,localRoots,localProtectedPaths,localDistillProvider:process.env.DEEPKODE_LOCAL_DISTILL_PROVIDER,localDistillModel:process.env.DEEPKODE_LOCAL_DISTILL_MODEL}
const rows=[]
const add=(id,name,config)=>rows.push({id,name,config})
const dsh=(id,config)=>add(id,'@deepseek-ai/dsh-'+id,config)
const hm=(id,config)=>add(id,'./deepkode-'+id+'.js',config)
dsh('host-webserver',{host:'127.0.0.1',port})
dsh('client-connection',{trustedHosts:(process.env.DEEPKODE_TRUSTED_HOSTS??'').split(',').map(s=>s.trim()).filter(Boolean)})
hm('auth',{localMode}); hm('static')
dsh('llm'); dsh('credentials-local'); hm('provider-credentials')
const piProfiles = Object.fromEntries(['openai', 'anthropic'].map(id => [id, { apiKeyEnv: KEY_PROVIDERS[id].ref }]))
dsh('llm-pi-ai',{providers:{...piProfiles,...providers?.providers}})
if(!providers||providers.deepseek!==false){dsh('deepseek-auth');dsh('llm-deepseek-api-key',{models:[{id:'deepseek-v4-flash',contextWindow:128000},{id:'deepseek-v4-pro',contextWindow:128000}]})}
dsh('session-store');dsh('session-persistence-jsonl',{root:resolve(process.env.DEEPKODE_SESSIONS_ROOT??'.sessions'),compression:'none'});
for(const id of ['session-data-persisted','session-projection','system-prompt','tools','tool-registry-native','agent','agent-loop','user-approval'])dsh(id)
dsh('session-title',{fallbackMaxWords:5,fallbackMaxBytes:40,maxTitleBytes:60})
for(const id of ['board','persist','kb'])hm(id,id==='kb'?localConfig:{})
if(!localMode)for(const id of ['worktree','acceptance','approval'])hm(id)
hm('tasks',{defaultRoute:providers?.defaultRoute,...localConfig})
// FlowKit workflow service (plan Task 5): off unless DEEPKODE_FLOWKIT_SOCKET is set.
// Only serializable env fields cross the composition; activities resolve in the
// plugin via dynamic import (functions never serialize through YAML/JSON).
hm('flowkit',{
 ...localConfig,
 socket:process.env.DEEPKODE_FLOWKIT_SOCKET??null,
 activitySocket:process.env.DEEPKODE_FLOWKIT_ACTIVITY_SOCKET??null,
 activityToken:process.env.DEEPKODE_FLOWKIT_ACTIVITY_TOKEN??null,
 namespace:process.env.DEEPKODE_FLOWKIT_NAMESPACE??null,
 handlerRegistryVersion:process.env.DEEPKODE_FLOWKIT_HANDLER_REGISTRY_VERSION??null,
 worker:process.env.DEEPKODE_FLOWKIT_WORKER??null,
})
add('model-routes','./model-routes.js');hm('api',localConfig)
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
 for(const file of ['local-workspace-policy.js','local-file-tools.js','local-run-state.js']) copyFileSync(join(base,file),join(runtime,file))
 // FlowKit runtime modules (plan Task 5): the flowkit plugin row and its static/dynamic imports.
 for (const file of ['deepkode-memory.js','flowkit-definition.js','flowkit-template.js','flowkit-activities.js','flowkit-investigate-template.js','flowkit-investigate.js','flowkit-implement-template.js','flowkit-implement.js','flowkit-coordinate-template.js','flowkit-coordination.js','flowkit-activity-bridge.js','flowkit-evidence.js','flowkit-outcome.mjs','flowkit-result.mjs','flowkit-client.mjs','flowkit-messages.mjs','flowkit-wire.mjs','goal-intent.js']) copyFileSync(join(base,file),join(runtime,file))
 mkdirSync(join(runtime,'workflows'),{recursive:true})
 copyFileSync(join(base,'workflows','deepkode-engineering.flow.json'),join(runtime,'workflows','deepkode-engineering.flow.json'))
 copyFileSync(join(base,'workflows','deepkode-investigate.flow.json'),join(runtime,'workflows','deepkode-investigate.flow.json'))
 copyFileSync(join(base,'workflows','deepkode-implement.flow.json'),join(runtime,'workflows','deepkode-implement.flow.json'))
 copyFileSync(join(base,'workflows','deepkode-coordination.flow.json'),join(runtime,'workflows','deepkode-coordination.flow.json'))
 for(const row of rows.filter(row=>row.name.startsWith('./'))) {
   const file=row.name.slice(2)
   if(!shared.includes(file)) copyFileSync(join(base,file),join(runtime,file))
 }
 writeFileSync(filename,JSON.stringify(rows),{mode:0o600,flag:'wx'})
 ctx=await boot('deepkode',filename)
 for(const name of ['deepkodeBoard','deepkodeStorage','deepkodeTasks','deepkodeKb','deepkodeFlowkit','sessionTitle','llm'])if(!ctx.get(name))throw Error(`Missing service: ${name}`)
 process.once('SIGTERM',()=>void close());process.once('SIGINT',()=>void close());
}catch(error){await close();throw error}
