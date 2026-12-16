import json,statistics,random,math,tiktoken,os
from pathlib import Path
os.chdir(Path(__file__).parent)
data=json.load(open('grades.json'))
enc=tiktoken.get_encoding('o200k_base')
for b in json.load(open('blocks.json')):
 print(b['policy'],b['order'],sum(math.ceil(len(s.encode('utf-16-le'))/2/3.8) for s in b['blocks']),sum(len(enc.encode(s)) for s in b['blocks']))
def cost(rows):
 n=sum(x['pass'] for x in rows)
 i,c,o=(sum(x[key] for x in rows) for key in ['input_tokens','cached_input_tokens','output_tokens'])
 return [n,i,c,o,(i+o)/n,(i-c+c*.1+4*o)/n]
arms=['full','file','forge','summary']
byarm={a:[x for x in data['scores'] if x['id'].endswith(a)] for a in arms}
for a,v in byarm.items():
 print(a,len(v),cost(v),[sum(x['pass'] for x in v if x['id'][2]==str(r)) for r in range(3)])
 for x in v:
  if x['pass']<2:print(x['id'],x['details'])
for a in ['plain','role']:
 v=[x for x in data['reviews'] if x['id'].endswith(a)]
 print(a,len(v),sum(x['bad'] and x['verdict']=='request_changes' for x in v),sum(not x['bad'] and x['verdict']=='approve' for x in v))
for a in ['shell','vault']:
 v=[x for x in data['logs'] if x['id'].endswith(a)]
 if v:print(a,len(v),sum(x['correct'] for x in v),sum(x['tools'] for x in v),sum(x['input_tokens']+x['output_tokens'] for x in v),[x['tools'] for x in v])
if min(map(len,byarm.values()))==15:
 rng=random.Random(3033)
 reps={a:[] for a in arms if a!='forge'}
 for j in range(10000):
  draw=rng.choices(range(5),k=5)
  vals={a:cost([v[i*3+r] for i in draw for r in range(3)]) for a,v in byarm.items()}
  for a in reps:reps[a].append((vals['forge'][4]/vals[a][4]-1)*100)
 for a,arr in reps.items():print('Forge vs',a,100*(cost(byarm['forge'])[4]/cost(byarm[a])[4]-1),sorted(arr)[249],sorted(arr)[9749])
