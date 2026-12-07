#!/usr/bin/env python3
"""Start N load-generator Fargate tasks (task definition tak-loadtest) in the Dev cluster.

Each task gets its own block of users, so a group never spans two tasks.

  run-tasks.py --tasks 4 --steps 250,625,1250,2500 [--group-size 50] [--hold 900] [--pli 30]

Environment: AWS_PROFILE / AWS_REGION as for Dev, USER_PASSWORD (the provision-users.py
password), TAK_HOST (default tak.dev.tak.nz).
"""
import argparse, base64, gzip, os, boto3

ap = argparse.ArgumentParser()
ap.add_argument('--tasks', type=int, required=True)
ap.add_argument('--steps', required=True)
ap.add_argument('--group-size', type=int, default=50)
ap.add_argument('--hold', type=int, default=900)
ap.add_argument('--pli', type=int, default=30)
ap.add_argument('--ramp', type=int, default=100)
ap.add_argument('--first-task', type=int, default=0, help='numbering offset, to add tasks to a running test')
ap.add_argument('--user-offset', type=int, default=1, help='first user number (ld0001 is 1)')
ap.add_argument('--start-in', type=int, default=0, help='seconds from now until all tasks start connecting (after enrolment)')
ap.add_argument('--enrol-par', type=int, default=8, help='parallel enrolments per task')
ap.add_argument('--certs', help='label of the certificate cache in S3 (loadtest/<label>/tNN.tgz); reused if present, saved after enrolment')
ap.add_argument('--enrol-only', action='store_true', help='enrol, save to the cache and exit')
ap.add_argument('--bucket', default='tak-demo-baseinfra-ap-southeast-6-814704514736-config')
ap.add_argument('--cluster', default='TAK-Demo-BaseInfra')
ap.add_argument('--subnets', default='subnet-09c8045b5c087e92d,subnet-029dcd303d8b69358')
ap.add_argument('--sgs', default='sg-04e9767114667839f,sg-0645b14d1acf549eb')
a = ap.parse_args()

here = os.path.dirname(os.path.abspath(__file__))
b64 = base64.b64encode(gzip.compress(open(os.path.join(here, 'loadgen.py'), 'rb').read(), 9)).decode()
groups = (max(int(x) for x in a.steps.split(',')) + a.group_size - 1) // a.group_size
ecs = boto3.client('ecs')
import time
start_at = int(time.time()) + a.start_in if a.start_in else 0
ids = []
from botocore.config import Config
region = os.environ.get('AWS_REGION') or os.environ.get('AWS_DEFAULT_REGION')
s3 = boto3.client('s3', region_name=region, endpoint_url='https://s3.%s.amazonaws.com' % region,
                  config=Config(signature_version='s3v4', s3={'addressing_style': 'virtual'})) if a.certs else None
for t in range(a.first_task, a.first_task + a.tasks):
    env = dict(LOADGEN_B64=b64, TAK_HOST=os.environ.get('TAK_HOST', 'tak.dev.tak.nz'), USER_PASSWORD=os.environ['USER_PASSWORD'],
               USER_FROM=str(a.user_offset + (t - a.first_task) * groups), START_AT=str(start_at), GROUP_SIZE=str(a.group_size), STEPS=a.steps, STEP_HOLD=str(a.hold),
               PLI_INTERVAL=str(a.pli), RAMP_PER_SEC=str(a.ramp), ENROL_PAR=str(a.enrol_par), TASK_ID='t%02d' % t)
    if a.certs:
        key = 'loadtest/%s/t%02d.tgz' % (a.certs, t)
        env['CERT_GET_URL'] = s3.generate_presigned_url('get_object', Params={'Bucket': a.bucket, 'Key': key}, ExpiresIn=43200)
        env['CERT_PUT_URL'] = s3.generate_presigned_url('put_object', Params={'Bucket': a.bucket, 'Key': key}, ExpiresIn=43200)
    if a.enrol_only:
        env['ENROL_ONLY'] = '1'
    r = ecs.run_task(cluster=a.cluster, taskDefinition='tak-loadtest', launchType='FARGATE', count=1,
                     networkConfiguration={'awsvpcConfiguration': {'subnets': a.subnets.split(','),
                                                                   'securityGroups': a.sgs.split(','), 'assignPublicIp': 'DISABLED'}},
                     overrides={'containerOverrides': [{'name': 'loadgen', 'environment': [{'name': k, 'value': v} for k, v in env.items()]}]})
    if r['failures']:
        raise SystemExit(r['failures'])
    ids.append(r['tasks'][0]['taskArn'].split('/')[-1])
print('users needed:', a.tasks * groups, '| tasks:', *ids)
