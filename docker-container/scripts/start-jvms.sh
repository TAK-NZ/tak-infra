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
# handed back and the other node waits for the lease to run out (about 30 s measured on Dev). With a handler the JVMs get SIGTERM, close
# down (the messaging JVM released its lease 120 ms after SIGTERM and was gone after 2 s), and a JVM that has not stopped after
# TAK_STOP_WAIT seconds (default 20, below the 30 s that ECS gives a container) is killed. `all` is not changed: configureInDocker.sh of the release.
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
# Passes SIGTERM (or SIGINT) to the JVMs of this role and waits for them, then ends
stop_jvms() {
  trap '' TERM INT
  echo "start-jvms: stopping the JVMs (${pids# })"
  # shellcheck disable=SC2086  # a list of process ids
  kill -TERM ${pids} 2> /dev/null || true
  # shellcheck disable=SC2086
  ( sleep "${TAK_STOP_WAIT:-20}"; kill -KILL ${pids} 2> /dev/null ) &
  timer=$!
  # shellcheck disable=SC2086
  wait ${pids} 2> /dev/null || true
  kill "${timer}" 2> /dev/null || true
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
