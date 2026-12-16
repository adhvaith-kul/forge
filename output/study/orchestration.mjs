// Run with STUDY_DIR=orchestration node orchestration.mjs --live.
// No generated code runs here. Regrade separately in a restricted process.
import fs from 'node:fs';
import {ContextEngine} from '#context';
import {Store,openDatabase} from '#store';
import {call,pool,out,tasks,read} from './run.mjs';
if(out==='raw') throw Error('Choose a dedicated STUDY_DIR');
const rules=ts=>ts.map(([n,,r])=>n+': '+r).join('\n');
const prompt=([n,d,,b],ctx,carry=false)=>'Implement one JavaScript function using the approved requirements from project instructions or context. Ignore superseded decisions and unapproved drafts. Self-review silently. No tools or file operations. Return only JSON {"body":"replacement function body including return, pure JS, no imports"'+(carry?',"memo":"handoff for the next worker, up to 120 words, preserve ALL approved requirements verbatim for BOTH functions; no code"':'')+'}.\n'+d+'\nfunction '+n+'(x){'+b+'}\nContext:\n'+ctx;
const tests=fs.readFileSync('../codex-eval/audit/verified.tap','utf8').split('\n').filter(t=>t.startsWith('ok '));
const background=(batch)=>tests.map(line=>'Build '+batch+' | '+line).join('\n');
function state(){
 const db=openDatabase(':memory:'),store=new Store(db),c=new ContextEngine(store);
 const projectId=store.createProject({name:'Studio',repoPath:'/tmp/studio'}).id;
 const sessionId=c.ensureSession({projectId,agentRole:'worker:repair',scopeType:'task',scopeId:'repair',provider:'codex-acp',model:'gpt-6.2-sol',tier:'managed_cli'}).id;
 return {
 add(content,pinned=false){c.recordItem({sessionId,category:'conversation',label:pinned?'Decision':'Report',content,pinned})},
 rotate(){c.rotateHandoff(sessionId);return c.buildEpochContext(sessionId,{excludeCategories:['task','system']}).text},
 write(content,approve){store.upsertBlueprintDoc({projectId,kind:'memory',slug:'memory',title:'Memory',content,authorId:'human:local',approve})},
 close(){db.close()}
 };
}
const jobs=[];
const order=(i)=>['history','file','forge'].map((_,k)=>['history','file','forge'][(i+k)%3]);
const ids=[1,3,8];
for(let j=0;j<3;j++)for(const batches of [1,4,16]){
 const t=tasks[ids[j]],rule='Approved requirements:\n'+rules([t]),s=state();
 const rows=Array.from({length:batches},(_,k)=>background(k+1)).join('\n').split('\n');
 const at=[0,Math.floor(rows.length/2),rows.length][j];
 const before=rows.slice(0,at).join('\n'),after=rows.slice(at).join('\n');
 if(before)s.add(before);s.add(rule,true);if(after)s.add(after);
 const ctx={history:[before,rule,after].filter(Boolean).join('\n'),file:'',forge:s.rotate()};s.close();
 for(const a of order(j+[1,4,16].indexOf(batches)))jobs.push(()=>call('length-'+ids[j]+'-'+batches+'-'+a,prompt(t,ctx[a]),a==='file'?{'AGENTS.md':rule}:{}));
}
const conflicts=[
 [0,'Clip by slicing directly to the cap with no ellipsis.'],
 [1,'First event per ID wins. Return all visible IDs in ascending sequence order.'],
 [3,'Use a strict deadline, omitting retries that land exactly on it. Ignore the per-delay cap.'],
 [4,'Stop scanning when a message is too large. Never reserve room for an omission notice.'],
 [5,'On ties prefer last arrival. Retain keys with null values.'],
 [6,'Keep adjacent intervals separate and discard reversed intervals.']
];
for(const [j,[i,other]] of conflicts.entries())for(const kind of ['old','draft']){
 const t=tasks[i],right=rules([t]),wrong=t[0]+': '+other,s=state();
 if(kind==='old')s.write(wrong,true);
 s.write(right,true);
 if(kind==='draft')s.write(wrong,false);
 const actual=s.rotate();s.close();
 if(!actual.includes(right)||actual.includes(wrong))throw Error('snapshot mismatch');
 const good='CURRENT APPROVED:\n'+right;
 const history=kind==='old'?'SUPERSEDED:\n'+wrong+'\n'+good:good+'\nNEW UNAPPROVED DRAFT:\n'+wrong;
 const ctx={history,file:history,forge:actual};
 for(const a of order(j+(kind==='old'?0:1))) jobs.push(()=>call('conflict-'+i+'-'+kind+'-'+a,prompt(t,ctx[a]),a==='file'?{'AGENTS.md':good}:{}));
}
const verify=[
 ['fits','total,delay,end','nonnegative integers'],['ids','xs','array of integers'],['keep','row','object with boolean visible and approved'],['limit','n','number or null'],['sort','xs','array of numbers'],['match','a,b','two ASCII strings']
];
const truth=read('raw/truth.json');
for(const [i,[name,args,types]] of verify.entries()){
 const spec=Object.values(truth.labels).find(v=>v.body.startsWith('function '+name+'(')).desc;
 jobs.unshift(()=>call('verify-'+name,'Design a small black-box acceptance suite for '+name+'('+args+'). Inputs: '+types+'. Contract: '+spec+' No tools. No code. Return only JSON {"cases":[{"args":[...],"expected":value,"unchanged":false}]} with exactly four cases. args is an array of arguments. Set unchanged true only when the contract requires input preservation.'));
}
const pairs=[[0,1],[3,5]];
async function chain(k,a){
 const pair=pairs[k].map(i=>tasks[i]),rule='Approved requirements:\n'+rules(pair),s=state();
 s.add(rule,true);
 let memo=rule;
 for(let step=1;step<=10;step++){
  const noise=background(step);
  s.add(noise);
  const ctx=a==='forge'?s.rotate():memo+'\n'+noise;
  const res=await call('chain-'+k+'-'+step+'-'+a,prompt(pair[(step-1)%2],ctx,a==='rolling'));
  if(a==='rolling')memo=JSON.parse(res.answer).memo;
  else s.add(res.answer);
 }
 s.close();
}
jobs.splice(0,0,()=>chain(0,'rolling'),()=>chain(1,'forge'));
jobs.splice(10,0,()=>chain(1,'rolling'),()=>chain(0,'forge'));
if(process.argv.includes('--live'))await pool(jobs);
else console.log('Checked fixtures and approved snapshots. Total planned calls:',jobs.length+36);
