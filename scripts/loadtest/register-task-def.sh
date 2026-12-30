#!/bin/bash
# Creates the log group /tak-loadtest and registers the task definition tak-loadtest (Dev, AWS_PROFILE / AWS_REGION set).
# It runs loadgen.py from the TAK Server image of the TAK service (python3, openssl and curl are in it). Delete both
# after the test: aws logs delete-log-group --log-group-name /tak-loadtest; aws ecs deregister-task-definition --task-definition tak-loadtest:<n>
set -euo pipefail
REGION="${AWS_REGION:?}"
TD=$(aws ecs describe-services --cluster TAK-Demo-BaseInfra --services TAK-Demo-TakInfra-TakServer --query 'services[0].taskDefinition' --output text)
IMG=$(aws ecs describe-task-definition --task-definition "$TD" --query 'taskDefinition.containerDefinitions[?name==`TakServer`].image' --output text)
EXE=$(aws ecs describe-task-definition --task-definition "$TD" --query 'taskDefinition.executionRoleArn' --output text)
aws logs create-log-group --log-group-name /tak-loadtest 2> /dev/null || true
aws logs put-retention-policy --log-group-name /tak-loadtest --retention-in-days 7
OUT=$(mktemp)
cat > "$OUT" <<JSON
{"family":"tak-loadtest","networkMode":"awsvpc","requiresCompatibilities":["FARGATE"],"cpu":"1024","memory":"4096","runtimePlatform":{"cpuArchitecture":"ARM64","operatingSystemFamily":"LINUX"},"executionRoleArn":"$EXE",
"containerDefinitions":[{"name":"loadgen","image":"$IMG","essential":true,"entryPoint":["bash","-c"],
"command":["echo \"\$LOADGEN_B64\" | base64 -d | gunzip > /tmp/lg.py && exec python3 -u /tmp/lg.py"],
"ulimits":[{"name":"nofile","softLimit":65535,"hardLimit":65535}],
"logConfiguration":{"logDriver":"awslogs","options":{"awslogs-group":"/tak-loadtest","awslogs-region":"$REGION","awslogs-stream-prefix":"lg"}}}]}
JSON
aws ecs register-task-definition --cli-input-json "file://$OUT" --query 'taskDefinition.taskDefinitionArn' --output text
unlink "$OUT"
