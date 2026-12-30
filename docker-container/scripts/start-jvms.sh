#!/bin/sh
# Starts the TAK Server JVMs of this task's role and stops them in order when the task is stopped (#256). Called by start-tak.sh as the last
# step, in place of configureInDocker.sh.
#
# Roles (TAK_ROLE, default all). The start order is the one of configureInDocker.sh; the stop order is listed too:
#   all      config, messaging, api, retention, plugin manager. The single-node stack. Stop: plugin manager, retention, api, messaging, config
#            (the reverse of the start; here the messaging JVM is the embedded Ignite server and the others are its clients, so it goes late).
#   node     messaging, api. The scalable tasks of a cluster: CoT connections, the web and admin API. Stop: messaging, api.
#   control  config, retention, plugin manager. One task per cluster. TAK Server 5.9 runs its config service once per config JVM, each with
#            its own copy of the CoreConfig that is read from the Ignite cache only at start, so two config JVMs disagree about every admin
#            change (federation, inputs, ...). The node tasks reach it through Ignite. Stop: plugin manager, retention, config.
#
# The `java` lines are not written down here: they are taken from configureInDocker.sh, which the image build patches (GC, heap dump and
# OCSP flags in patch-jvm-flags.py), so every role starts the JVMs with the same options and follows the release.
#
# Stopping: ECS sends SIGTERM to tini, which passes it to this script. Without a handler the script dies at once, tini exits, and the kernel
# kills every JVM in the container without a shutdown hook (what a connected client sees is the same either way, see below), and in a cluster a leased piece of
# work (an outgoing federation) is not handed back, so the other node waits for the lease to run out (20 to 30 s measured on Dev). With a
# handler the JVMs are stopped ONE AT A TIME in the order above, each with SIGTERM and then at most TAK_STOP_WAIT seconds (default 10 for
# `all`, 15 otherwise) before SIGKILL. The order matters: measured on Dev in a cluster, a messaging JVM stopped alone exited after 2 s and
# handed its lease over 120 ms after SIGTERM, but with the API JVM stopped at the same moment it hung ("not all the cluster work stopped in
# 10 seconds") and the lease only ran out 24 s later. CDK gives the container a stop timeout of 60 s (ECS default: 30 s).
# Measured on Dev: a CoT client (TLS 1.3, port 8089) sees the same end of its connection after a SIGKILL of the messaging JVM and after the ordered
# stop: the TCP connection closes without a TLS close notification ("unexpected EOF"), no reset. The messaging JVM does not send one on a graceful stop.
#
# Supervision: a JVM that ends on its own is not something the health checks all see (on Dev, the container health check stayed UP
# with the messaging JVM killed, and nothing noticed a dead retention or plugin manager JVM).
#   config, messaging, api  the task cannot work without them: the other JVMs are stopped and the script exits 1, so ECS
#                           replaces the task.
#   retention, pm           nothing a connected client needs: the JVM is started again, at most TAK_MAX_RESTARTS times (3). The
#                           count starts over once it has run for TAK_STABLE_SECONDS (3600). After the last one it stays down.
# A line with TAK-PROCESS-FAILED (a critical JVM ended, or a JVM stays down) raises the CloudWatch alarm <stack>-TakProcessFailed
# through a metric filter on the log group.
# TAK_HOME, TAK_STOP_WAIT, TAK_CHECK_INTERVAL, TAK_MAX_RESTARTS and TAK_STABLE_SECONDS are for the tests.
set -e
role="${1:-${TAK_ROLE:-all}}"
home="${TAK_HOME:-/opt/tak}"
case "${role}" in
  all)
    start_order="config messaging api retention pm"
    stop_order="pm retention api messaging config"
    default_wait=10
    ;;
  node)
    start_order="messaging api"
    stop_order="messaging api"
    default_wait=15
    ;;
  control)
    start_order="config retention pm"
    stop_order="pm retention config"
    default_wait=15
    ;;
  *)
    echo "start-jvms: TAK_ROLE must be all, node or control (got: ${role})" >&2
    exit 1
    ;;
esac
cd "${home}"
# Heap sizes and JVM options of the release. Not under set -u: setenv.sh tests variables that may be unset.
. ./setenv.sh
started=""
# The text that identifies the java line of a JVM in configureInDocker.sh
line_marker() {
  case "$1" in
    config) echo '-Dspring.profiles.active=config' ;;
    messaging) echo '-Dspring.profiles.active=messaging' ;;
    api) echo '-Dspring.profiles.active=api' ;;
    retention) echo 'takserver-retention.jar' ;;
    pm) echo 'takserver-pm.jar' ;;
  esac
}
# Is the process there and not a zombie (a child that has ended and has not been waited for is still in /proc)?
jvm_running() {
  [ -r "/proc/$1/status" ] && ! grep -q '^State:[[:space:]]*Z' "/proc/$1/status"
}
# Stops the JVMs of this role one at a time (see the top of the file), then ends
stop_jvms() {
  trap '' TERM INT
  stop_status="${1:-0}"
  patience="${TAK_STOP_WAIT:-${default_wait}}"
  for name in ${stop_order}; do
    pid="$(printf '%s\n' ${started} | grep "^${name}:" | cut -d: -f2)"
    [ -n "${pid}" ] && jvm_running "${pid}" || continue
    echo "start-jvms: stopping ${name} (pid ${pid})"
    kill -TERM "${pid}" 2> /dev/null || true
    ticks=0
    while jvm_running "${pid}" && [ "${ticks}" -lt $((patience * 5)) ]; do
      sleep 0.2
      ticks=$((ticks + 1))
    done
    if jvm_running "${pid}"; then
      echo "start-jvms: ${name} did not stop in ${patience} s, killing it"
      kill -KILL "${pid}" 2> /dev/null || true
    fi
  done
  echo "start-jvms: the JVMs have stopped"
  exit "${stop_status}"
}
# Starts the one java line of configureInDocker.sh for a JVM (each line ends in `&`)
start_jvm() {
  line="$(grep -E '^java ' configureInDocker.sh | grep -F -- "$(line_marker "$1")" || true)"
  if [ -z "${line}" ] || [ "$(printf '%s\n' "${line}" | wc -l)" -ne 1 ]; then
    echo "start-jvms: configureInDocker.sh has no single java line for '$1'" >&2
    exit 1
  fi
  eval "${line}"
  started="${started} $1:$!"
  eval "since_$1=\$(date +%s)"
}
pid_of() {
  printf '%s\n' ${started} | grep "^$1:" | cut -d: -f2
}
forget_jvm() {
  started="$(printf '%s\n' ${started} | grep -v "^$1:" || true)"
}
# A JVM of this role has ended without the task being stopped (see the top of the file)
jvm_ended() {
  name="$1"
  status=0
  wait "$2" || status=$?
  forget_jvm "${name}"
  case "${name}" in
    retention | pm)
      eval "count=\${restarts_${name}:-0}; since=\${since_${name}}"
      [ $(($(date +%s) - since)) -ge "${TAK_STABLE_SECONDS:-3600}" ] && count=0
      if [ "${count}" -lt "${TAK_MAX_RESTARTS:-3}" ]; then
        count=$((count + 1))
        eval "restarts_${name}=${count}"
        echo "start-jvms: ${name} ended with status ${status}, starting it again (restart ${count} of ${TAK_MAX_RESTARTS:-3})"
        start_jvm "${name}"
      else
        echo "start-jvms: TAK-PROCESS-FAILED ${name} ended with status ${status} after ${count} restarts and stays down" >&2
      fi
      ;;
    *)
      echo "start-jvms: TAK-PROCESS-FAILED ${name} ended with status ${status}, ending the task so that it is replaced" >&2
      stop_jvms 1
      ;;
  esac
}
trap 'stop_jvms 0' TERM INT
for name in ${start_order}; do
  start_jvm "${name}"
done

while true; do
  # `sleep` in the background and `wait`, so that SIGTERM is handled at once
  sleep "${TAK_CHECK_INTERVAL:-5}" &
  wait $! || true
  for name in ${start_order}; do
    pid="$(pid_of "${name}")"
    [ -n "${pid}" ] || continue
    jvm_running "${pid}" || jvm_ended "${name}" "${pid}"
  done
done
