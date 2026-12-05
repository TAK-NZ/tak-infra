#!/bin/bash
# Tests of find-tak-zip.sh (regular or hardened zip name) and verify-tak-zip.sh (pinned SHA-256, fails closed).
# Needs: bash, sha256sum, awk. No TAK Server zip: small stand-in files are used.
set -u
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FIND="${REPO_ROOT}/docker/tak-server/find-tak-zip.sh"
VERIFY="${REPO_ROOT}/docker/tak-server/verify-tak-zip.sh"
REAL_SUMS="${REPO_ROOT}/docker/tak-server/takserver-zip.sha256"
WORK="$(mktemp -d)"
trap 'find "${WORK}" -delete 2> /dev/null' EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
# rc <command...>: prints the exit code, output to a file
rc() { "$@" > "${WORK}/out" 2>&1; echo $?; }

echo "find-tak-zip.sh"
D="${WORK}/find"
mkdir -p "${D}"
touch "${D}/takserver-docker-hardened-5.9-RELEASE-24.zip" "${D}/takserver-docker-5.8-RELEASE-103.zip"
assert_eq "hardened name" "$("${FIND}" "${D}" 5.9-RELEASE-24)" "${D}/takserver-docker-hardened-5.9-RELEASE-24.zip"
assert_eq "regular name" "$("${FIND}" "${D}" 5.8-RELEASE-103)" "${D}/takserver-docker-5.8-RELEASE-103.zip"
assert_eq "TAK_VERSION form (takserver-docker-<version>)" "$("${FIND}" "${D}" takserver-docker-5.9-RELEASE-24)" "${D}/takserver-docker-hardened-5.9-RELEASE-24.zip"
assert_eq "no zip for the version fails" "$(rc "${FIND}" "${D}" 5.7-RELEASE-1)" "1"
touch "${D}/takserver-docker-5.9-RELEASE-24.zip"
assert_eq "both names for one version fails" "$(rc "${FIND}" "${D}" 5.9-RELEASE-24)" "1"

echo "verify-tak-zip.sh"
V="${WORK}/verify"
mkdir -p "${V}"
printf 'tak server stand-in' > "${V}/takserver-docker-hardened-9.9-RELEASE-1.zip"
HASH="$(sha256sum "${V}/takserver-docker-hardened-9.9-RELEASE-1.zip" | cut -d' ' -f1)"
SUMS="${V}/sums"
printf '# comment\n%s  takserver-docker-hardened-9.9-RELEASE-1.zip\n' "${HASH}" > "${SUMS}"
assert_eq "matching hash passes" "$(rc "${VERIFY}" "${V}/takserver-docker-hardened-9.9-RELEASE-1.zip" "${SUMS}")" "0"
printf 'changed' >> "${V}/takserver-docker-hardened-9.9-RELEASE-1.zip"
assert_eq "changed file fails" "$(rc "${VERIFY}" "${V}/takserver-docker-hardened-9.9-RELEASE-1.zip" "${SUMS}")" "1"
printf 'x' > "${V}/takserver-docker-9.9-RELEASE-2.zip"
assert_eq "zip with no line fails closed" "$(rc "${VERIFY}" "${V}/takserver-docker-9.9-RELEASE-2.zip" "${SUMS}")" "1"
printf '%s  takserver-docker-9.9-RELEASE-2.zip.bak\n' "${HASH}" > "${SUMS}"
assert_eq "a different name with the same prefix does not count" "$(rc "${VERIFY}" "${V}/takserver-docker-9.9-RELEASE-2.zip" "${SUMS}")" "1"
printf '#%s  takserver-docker-9.9-RELEASE-2.zip\n' "$(sha256sum "${V}/takserver-docker-9.9-RELEASE-2.zip" | cut -d' ' -f1)" > "${SUMS}"
assert_eq "a commented-out line does not count" "$(rc "${VERIFY}" "${V}/takserver-docker-9.9-RELEASE-2.zip" "${SUMS}")" "1"
printf '%s  takserver-docker-9.9-RELEASE-2.zip\n%s  takserver-docker-9.9-RELEASE-2.zip\n' "${HASH}" "${HASH}" > "${SUMS}"
assert_eq "two lines for one name fail" "$(rc "${VERIFY}" "${V}/takserver-docker-9.9-RELEASE-2.zip" "${SUMS}")" "1"
assert_eq "missing zip fails" "$(rc "${VERIFY}" "${V}/nope.zip" "${SUMS}")" "1"
assert_eq "missing checksum file fails" "$(rc "${VERIFY}" "${V}/takserver-docker-9.9-RELEASE-2.zip" "${V}/none")" "1"

echo "takserver-zip.sha256"
BAD="$(awk '$1 !~ /^#/ && NF > 0 && !(length($1) == 64 && $1 ~ /^[0-9a-f]+$/ && NF == 2 && $2 ~ /^takserver-docker(-hardened)?-[0-9]+\.[0-9]+-RELEASE-[0-9]+\.zip$/)' "${REAL_SUMS}")"
assert_eq "every line is '<sha256>  takserver-docker[-hardened]-<version>.zip'" "${BAD}" ""
DUP="$(awk '$1 !~ /^#/ && NF == 2 {print $2}' "${REAL_SUMS}" | sort | uniq -d)"
assert_eq "no file name twice" "${DUP}" ""
# cdk.json versions are what the build looks for: each must be pinned, in one of the two name forms
for v in $(grep -o '"version": "[0-9][^"]*RELEASE[^"]*"' "${REPO_ROOT}/cdk.json" | cut -d'"' -f4 | sort -u); do
  n="$(awk -v a="takserver-docker-${v}.zip" -v b="takserver-docker-hardened-${v}.zip" '$1 !~ /^#/ && ($2 == a || $2 == b)' "${REAL_SUMS}" | wc -l)"
  assert_eq "cdk.json takserver.version ${v} has a pinned SHA-256" "${n}" "1"
done

echo
echo "${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 ]]
