// No API calls. Replay prewritten candidate functions, instrumenting Forge at the boundary before Diffmap.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {BuildOrchestrator} from '#build';
import {ContextEngine} from '#context';
import {DefaultRuntimeRegistry} from '#runtime';
import {Store,openDatabase} from '#store';
process.chdir(import.meta.dirname);
const read=p=>JSON.parse(fs.readFileSync(p));
const results=[],folder=process.env.STUDY_DIR||'orchestration';
const check=`import {isDeepStrictEqual as equal} from 'node:util';
import fs from 'node:fs';
import {runInNewContext} from 'node:vm';
const {body,cases}=JSON.parse(fs.readFileSync('input.json'));
const passes=cases.map(({args,expected,unchanged})=>{
 const call='const args='+JSON.stringify(args)+'; const value=('+body+')(...args); JSON.stringify([value,args])';
 const [value,after]=JSON.parse(runInNewContext(call,{}, {timeout:200,contextCodeGeneration:{strings:false,wasm:false}}));
 return equal(value,expected)&&(!unchanged||equal(args,after));
});
fs.writeFileSync('passes.json',JSON.stringify(passes));
if(passes.includes(false))process.exitCode=1;
`;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'forge-gate-'));
fs.writeFileSync(path.join(dir,'check.mjs'),check);
const input=path.join(dir,'input.json'),output=path.join(dir,'passes.json');
for(const [id,{bad,body,desc}] of Object.entries(read('raw/truth.json').labels)){
 const name=body.match(/function (\w+)/)[1];
 const cases=JSON.parse(read(folder+'/verify-'+name+'.json').answer).cases;
 assert.equal(cases.length,4);
 for(const size of [1,4]){
 const db=openDatabase(':memory:'),store=new Store(db),context=new ContextEngine(store);
 const runtime=new DefaultRuntimeRegistry();
 const role={provider:'codex-acp',model:'gpt-6.2-sol'};
 const roles=Object.fromEntries(['pm','designer','architect','worker','reviewer','orchestrator'].map(k=>[k,role]));
 const project=store.createProject({name:'Verification',repoPath:dir,settings:{roles,checkCommands:['node check.mjs']}});
 const job=store.createTask({projectId:project.id,title:desc,track:'feature'});
 let boundary=null;
 runtime.runTurn=async req=>{
  assert.equal(req.provider,'codex-acp');
  if(req.permissionPolicy!=='workspace_write'){
   boundary=store.getTask(job.id).status;
   throw Error('End of gate experiment');
  }
  fs.writeFileSync(input,JSON.stringify({body,cases:cases.slice(0,size)}));
  return {...role,family:'openai',text:'Fixed candidate supplied for the test.',durationMs:0,usage:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,costUsd:0}};
 };
 const build=new BuildOrchestrator({store,runtime,context});
 if(fs.existsSync(output))fs.unlinkSync(output);
 try{await build.runTask(job.id)}catch(e){if(!boundary)throw e}
 const status=boundary||store.getTask(job.id).status;
 const passes=read(output);
 const blocker=!boundary&&store.listInbox(project.id).some(i=>i.entityId===job.id&&i.kind==='blocker');
 assert.equal(status,passes.every(Boolean)?'reviewing':'blocked');
 assert.equal(blocker,status==='blocked');
 results.push({id,name,bad,size,passes,status,blocker});
 db.close();
 }}
for(const file of [input,output,path.join(dir,'check.mjs')])fs.unlinkSync(file);
fs.rmdirSync(dir);
fs.writeFileSync('verification.json',JSON.stringify(results,null,2));
for(const size of [1,4])console.log(size,results.filter(r=>r.size===size&&r.blocker).map(r=>[r.name,r.bad,r.passes]));
