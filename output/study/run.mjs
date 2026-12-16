import fs from 'node:fs';
import os from 'node:os';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {ContextEngine} from '#context';
import {Store,openDatabase} from '#store';
process.chdir(import.meta.dirname);
export const read=p=>JSON.parse(fs.readFileSync(p,'utf8')), tasks=read('tasks.json');
export const out=process.env.STUDY_DIR||'raw';
fs.mkdirSync(out,{recursive:true});
export async function call(id,prompt,files={}){
 const f=out+'/'+id+'.json';
 if(fs.existsSync(f))return read(f);
 const cwd=fs.mkdtempSync(os.tmpdir()+'/forge-study-');
 for(const [k,v] of Object.entries(files))fs.writeFileSync(cwd+'/'+k,v);
 const start=Date.now();
 const pending=promisify(execFile)('codex',['exec','--ephemeral','--skip-git-repo-check','--ignore-user-config','--json','-s','read-only','-m','gpt-6.2-sol','-c','model_reasoning_effort="low"',prompt],{cwd,timeout:120000,maxBuffer:5000000});
 pending.child.stdin.end(); const {stdout}=await pending;
 const ev=stdout.trim().split('\n').map(JSON.parse);
 const items=ev.filter(e=>e.type==='item.completed').map(e=>e.item);
 const answer=items.filter(i=>i.type==='agent_message').at(-1)?.text;
 const usage=ev.find(e=>e.type==='turn.completed')?.usage;
 if(!answer||!usage)throw Error('No usage '+id);
 const data={id,ms:Date.now()-start,prompt,answer,usage,tools:items.filter(i=>i.type!=='agent_message').map(i=>({type:i.type,cmd:i.command,status:i.status}))};
 fs.writeFileSync(f,JSON.stringify(data,null,2));
 console.log(id,data.ms,usage.input_tokens,usage.output_tokens,data.tools.length);
 return data;
}
export async function pool(jobs){
 let errors=0;
 await Promise.all(Array.from({length:4},async()=>{while(jobs.length&&errors<3){try{await jobs.shift()()}catch(e){console.log(String(e).slice(-500));errors++}}}));
 if(errors)process.exitCode=1;
}
function prep(pair,r){
 const ts=tasks.slice(pair*2,pair*2+2);
 const rules=ts.map(([name,,rule])=>name+': '+rule).join('\n');
 const background=fs.readFileSync('../codex-eval/audit/verified.tap','utf8').split('\n').filter(s=>s.startsWith('ok '));
 const history=background.map(s=>'Prior test run: '+s);
 history.splice([0,37,75][r],0,'Approved requirements:\n'+rules);
 const store=new Store(openDatabase(':memory:')),engine=new ContextEngine(store);
 const projectId=store.createProject({name:'Studio',repoPath:'/tmp/studio'}).id;
 const sessionId=engine.ensureSession({projectId,agentRole:'worker:pair',scopeType:'task',scopeId:'pair',provider:'codex-acp',model:'gpt-6.2-sol',tier:'managed_cli'}).id;
 for(const content of history)engine.recordItem({sessionId,category:'conversation',label:content.startsWith('Approved')?'Decision':'Test',content,pinned:content.startsWith('Approved')});
 engine.rotateHandoff(sessionId);
 const handoff=engine.buildEpochContext(sessionId,{excludeCategories:['system','task']}).text;
 const question='Repair both standalone JavaScript functions. Follow the approved requirements in the project instructions or context. Self-review silently. No tools, no file operations. Return only a valid JSON object mapping each function name to its replacement body string (including return, no function wrapper). Input parameter x. Pure JS, no imports.\n'+ts.map(([name,desc,,body])=>desc+'\nfunction '+name+'(x){'+body+'}').join('\n');
 return {question,handoff,rules,history:history.join('\n')};
}
if(process.argv[1].endsWith('/run.mjs')){
 if(process.argv.includes('--clarify') && out==='raw')throw Error('Use a separate STUDY_DIR');
 const jobs=[];
 const clarify=process.argv.includes('--clarify');
 if(clarify) tasks[9][1]+=' openDecisions is a nonnegative integer count.';
 for(let r=0;r<3;r++)for(let p=clarify?4:0;p<5;p++){
 const {question,handoff,rules,history}=prep(p,r);
 const arms=['full','file','forge','summary'];
 for(let k=0;k<4;k++){
 const a=arms[(p+r+k)%4],id=p+'-'+r+'-';
 jobs.push(async()=>{
 let context={full:history,forge:handoff,file:''}[a];
 if(a==='summary')context=(await call(id+'compress','Summarize the following work history for the next programmer in at most 100 words. Preserve exact implementation requirements. No tools.\n'+history)).answer;
 await call(id+a,question+'\nProject context:\n'+context,a==='file'?{'AGENTS.md':'Approved requirements:\n'+rules}:{});
 });
 }}
 await pool(jobs);
}
