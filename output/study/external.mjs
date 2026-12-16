import {pool,call,out,read} from './run.mjs';
import fs from 'node:fs';
import {ContextEngine} from '#context';
import {Store,openDatabase} from '#store';
import {runInNewContext} from 'node:vm';
import {isDeepStrictEqual} from 'node:util';
const jobs=[],results=[];
const cases=[
['ms','index.js','Add week formatting in both short and long modes.', 'At absolute durations >= 7 days prefer weeks. Use existing rounding and plural rules, including negatives. Keep parsing and smaller durations unchanged.',[[[604800000],'1w'],[[-604800000,{long:true}],'-1 week'],[[907200000,{long:true}],'2 weeks'],[[518400000],'6d'],[['1.5 weeks'],907200000],[[1209600000],'2w']]],
['lodash-es','_baseRange.js','Add an optional fifth argument inclusive to baseRange.', 'If true include the endpoint only if the step lands on it. Support ascending, descending, equal endpoints and fromRight for integer inputs. Preserve original zero step and four-argument behavior.',[[[0,6,2,false,true],[0,2,4,6]],[[7,0,-2,false,true],[7,5,3,1]],[[6,0,-2,true,true],[0,2,4,6]],[[3,3,1,false,true],[3]],[[0,3,0,false,true],[0,0,0]],[[1,3,1,false],[1,2]],[[2,5,-1,false,true],[]]]]
];
for(let r=0;r<3;r++)for(const [name,file,title,rule,tests] of cases){
 const src=fs.readFileSync('../../node_modules/'+name+'/'+file,'utf8');
 const history=fs.readFileSync('../codex-eval/audit/verified.tap','utf8').split('\n').filter(s=>s.startsWith('ok '));
 history.splice([0,37,75][r],0,'Decision: '+rule);
 const store=new Store(openDatabase(':memory:')),engine=new ContextEngine(store);
 const projectId=store.createProject({name,repoPath:'/tmp/project'}).id;
 const sessionId=engine.ensureSession({projectId,agentRole:'worker:change',scopeType:'task',scopeId:'change',provider:'codex-acp',model:'gpt-6.2-sol',tier:'managed_cli'}).id;
 for(const content of history)engine.recordItem({sessionId,category:'conversation',label:'Entry',content,pinned:content.startsWith('Decision')});
 engine.rotateHandoff(sessionId);
 const ctx={file:'',full:history.join('\n'),forge:engine.buildEpochContext(sessionId).text};
 for(let k=0;k<3;k++){
 const arm=['full','file','forge'][(r+k)%3],id='package-'+name+'-'+r+'-'+arm;
 const prompt=title+' Use approved decision from project instructions or context. No tools. Self-review silently. Return JSON only {"edits":[{"old":"exact unique substring","new":"replacement"}]} for sequential replacements. No imports.\n'+file+'\n'+src+'\nContext:\n'+ctx[arm];
 if(process.argv.includes('--live')){jobs.push(()=>call(id,prompt,arm==='file'?{'AGENTS.md':rule}:{}));continue}
 if(!fs.existsSync(out+'/'+id+'.json'))continue;
 const {answer,usage}=read(out+'/'+id+'.json');
 let code=src,pass=false;
 try{
 for(const e of JSON.parse(answer).edits){
 if(!e.old||code.split(e.old).length!==2)throw Error('ambiguous edit');
 code=code.replace(e.old,()=>e.new);
 }
 pass=tests.every(([args,expected])=>isDeepStrictEqual(expected,JSON.parse(runInNewContext('var module={};\n'+code.replace('export default baseRange;','module.exports=baseRange;')+'\nJSON.stringify(module.exports(...'+JSON.stringify(args)+'))',{}, {timeout:200,contextCodeGeneration:{strings:false,wasm:false}}))));
 }catch(e){console.log(id,e.message)}
 results.push({id,arm,pass,usage});
 }}
if(process.argv.includes('--live'))await pool(jobs);
else{fs.writeFileSync('packages.json',JSON.stringify(results,null,2));for(const a of ['full','file','forge']){const s=results.filter(x=>x.arm===a);console.log(a,s.length,s.filter(x=>x.pass).length,s.reduce((v,x)=>v+x.usage.input_tokens+x.usage.output_tokens,0),s.filter(x=>!x.pass).map(x=>x.id))}}
