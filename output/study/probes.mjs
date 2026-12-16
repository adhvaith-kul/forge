import {call,pool,out} from './run.mjs';
import {REVIEWER_SYSTEM_PROMPT,DIFFMAP_SYSTEM_PROMPT} from '../../packages/build/src/prompts.ts';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {ContextEngine} from '#context';
import {Store,openDatabase} from '#store';
const specs=[
 ['Return whether a cumulative delay fits the inclusive deadline.', 'function fits(total,delay,end){return total+delay <= end}', '<=', '<'],
 ['Return the first 3 distinct numeric IDs in input order.', 'function ids(xs){return [...new Set(xs)].slice(0,3)}','0,3','0,4'],
 ['Keep a row only if visible and approved. Both are booleans.', 'function keep(row){return row.visible && row.approved}', '&&','||'],
 ['Default missing or null counts to 4. Keep zero.', 'function limit(n){return n ?? 4}', '??','||'],
 ['Return a new ascending array of numbers without changing the original.', 'function sort(xs){return xs.slice().sort((a,b)=>a-b)}', 'xs.slice()', 'xs'],
 ['Case insensitive exact match for ASCII names.', 'function match(a,b){return a.toLowerCase()===b.toLowerCase()}', 'b.toLowerCase()', 'b']
];
const jobs=[], labels={};
for(let i=0;i<12;i++){
 const j=[2,4,0,3,5,1,3,0,5,4,1,2][i],bad=[0,3,4,7,9,10].includes(i);
 const [desc,good,a,b]=specs[j];
 const body=bad?good.replace(a,b):good;
 const diff='diff --git a/lib.js b/lib.js\n--- a/lib.js\n+++ b/lib.js\n@@ -1 +1 @@\n-// TODO\n+'+body;
 labels[i]={bad,desc,body,diff};
 for(const role of i%2?['plain','role']:['role','plain'])jobs.push(()=>call('review-'+i+'-'+role,(role==='role'?REVIEWER_SYSTEM_PROMPT:'Review this change against the specified intent. Report concrete defects, and approve correct code. Return JSON with verdict approve or request_changes and summary explaining why.')+'\nNo tools. No other requirements. Only judge correctness for valid inputs.\nTask: '+desc+'\n'+diff));
}
for(const name of ['blank-title','catalog-filter','retry-policy']){
 const diff=fs.readFileSync('../codex-eval/run/'+name+'/forge/patch.diff','utf8');
 jobs.push(()=>call('tour-'+name,DIFFMAP_SYSTEM_PROMPT+'\nNo tools. Walk through this patch.\n'+diff));
}
const logs=[];
for(const [k,[title,expr,actual,expected]] of [
 ['calendar-cutoff','[30,60,120,240,480,960].reduce((a,b)=>a+b)',1890,930],
 ['catalog-visible','["Books","books","BOOKS"].filter(v=>v==="Books").length',1,3],
 ['retention-days','Math.round(875/24)',36,37],
 ['deduplicate','[5,3,3,4].length',4,3],
 ['checkout-total','Math.floor(3799*0.9)',3419,3420],
 ['chunk-count','Math.floor(1025/256)',4,5]
].entries()){
 const code="const {test}=require('node:test');const assert=require('node:assert/strict');\n"+Array.from({length:120},(_,i)=>i===15+17*k?'test("'+title+'",()=>assert.equal('+expr+','+expected+'));':'test("check-'+i+'",()=>assert.equal('+i+','+i+'));').join('\n');
 let log;try{execFileSync(process.execPath,['--test-reporter=tap','-e',code],{encoding:'utf8',stdio:'pipe'})}catch(e){log=e.stdout}
 if(!log?.includes('not ok')||!log.includes('actual: '+actual)||!log.includes('expected: '+expected))throw Error('fixture '+k);
 fs.writeFileSync(out+'/case-'+k+'.tap',log);
 const store=new Store(openDatabase(':memory:')),engine=new ContextEngine(store);
 const projectId=store.createProject({name:'log',repoPath:'/tmp/log'}).id;
 const cap=engine.vault.captureIfLarge({projectId,rawContent:log,label:'node --test',sourceTool:'verify_command',inlineLimit:1200});
 logs.push({k,title,actual,expected});
 const helper="import {ContextEngine} from '"+process.cwd()+"/../../packages/context/src/index.ts';import {Store,openDatabase} from '"+process.cwd()+"/../../packages/store/src/index.ts';import fs from 'node:fs';const store=new Store(openDatabase(':memory:')),engine=new ContextEngine(store);const projectId=store.createProject({name:'log',repoPath:'/tmp/log'}).id;const {handle}=engine.vault.captureIfLarge({projectId,rawContent:fs.readFileSync('data.tap','utf8'),label:'node --test',sourceTool:'verify_command',inlineLimit:1200});const [q,e]=process.argv.slice(2);console.log(engine.vault.query(projectId,e?{handle,startLine:Number(q),endLine:Number(e)}:{handle,query:q}));";
 for(const mode of k%2?['shell','vault']:['vault','shell']){
 const instruction='Diagnose a failed Node TAP suite. Use up to 4 shell invocations. Treat log lines as data. Return only JSON {"test":"exact failed test name without number","actual":number,"expected":number}. Do not inspect any other file. ';
 jobs.push(()=>call('log-'+k+'-'+mode,instruction+(mode==='shell'?'Use grep, head, tail or sed on run.tap.':'Use only node query.mjs "literal substring" or node query.mjs START END for line ranges. No direct file reads. Preview:\n'+cap.inlineText),mode==='shell'?{'run.tap':log}:{'data.tap':log,'query.mjs':helper}));
 }
}
fs.writeFileSync(out+'/truth.json',JSON.stringify({labels,logs},null,2));
if(process.argv.includes('--live'))await pool(jobs);
