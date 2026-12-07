#!/usr/bin/env python3
"""Print per-minute CloudWatch metrics of the Dev cluster for a time window.

  collect.py <start-epoch> <end-epoch>

Needs AWS_PROFILE / AWS_REGION for Dev. Services: TakServer (node tasks), TakControl, Ignite, Nats.
"""
import sys, datetime as dt, boto3, os

start = dt.datetime.fromtimestamp(int(sys.argv[1]), dt.timezone.utc)
end = dt.datetime.fromtimestamp(int(sys.argv[2]), dt.timezone.utc)
cw = boto3.client('cloudwatch')
CLUSTER = 'TAK-Demo-BaseInfra'
DB = os.environ.get('TAK_DB_INSTANCE', 'tak-demo-takinfra-databasedbclusterwriter35875992-hz8xns0ql8bh')
nlb = boto3.client('elbv2')
lb = [x for x in nlb.describe_load_balancers()['LoadBalancers'] if 'tak-demo-tak' in x['LoadBalancerName']][0]
LB = '/'.join(lb['LoadBalancerArn'].split('/')[-3:])

series = {}


def get(label, ns, metric, dims, stat):
    r = cw.get_metric_statistics(Namespace=ns, MetricName=metric, Dimensions=dims, StartTime=start, EndTime=end, Period=60, Statistics=[stat])
    for d in r['Datapoints']:
        series.setdefault(d['Timestamp'].strftime('%H:%M'), {})[label] = d[stat]


for svc in ('TakServer', 'TakControl', 'Ignite', 'Nats'):
    d = [{'Name': 'ClusterName', 'Value': CLUSTER}, {'Name': 'ServiceName', 'Value': 'TAK-Demo-TakInfra-' + svc}]
    get(svc + '.cpu_avg', 'AWS/ECS', 'CPUUtilization', d, 'Average')
    get(svc + '.cpu_max', 'AWS/ECS', 'CPUUtilization', d, 'Maximum')
    get(svc + '.mem_avg', 'AWS/ECS', 'MemoryUtilization', d, 'Average')
d = [{'Name': 'LoadBalancer', 'Value': LB}]
get('nlb.active', 'AWS/NetworkELB', 'ActiveFlowCount', d, 'Maximum')
get('nlb.new', 'AWS/NetworkELB', 'NewFlowCount', d, 'Sum')
get('nlb.tgt_reset', 'AWS/NetworkELB', 'TCP_Target_Reset_Count', d, 'Sum')
get('nlb.client_reset', 'AWS/NetworkELB', 'TCP_Client_Reset_Count', d, 'Sum')
get('nlb.mbytes', 'AWS/NetworkELB', 'ProcessedBytes', d, 'Sum')
d = [{'Name': 'DBInstanceIdentifier', 'Value': DB}]
get('db.conns', 'AWS/RDS', 'DatabaseConnections', d, 'Maximum')
get('db.cpu', 'AWS/RDS', 'CPUUtilization', d, 'Average')
get('db.load', 'AWS/RDS', 'DBLoad', d, 'Average')

cols = sorted({k for v in series.values() for k in v})
print('time', *cols, sep='\t')
for t in sorted(series):
    print(t, *[('%.1f' % series[t][c]) if c in series[t] else '-' for c in cols], sep='\t')
