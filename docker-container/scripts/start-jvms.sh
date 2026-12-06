#!/bin/sh
# Starts the TAK Server JVMs of this task's role (#256). Called by start-tak.sh as the last step, in place of configureInDocker.sh.
#
# Roles (TAK_ROLE, default all):
#   all      the five JVMs of the TAK Server release: config, messaging, api, retention, plugin manager. Single-node stack. This is
#            configureInDocker.sh of the release, which is run as it is.
#   node     messaging and api. The scalable tasks of a cluster: they take the CoT connections and the web and admin API.
#   control  config, retention and plugin manager. One task per cluster. TAK Server 5.9 runs its config service once per config JVM, each
#            with its own copy of the CoreConfig that is read from the Ignite cache only at start, so two config JVMs disagree about every
#            admin change (federation, inputs, ...). The node tasks reach it through Ignite.
#
# The `java` lines are not written down here: they are taken from configureInDocker.sh, which the image build patches (GC, heap dump and
# OCSP flags in patch-jvm-flags.py), so the roles start the JVMs with the same options as the single-node stack and follow the release.
#
# Stopping (node and control): ECS sends SIGTERM to tini, which passes it to this script. Without a handler the script dies at once, tini
# exits, and the kernel kills every JVM in the container without a shutdown hook, so a leased piece of work (an outgoing federation) is not
# handed back and the other node waits for the lease to run out (about 30 s measured on Dev). With a handler the JVMs are stopped ONE AT A
# TIME, messaging first on a node (control: plugin manager, retention, then config), each with SIGTERM and then at most TAK_STOP_WAIT seconds
# (default 15) before SIGKILL. The order matters: measured on Dev, a messaging JVM stopped alone exited after 2 s and handed its lease over
# 120 ms after SIGTERM, but with the API JVM stopped at the same moment it hung ("not all the cluster work stopped in 10 seconds") and the
# lease only ran out 24 s later. In cluster mode the container gets a stop timeout of 60 s from CDK (ECS default: 30 s). `all` is not
# changed: it is configureInDocker.sh of the release.
# TAK_HOME and TAK_STOP_WAIT are for the tests.
set -e
role="${1:-${TAK_ROLE:-all}}"
home="${TAK_HOME:-/opt/tak}"
case "${role}" in
  all)
    exec "${home}/configureInDocker.sh" init
    ;;
  node | control) ;;
  *)
    echo "start-jvms: TAK_ROLE must be all, node or control (got: ${role})" >&2
    exit 1
    ;;
esac
cd "${home}"
# Heap sizes and JVM options of the release. Not under set -u: setenv.sh tests variables that may be unset.
. ./setenv.sh
pids=""
# Is the process there and not a zombie (a child that has ended and has not been waited for is still in /proc)?
jvm_running() {
  [ -r "/proc/$1/status" ] && ! grep -q '^State:[[:space:]]*Z' "/proc/$1/status"
}
# Stops the JVMs of this role one at a time (see the top of the file), then ends
stop_jvms() {
  trap '' TERM INT
  patience="${TAK_STOP_WAIT:-15}"
  order="${pids}"
  if [ "${role}" = "control" ]; then
    order=""
    for pid in ${pids}; do order="${pid} ${order}"; done
  fi
  for pid in ${order}; do
    jvm_running "${pid}" || continue
    echo "start-jvms: stopping JVM ${pid} ($(tr '\0' ' ' < "/proc/${pid}/cmdline" | grep -o 'spring.profiles.active=[a-z]*\|takserver-[a-z]*.jar' | head -1))"
    kill -TERM "${pid}" 2> /dev/null || true
    ticks=0
    while jvm_running "${pid}" && [ "${ticks}" -lt $((patience * 5)) ]; do
      sleep 0.2
      ticks=$((ticks + 1))
    done
    if jvm_running "${pid}"; then
      echo "start-jvms: JVM ${pid} did not stop in ${patience} s, killing it"
      kill -KILL "${pid}" 2> /dev/null || true
    fi
  done
  echo "start-jvms: the JVMs have stopped"
  exit 0
}
# Starts the one java line of configureInDocker.sh that contains the given text (each line ends in `&`)
start_jvm() {
  line="$(grep -E '^java ' configureInDocker.sh | grep -F -- "$1" || true)"
  if [ -z "${line}" ] || [ "$(printf '%s\n' "${line}" | wc -l)" -ne 1 ]; then
    echo "start-jvms: configureInDocker.sh has no single java line for '$1'" >&2
    exit 1
  fi
  eval "${line}"
  pids="${pids} $!"
}
trap stop_jvms TERM INT
if [ "${role}" = "node" ]; then
  start_jvm '-Dspring.profiles.active=messaging'
  start_jvm '-Dspring.profiles.active=api'
else
  start_jvm '-Dspring.profiles.active=config'
  start_jvm 'takserver-retention.jar'
  start_jvm 'takserver-pm.jar'
fi
# Runs until every JVM has ended (a JVM that dies on its own is seen by the health check)
while true; do
  wait
  # `wait` returns at once when there is nothing left to wait for
  alive=""
  for pid in ${pids}; do kill -0 "${pid}" 2> /dev/null && alive=1; done
  [ -n "${alive}" ] || break
done
