import {readFileSync,writeFileSync} from 'node:fs';
import {ContextEngine,estimateTokens} from '#context';
import {Store,openDatabase} from '#store';
process.chdir(import.meta.dirname);
const read=p=>readFileSync(p,'utf8'), json=p=>JSON.parse(read(p));
const runs=json('../run/results.json'), sum=(xs,f)=>xs.reduce((s,x)=>s+f(x),0);
const forge=runs.filter(x=>x.arm==='forge'), solo=runs.filter(x=>x.arm==='standalone');
const calls=forge.flatMap(x=>x.calls);
const total=c=>c.usage.inputTokens+c.usage.cacheReadTokens+c.usage.cacheWriteTokens;
const stages=[0,1,2].map(i=>sum(forge,x=>total(x.calls[i])));
const metrics={
 standalone:{pass:solo.filter(x=>x.passed).length,seconds:sum(solo,x=>x.wallSeconds),input:sum(solo,x=>sum(x.usage,u=>u.input_tokens)),output:sum(solo,x=>sum(x.usage,u=>u.output_tokens))},
 forge:{pass:forge.filter(x=>x.passed).length,seconds:sum(forge,x=>x.wallSeconds),input:sum(calls,total),output:sum(calls,c=>c.usage.outputTokens),stages,handoffs:sum(forge,x=>x.summary.handoffCount)},
};
const handoffs=[], artifacts=[], logs=[];
function setup(){
 const store=new Store(openDatabase(':memory:')), engine=new ContextEngine(store);
 const projectId=store.createProject({name:'Audit',repoPath:'/tmp/audit'}).id;
 return {store,engine,projectId};
}
const rules=['Preserve the exact spacing of valid titles.','Category comparisons must ignore letter case.','The cumulative retry delay cannot exceed 1440 minutes.'];
for(const [i,{task}] of forge.entries()){
 const events=json('../run/'+task+'/forge/forge-events.json');
 artifacts.push({task,...Object.fromEntries(['commit','verification','diffmap','review','signoff'].map(k=>[k,events.some(e=>e.kind===k && !!e.text)]))});
 for(const position of [0,.5,1]) for(const pinned of [false,true]){
  const {store,engine,projectId}=setup();
  const sessionId=engine.ensureSession({projectId,agentRole:'worker:audit',scopeType:'task',scopeId:'audit',provider:'codex-acp',model:'gpt-6.2-sol',tier:'managed_cli'}).id;
  const messages=events.map(e=>({label:e.kind,content:e.text}));
  messages.splice(Math.floor(position*messages.length),0,{label:'Decision',content:rules[i],pinned});
  for(const m of messages) engine.recordItem({sessionId,category:'conversation',...m});
  const context=()=>engine.buildEpochContext(sessionId,{excludeCategories:['system','task']}).text;
  const before=context();
  engine.rotateHandoff(sessionId);
  const after=context();
  handoffs.push({task,position,pinned,before:estimateTokens(before),after:estimateTokens(after),copies:after.split(rules[i]).length-1,tailKeepsRule:before.slice(-after.length).includes(rules[i])});
 }
}
const {engine,projectId}=setup();
const tap=read('verified.tap').trim().split('\n');
for(const n of [50,200,tap.length]) for(const position of [0,.5,1]) for(const noise of [false,true]){
 const lines=tap.slice(0,n).map((s,i)=>noise?'ERROR transient '+i+' '+s:s);
 const target='ERROR expected 1440 minutes but received 2550';
 lines.splice(Math.floor(n*position),0,target);
 const rawContent=lines.join('\n');
 const {handle,inlineText}=engine.vault.captureIfLarge({projectId,sourceTool:'verify_command',label:'node --test',rawContent,inlineLimit:1200});
 const query=q=>engine.vault.query(projectId,{handle,query:q});
 const broad=query('ERROR'), specific=query('1440 minutes');
 logs.push({n,position,noise,full:estimateTokens(rawContent),preview:estimateTokens(inlineText),first:estimateTokens(broad),retry:estimateTokens(specific),previewHit:inlineText.includes(target),firstHit:broad.includes(target),specificHit:specific.includes(target)});
}
const data={metrics,artifacts,handoffs,logs};
console.log(metrics,artifacts);
for(const pin of [true,false]){
 const a=handoffs.filter(x=>x.pinned===pin);
 console.log(pin,sum(a,x=>x.before),sum(a,x=>x.after),a.map(x=>x.copies),sum(a,x=>+x.tailKeepsRule));
}
for(const noise of [false,true]){
 const a=logs.filter(x=>x.noise===noise);
 console.log(noise,sum(a,x=>x.full),sum(a,x=>x.preview+x.first+(x.firstHit?0:x.retry)),sum(a,x=>+x.previewHit),sum(a,x=>+x.firstHit),sum(a,x=>+x.specificHit),a.map(x=>x.preview+x.first+(x.firstHit?0:x.retry)>x.full));
}

// Replay the worker ledger with its normal automatically pinned policy and task brief.
import {assembleWorkerBrief} from '../../../packages/build/src/worker-brief.ts';
const workers=[];
for (const [i,row] of forge.entries()) for(const turns of [1,3,6]){
 const {engine,store,projectId}=setup();
 const project=store.getProject(projectId);
 const task=store.createTask({projectId,title:row.task,acceptanceCriteria:[rules[i]],verificationOracle:'Run node smoke.mjs.'});
 const session=engine.ensureSession({projectId,agentRole:'worker:'+task.id,scopeType:'task',scopeId:task.id,provider:'codex-acp',model:'gpt-6.2-sol',tier:'managed_cli'});
 const report=json('../run/'+row.task+'/forge/forge-events.json').filter(e=>e.kind==='agent_text').map(e=>e.text).join('');
 const prior=()=>engine.buildEpochContext(session.id,{excludeCategories:['system','task']}).text;
 for(let run=1;run<=turns;run++){
  assembleWorkerBrief({store,context:engine,hooks:{}},{project,task,taskAtStart:task,run,session,priorContextText:prior(),log:()=>{}});
  engine.recordItem({sessionId:session.id,category:'conversation',label:'Worker Completion Report',content:report});
 }
 const before=prior();
 engine.rotateHandoff(session.id);
 const after=prior();
 workers.push({task:row.task,turns,before:estimateTokens(before),after:estimateTokens(after),ruleCopies:after.split(rules[i]).length-1});
}
console.log(workers);
writeFileSync('measurements.json',JSON.stringify({...data,workers},null,2)+'\n');
