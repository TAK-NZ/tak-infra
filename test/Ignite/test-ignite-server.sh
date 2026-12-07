#!/bin/bash
# Tests for docker-container/scripts/ignite-server.sh (#8): the generated Ignite server configuration and the refusal of bad input.
# The script only writes the configuration here (IGNITE_SERVER_XML_ONLY=1); the JVM is not started. Needs bash and xmllint.
# Run from the repository root:  test/Ignite/test-ignite-server.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${REPO_ROOT}/docker-container/scripts/ignite-server.sh"
WORK="$(mktemp -d)"
trap 'find "${WORK}" -delete 2> /dev/null' EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
run() { env -i PATH="${PATH}" IGNITE_SERVER_XML="${WORK}/s.xml" IGNITE_SERVER_XML_ONLY=1 "$@" "${SCRIPT}" > /dev/null 2>&1; }
x() { xmllint --xpath "$1" "${WORK}/s.xml" 2>/dev/null; }
echo "== configuration"
run DISCOVERY_HOST=ignite.tak-demo.local
assert_eq "exit 0" "$?" "0"
assert_eq "well-formed XML" "$(xmllint --noout "${WORK}/s.xml" 2>&1 && echo ok)" "ok"
assert_eq "the finder address is <name>:47500..47600, as TAK's clients build it" "$(x 'string(//*[local-name()="value"][contains(.,"47500")])')" "ignite.tak-demo.local:47500..47600"
assert_eq "local discovery port 47500, range 100" "$(x 'string(//*[@name="localPort"]/@value)')/$(x 'string(//*[@name="localPortRange"]/@value)')" "47500/100"
assert_eq "TAK's failure detection timeout by default" "$(x 'string(//*[@name="failureDetectionTimeout"]/@value)')" "600000"
assert_eq "no node attribute by default" "$(x 'count(//*[@name="userAttributes"])')" "0"
run DISCOVERY_HOST=ignite.tak-demo.local FAILURE_DETECTION_MS=30000 IGNITE_TAK_PROFILE=messaging
assert_eq "the failure detection timeout is set" "$(x 'string(//*[@name="failureDetectionTimeout"]/@value)')" "30000"
assert_eq "tak-profile is a node attribute when set" "$(x 'string(//*[@name="userAttributes"]//*[@key="tak-profile"]/@value)')" "messaging"
assert_eq "well-formed XML with the attribute" "$(xmllint --noout "${WORK}/s.xml" 2>&1 && echo ok)" "ok"
assert_eq "no data storage section by default (Ignite's 20% of the RAM)" "$(x 'count(//*[@name="dataStorageConfiguration"])')" "0"
assert_eq "metrics log is off by default" "$(x 'string(//*[@name="metricsLogFrequency"]/@value)')" "0"
run DISCOVERY_HOST=ignite.tak-demo.local DATA_REGION_MB=6144 METRICS_LOG_SECONDS=30
assert_eq "the default data region has the requested maximum size in bytes" "$(x 'string(//*[@name="defaultDataRegionConfiguration"]//*[@name="maxSize"]/@value)')" "6442450944"
assert_eq "the default region keeps the name default" "$(x 'string(//*[@name="defaultDataRegionConfiguration"]//*[@name="name"]/@value)')" "default"
assert_eq "metrics are logged every 30 s" "$(x 'string(//*[@name="metricsLogFrequency"]/@value)')" "30000"
assert_eq "well-formed XML with the data region" "$(xmllint --noout "${WORK}/s.xml" 2>&1 && echo ok)" "ok"
for bad in '10; id' 'abc' '-1'; do
  run DISCOVERY_HOST=ignite.local DATA_REGION_MB="${bad}"
  assert_eq "DATA_REGION_MB: ${bad}" "$?" "1"
  run DISCOVERY_HOST=ignite.local METRICS_LOG_SECONDS="${bad}"
  assert_eq "METRICS_LOG_SECONDS: ${bad}" "$?" "1"
done
echo "== refused input"
for bad in 'a"b' 'a b' 'x/><evil' '-start' 'end-' '$(id)' 'a;b' ''; do
  run DISCOVERY_HOST="${bad}"
  assert_eq "DISCOVERY_HOST: ${bad:-(empty)}" "$?" "1"
done
for bad in '10; id' 'abc' '-1'; do
  run DISCOVERY_HOST=ignite.local FAILURE_DETECTION_MS="${bad}"
  assert_eq "FAILURE_DETECTION_MS: ${bad}" "$?" "1"
  run DISCOVERY_HOST=ignite.local HEAP_MB="${bad}"
  assert_eq "HEAP_MB: ${bad}" "$?" "1"
done
for bad in 'a"b' 'a b' '"/><x' 'a;b'; do
  run DISCOVERY_HOST=ignite.local IGNITE_TAK_PROFILE="${bad}"
  assert_eq "IGNITE_TAK_PROFILE: ${bad}" "$?" "1"
done
echo
echo "passed ${PASS}, failed ${FAIL}"
[[ "${FAIL}" -eq 0 ]]
