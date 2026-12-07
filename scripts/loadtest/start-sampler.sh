#!/bin/bash
# start-sampler.sh <task-id> [container]: start sampler.sh detached inside the task (output: /tmp/sample.tsv)
here=$(dirname "$0")
{ echo "cat > /tmp/sampler.sh <<'XEOF'"; cat "$here/sampler.sh"; echo "XEOF"; echo "chmod +x /tmp/sampler.sh; rm -f /tmp/sample.tsv; (setsid nohup /tmp/sampler.sh >/dev/null 2>&1 &); sleep 3; pgrep -f sampler.sh | head -1"; } > /tmp/start-sampler.$$.sh
EXEC_TIMEOUT=45 "$here/task-exec.sh" "$1" /tmp/start-sampler.$$.sh "${2:-TakServer}"
unlink /tmp/start-sampler.$$.sh
