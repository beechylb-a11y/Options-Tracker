import json,sys,numpy as np
sys.path.insert(0,__import__('os').path.dirname(__import__('os').path.abspath(__file__)))
from pred import rows,boot,bootdiff,show,band,months,mi,BOOT
P={}
for line in open(__import__('pred').D+'paths.jsonl'):
    j=json.loads(line); P[j['id']]=j['path']
for r in rows:
    r['path']=P.get(f"{r['date']}|{r['symbol']}|{r['structure']}")
    r['comm']=float(r['commission'])
have=[r for r in rows if r['path']]
print('trades with full path',len(have),'of',len(rows))
def sim(r,target,stop,close,fill='nat',basis='credit'):
    eM,eN=r['entryMid'],r['entryNat']; prem=abs(eM)
    goal=None if target is None else target/100*prem
    st=None if stop is None else stop*prem
    d0=r['dte']; last=None
    for dte,mk,sp in r['path']:
        mark=mk/100; spread=sp/100; p=eM+mark; last=(dte,mark,spread)
        if (goal is not None and p>=goal) or (st is not None and p<=-st) or dte<=close:
            break
    if last is None: return None
    dte,mark,spread=last
    pnl=(eN+mark-spread/2)*100-r['comm'] if fill=='nat' else (eM+mark)*100-r['comm']
    return pnl/r['risk'], d0-dte
def grid(name,rs,targets,stops,closes,base):
    print('\n##',name,len(rs))
    res={}
    for t in targets:
        for s in stops:
            for c in closes:
                k=f'x_{t}_{s}_{c}'
                dd=[]
                for r in rs:
                    o=sim(r,t,s,c)
                    r[k]=o[0] if o else float('nan'); dd.append(o[1] if o else np.nan)
                res[(t,s,c)]=(k,np.nanmean(dd))
    bk=res[base][0]
    for (t,s,c),(k,days) in res.items():
        b=boot(rs,k)
        # diff vs base
        for r in rs: r['_d']=r[k]-r[bk]
        d=boot(rs,'_d')
        perday=b[0]/days*30
        print(f"  target {str(t):>4} stop {str(s):>4} close {c:>2}DTE: R {b[0]:+.3f} [{b[1]:+.3f},{b[2]:+.3f}]  days {days:4.1f}  R/30d {perday:+.3f}  win {np.nanmean([r[k]>0 for r in rs]):.0%}  vs live {d[0]:+.3f} [{d[1]:+.3f},{d[2]:+.3f}]")
SELLS=['Credit spread','Iron Condor - Normal','Jade lizard','Iron butterfly']
for s in SELLS:
    rs=[r for r in have if r['structure']==s]
    base=(25,1,21) if s=='Iron butterfly' else (50,1,21)
    grid(s,rs,[25,50,75,None],[1,2,None],[21,7,0],base)
for s in ['Calendar spread','Diagonal spread']:
    rs=[r for r in have if r['structure']==s]
    grid(s,rs,[10,25,50,None],[None],[21,14,7,0],(25,None,7))
