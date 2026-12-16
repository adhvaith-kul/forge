import {runInNewContext} from 'node:vm';
import {isDeepStrictEqual} from 'node:util';
import fs from 'node:fs';
const get=p=>JSON.parse(fs.readFileSync(p)), cases=get('stress.json'),rows=get('grades.json').scores;
const counts={};
for(const row of rows){
 const arm=row.id.split('-')[2];
 const code=JSON.parse(get((process.env.STUDY_DIR||'raw')+'/'+row.id+'.json').answer);
 for(const name in row.details){
 const suite=cases[name];
 const expr='JSON.stringify('+JSON.stringify(suite.map(c=>c[0]))+'.map(function '+name+'(x){'+code[name]+'\n}))';
 let actual=[];try{actual=JSON.parse(runInNewContext(expr,{}, {timeout:500,contextCodeGeneration:{strings:false,wasm:false}}))}catch{}
 const bad=suite.filter((c,i)=>!isDeepStrictEqual(c[1],actual[i]));
 counts[arm]??={passed:0,failed:0};
 if(!bad.length)counts[arm].passed++;
 else console.log(row.id,name,bad.length,JSON.stringify(bad[0]));
 counts[arm].failed+=bad.length;
 }}
console.log(counts);
