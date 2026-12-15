import csv,json,re,sys,collections,math
import numpy as np
import os
D=os.environ.get('SCORE45_DIR','data/thetadata/results/score45-2026-12-16')+'/'
rows=list(csv.DictReader(open(D+'trades.csv')))
f=lambda x: float(x) if x not in('',None) else float('nan')
SELL={'Credit spread','Iron Condor - Normal','Jade lizard','Iron butterfly'}
DEBIT={'Bull call spread','Bear put spread'}
TIME={'Calendar spread','Diagonal spread'}
def fam(s): return 'sell' if s in SELL else 'debit' if s in DEBIT else 'time' if s in TIME else 'bwb'
for r in rows:
    for k in ('ivr','iv','hv','ivhv','score','scoreG','tEff','pml','entryNat','entryMid','spread','risk','rNat','rMid','pnlNat','pnlMid','dte','theta'): r[k]=f(r[k])
    r['vrp']=r['iv']-r['hv']; r['fam']=fam(r['structure']); r['m']=r['date'][:7]
    legs=[(int(m.group(1)),m.group(2),float(m.group(3))) for m in re.finditer(r'([+-]\d+)([CP])([\d.]+)',r['legs'])]
    r['L']=legs
    ks=sorted(set(k for _,_,k in legs))
    w=None
    if r['structure']=='Credit spread': w=ks[-1]-ks[0]
    elif r['structure']=='Iron Condor - Normal' and len(ks)==4: w=max(ks[1]-ks[0],ks[3]-ks[2])
    r['cw']=r['entryMid']/w if w else float('nan')
    r['spr']=r['spread']*100/r['risk']
    # direction of structure
    s=r['structure']; d=0
    if s=='Bull call spread': d=1
    elif s=='Bear put spread': d=-1
    elif s=='Credit spread': d=1 if legs[0][1]=='P' else -1
    r['dir']=d
    o={'bullish':1,'bearish':-1}.get(r['outlook'],0)
    r['align']='with' if d and o==d else 'against' if d and o==-d else 'neutral'
days={ (d['date'],d['symbol']):d for d in csv.DictReader(open(D+'days.csv'))}
for r in rows: r['vix']=f(days[(r['date'],r['symbol'])]['vix']); r['adx']=f(days[(r['date'],r['symbol'])]['adx'])
months=sorted(set(r['m'] for r in rows)); mi={m:i for i,m in enumerate(months)}
rng=np.random.default_rng(7)
BOOT=rng.integers(0,len(months),size=(1000,len(months)))
def boot(rs,key):
    if len(rs)<30: return None
    s=np.zeros(len(months)); n=np.zeros(len(months))
    for r in rs:
        v=r[key]
        if v==v: s[mi[r['m']]]+=v; n[mi[r['m']]]+=1
    S=s[BOOT].sum(1); N=n[BOOT].sum(1); ok=N>0
    b=np.sort(S[ok]/N[ok]); return s.sum()/n.sum(), b[25], b[975], int(n.sum()), int((n>0).sum())
def bootdiff(a,b,key):
    def sn(rs):
        s=np.zeros(len(months)); n=np.zeros(len(months))
        for r in rs:
            v=r[key]
            if v==v: s[mi[r['m']]]+=v; n[mi[r['m']]]+=1
        return s,n
    sa,na=sn(a); sb,nb=sn(b)
    A=sa[BOOT].sum(1)/np.maximum(1,na[BOOT].sum(1)); B=sb[BOOT].sum(1)/np.maximum(1,nb[BOOT].sum(1))
    d=np.sort(A-B); return sa.sum()/na.sum()-sb.sum()/nb.sum(), d[25], d[975]
def show(title,groups,keys=('rMid','rNat')):
    print('\n'+title)
    for name,rs in groups:
        out=f"  {name:34s}"
        for k in keys:
            b=boot(rs,k)
            out+= f" {k}: n={b[3]:6d} m={b[4]:2d} {b[0]:+.3f} [{b[1]:+.3f},{b[2]:+.3f}]" if b else f" {k}: n={len(rs)} too few"
        w=np.mean([r['rMid']>0 for r in rs]) if rs else float('nan')
        print(out+f" win {w:.0%}")
def band(rs,key,edges,labels): 
    return [(l,[r for r in rs if (lo is None or r[key]>=lo) and (hi is None or r[key]<hi)]) for l,(lo,hi) in zip(labels,zip([None]+edges,edges+[None]))]
if __name__=='__main__':
    for F in ('sell','debit','time'):
        rs=[r for r in rows if r['fam']==F]
        show(f'== {F}: IV rank',band(rs,'ivr',[25,50],['<25','25-50','50+']))
        show(f'== {F}: IV - HV (vol pts)',band(rs,'vrp',[-2,0,2,4],['<-2','-2..0','0..2','2..4','4+']))
        show(f'== {F}: VIX',band(rs,'vix',[15,20,30],['<15','15-20','20-30','30+']))
        show(f'== {F}: term',[(t,[r for r in rs if r['term']==t]) for t in ('contango','flat','backwardation')])
        show(f'== {F}: spread cost % of risk',band(rs,'spr',[1.5,3,6],['<1.5','1.5-3','3-6','6+']))
        show(f'== {F}: symbol',[(s,[r for r in rs if r['symbol']==s]) for s in ('SPXW','XSP','SPY','QQQ','IWM')])
        show(f'== {F}: engine rating',[(t,[r for r in rs if r['rating']==t]) for t in ('EXCELLENT','GOOD','MARGINAL','POOR')])
        show(f'== {F}: score',band(rs,'score',[50,60,70],['<50','50-59','60-69','70+']))
    cs=[r for r in rows if r['structure'] in('Credit spread','Iron Condor - Normal')]
    for s in ('Credit spread','Iron Condor - Normal'):
        x=[r for r in cs if r['structure']==s]
        print(s,'credit/width median',np.nanmedian([r['cw'] for r in x]))
        show(f'== {s}: credit / width',band(x,'cw',[0.2,0.3,0.4],['<20%','20-30%','30-40%','40%+']))
    dr=[r for r in rows if r['dir']!=0]
    show('== directional structures: trend alignment',[(a,[r for r in dr if r['align']==a]) for a in('with','neutral','against')])
    for s in ('Credit spread','Bull call spread','Bear put spread'):
        show(f'== {s}: alignment',[(a,[r for r in dr if r['align']==a and r['structure']==s]) for a in('with','neutral','against')])
    cs2=[r for r in rows if r['structure']=='Credit spread']
    show('== credit spread side',[('put (bullish)',[r for r in cs2 if r['dir']==1]),('call (bearish)',[r for r in cs2 if r['dir']==-1])])
