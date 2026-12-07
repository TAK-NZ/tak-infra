#!/bin/bash
# task-exec.sh <task-id> <local-script> [container]: run a script in an ECS task through ECS Exec (Dev), print its output
B=$(base64 -w0 "$2")
timeout ${EXEC_TIMEOUT:-60} aws ecs execute-command --cluster TAK-Demo-BaseInfra --task "$1" --container "${3:-TakServer}" --interactive \
  --command "bash -c 'echo $B | base64 -d | bash'" 2>&1 | grep -a -v -E "^$|Starting session|Exiting session|Cannot perform|The Session"
