#!/bin/bash
# Tests for docker-container/scripts/health-check.sh (#8): the ECS health check of the TAK task. In cluster mode (TAK_IGNITE_HOST) it
# must fail on an HTTP error status of the readiness endpoint and on a body that does not say UP; in the single-node stack it is unchanged.
# A stub `curl` stands in for the endpoint. Needs bash and coreutils. Run from the repository root:  test/Ignite/test-health-check.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${REPO_ROOT}/docker-container/scripts/health-check.sh"
WORK="$(mktemp -d)"
trap 'find "${WORK}" -delete 2> /dev/null' EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
mkdir -p "${WORK}/bin"
cat > "${WORK}/bin/curl" <<'STUB'
#!/bin/bash
# STUB_CODE: HTTP status of the endpoint, STUB_BODY: its body, STUB_EXIT: curl's own exit status (7 = no connection, 28 = timeout)
echo "$*" > "${STUB_DIR}/curl.args"
cat > /dev/null   # the config line with the passphrase on standard input
[[ -n "${STUB_EXIT:-}" ]] && exit "${STUB_EXIT}"
if [[ "${STUB_CODE}" -ge 400 && " $* " == *" --fail "* ]]; then exit 22; fi
printf '%s' "${STUB_BODY}"
exit 0
STUB
chmod +x "${WORK}/bin/curl"
check() { env -i PATH="${WORK}/bin:${PATH}" STUB_DIR="${WORK}" "$@" "${SCRIPT}" > "${WORK}/out" 2> /dev/null; }
UP='{"status":"UP"}'
HTML='<!doctype html><html><title>HTTP Status 500</title></html>'
echo "== single-node stack (no TAK_IGNITE_HOST): unchanged"
check STUB_CODE=200 STUB_BODY="${UP}"; assert_eq "200 UP: healthy" "$?" "0"
check STUB_CODE=500 STUB_BODY="${HTML}"; assert_eq "an HTTP 500 still counts as healthy (the check only needs an answer)" "$?" "0"
assert_eq "no --fail" "$(grep -c -- '--fail' "${WORK}/curl.args")" "0"
check STUB_EXIT=7; assert_eq "no connection: unhealthy" "$?" "1"
check STUB_EXIT=28; assert_eq "timeout: unhealthy" "$?" "1"
echo "== cluster mode (TAK_IGNITE_HOST set)"
check TAK_IGNITE_HOST=ignite.tak-demo.local STUB_CODE=200 STUB_BODY="${UP}"; assert_eq "200 UP: healthy" "$?" "0"
assert_eq "the body is printed (ECS keeps it as the output of the check)" "$(cat "${WORK}/out")" "${UP}"
assert_eq "curl runs with --fail and a time limit under the ECS timeout" "$(grep -c -- '--fail' "${WORK}/curl.args"):$(grep -c -- '--max-time 25' "${WORK}/curl.args")" "1:1"
check TAK_IGNITE_HOST=ignite.tak-demo.local STUB_CODE=500 STUB_BODY="${HTML}"; assert_eq "HTTP 500 (every Ignite server gone): unhealthy" "$?" "1"
check TAK_IGNITE_HOST=ignite.tak-demo.local STUB_CODE=503 STUB_BODY='{"status":"OUT_OF_SERVICE"}'; assert_eq "HTTP 503: unhealthy" "$?" "1"
check TAK_IGNITE_HOST=ignite.tak-demo.local STUB_CODE=200 STUB_BODY='{"status":"DOWN"}'; assert_eq "200 with a body that is not UP: unhealthy" "$?" "1"
check TAK_IGNITE_HOST=ignite.tak-demo.local STUB_CODE=200 STUB_BODY=''; assert_eq "200 with an empty body: unhealthy" "$?" "1"
check TAK_IGNITE_HOST=ignite.tak-demo.local STUB_EXIT=28; assert_eq "timeout: unhealthy" "$?" "1"
check TAK_IGNITE_HOST=ignite.tak-demo.local STUB_EXIT=7; assert_eq "no connection: unhealthy" "$?" "1"
echo
echo "passed ${PASS}, failed ${FAIL}"
[[ "${FAIL}" -eq 0 ]]
