# Summaries for the README: run from this folder, python3 scripts/analyze.py
import json,statistics as st,collections
def load(f): return json.load(open(f'data/{f}.json'))
def summ(rows):
    m=lambda k: st.mean(r[k] for r in rows)
    return dict(n=len(rows),ok=sum(r['ok'] for r in rows),steps=round(m('steps'),1),secs=round(m('secs'),1),after=round(m('afterSpeech'),1),cost=round(m('costUsd')*1000,3),
      inTok=round(m('hit')+m('miss')),miss=round(m('miss')),out=round(m('out')),toolChars=round(m('toolChars')),toolS=round(m('toolMs')/1000,1),modelS=round(m('modelMs')/1000,1),tail=round(m('streamTail')/1000,2),early=round(m('early'),1),blocked=round(m('blocked'),1))
for f in ['poll','event','speak-wait','speak-early']:
    rows=load(f); print(f, summ(rows))
    by=collections.defaultdict(list)
    for r in rows: by[r['task']].append(r)
    for t,rs in by.items(): print('   ',t, summ(rs))
# waiting tool usage
for f in ['poll','event']:
    c=collections.Counter()
    for r in load(f):
        for s in r['timeline']: c.update(s['calls'])
    print(f, c.most_common())
# streaming: ttft and per step
allsteps=[s for f in ['poll','event','speak-wait','speak-early'] for r in load(f) for s in r['timeline']]
print('steps',len(allsteps),'first',st.median([s['first'] for s in allsteps if s['first']]),'end',st.median([s['end'] for s in allsteps]))
multi=[s for s in allsteps if len(s['calls'])>1]; print('multi-call steps',len(multi))
tails=[s['end']-[x for x in s['ready'] if x is not None][0] for s in allsteps if any(x is not None for x in s['ready'])]
print('tail median',st.median(tails),'mean',st.mean(tails),'sum per run', sum(tails)/ (sum(len(load(f)) for f in ['poll','event','speak-wait','speak-early'])))
