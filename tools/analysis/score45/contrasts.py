import sys; sys.path.insert(0,__import__('os').path.dirname(__import__('os').path.abspath(__file__)))
import numpy as np
from pred import rows,boot,bootdiff,show,band
for r in rows: r['spr']=r['spread']*100/r['risk']*100
H1=lambda r:r['date']<'2024-06'; H2=lambda r:r['date']>='2024-06'
def con(name,a,b):
    out=f"{name:58s}"
    for k in('rMid','rNat'):
        d=bootdiff(a,b,k); out+=f" {k} {d[0]:+.3f} [{d[1]:+.3f},{d[2]:+.3f}]"
    for nm,h in(('h1',H1),('h2',H2)):
        a2=[r for r in a if h(r)]; b2=[r for r in b if h(r)]
        if len(a2)>30 and len(b2)>30: out+=f" | {nm} {np.mean([r['rMid'] for r in a2])-np.mean([r['rMid'] for r in b2]):+.3f} (n {len(a2)}/{len(b2)})"
    print(out)
S=[r for r in rows if r['fam']=='sell']; T=[r for r in rows if r['fam']=='time']; Dd=[r for r in rows if r['fam']=='debit']; DIR=[r for r in rows if r['dir']!=0]
con('sell: IV-HV >= 4 vs < 0',[r for r in S if r['vrp']>=4],[r for r in S if r['vrp']<0])
con('sell: IV-HV >= 2 vs < 2',[r for r in S if r['vrp']>=2],[r for r in S if r['vrp']<2])
con('sell: IVR >= 50 vs < 50',[r for r in S if r['ivr']>=50],[r for r in S if r['ivr']<50])
con('sell: IVR >= 30 vs < 30',[r for r in S if r['ivr']>=30],[r for r in S if r['ivr']<30])
con('sell: contango vs backwardation',[r for r in S if r['term']=='contango'],[r for r in S if r['term']=='backwardation'])
con('time: IVR < 25 vs >= 25',[r for r in T if r['ivr']<25],[r for r in T if r['ivr']>=25])
con('time: VIX < 15 vs >= 20',[r for r in T if r['vix']<15],[r for r in T if r['vix']>=20])
con('time: IV<HV vs IV>=HV',[r for r in T if r['vrp']<0],[r for r in T if r['vrp']>=0])
con('calendar: IV<HV vs IV>=HV',[r for r in T if r['vrp']<0 and r['structure']=='Calendar spread'],[r for r in T if r['vrp']>=0 and r['structure']=='Calendar spread'])
con('directional: with trend vs against',[r for r in DIR if r['align']=='with'],[r for r in DIR if r['align']=='against'])
con('directional: with trend vs neutral',[r for r in DIR if r['align']=='with'],[r for r in DIR if r['align']=='neutral'])
con('debit: rated EXCELLENT vs rest',[r for r in Dd if r['rating']=='EXCELLENT'],[r for r in Dd if r['rating']!='EXCELLENT'])
con('all: XSP vs SPY (same index)',[r for r in rows if r['symbol']=='XSP'],[r for r in rows if r['symbol']=='SPY'])
con('all: SPXW vs SPY',[r for r in rows if r['symbol']=='SPXW'],[r for r in rows if r['symbol']=='SPY'])
allr=[r for r in rows if r['fam']!='bwb']
show('== all (no BWB): spread cost % of max loss',band(allr,'spr',[1,2,4,8],['<1%','1-2%','2-4%','4-8%','8%+']))
print('cost of the touch, R: mean(rMid-rNat) by symbol',{s:round(float(np.mean([r['rMid']-r['rNat'] for r in allr if r['symbol']==s])),3) for s in('SPXW','XSP','SPY','QQQ','IWM')})
print('by structure',{s:round(float(np.mean([r['rMid']-r['rNat'] for r in allr if r['structure']==s])),3) for s in sorted(set(r['structure'] for r in allr))})
# engine pick vs simple alternatives, same days
pk=[r for r in rows if r['pick']=='1']
def alt(name,chooser):
    idx={}
    for r in rows: idx.setdefault((r['date'],r['symbol']),{})[r['structure']]=r
    sel=[]
    for (d,s),m in idx.items():
        c=chooser(m)
        if c and c in m: sel.append(m[c])
    b=boot(sel,'rMid'); n=boot(sel,'rNat')
    h=[np.mean([r['rNat'] for r in sel if f(r)]) for f in(H1,H2)]
    print(f"{name:52s} n={len(sel):5d} mid {b[0]:+.3f} [{b[1]:+.3f},{b[2]:+.3f}] touch {n[0]:+.3f} [{n[1]:+.3f},{n[2]:+.3f}] halves {h[0]:+.3f}/{h[1]:+.3f}")
    return sel
any1=lambda m: next(iter(m.values()))
alt('engine pick',lambda m: next((k for k,v in m.items() if v['pick']=='1'),None))
alt('always credit spread',lambda m:'Credit spread')
alt('always diagonal',lambda m:'Diagonal spread')
def rule(m):
    a=any1(m)
    if a['outlook']=='bullish': return 'Bull call spread' if a['ivr']<25 else 'Credit spread'
    if a['outlook']=='bearish': return None
    if a['ivr']<25 and a['vix']<15: return 'Diagonal spread'
    if a['vrp']>=2: return 'Credit spread'
    return None
alt('rule A: trend/low-vol/VRP, else stand aside',rule)
def ruleB(m):
    a=any1(m)
    if a['vrp']>=4: return 'Credit spread'
    if a['ivr']<25: return 'Diagonal spread'
    return None
alt('rule B: VRP>=4 credit spread; IVR<25 diagonal; else none',ruleB)
