#!/bin/bash
# Tests for scripts/deviceprofiles/push-device-profiles.sh and generate-config-pref.sh: finding an environment, the account
# check, unpacking the admin p12 (a real one, made here), pushing to both profiles, and what happens when something does not
# fit. Stub `aws` and `curl` stand in for AWS and TAK Server and record what they are asked. Needs bash, jq, openssl, coreutils.
# Run from the repository root:  test/DeviceProfiles/test-push-device-profiles.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DP="${REPO_ROOT}/scripts/deviceprofiles"
PUSH="${DP}/push-device-profiles.sh"
GEN="${DP}/generate-config-pref.sh"
WORK="$(mktemp -d)"
trap 'find "${WORK}" -type f -delete 2> /dev/null; find "${WORK}" -depth -type d -delete 2> /dev/null' EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
assert_contains() { [[ "$2" == *"$3"* ]] && pass "$1" || fail "$1" "expected to contain '$3', got '$2'"; }
assert_not_contains() { [[ "$2" != *"$3"* ]] && pass "$1" || fail "$1" "must not contain '$3'"; }

# --- a real admin p12 with a CA chain -----------------------------------------------------------------------------
PKI="${WORK}/pki"; mkdir -p "${PKI}"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/O=TAK.NZ/CN=Test Root CA" -days 2 \
  -keyout "${PKI}/ca.key" -out "${PKI}/ca.pem" 2> /dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj "/O=TAK.NZ/CN=admin" \
  -keyout "${PKI}/admin.key" -out "${PKI}/admin.csr" 2> /dev/null
openssl x509 -req -in "${PKI}/admin.csr" -CA "${PKI}/ca.pem" -CAkey "${PKI}/ca.key" -CAcreateserial -days 2 -out "${PKI}/admin.pem" 2> /dev/null
mkp12() { openssl pkcs12 -export -inkey "${PKI}/admin.key" -in "${PKI}/admin.pem" -certfile "${PKI}/ca.pem" -passout "pass:$1" "${@:2}" 2> /dev/null | base64 -w0; }
export P12_MODERN_SECRET="s3cret-pass" P12_B64_FILE="${WORK}/p12.b64"
mkp12 "${P12_MODERN_SECRET}" > "${P12_B64_FILE}"
mkp12 atakatak > "${WORK}/p12-default.b64"

# --- stub aws ------------------------------------------------------------------------------------------------------
mkdir -p "${WORK}/bin" "${WORK}/log" "${WORK}/tmp"
cat > "${WORK}/bin/aws" <<'EOS'
#!/bin/bash
echo "profile=${AWS_PROFILE:-} region=${AWS_REGION:-} $*" >> "${STUB_LOG}/aws.log"
case "$*" in
  *"sts get-caller-identity"*) [[ -n "${STUB_NO_CREDS:-}" ]] && exit 255; echo "${STUB_ACCOUNT:-453572736517}" ;;
  *"describe-stacks"*)
    [[ -n "${STUB_NO_STACK:-}" ]] && exit 254
    case "$*" in
      *"'TakServerUrl'"*) echo "https://tak.test.tak.nz:8443" ;;
      *"'TakServiceUrl'"*) echo "${STUB_SERVICE_URL:-https://ops.test.tak.nz}" ;;
      *) echo None ;;
    esac ;;
  *"get-secret-value"*"Keystore-Pass"*) [[ -n "${STUB_NO_PASS_SECRET:-}" ]] && exit 254; echo "${P12_MODERN_SECRET}" ;;
  *"get-secret-value"*"Admin-Cert"*) cat "${STUB_P12_FILE:-${P12_B64_FILE}}" ;;
  *) exit 1 ;;
esac
EOS
# --- stub curl: the Device Profile API, with a list of profiles that a test sets in $STUB_LIST ----------------------
cat > "${WORK}/bin/curl" <<'EOS'
#!/bin/bash
method=GET; url=""; want_code=false; data=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[$i]}" in
    -X) method="${args[$((i + 1))]}" ;;
    -w) want_code=true ;;
    --data|--data-binary) data="${args[$((i + 1))]}" ;;
    --cacert) cacert="${args[$((i + 1))]}" ;;
    http*) url="${args[$i]}" ;;
  esac
done
[[ -n "${STUB_STRICT_HOST:-}" && "${url}" != https://takserver:* ]] && { echo "curl: (60) SSL: no alternative certificate subject name matches target host name" >&2; exit 60; }
echo "${method} ${url}" >> "${STUB_LOG}/curl.log"
[[ -n "${cacert:-}" && -s "${cacert}" ]] && echo ca-ok >> "${STUB_LOG}/ca.log"
if [[ "${method}" == PUT && "${url}" == *"/file?filename="* && "${data}" == @* ]]; then
  fname="${url##*filename=}"
  n="${url#*profile/}"; n="${n%%/*}"; cp "${data#@}" "${STUB_UPLOADS}/${n}.${fname}"
fi
if [[ "${method}" == PUT && "${url}" != *"/file"* ]]; then echo "${data}" >> "${STUB_LOG}/meta.log"; fi
if ${want_code}; then printf '200'; exit 0; fi
case "${method} ${url}" in
  "GET "*"/files") echo '{"data":[]}' ;;
  "GET "*"/Marti/api/device/profile") echo "${STUB_LIST:-{\"data\":[]\}}" ;;
  "GET "*) echo '{"data":{"name":"p","type":"Enrollment","groups":["Kept Group"]}}' ;;
esac
exit 0
EOS
chmod +x "${WORK}/bin/aws" "${WORK}/bin/curl"
export STUB_LOG="${WORK}/log" STUB_UPLOADS="${WORK}/uploaded"; mkdir -p "${STUB_UPLOADS}"
reset_logs() { find "${STUB_LOG}" "${STUB_UPLOADS}" -type f -delete; unset STUB_ACCOUNT STUB_NO_CREDS STUB_NO_STACK STUB_NO_PASS_SECRET STUB_STRICT_HOST STUB_P12_FILE STUB_SERVICE_URL; export STUB_LIST='{"data":[]}'; }
run() { TMPDIR="${WORK}/tmp" PATH="${WORK}/bin:${PATH}" "$@" < /dev/null 2>&1; }
count() { if [[ -f "$2" ]]; then grep -c -- "$1" "$2" || true; else echo 0; fi; }
ENROLL_PREF="${DP}/standard-settings/enrollment_config.pref"
CONNECT_PREF="${DP}/standard-settings/connection_config.pref"

echo "== generate-config-pref.sh"
reset_logs
out="$(run "${GEN}" --update-server-url https://ops.example.nz:8443/update --profile enrollment --out "${WORK}/c1.pref")"; rc=$?
assert_eq "exit 0 with an address" "${rc}" "0"
assert_contains "the file has the address" "$(cat "${WORK}/c1.pref")" ">https://ops.example.nz:8443/update</entry>"
assert_not_contains "no placeholder is left" "$(cat "${WORK}/c1.pref")" "@UPDATE_SERVER_URL@"
assert_eq "the aws CLI is not used" "$(count . "${STUB_LOG}/aws.log")" "0"
assert_eq "to stdout with --out -" "$(run "${GEN}" --update-server-url https://ops.example.nz:8443/update --profile enrollment --out - | grep -c 'https://ops.example.nz:8443/update')" "1"
reset_logs
run "${GEN}" --env test --profile enrollment --out "${WORK}/c2.pref" > /dev/null; rc=$?
assert_eq "exit 0 with --env" "${rc}" "0"
assert_contains "the address is the host of TakServiceUrl, port 8443" "$(cat "${WORK}/c2.pref")" ">https://ops.test.tak.nz:8443/update</entry>"
assert_contains "the AWS profile and region of the environment are used" "$(cat "${STUB_LOG}/aws.log")" "profile=default region=us-west-2"
reset_logs; out="$(run "${GEN}" --env demo --profile enrollment --out "${WORK}/c3.pref")"
assert_contains "demo uses its profile and region" "$(cat "${STUB_LOG}/aws.log")" "profile=tak-nz-demo region=ap-southeast-2"
assert_contains "the account is checked, demo is not the stub account" "${out}" "is account 648332710556, but profile 'tak-nz-demo' is account 453572736517"
for bad in "http://ops.example.nz/update" "https://ops example/update" "https://x.nz/u|pdate"; do
  run "${GEN}" --update-server-url "${bad}" --profile enrollment --out "${WORK}/bad.pref" > /dev/null; assert_eq "refused: '${bad}'" "$?" "1"
done
assert_eq "nothing written for a bad address" "$([[ -e "${WORK}/bad.pref" ]] && echo yes || echo no)" "no"
out="$(run "${GEN}" --env nowhere --profile enrollment --out "${WORK}/n.pref")"; rc=$?
assert_eq "an unknown environment is refused" "${rc}" "1"; assert_contains "and names the known ones" "${out}" "known: demo, test"
run "${GEN}" > /dev/null; assert_eq "no arguments is refused" "$?" "1"
run "${GEN}" --env test --update-server-url https://a.nz/u > /dev/null; assert_eq "--env with an address is refused" "$?" "1"
assert_eq "the templates in the repository are not changed" "$(grep -c '@UPDATE_SERVER_URL@' "${ENROLL_PREF}")$(grep -c '@UPDATE_SERVER_URL@' "${CONNECT_PREF}")" "11"
echo "== generate-config-pref.sh: both files without --profile, one with it"
reset_logs
mkdir -p "${WORK}/gen"
(cd "${WORK}/gen" && TMPDIR="${WORK}/tmp" PATH="${WORK}/bin:${PATH}" "${GEN}" --update-server-url https://ops.example.nz:8443/update > /dev/null 2>&1); rc=$?
assert_eq "exit 0" "${rc}" "0"
assert_eq "without --profile both files are written, in the current folder" "$(ls "${WORK}/gen" | tr '\n' ' ')" "connection_config.pref enrollment_config.pref "
assert_contains "the enrollment file has the defaults" "$(cat "${WORK}/gen/enrollment_config.pref")" 'key="coord_display_pref"'
assert_not_contains "the connection file has none of them" "$(cat "${WORK}/gen/connection_config.pref")" 'key="coord_display_pref"'
for f in enrollment_config.pref connection_config.pref; do
  assert_contains "${f} has the address" "$(cat "${WORK}/gen/${f}")" ">https://ops.example.nz:8443/update</entry>"
  assert_not_contains "${f} has no placeholder left" "$(cat "${WORK}/gen/${f}")" "@UPDATE_SERVER_URL@"
done
mkdir -p "${WORK}/gen2"
out="$(run "${GEN}" --update-server-url https://ops.example.nz:8443/update --out-dir "${WORK}/gen2")"; rc=$?
assert_eq "--out-dir writes both files there" "$(ls "${WORK}/gen2" | tr '\n' ' ')" "connection_config.pref enrollment_config.pref "
assert_contains "and says what it wrote" "${out}" "Wrote ${WORK}/gen2/connection_config.pref (connection"
find "${WORK}/gen3" -delete 2> /dev/null; mkdir -p "${WORK}/gen3"
run "${GEN}" --update-server-url https://ops.example.nz:8443/update --profile connection --out-dir "${WORK}/gen3" > /dev/null
assert_eq "--profile connection writes only connection_config.pref" "$(ls "${WORK}/gen3" | tr '\n' ' ')" "connection_config.pref "
find "${WORK}/gen4" -delete 2> /dev/null; mkdir -p "${WORK}/gen4"
run "${GEN}" --update-server-url https://ops.example.nz:8443/update --profile enrollment --out-dir "${WORK}/gen4" > /dev/null
assert_eq "--profile enrollment writes only enrollment_config.pref" "$(ls "${WORK}/gen4" | tr '\n' ' ')" "enrollment_config.pref "
out="$(run "${GEN}" --update-server-url https://ops.example.nz:8443/update --out "${WORK}/x.pref")"; rc=$?
assert_eq "--out without --profile is refused: it names one file" "${rc}" "1"; assert_contains "and points to --out-dir" "${out}" "--out-dir"
assert_eq "nothing was written for it" "$([[ -e "${WORK}/x.pref" ]] && echo yes || echo no)" "no"
out="$(run "${GEN}" --update-server-url https://ops.example.nz:8443/update --profile both --out-dir "${WORK}/gen2")"; rc=$?
assert_eq "an unknown --profile is refused" "${rc}" "1"; assert_contains "and says that without it both are written" "${out}" "without it both files are written"
run "${GEN}" --update-server-url https://ops.example.nz:8443/update --profile connection --out "${WORK}/x.pref" --out-dir "${WORK}/gen2" > /dev/null; assert_eq "--out and --out-dir together are refused" "$?" "1"
run "${GEN}" --update-server-url https://ops.example.nz:8443/update --out-dir "${WORK}/nowhere" > /dev/null; assert_eq "a missing folder is refused" "$?" "1"
reset_logs
run "${GEN}" --env test --out-dir "${WORK}/gen2" > /dev/null
assert_contains "with --env both files get the address of the stack" "$(cat "${WORK}/gen2/connection_config.pref")$(cat "${WORK}/gen2/enrollment_config.pref")" ">https://ops.test.tak.nz:8443/update</entry>"
assert_eq "the stack is asked once for both files" "$(count describe-stacks "${STUB_LOG}/aws.log")" "1"
echo "== push: dry run"
reset_logs
out="$(run "${PUSH}" --env test --dry-run)"; rc=$?
assert_eq "exit 0" "${rc}" "0"
assert_contains "it shows the account" "${out}" "453572736517 (profile default, region us-west-2)"
assert_contains "it shows the server" "${out}" "https://tak.test.tak.nz:8443"
assert_contains "it shows the update server" "${out}" "https://ops.test.tak.nz:8443/update"
assert_contains "it names the Enrollment profile" "${out}" "TAK-NZ-Enrollment (will be created"
assert_contains "it names the Connection profile" "${out}" "TAK-NZ-Connection (will be created"
assert_contains "it changes nothing" "${out}" "Dry run: nothing was changed."
assert_eq "only the profile list was read" "$(cat "${STUB_LOG}/curl.log")" "GET https://tak.test.tak.nz:8443/Marti/api/device/profile"
assert_eq "the server was verified with the CA of the p12" "$(count ca-ok "${STUB_LOG}/ca.log")" "1"
assert_eq "no key material is left in the temp directory" "$(find "${WORK}/tmp" -mindepth 1 | wc -l | tr -d ' ')" "0"

echo "== push: both profiles"
reset_logs
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "exit 0" "${rc}" "0"
assert_eq "Enrollment is created" "$(count 'POST .*/profile/TAK-NZ-Enrollment$' "${STUB_LOG}/curl.log")" "1"
assert_eq "Connection is created" "$(count 'POST .*/profile/TAK-NZ-Connection$' "${STUB_LOG}/curl.log")" "1"
assert_eq "the types are set" "$(jq -r '.type' "${STUB_LOG}/meta.log" | tr '\n' ' ')" "Enrollment Connection "
assert_eq "new profiles apply to all groups" "$(jq -r '.groups[0]' "${STUB_LOG}/meta.log" | sort -u)" "APPLY_TO_ALL_GROUPS"
assert_contains "enrollment_config.pref goes to Enrollment with the address" "$(cat "${STUB_UPLOADS}/TAK-NZ-Enrollment.enrollment_config.pref")" ">https://ops.test.tak.nz:8443/update</entry>"
assert_contains "connection_config.pref goes to Connection with the address" "$(cat "${STUB_UPLOADS}/TAK-NZ-Connection.connection_config.pref")" ">https://ops.test.tak.nz:8443/update</entry>"
assert_contains "the Enrollment profile gets the defaults" "$(cat "${STUB_UPLOADS}/TAK-NZ-Enrollment.enrollment_config.pref")" 'key="coord_display_pref"'
assert_not_contains "the Connection profile does not: they would come back with every change of the profile" "$(cat "${STUB_UPLOADS}/TAK-NZ-Connection.connection_config.pref")" 'key="coord_display_pref"'
assert_not_contains "no placeholder is left in the Connection file" "$(cat "${STUB_UPLOADS}/TAK-NZ-Connection.connection_config.pref")" "@UPDATE_SERVER_URL@"
assert_eq "each profile gets its own settings file and the role file, and nothing else" "$(grep -o 'profile/TAK-NZ-[A-Za-z]*/file?filename=[^ ]*' "${STUB_LOG}/curl.log" | sort -u | tr '\n' ' ')" "profile/TAK-NZ-Connection/file?filename=cims-roles.json profile/TAK-NZ-Connection/file?filename=connection_config.pref profile/TAK-NZ-Enrollment/file?filename=cims-roles.json profile/TAK-NZ-Enrollment/file?filename=enrollment_config.pref "
for p in Enrollment Connection; do
  assert_eq "the role file goes to ${p} unchanged" "$(cat "${STUB_UPLOADS}/TAK-NZ-${p}.cims-roles.json")" "$(cat "${DP}/standard-settings/cims-roles.json")"
done
assert_not_contains "the unenrollment file never goes to a profile" "$(cat "${STUB_LOG}/curl.log")" "unenrollment"
assert_contains "it names both files" "${out}" "Enrollment file: enrollment_config.pref"
assert_contains "and the role file" "${out}" "cims-roles.json (both profiles)"
assert_contains "it says when enrolled devices get the Connection profile" "${out}" "Connection profile the next time ATAK is started, if \"Apply TAK Server profile updates\" is on."
assert_eq "no key material is left in the temp directory" "$(find "${WORK}/tmp" -mindepth 1 | wc -l | tr -d ' ')" "0"

echo "== push: profiles that exist keep their groups"
reset_logs
export STUB_LIST='{"data":[{"name":"TAK-NZ-Enrollment","type":"Enrollment"},{"name":"TAK-NZ-Connection","type":"Connection"},{"name":"Other","type":"Connection"}]}'
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "exit 0" "${rc}" "0"
assert_contains "it says so" "${out}" "TAK-NZ-Connection (exists, groups are kept)"
assert_eq "the groups of the profile are sent back as they were" "$(jq -r '.groups[0]' "${STUB_LOG}/meta.log" | sort -u)" "Kept Group"
assert_eq "other profiles are not touched" "$(count 'Other' "${STUB_LOG}/curl.log")" "0"
echo "== push: names and files can be chosen"
reset_logs; printf '<preferences/>\n' > "${WORK}/extra.pref"
out="$(run "${PUSH}" --env test --yes --enrollment-profile E1 --connection-profile C1 "${WORK}/extra.pref")"; rc=$?
assert_eq "exit 0" "${rc}" "0"
assert_eq "the chosen names are used" "$(count 'POST .*/profile/E1$' "${STUB_LOG}/curl.log")$(count 'POST .*/profile/C1$' "${STUB_LOG}/curl.log")" "11"
assert_eq "an extra file goes to both profiles" "$(cat "${STUB_UPLOADS}/E1.extra.pref")$(cat "${STUB_UPLOADS}/C1.extra.pref")" "<preferences/><preferences/>"
assert_eq "besides the standard file of each and the role file" "$(ls "${STUB_UPLOADS}" | tr '\n' ' ')" "C1.cims-roles.json C1.connection_config.pref C1.extra.pref E1.cims-roles.json E1.enrollment_config.pref E1.extra.pref "

echo "== push: things that do not fit"
reset_logs
out="$(run "${PUSH}" --env test --yes --update-server-url http://x.nz/u)"; rc=$?
assert_eq "a bad address is refused" "${rc}" "1"
reset_logs; STUB_ACCOUNT=111111111111; export STUB_ACCOUNT
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "the wrong AWS account stops it" "${rc}" "1"
assert_contains "and says why" "${out}" "is account 453572736517, but profile 'default' is account 111111111111"
assert_eq "TAK Server was not called" "$(count . "${STUB_LOG}/curl.log")" "0"
reset_logs; STUB_NO_CREDS=1; export STUB_NO_CREDS
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "no AWS login is refused" "${rc}" "1"; assert_contains "with a hint" "${out}" "no working credentials"
reset_logs; STUB_NO_STACK=1; export STUB_NO_STACK
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "a missing stack is refused" "${rc}" "1"; assert_contains "and names it" "${out}" "stack 'TAK-Demo-TakInfra' not found in us-west-2"
reset_logs
export STUB_LIST='{"data":[{"name":"TAK-NZ-Connection","type":"Tool"}]}'
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "a profile of the other type is refused" "${rc}" "1"; assert_contains "and says so" "${out}" "exists with type Tool, not Connection"
assert_eq "nothing was changed" "$(count 'POST\|PUT' "${STUB_LOG}/curl.log")" "0"
reset_logs
out="$(run "${PUSH}" --env test)"; rc=$?
assert_eq "without --yes and without a terminal it asks nothing and stops" "${rc}" "1"; assert_contains "and says why" "${out}" "add --yes"
assert_eq "nothing was changed" "$(count 'POST\|PUT' "${STUB_LOG}/curl.log")" "0"
run "${PUSH}" > /dev/null; assert_eq "no environment is refused" "$?" "1"
run "${PUSH}" --env test --enrollment-profile X --connection-profile X > /dev/null; assert_eq "the same name for both is refused" "$?" "1"

echo "== push: a stack with the PKI of TAK Server's own scripts"
reset_logs; STUB_NO_PASS_SECRET=1; STUB_P12_FILE="${WORK}/p12-default.b64"; export STUB_NO_PASS_SECRET STUB_P12_FILE
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "no Keystore-Pass secret: TAK's default passphrase opens the p12" "${rc}" "0"
reset_logs; STUB_P12_FILE="${WORK}/p12-default.b64"; export STUB_P12_FILE
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "the secret is wrong for the p12 (still the default): the default is tried next" "${rc}" "0"
reset_logs; printf 'not a p12' | base64 -w0 > "${WORK}/bad.b64"; STUB_P12_FILE="${WORK}/bad.b64"; export STUB_P12_FILE
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "a p12 that opens with neither is refused" "${rc}" "1"; assert_contains "and says so" "${out}" "cannot open the admin p12"
reset_logs; STUB_STRICT_HOST=1; export STUB_STRICT_HOST
out="$(run "${PUSH}" --env test --yes)"; rc=$?
assert_eq "a server certificate that only names takserver works" "${rc}" "0"
assert_contains "and the output says it" "${out}" "verified under that name"
assert_contains "the calls go to takserver" "$(cat "${STUB_LOG}/curl.log")" "POST https://takserver:8443/Marti/api/device/profile/TAK-NZ-Enrollment"

echo "== push: --stack"
reset_logs
out="$(run "${PUSH}" --stack My-Stack --region eu-west-1 --aws-profile mine --dry-run)"; rc=$?
assert_eq "exit 0" "${rc}" "0"
assert_contains "profile and region come from the options" "$(cat "${STUB_LOG}/aws.log")" "profile=mine region=eu-west-1"
assert_contains "the stack is the one given" "$(cat "${STUB_LOG}/aws.log")" "--stack-name My-Stack"
run "${PUSH}" --stack My-Stack --dry-run > /dev/null; assert_eq "--stack without --region is refused" "$?" "1"
echo
echo "passed: ${PASS}, failed: ${FAIL}"
[[ "${FAIL}" -eq 0 ]]
