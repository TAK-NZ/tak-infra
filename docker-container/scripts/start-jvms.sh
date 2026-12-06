#!/bin/sh
# Starts the TAK Server JVMs of this task's role (#256). Called by start-tak.sh as the last step, in place of configureInDocker.sh.
#
# Roles (TAK_ROLE, default all):
#   all      the five JVMs of the TAK Server release: config, messaging, api, retention, plugin manager. Single-node stack. This is exactly
#            configureInDocker.sh of the release, which is run as it is.
#   node     messaging and api. The scalable tasks of a cluster: they take the CoT connections and the web and admin API.
#   control  config, retention and plugin manager. One task per cluster. TAK Server 5.9 runs its config service once per config JVM, each
#            with its own copy of the CoreConfig that is read from the Ignite cache only at start, so two config JVMs disagree about every
#            admin change (federation, inputs, ...). The node tasks reach it through Ignite.
# TAK_HOME and TAK_START_TAIL are for the tests.
set -eu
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
# Heap sizes and JVM options of the release (setenv.sh), as configureInDocker.sh does
. ./setenv.sh
if [ "${role}" = "node" ]; then
  java -jar -Xmx"${MESSAGING_MAX_HEAP}"m -Dspring.profiles.active=messaging takserver.war &
  java -jar -Xmx"${API_MAX_HEAP}"m -Dspring.profiles.active=api -Dkeystore.pkcs12.legacy takserver.war &
else
  java -jar -Xmx"${CONFIG_MAX_HEAP}"m -Dspring.profiles.active=config takserver.war &
  java -jar -Xmx"${RETENTION_MAX_HEAP}"m takserver-retention.jar &
  java -jar -Xmx"${PLUGIN_MANAGER_MAX_HEAP}"m -Dloader.path=WEB-INF/lib-provided,WEB-INF/lib,WEB-INF/classes,file:lib/ takserver-pm.jar &
fi
if [ -n "${TAK_START_TAIL:-}" ]; then
  wait
else
  tail -f /dev/null
fi
