#!/bin/bash
# Tests for docker-container/scripts/start-jvms.sh (#256): which TAK Server JVMs each TAK_ROLE starts, and for the control branch of
# health-check.sh. Run from the repository root:  test/Roles/test-start-jvms.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
START="${REPO_ROOT}/docker-container/scripts/start-jvms.sh"
HEALTH="${REPO_ROOT}/docker-container/scripts/health-check.sh"
WORK="$(mktemp -d)"
trap 'find "${WORK}" -delete 2> /dev/null' EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
# A fake TAK home: setenv.sh with the heap variables, configureInDocker.sh that only records its call, and a java that records its arguments
mkdir -p "${WORK}/home" "${WORK}/bin"
cat > "${WORK}/home/setenv.sh" <<'SH'
export CONFIG_MAX_HEAP=111 MESSAGING_MAX_HEAP=222 API_MAX_HEAP=333 RETENTION_MAX_HEAP=444 PLUGIN_MANAGER_MAX_HEAP=555
SH
printf '#!/bin/sh\necho "configureInDocker $*" >> "%s/calls.log"\n' "${WORK}" > "${WORK}/home/configureInDocker.sh"
printf '#!/bin/sh\necho "java $*" >> "%s/calls.log"\n' "${WORK}" > "${WORK}/bin/java"
chmod +x "${WORK}/home/configureInDocker.sh" "${WORK}/bin/java"
run_role() { : > "${WORK}/calls.log"; PATH="${WORK}/bin:${PATH}" TAK_HOME="${WORK}/home" TAK_START_TAIL=1 "${START}" "$@" > /dev/null 2>&1; echo $?; }
calls() { cat "${WORK}/calls.log"; }
has() { calls | grep -c -- "$1" || true; }
echo "== all (default): the release's own script, nothing else"
assert_eq "exit 0" "$(run_role all)" "0"
assert_eq "configureInDocker.sh init" "$(calls)" "configureInDocker init"
assert_eq "no argument and no TAK_ROLE is all" "$(: > "${WORK}/calls.log"; env -u TAK_ROLE PATH="${WORK}/bin:${PATH}" TAK_HOME="${WORK}/home" TAK_START_TAIL=1 "${START}" > /dev/null 2>&1; calls)" "configureInDocker init"
assert_eq "TAK_ROLE is read when there is no argument" "$(: > "${WORK}/calls.log"; PATH="${WORK}/bin:${PATH}" TAK_ROLE=node TAK_HOME="${WORK}/home" TAK_START_TAIL=1 "${START}" > /dev/null 2>&1; has 'profiles.active=messaging')" "1"
echo "== node: messaging and api"
assert_eq "exit 0" "$(run_role node)" "0"
assert_eq "two JVMs" "$(calls | wc -l)" "2"
assert_eq "messaging with its heap" "$(has '-Xmx222m -Dspring.profiles.active=messaging takserver.war')" "1"
assert_eq "api with its heap and the legacy keystore flag" "$(has '-Xmx333m -Dspring.profiles.active=api -Dkeystore.pkcs12.legacy takserver.war')" "1"
assert_eq "no config JVM" "$(has 'profiles.active=config')" "0"
assert_eq "no retention" "$(has 'takserver-retention.jar')" "0"
assert_eq "no plugin manager" "$(has 'takserver-pm.jar')" "0"
echo "== control: config, retention, plugin manager"
assert_eq "exit 0" "$(run_role control)" "0"
assert_eq "three JVMs" "$(calls | wc -l)" "3"
assert_eq "config with its heap" "$(has '-Xmx111m -Dspring.profiles.active=config takserver.war')" "1"
assert_eq "retention with its heap" "$(has '-Xmx444m takserver-retention.jar')" "1"
assert_eq "plugin manager with its heap and loader path" "$(has '-Xmx555m -Dloader.path=WEB-INF/lib-provided,WEB-INF/lib,WEB-INF/classes,file:lib/ takserver-pm.jar')" "1"
assert_eq "no messaging" "$(has 'profiles.active=messaging')" "0"
assert_eq "no api" "$(has 'profiles.active=api')" "0"
echo "== a role that does not exist"
assert_eq "refused" "$(run_role frontend)" "1"
assert_eq "nothing started" "$(calls | wc -l)" "0"
echo "== health-check.sh, control role (no web port)"
mkdir -p "${WORK}/logs"
printf '#!/bin/sh\nexit 0\n' > "${WORK}/bin/pgrep"; chmod +x "${WORK}/bin/pgrep"
health() { PATH="${WORK}/bin:${PATH}" TAK_ROLE=control TAK_LOG_DIR="${WORK}/logs" "${HEALTH}" > /dev/null 2>&1; echo $?; }
: > "${WORK}/logs/takserver-config.log"
assert_eq "unhealthy while the config JVM has not finished starting" "$(health)" "1"
echo "2026-12-06 INFO Started TAK Server config Microservice in 41 seconds" > "${WORK}/logs/takserver-config.log"
assert_eq "healthy when it runs and has started" "$(health)" "0"
printf '#!/bin/sh\nexit 1\n' > "${WORK}/bin/pgrep"
assert_eq "unhealthy when the config JVM is gone" "$(health)" "1"
rm -f "${WORK}/logs/takserver-config.log"
printf '#!/bin/sh\nexit 0\n' > "${WORK}/bin/pgrep"
assert_eq "unhealthy without a log" "$(health)" "1"
echo
echo "passed ${PASS}, failed ${FAIL}"
[[ "${FAIL}" -eq 0 ]]
