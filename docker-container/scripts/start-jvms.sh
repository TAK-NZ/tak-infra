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
# TAK_HOME and TAK_START_TAIL are for the tests.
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
# Starts the one java line of configureInDocker.sh that contains the given text (each line ends in `&`)
start_jvm() {
  line="$(grep -E '^java ' configureInDocker.sh | grep -F -- "$1" || true)"
  if [ -z "${line}" ] || [ "$(printf '%s\n' "${line}" | wc -l)" -ne 1 ]; then
    echo "start-jvms: configureInDocker.sh has no single java line for '$1'" >&2
    exit 1
  fi
  eval "${line}"
}
if [ "${role}" = "node" ]; then
  start_jvm '-Dspring.profiles.active=messaging'
  start_jvm '-Dspring.profiles.active=api'
else
  start_jvm '-Dspring.profiles.active=config'
  start_jvm 'takserver-retention.jar'
  start_jvm 'takserver-pm.jar'
fi
if [ -n "${TAK_START_TAIL:-}" ]; then
  wait
else
  tail -f /dev/null
fi
