#!/bin/bash
# Tests for docker-container/scripts/write-ignite-config.sh (#8): TAKIgniteConfig.xml in single-node and cluster mode.
# Needs bash and xmllint (libxml2-utils). Run from the repository root:  test/Ignite/test-write-ignite-config.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${REPO_ROOT}/docker-container/scripts/write-ignite-config.sh"
WORK="$(mktemp -d)"
trap 'find "${WORK}" -delete 2> /dev/null' EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
cat > "${WORK}/example.xml" <<'XML'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<TAKIgniteConfiguration xmlns="http://bbn.com/marti/xml/config">
</TAKIgniteConfiguration>
XML
attr() { xmllint --xpath "string(/*/@$2)" "$1"; }
echo "== single-node stack (no TAK_IGNITE_HOST)"
env -u TAK_IGNITE_HOST "${SCRIPT}" "${WORK}/out1.xml" "${WORK}/example.xml"
assert_eq "exit 0" "$?" "0"
assert_eq "the file is the example file" "$(cmp -s "${WORK}/out1.xml" "${WORK}/example.xml" && echo same || echo different)" "same"
TAK_IGNITE_HOST="" "${SCRIPT}" "${WORK}/out1b.xml" "${WORK}/example.xml"
assert_eq "an empty value is the single-node stack too" "$(cmp -s "${WORK}/out1b.xml" "${WORK}/example.xml" && echo same || echo different)" "same"
echo "== cluster mode"
TAK_IGNITE_HOST="ignite.tak-demo.local" "${SCRIPT}" "${WORK}/out2.xml" "${WORK}/example.xml"
assert_eq "exit 0" "$?" "0"
assert_eq "well-formed XML" "$(xmllint --noout "${WORK}/out2.xml" 2>&1 && echo ok)" "ok"
assert_eq "clusterEnabled" "$(attr "${WORK}/out2.xml" clusterEnabled)" "true"
assert_eq "no Kubernetes IP finder" "$(attr "${WORK}/out2.xml" clusterKubernetes)" "false"
assert_eq "igniteHost is the Cloud Map name" "$(attr "${WORK}/out2.xml" igniteHost)" "ignite.tak-demo.local"
assert_eq "the TAK namespace of the root element" "$(xmllint --xpath 'namespace-uri(/*)' "${WORK}/out2.xml")" "http://bbn.com/marti/xml/config"
if [[ -f "${REPO_ROOT}/test/Ignite/TAKIgniteConfig.xsd" ]]; then
  assert_eq "valid against TAKIgniteConfig.xsd" "$(xmllint --noout --schema "${REPO_ROOT}/test/Ignite/TAKIgniteConfig.xsd" "${WORK}/out2.xml" 2>&1 | tail -1)" "${WORK}/out2.xml validates"
fi
echo "== Kubernetes API emulator (spike, #254)"
SA="${WORK}/sa"
TAK_IGNITE_HOST="ignite.tak-demo.local" TAK_K8S_API_CA_CERT="-----BEGIN CERTIFICATE-----
abc
-----END CERTIFICATE-----" TAK_K8S_API_TOKEN="tok-123" K8S_SERVICE_ACCOUNT_DIR="${SA}" "${SCRIPT}" "${WORK}/out4.xml" "${WORK}/example.xml"
assert_eq "exit 0" "$?" "0"
assert_eq "clusterKubernetes is on" "$(attr "${WORK}/out4.xml" clusterKubernetes)" "true"
assert_eq "igniteHost is still written" "$(attr "${WORK}/out4.xml" igniteHost)" "ignite.tak-demo.local"
assert_eq "the token file" "$(cat "${SA}/token")" "tok-123"
assert_eq "the CA file ends in the certificate" "$(tail -1 "${SA}/ca.crt")" "-----END CERTIFICATE-----"
assert_eq "the token file is private" "$(stat -c %a "${SA}/token")" "600"
if [[ -f "${REPO_ROOT}/test/Ignite/TAKIgniteConfig.xsd" ]]; then
  assert_eq "valid against TAKIgniteConfig.xsd" "$(xmllint --noout --schema "${REPO_ROOT}/test/Ignite/TAKIgniteConfig.xsd" "${WORK}/out4.xml" 2>&1 | tail -1)" "${WORK}/out4.xml validates"
fi
TAK_IGNITE_HOST="ignite.tak-demo.local" TAK_K8S_API_CA_CERT="x" K8S_SERVICE_ACCOUNT_DIR="${WORK}/sa2" "${SCRIPT}" "${WORK}/out5.xml" "${WORK}/example.xml"
assert_eq "without a token the emulator is not used" "$(attr "${WORK}/out5.xml" clusterKubernetes)" "false"
echo "== a host that is not a DNS name"
for bad in 'a"b' 'a b' 'x/><evil' '-start' 'end-' '$(id)' 'a;b'; do
  TAK_IGNITE_HOST="${bad}" "${SCRIPT}" "${WORK}/out3.xml" "${WORK}/example.xml" 2> /dev/null
  assert_eq "refused: ${bad}" "$?" "1"
done
echo
echo "passed ${PASS}, failed ${FAIL}"
[[ "${FAIL}" -eq 0 ]]
