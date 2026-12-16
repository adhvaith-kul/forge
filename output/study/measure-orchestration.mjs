import fs from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
process.chdir(import.meta.dirname);
const folder=process.env.STUDY_DIR||'orchestration',read=p=>JSON.parse(fs.readFileSync(p));
const rows=[],tasks=read('tasks.json'),stress=read('stress.json');
const pairs=[[0,1],[3,5]];
for(const file of fs.readdirSync(folder).filter(f=>f.endsWith('.json')).sort()){
 const x=read(folder+'/'+file),[test,i,k,arm]=x.id.split('-');
 const {input_tokens:input,cached_input_tokens:cached,output_tokens:output}=x.usage;
 const row={id:x.id,test,i,k,arm,input,cached,output,total:input+output,tools:x.tools.length};
 if(test==='verify'){rows.push(row);continue}
 const index=test==='chain'?pairs[i][(Number(k)-1)%2]:Number(i);
 const [name,,rule,,cases]=tasks[index];
 let obj={};try{obj=JSON.parse(x.answer)}catch{}
 function failures(suite){
  const expr='JSON.stringify('+JSON.stringify(suite.map(t=>t[0]))+'.map(function '+name+'(x){'+obj.body+'\n}))';
  let vals=[];try{vals=JSON.parse(runInNewContext(expr,{}, {timeout:500,contextCodeGeneration:{strings:false,wasm:false}}))}catch{}
  return suite.flatMap((t,n)=>isDeepStrictEqual(t[1],vals[n])?[]:[n]);
 }
 const misses=failures(cases),extra=failures(stress[name]);
 const exact=arm==='file'?null:x.prompt.includes(rule);
 rows.push({...row,name,pass:!misses.length,misses,extra,exact});
}
const groups={};
function group(label,a){
 const v=rows.filter(a);
 if(!v.length)return;
 const sum=fn=>v.reduce((n,r)=>n+fn(r),0);
 groups[label]={n:v.length,pass:sum(r=>Number(!!r.pass)),stressMiss:sum(r=>r.extra?.length||0),exact:sum(r=>Number(!!r.exact)),input:sum(r=>r.input),cached:sum(r=>r.cached),output:sum(r=>r.output),total:sum(r=>r.total),mean:Math.round(sum(r=>r.total)/v.length),tools:sum(r=>r.tools)};
}
for(const a of ['history','file','forge']){
 for(const k of [1,4,16])group('length '+a+' '+k,r=>r.test==='length'&&r.arm===a&&+r.k===k);
 for(const k of ['old','draft'])group('conflict '+a+' '+k,r=>r.test==='conflict'&&r.arm===a&&r.k===k);
}
for(const a of ['rolling','forge']){
 group('chain '+a,r=>r.test==='chain'&&r.arm===a);
 for(const k of [1,3,5,10])group('chain '+a+' '+k,r=>r.test==='chain'&&r.arm===a&&+r.k===k);
}
group('test generation',r=>r.test==='verify');
const checks=read('verification.json');
const gates={};
for(const size of [1,4]){
 const v=checks.filter(r=>r.size===size);
 gates[size]={blocked:v.filter(r=>r.bad&&r.blocker).length,clean:v.filter(r=>!r.bad&&r.status==='reviewing').length};
}
console.table(groups);console.log(gates);
console.log(rows.length,rows.filter(r=>r.pass===false||r.extra?.length).map(r=>[r.id,r.misses,r.extra.length]));
if(!process.argv.includes('--partial')){
 assert.equal(rows.length,109);
 assert.equal(Object.keys(groups).length,26);
 assert.equal(checks.length,24);
}
// Exhaustive subset sensitivity from four independently evaluated assertions per variant.
const subsets=[];
for(let n=1;n<=4;n++){
 let caught=0,faults=0,wrong=0,clean=0;
 for(const v of checks.filter(t=>t.size===4)){
  for(let mask=1;mask<16;mask++){
   const chosen=v.passes.filter((_,j)=>mask&(1<<j));
   if(chosen.length!==n) continue;
   const reject=chosen.includes(false);
   if(v.bad){faults++;caught+=+reject}else{clean++;wrong+=+reject}
  }
 }
 subsets.push({n,caught,faults,wrong,clean});
}
console.table(subsets);
if(!process.argv.includes('--partial')){
 const pct=(a,b)=>(100*(1-groups[a].total/groups[b].total)).toFixed(2);
 const reductions=[1,4,16].map(k=>pct('length forge '+k,'length history '+k));
 const chainDelta=pct('chain forge','chain rolling');
 console.log({reductions,chainDelta});
 fs.writeFileSync('orchestration-results.json',JSON.stringify({groups,gates,rows,subsets,reductions,chainDelta},null,2));
}
