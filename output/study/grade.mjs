import fs from 'node:fs';
import {runInNewContext} from 'node:vm';
import {isDeepStrictEqual} from 'node:util';
import {normalizeDiffmap} from '../../packages/build/src/diffmap-normalize.ts';
import {assemblePrompt} from '../../packages/studio/src/prompt-budget.ts';
import {assemblePrompt as original} from './original.ts';
process.chdir(import.meta.dirname);
const read=p=>JSON.parse(fs.readFileSync(p)),tasks=read('tasks.json');
const raw=process.env.STUDY_DIR||'raw';
const scores=[],maps=[],reviews=[],logs=[],text=[];
const truth=read('raw/truth.json');
for(const f of fs.readdirSync(raw).sort().filter(f=>f.endsWith('.json')&&f!=='truth.json')){
 const x=read(raw+'/'+f);
 let obj={};try{obj=JSON.parse(x.answer.replace(/^\x60\x60\x60(?:json)?|\x60\x60\x60$/g,'').trim())}catch{}
 const [p,r,arm]=x.id.split('-');
 if(p==='package'||arm==='compress')continue;
 const cost=[x];
 if(arm==='summary')cost.push(read(raw+'/'+p+'-'+r+'-compress.json'));
 const meta={id:x.id,tools:x.tools.length};
 for(const field of ['input_tokens','cached_input_tokens','output_tokens'])meta[field]=cost.reduce((n,j)=>n+j.usage[field],0);
 if(p==='review'){reviews.push({...meta,bad:truth.labels[r].bad,verdict:obj.verdict,why:obj.summary});continue}
 if(p==='log'){const t=truth.logs[r];logs.push({...meta,correct:t.title===obj.test&&t.actual===obj.actual&&t.expected===obj.expected,answer:obj});continue}
 if(p==='tour'){
 const patch=fs.readFileSync('../codex-eval/run/'+x.id.slice(5)+'/forge/patch.diff','utf8');
 const files=patch.split(/(?=^diff --git )/m).map(part=>({path:part.match(/^\+\+\+ b\/(.*)$/m)[1],patch:part}));
 const count=d=>d.nodes.flatMap(n=>n.excerpts??[]).length;
 maps.push({...meta,total:count(obj),kept:count(normalizeDiffmap(obj,{files},null))});continue}
 const details={};
 for(const [name,,,,cases] of tasks.slice(+p*2,+p*2+2)){
 details[name]=cases.map(([input,expected])=>{
 try{
 const expr='JSON.stringify((function '+name+'(x){'+obj[name]+'\n})('+JSON.stringify(input)+'))';
 const result=runInNewContext(expr,{}, {timeout:200,contextCodeGeneration:{strings:false,wasm:false}});
 return isDeepStrictEqual(JSON.parse(result),expected);
 }catch{return false}
 });
 }
 scores.push({...meta,details,pass:Object.values(details).filter(a=>a.every(Boolean)).length});
}
if(process.env.CLARIFY){
 fs.writeFileSync('clarified-grades.json',JSON.stringify(scores,null,2));
 console.log('Clarification',scores.length,scores.filter(x=>x.pass<2).map(x=>x.id));
 process.exit(0);
}
const src=['../../packages/context/src/engine.ts','../../packages/context/src/vault.ts','original.ts'].map(f=>fs.readFileSync(f,'utf8'));
function msg(t,id){return {authorKind:'human',authorName:'Founder',role:null,id,text:t}}
const q=msg('What happens when a question exceeds its prompt budget?',3);
const budgets=[];
for(const budget of [1024,2048,3072,4096,4915,5734,6553,7168,8192,9216]){
 for(const [policy,fn] of Object.entries({original,skip:assemblePrompt})){
 let hits=0,empty=0;
 for(const order of ['012','021','102','120','201','210']){
 const prompt=fn({threads:[order.split('').map(n=>msg(src[n],n)).concat(q)],question:q},budget);
 hits+=+prompt.some(m=>m.content.includes(src[2]));
 empty+=+!prompt.some(m=>src.some(s=>m.content.includes(s)));
 if(budget===5734)text.push({policy,order,blocks:prompt.map(m=>m.content)});
 }
 budgets.push({budget,policy,hits,empty});
 }}
fs.writeFileSync('grades.json',JSON.stringify({scores,reviews,logs,maps,budgets},null,2));
fs.writeFileSync('blocks.json',JSON.stringify(text));
console.table(budgets);
console.log(scores.length,scores.filter(s=>s.pass<2).map(s=>s.id),reviews.length,logs.length,maps);
