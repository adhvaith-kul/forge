# Exploratory follow-up. No model calls or tuning of model output.
import random,json
rng=random.Random(3033)
n=lambda k:rng.randrange(k)
pick=rng.choice
cases={t[0]:[] for t in json.load(open('tasks.json'))}
def add(key,x,y):cases[key].append([x,y])
for _ in range(100):
 s=''.join(pick(['a','b','😀','x','é',' ']) for _ in range(n(16)))
 limit=n(15)
 size=lambda s:len(s.encode('utf-16-le'))//2
 y=s
 if size(s)>limit:
  while y and size(y)>=limit:y=y[:-1]
  y+='…' if limit else ''
 add('clip',[s,limit],y)
 stream=[[pick('abcde'),n(5),bool(n(2))] for _ in range(n(16))]
 win={k:max((i for i in reversed(stream) if i[0]==k),key=lambda z:z[1]) for k,_,_ in stream}
 add('events',stream,[k for k in sorted(win,key=lambda k:(-win[k][1],k)) if not win[k][2]][:3])
 reads=[[pick([None,'a','A','b']),bool(n(2)),bool(n(2))] for _ in range(n(16))]
 add('prune',reads,[i for i,(p,b,d) in enumerate(reads) if p and not b and not d and any(a==p and not c for a,_,c in reads[i+1:])])
 args=[n(10),n(100),n(12),n(15)]
 a,b,c,d=args
 delays=[]
 if min(args)>0:
  for i in range(c):
   delay=min(a*2**i,d)
   if sum(delays)+delay>b:break
   delays.append(delay)
 add('retry',args,delays)
 costs=[n(10)+1 for _ in range(n(12))]
 cap=n(30);room=cap-2*(sum(costs)>cap);kept=[]
 for i in reversed(range(len(costs))):
  if costs[i]<=room:kept.insert(0,i);room-=costs[i]
 add('budget',[costs,cap],kept)
 rows=[[pick('abcd'),n(4),pick([None,False,True,'',0,1,'abc'])] for _ in range(n(15))]
 vals={k:max([x for x in rows if x[0]==k],key=lambda x:x[1])[2] for k,_,_ in rows}
 add('decision',rows,{k:v for k,v in vals.items() if v!=None})
 intervals=[[n(30)-5,n(30)-5] for _ in range(n(7))]
 result=[]
 for i in range(1,25):
  if any(min(a,b)<=i<=max(a,b) for a,b in intervals):
   if result and result[-1][1]+1==i:result[-1][1]=i
   else:result.append([i,i])
 add('ranges',intervals,result)
 lines=[];cnt=[0,0]
 for k in range(1+n(4)):
  lines+=['diff --git a/a b/a','--- a/a','+++ b/a','@@ -1 +1 @@']
  for i in range(1+n(10)):
   l=pick(['+ok','+++','-ok','---',' context','+','-'])
   lines.append(l)
   if l[0] in '+-':cnt[int(l[0]=='-')]+=1
 add('diff','\n'.join(lines),cnt)
 chat=pick([None,'a','b'])
 entries=[[pick('abcde'),pick('pq'),pick([None,'a','b'])] for _ in range(n(24))]
 add('vault',['p',chat,entries],list(dict.fromkeys(h for h,p,c in reversed(entries) if p=='p' and c in (None,chat)))[:3][::-1])
 a,b=pick(['x','y','']),pick(['x','y',''])
 c,d,e=pick(['passed','failed','pending']),bool(n(2)),n(2)
 add('gate',[a,b,c,d,e],'stale' if not a or a!=b else 'pending' if e else 'ready' if d or c=='passed' else 'blocked')
json.dump(cases,open('stress.json','w'))
