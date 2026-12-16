import json,sys,collections,statistics as st
r=[x for f in sys.argv[1:] for x in json.load(open(f)) if 'error' not in x]
g=collections.defaultdict(list)
for x in r: g[(x['model'],x['condKey'],x['deadlineKey'],x['faster'],x['effort'])].append(x)
for k,v in sorted(g.items(),key=str):
  hr=sum(x['tokens']['hit'] for x in v)/max(1,sum(x['tokens']['prompt'] for x in v))
  print(f"{k[0][9:]:6} {k[1]:11} {k[2]:8} {'F' if k[3] else ' '} {k[4] or '':3} n={len(v)} ontime={sum(not x['late'] for x in v)}/{len(v)} finish={[x['finishedLocal'][:5] for x in v]} lab={[x['labelled'] for x in v]} clock={[x['clockCalls'] for x in v]} steps={[x['stepsN'] for x in v]} hit={hr:.0%} out={int(st.mean(x['tokens']['out'] for x in v))} rsn={int(st.mean(x['tokens']['reasoning'] for x in v))} wall={int(st.mean(x['wallModelS'] for x in v))}")
