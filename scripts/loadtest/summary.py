#!/usr/bin/env python3
"""Summarise the load-generator log (/tak-loadtest) since a start time, one line per stats interval.

  summary.py <start-epoch> [end-epoch|-] [bucket-seconds, default 120]

Sums the counters of all tasks per 30 s interval (rounded to the interval) and takes the worst
latency percentile over the tasks. Run with Dev AWS_PROFILE / AWS_REGION. TASKS=t00,t01 limits it to those load-generator tasks.
"""
import sys, os, json, boto3, collections

start = int(sys.argv[1]); end = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] != '-' else None
BUCKET = int(sys.argv[3]) if len(sys.argv) > 3 else 120  # seconds per output row
logs = boto3.client('logs')
kw = dict(logGroupName='/tak-loadtest', startTime=start * 1000, filterPattern='"stats"')
if end:
    kw['endTime'] = end * 1000
bytask = collections.defaultdict(list)
tok = None
while True:
    r = logs.filter_log_events(**kw, **({'nextToken': tok} if tok else {}))
    for e in r['events']:
        try:
            j = json.loads(e['message'])
        except ValueError:
            continue
        if j.get('kind') == 'stats' and (not os.environ.get('TASKS') or j['task'] in os.environ['TASKS'].split(',')):
            bytask[j['task']].append(j)
    tok = r.get('nextToken')
    if not tok:
        break
CNT = ('disc', 'cfail', 'rx', 'sent', 'psent', 'pexp', 'prx')
rows = collections.defaultdict(lambda: collections.defaultdict(dict))  # bucket -> task -> merged
for task, lst in bytask.items():
    lst.sort(key=lambda x: x['ts'])
    prev = None
    for j in lst:
        b = j['ts'] // BUCKET * BUCKET
        m = rows[b][task]
        for k in CNT:
            m[k] = m.get(k, 0) + (j[k] - (prev[k] if prev else 0))
        m.update(up=j['up'], deaf=j.get('deaf', 0), step=j['step'], cpu_pct=j['cpu_pct'], lag_s=j['lag_s'])
        for k in ('lat_p50', 'lat_p99', 'lat_max'):
            if j[k] is not None:
                m[k] = max(m.get(k, 0), j[k])
        prev = j
print('time\ttasks\tstep\tup\tdisc\tcfail\trx/s\tsent/s\tprobe_exp\tprobe_rx\tloss%\tp50\tp99\tmax\tgen_cpu_max\tlag_max\tdeaf')
for b in sorted(rows):
    t = rows[b]
    d = {k: sum(v.get(k, 0) for v in t.values()) for k in CNT}
    up = sum(v['up'] for v in t.values())
    lat = lambda k: max([v[k] for v in t.values() if k in v] or [0])
    loss = 100 * (1 - d['prx'] / d['pexp']) if d['pexp'] > 0 else 0
    print('%s\t%d\t%d\t%d\t%d\t%d\t%.0f\t%.1f\t%d\t%d\t%.2f\t%s\t%s\t%s\t%.0f\t%.2f\t%d' % (
        __import__('time').strftime('%H:%M:%S', __import__('time').gmtime(b)), len(t), max(v['step'] for v in t.values()), up, d['disc'], d['cfail'],
        d['rx'] / BUCKET, d['sent'] / BUCKET, d['pexp'], d['prx'], loss, lat('lat_p50'), lat('lat_p99'), lat('lat_max'),
        max(v['cpu_pct'] for v in t.values()), max(v['lag_s'] for v in t.values()), sum(v.get('deaf', 0) for v in t.values())))
