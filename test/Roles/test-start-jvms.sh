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
# A fake TAK home: setenv.sh in the style of the release (it tests variables that are unset), a configureInDocker.sh with the five java lines
# of the release as the image build leaves them (extra flags on messaging and api) that records an `init` call, and a java that records its
# arguments
mkdir -p "${WORK}/home" "${WORK}/bin"
cat > "${WORK}/home/setenv.sh" <<'SH'
if [ -z "$CONFIG_MAX_HEAP" ]; then export CONFIG_MAX_HEAP=111; fi
if [ -z "$MESSAGING_MAX_HEAP" ]; then export MESSAGING_MAX_HEAP=222; fi
if [ -z "$API_MAX_HEAP" ]; then export API_MAX_HEAP=333; fi
if [ -z "$RETENTION_MAX_HEAP" ]; then export RETENTION_MAX_HEAP=444; fi
if [ -z "$PLUGIN_MANAGER_MAX_HEAP" ]; then export PLUGIN_MANAGER_MAX_HEAP=555; fi
SH
cat > "${WORK}/home/configureInDocker.sh" <<SH
#!/bin/sh
if [ "\$1" = "init" ]; then echo "configureInDocker init" >> "${WORK}/calls.log"; exit 0; fi
cd /opt/tak
. ./setenv.sh
java -jar -Xmx\${CONFIG_MAX_HEAP}m -Dspring.profiles.active=config takserver.war &
java -jar -XX:+ExitOnOutOfMemoryError -Xmx\${MESSAGING_MAX_HEAP}m -Dspring.profiles.active=messaging takserver.war &
java -jar -XX:+ExitOnOutOfMemoryError -Dio.netty.handler.ssl.noOpenSsl=true -Xmx\${API_MAX_HEAP}m -Dspring.profiles.active=api -Dkeystore.pkcs12.legacy takserver.war &
java -jar -Xmx\${RETENTION_MAX_HEAP}m takserver-retention.jar &
java -jar -Xmx\${PLUGIN_MANAGER_MAX_HEAP}m -Dloader.path=WEB-INF/lib-provided,WEB-INF/lib,WEB-INF/classes,file:lib/ takserver-pm.jar &
SH
printf '#!/bin/sh\necho "java $*" >> "%s/calls.log"\n' "${WORK}" > "${WORK}/bin/java"
chmod +x "${WORK}/home/configureInDocker.sh" "${WORK}/bin/java"
run_role() { : > "${WORK}/calls.log"; PATH="${WORK}/bin:${PATH}" TAK_HOME="${WORK}/home" TAK_START_TAIL=1 "${START}" "$@" > /dev/null 2>&1; echo $?; }
calls() { cat "${WORK}/calls.log"; }
has() { if [[ "$1" == "--" ]]; then shift; fi; calls | grep -c -F -- "$1" || true; }
echo "== all (default, the single-node stack): the five JVMs, in the order of the release"
assert_eq "exit 0" "$(run_role all)" "0"
assert_eq "five JVMs" "$(calls | wc -l)" "5"
assert_eq "in the order of configureInDocker.sh" "$(calls | grep -o 'profiles.active=[a-z]*\|takserver-[a-z]*.jar' | paste -sd,)" "profiles.active=config,profiles.active=messaging,profiles.active=api,takserver-retention.jar,takserver-pm.jar"
assert_eq "config with its heap" "$(has '-Xmx111m -Dspring.profiles.active=config takserver.war')" "1"
assert_eq "messaging with its heap and the flags of the image build" "$(has -- '-XX:+ExitOnOutOfMemoryError -Xmx222m -Dspring.profiles.active=messaging')" "1"
assert_eq "api with its heap and the flags of the image build" "$(has -- 'noOpenSsl=true -Xmx333m -Dspring.profiles.active=api -Dkeystore.pkcs12.legacy')" "1"
assert_eq "retention with its heap" "$(has '-Xmx444m takserver-retention.jar')" "1"
assert_eq "plugin manager with its heap" "$(has '-Xmx555m -Dloader.path=WEB-INF/lib-provided,WEB-INF/lib,WEB-INF/classes,file:lib/ takserver-pm.jar')" "1"
assert_eq "no argument and no TAK_ROLE is all" "$(: > "${WORK}/calls.log"; env -u TAK_ROLE PATH="${WORK}/bin:${PATH}" TAK_HOME="${WORK}/home" "${START}" > /dev/null 2>&1; calls | wc -l)" "5"
assert_eq "TAK_ROLE is read when there is no argument" "$(: > "${WORK}/calls.log"; PATH="${WORK}/bin:${PATH}" TAK_ROLE=node TAK_HOME="${WORK}/home" "${START}" > /dev/null 2>&1; has 'profiles.active=messaging')" "1"
echo "== node: messaging and api"
assert_eq "exit 0" "$(run_role node)" "0"
assert_eq "two JVMs" "$(calls | wc -l)" "2"
assert_eq "messaging with its heap" "$(has '-Xmx222m -Dspring.profiles.active=messaging takserver.war')" "1"
assert_eq "api with its heap and the legacy keystore flag" "$(has '-Xmx333m -Dspring.profiles.active=api -Dkeystore.pkcs12.legacy takserver.war')" "1"
assert_eq "the flags that the image build patched in are kept (messaging)" "$(has -- '-XX:+ExitOnOutOfMemoryError -Xmx222m')" "1"
assert_eq "the flags that the image build patched in are kept (api)" "$(has -- 'noOpenSsl=true -Xmx333m')" "1"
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
echo "== SIGTERM: the JVMs are stopped one at a time, messaging before api, and a stubborn one is killed"
# Fake JVMs that log when they get SIGTERM and when they have stopped: messaging needs a second to stop, api ignores SIGTERM
cat > "${WORK}/bin/java" <<SH
#!/bin/sh
case "\$*" in
  *profiles.active=messaging*)
    trap 'echo "messaging TERM" >> "${WORK}/term.log"; sleep 1; echo "messaging stopped" >> "${WORK}/term.log"; exit 0' TERM
    ;;
  *profiles.active=api*)
    trap 'echo "api TERM (ignored)" >> "${WORK}/term.log"' TERM
    ;;
esac
while true; do sleep 0.2; done
SH
chmod +x "${WORK}/bin/java"
: > "${WORK}/term.log"
PATH="${WORK}/bin:${PATH}" TAK_HOME="${WORK}/home" TAK_STOP_WAIT=2 "${START}" node > "${WORK}/stop.out" 2>&1 &
SPID=$!
sleep 1.5
START_T=$(date +%s.%N)
kill -TERM "${SPID}"
wait "${SPID}"; RC=$?
ELAPSED=$(awk -v a="$(date +%s.%N)" -v b="${START_T}" 'BEGIN { printf "%.2f", a - b }')
assert_eq "the script ends with 0" "${RC}" "0"
assert_eq "messaging first, waited for, then api" "$(paste -sd, "${WORK}/term.log")" "messaging TERM,messaging stopped,api TERM (ignored)"
assert_eq "the JVM that ignores SIGTERM is killed after TAK_STOP_WAIT (about 1 s + 2 s)" "$(awk -v e="${ELAPSED}" 'BEGIN { print (e > 2.5 && e < 6) ? 1 : 0 }')" "1"
assert_eq "no JVM is left running" "$(pgrep -f "${WORK}/bin/java" | wc -l)" "0"
assert_eq "the stop is logged" "$(grep -c 'the JVMs have stopped' "${WORK}/stop.out")" "1"
assert_eq "the kill is logged" "$(grep -c 'did not stop in 2 s, killing it' "${WORK}/stop.out")" "1"
echo "== SIGTERM for the control role: plugin manager, retention, then config"
cat > "${WORK}/bin/java" <<SH
#!/bin/sh
case "\$*" in
  *takserver-pm.jar*) n=pm ;;
  *takserver-retention.jar*) n=retention ;;
  *) n=config ;;
esac
trap 'echo "\$n TERM" >> "${WORK}/term.log"; exit 0' TERM
while true; do sleep 0.2; done
SH
: > "${WORK}/term.log"
PATH="${WORK}/bin:${PATH}" TAK_HOME="${WORK}/home" TAK_STOP_WAIT=3 "${START}" control > "${WORK}/stop2.out" 2>&1 &
SPID=$!
sleep 1.5; kill -TERM "${SPID}"; wait "${SPID}"; RC=$?
assert_eq "the script ends with 0" "${RC}" "0"
assert_eq "config is stopped last" "$(paste -sd, "${WORK}/term.log")" "pm TERM,retention TERM,config TERM"
echo "== SIGTERM for the single-node role: plugin manager, retention, api, messaging, config"
cat > "${WORK}/bin/java" <<SH
#!/bin/sh
case "\$*" in
  *takserver-pm.jar*) n=pm ;;
  *takserver-retention.jar*) n=retention ;;
  *profiles.active=messaging*) n=messaging ;;
  *profiles.active=api*) n=api ;;
  *) n=config ;;
esac
trap 'echo "\$n TERM" >> "${WORK}/term.log"; exit 0' TERM
while true; do sleep 0.2; done
SH
: > "${WORK}/term.log"
PATH="${WORK}/bin:${PATH}" TAK_HOME="${WORK}/home" TAK_STOP_WAIT=3 "${START}" all > "${WORK}/stop3.out" 2>&1 &
SPID=$!
sleep 1.5; kill -TERM "${SPID}"; wait "${SPID}"; RC=$?
assert_eq "the script ends with 0" "${RC}" "0"
assert_eq "the reverse of the start, with messaging (the embedded Ignite server) after its clients" "$(paste -sd, "${WORK}/term.log")" "pm TERM,retention TERM,api TERM,messaging TERM,config TERM"
assert_eq "no JVM is left running" "$(pgrep -f "${WORK}/bin/java" | wc -l)" "0"
echo "== a JVM that has already ended is skipped"
printf '#!/bin/sh\nexit 0\n' > "${WORK}/bin/java"; chmod +x "${WORK}/bin/java"
PATH="${WORK}/bin:${PATH}" TAK_HOME="${WORK}/home" "${START}" node > /dev/null 2>&1; assert_eq "node ends by itself when every JVM has ended" "$?" "0"
# the fake java of the other tests again
printf '#!/bin/sh\necho "java $*" >> "%s/calls.log"\n' "${WORK}" > "${WORK}/bin/java"; chmod +x "${WORK}/bin/java"
echo "== configureInDocker.sh without the line of a JVM"
grep -v 'takserver-retention.jar' "${WORK}/home/configureInDocker.sh" > "${WORK}/home/c2.sh"; cp "${WORK}/home/configureInDocker.sh" "${WORK}/home/c.orig"; cp "${WORK}/home/c2.sh" "${WORK}/home/configureInDocker.sh"; chmod +x "${WORK}/home/configureInDocker.sh"
assert_eq "control is refused" "$(run_role control)" "1"
assert_eq "all is refused" "$(run_role all)" "1"
assert_eq "node is not affected" "$(run_role node)" "0"
cp "${WORK}/home/c.orig" "${WORK}/home/configureInDocker.sh"; chmod +x "${WORK}/home/configureInDocker.sh"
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
