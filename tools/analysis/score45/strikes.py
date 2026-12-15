import csv,os,sys,numpy as np,collections
D=os.environ.get('STRIKES45_DIR','data/thetadata/results/strikes45-2026-12-16')+'/'
DAYS=os.environ.get('SCORE45_DIR','data/thetadata/results/score45-2026-12-16')+'/days.csv'
f=lambda x: float(x) if x not in('',None) else float('nan')
days={(d['date'],d['symbol']):d for d in csv.DictReader(open(DAYS))}
rows=[]
for r in csv.DictReader(open(D+'strikes.csv')):
    d=days.get((r['date'],r['symbol']))
    if not d: continue            # same entry days as the score study (after the IV-rank warm-up)
    for k in('delta','wing','width','creditMid','creditNat','cw','risk','spreadPct','rNat','rMid','rNatNoStop','rMidNoStop','days','daysNoStop'): r[k]=f(r[k])
    r['ivr']=f(d['ivr']); r['vrp']=f(d['iv'])-f(d['hv']); r['vix']=f(d['vix']); r['outlook']=d['outlook']; r['m']=r['date'][:7]
    rows.append(r)
months=sorted(set(r['m'] for r in rows)); mi={m:i for i,m in enumerate(months)}
B=np.random.default_rng(7).integers(0,len(months),size=(1000,len(months)))
def sn(rs,key):
    s=np.zeros(len(months)); n=np.zeros(len(months))
    for r in rs:
        v=r[key]
        if v==v: s[mi[r['m']]]+=v; n[mi[r['m']]]+=1
    return s,n
def boot(rs,key):
    s,n=sn(rs,key); S=s[B].sum(1); N=n[B].sum(1); ok=N>0; b=np.sort(S[ok]/N[ok]); return s.sum()/n.sum(),b[int(.025*len(b))],b[int(.975*len(b))]
def diff(a,b,key):
    sa,na=sn(a,key); sb,nb=sn(b,key)
    d=np.sort(sa[B].sum(1)/np.maximum(1,na[B].sum(1))-sb[B].sum(1)/np.maximum(1,nb[B].sum(1))); return sa.sum()/na.sum()-sb.sum()/nb.sum(),d[25],d[975]
def line(name,rs):
    if len(rs)<50: print(f"  {name:38s} n={len(rs)} too few"); return
    a=boot(rs,'rNat'); b=boot(rs,'rMid'); c=boot(rs,'rNatNoStop')
    print(f"  {name:38s} n={len(rs):6d} cw {np.nanmedian([r['cw'] for r in rs]):.2f} sprd% {np.nanmedian([r['spreadPct'] for r in rs]):4.1f} days {np.nanmean([r['days'] for r in rs]):4.1f} | touch {a[0]:+.3f} [{a[1]:+.3f},{a[2]:+.3f}] | mid {b[0]:+.3f} [{b[1]:+.3f},{b[2]:+.3f}] | touch no stop {c[0]:+.3f} [{c[1]:+.3f},{c[2]:+.3f}] | win {np.mean([r['rNat']>0 for r in rs]):.0%}")
print(len(rows),'trades',months[0],months[-1])
for kind in('put','call','condor'):
    print('\n##',kind,'by short delta x wing (share of expected move)')
    for d in(0.16,0.2,0.3):
        for w in(0.2,0.33,0.5,1.0):
            line(f'{int(d*100)} delta, wing {w}',[r for r in rows if r['kind']==kind and r['delta']==d and r['wing']==w])
    print(' -- by credit / width')
    K=[r for r in rows if r['kind']==kind]
    for lo,hi,l in((0,.1,'<10%'),(.1,.2,'10-20%'),(.2,.3,'20-30%'),(.3,.4,'30-40%'),(.4,9,'40%+')): line(l,[r for r in K if lo<=r['cw']<hi])
    print(' -- by spread cost % of max loss')
    for lo,hi,l in((0,1,'<1%'),(1,2,'1-2%'),(2,4,'2-4%'),(4,8,'4-8%'),(8,999,'8%+')): line(l,[r for r in K if lo<=r['spreadPct']<hi])
    print(' -- by symbol'); 
    for s in('SPXW','XSP','SPY','QQQ','IWM'): line(s,[r for r in K if r['symbol']==s])
    print(' -- by IV - HV');
    for lo,hi,l in((-99,0,'<0'),(0,2,'0-2'),(2,4,'2-4'),(4,99,'4+')): line(l,[r for r in K if lo<=r['vrp']<hi])
    print(' -- by IV rank');
    for lo,hi,l in((0,25,'<25'),(25,50,'25-50'),(50,101,'50+')): line(l,[r for r in K if lo<=r['ivr']<hi])
def con(name,a,b):
    o=f"{name:60s}"
    for k in('rNat','rMid'):
        d=diff(a,b,k); o+=f" {k} {d[0]:+.3f} [{d[1]:+.3f},{d[2]:+.3f}]"
    for nm,h in(('h1',lambda r:r['date']<'2024-06'),('h2',lambda r:r['date']>='2024-06')):
        o+=f" | {nm} {np.mean([r['rNat'] for r in a if h(r)])-np.mean([r['rNat'] for r in b if h(r)]):+.3f}"
    print(o)
print('\n## contrasts (difference, 95% range, halves at the touch)')
P=[r for r in rows if r['kind']=='put']; C=[r for r in rows if r['kind']=='condor']; CA=[r for r in rows if r['kind']=='call']
con('put spread: wing 1.0 vs 0.2 EM',[r for r in P if r['wing']==1.0],[r for r in P if r['wing']==0.2])
con('put spread: wing 0.5 vs 0.2 EM',[r for r in P if r['wing']==0.5],[r for r in P if r['wing']==0.2])
con('put spread: 30 delta vs 16 delta',[r for r in P if r['delta']==0.3],[r for r in P if r['delta']==0.16])
con('put spread: credit >= 1/3 width vs under',[r for r in P if r['cw']>=1/3],[r for r in P if r['cw']<1/3])
con('condor: wing 1.0 vs 0.2 EM',[r for r in C if r['wing']==1.0],[r for r in C if r['wing']==0.2])
con('condor: wing 0.5 vs 0.2 EM',[r for r in C if r['wing']==0.5],[r for r in C if r['wing']==0.2])
con('condor: 30 delta vs 16 delta',[r for r in C if r['delta']==0.3],[r for r in C if r['delta']==0.16])
con('condor: credit >= 1/3 width vs under',[r for r in C if r['cw']>=1/3],[r for r in C if r['cw']<1/3])
con('put spread vs call spread (same delta, wing, day)',P,CA)
con('put spread: IV-HV >= 4 vs < 0',[r for r in P if r['vrp']>=4],[r for r in P if r['vrp']<0])
con('condor: IV-HV >= 4 vs < 0',[r for r in C if r['vrp']>=4],[r for r in C if r['vrp']<0])
con('put spread: IVR >= 50 vs < 50',[r for r in P if r['ivr']>=50],[r for r in P if r['ivr']<50])
con('all: spread cost < 2% vs >= 4%',[r for r in rows if r['spreadPct']<2],[r for r in rows if r['spreadPct']>=4])
for kind,K in(('put',P),('condor',C)):
    for r in K: r['_d']=r['rNatNoStop']-r['rNat']
    b=boot(K,'_d'); print(f"{kind}: no stop minus 100% stop, at the touch: {b[0]:+.3f} [{b[1]:+.3f},{b[2]:+.3f}]")
