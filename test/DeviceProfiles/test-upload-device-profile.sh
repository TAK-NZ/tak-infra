#!/bin/bash
# Tests for scripts/deviceprofiles/upload-device-profile.sh: the update server address that is filled into the files of a
# profile, and that a file with the placeholder never goes up without it. A stub `curl` stands in for TAK Server and records
# what is uploaded. Needs bash, jq and coreutils.
# Run from the repository root:  test/DeviceProfiles/test-upload-device-profile.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UPLOAD="${REPO_ROOT}/scripts/deviceprofiles/upload-device-profile.sh"
ENROLL_PREF="${REPO_ROOT}/scripts/deviceprofiles/standard-settings/enrollment_config.pref"
CONNECT_PREF="${REPO_ROOT}/scripts/deviceprofiles/standard-settings/connection_config.pref"
UNENROLL_PREF="${REPO_ROOT}/scripts/deviceprofiles/unenrollment/unenrollment_config.pref"
WORK="$(mktemp -d)"
trap 'find "${WORK}" -delete 2> /dev/null' EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
assert_contains() { [[ "$2" == *"$3"* ]] && pass "$1" || fail "$1" "expected to contain '$3', got '$2'"; }
assert_not_contains() { [[ "$2" != *"$3"* ]] && pass "$1" || fail "$1" "must not contain '$3'"; }
# --- stub curl ---------------------------------------------------------------------------------
mkdir -p "${WORK}/bin" "${WORK}/log" "${WORK}/uploaded"
cat > "${WORK}/bin/curl" <<'EOF'
#!/bin/bash
# Answers the Device Profile API the way TAK Server does, and keeps every uploaded body under $STUB_UPLOADS.
method=GET; url=""; want_code=false; data=""; fname=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[$i]}" in
    -X) method="${args[$((i + 1))]}" ;;
    -w) want_code=true ;;
    --data-binary) data="${args[$((i + 1))]}" ;;
    http*) url="${args[$i]}" ;;
  esac
done
echo "${method} ${url}" >> "${STUB_LOG}/curl.log"
if [[ "${method}" == PUT && "${url}" == *"/file?filename="* ]]; then
  fname="${url##*filename=}"
  [[ "${data}" == @* ]] && cp "${data#@}" "${STUB_UPLOADS}/${fname}"
fi
code=200
if ${want_code}; then printf '%s' "${code}"; exit 0; fi
case "${method} ${url}" in
  "GET "*"/files") echo '{"data":[]}' ;;
  "GET "*) echo '{"data":{"name":"p","type":"Enrollment","groups":[]}}' ;;
esac
exit 0
EOF
chmod +x "${WORK}/bin/curl"
export STUB_LOG="${WORK}/log" STUB_UPLOADS="${WORK}/uploaded"
mkdir -p "${WORK}/tmp"
upload() { TMPDIR="${WORK}/tmp" PATH="${WORK}/bin:${PATH}" "${UPLOAD}" --server https://tak.demo.tak.nz:8443 --cert "${WORK}/c.pem" --key "${WORK}/k.key" --profile P "$@"; }
touch "${WORK}/c.pem" "${WORK}/k.key"
URL=https://ops.demo.tak.nz:8443/update
is_xml() { command -v xmllint > /dev/null && { xmllint --noout "$1" 2>&1 && echo valid || echo invalid; } || echo skipped; }
echo "== the shipped enrollment_config.pref (applied once, at enrollment: defaults and enforced settings)"
xml_ok="$(is_xml "${ENROLL_PREF}")"
[[ "${xml_ok}" == valid || "${xml_ok}" == skipped ]] && pass "enrollment_config.pref is well-formed XML (${xml_ok})" || fail "enrollment_config.pref is well-formed XML" "${xml_ok}"
content="$(cat "${ENROLL_PREF}")"
assert_contains "it enables the update server" "${content}" '<entry key="appMgmtEnableUpdateServer" class="class java.lang.Boolean">true</entry>'
assert_contains "it sets the address from the placeholder" "${content}" '<entry key="atakUpdateServerUrl" class="class java.lang.String">@UPDATE_SERVER_URL@</entry>'
assert_contains "it turns on Auto Sync" "${content}" '<entry key="repoStartupSync" class="class java.lang.Boolean">true</entry>'
assert_contains "it shows coordinates as Decimal Degrees" "${content}" '<entry key="coord_display_pref" class="class java.lang.String">DD</entry>'
assert_contains "it disables EUD Link" "${content}" '<entry key="eud_api_disable_option" class="class java.lang.Boolean">true</entry>'
# every preference entry is in the block ATAK reads as its default preferences or its civilian preferences
assert_eq "eud_api_disable_option is in com.atakmap.app_preferences" "$(awk '/<preference /{blk=$0} /eud_api_disable_option/{print blk}' "${ENROLL_PREF}" | grep -c 'name="com.atakmap.app_preferences"')" "1"
echo "== the shipped connection_config.pref (applied again whenever the profile changes: only the enforced settings)"
xml_ok="$(is_xml "${CONNECT_PREF}")"
[[ "${xml_ok}" == valid || "${xml_ok}" == skipped ]] && pass "connection_config.pref is well-formed XML (${xml_ok})" || fail "connection_config.pref is well-formed XML" "${xml_ok}"
connect="$(cat "${CONNECT_PREF}")"
assert_contains "ATAK accepts it as a pref file (<preferences)" "${connect}" "<preferences"
assert_contains "ATAK accepts it as a pref file (<entry key)" "${connect}" "<entry key"
assert_contains "it has the placeholder for the update server address" "${connect}" '<entry key="atakUpdateServerUrl" class="class java.lang.String">@UPDATE_SERVER_URL@</entry>'
entries_of() { grep -o '<entry key="[^"]*" class="[^"]*">[^<]*</entry>' "$1" | sort; }
only_in_connection="$(comm -13 <(entries_of "${ENROLL_PREF}") <(entries_of "${CONNECT_PREF}"))"
assert_eq "every setting of the connection file is in the enrollment file with the same value" "${only_in_connection}" ""
for k in deviceProfileEnableOnConnect appMgmtEnableUpdateServer atakUpdateServerUrl eud_api_disable_option; do
  assert_contains "the connection file enforces ${k}" "${connect}" "<entry key=\"${k}\""
done
# a default that a user may change must not come back with every change of the Connection profile
for k in alt_unit_pref speed_unit_pref rab_rng_units_pref rab_north_ref_pref coord_display_pref MobileLayerSelectionAdapter.selected atakRoleType maxTransferSize displayServerConnectionWidget repoStartupSync; do
  assert_not_contains "the connection file leaves the default ${k} alone" "${connect}" "key=\"${k}\""
done
echo "== the identity lock and the unenrollment file"
assert_contains "the setting that is locked is on: an enrolled device only asks for the Connection profile with it" "${content}" '<entry key="deviceProfileEnableOnConnect" class="class java.lang.Boolean">true</entry>'
lock_keys="locationCallsign locationTeam atakRoleTypeAction deviceProfileEnableOnConnect"
for f in "${ENROLL_PREF}" "${CONNECT_PREF}"; do
  fname="$(basename "${f}")"
  for k in ${lock_keys}; do
    # the role is the user's to set: false, not left out, because ATAK keeps the flag of an earlier profile
    want=true; [[ "${k}" == atakRoleTypeAction ]] && want=false
    assert_contains "${fname} sets the lock of ${k} to ${want}" "$(cat "${f}")" "<entry key=\"disablePreferenceItem_${k}\" class=\"class java.lang.Boolean\">${want}</entry>"
    assert_eq "${fname} has no hide flag for ${k}" "$(grep -c "hidePreferenceItem_${k}" "${f}")" "0"
  done
  assert_eq "the four lock flags of ${fname} are in com.atakmap.app_preferences, the store ATAK reads them from" "$(awk '/<preference /{blk=$0} /disablePreferenceItem_/{print blk}' "${f}" | grep -c 'name="com.atakmap.app_preferences"')" "4"
done
xml_ok="$(is_xml "${UNENROLL_PREF}")"
[[ "${xml_ok}" == valid || "${xml_ok}" == skipped ]] && pass "unenrollment_config.pref is well-formed XML (${xml_ok})" || fail "unenrollment_config.pref is well-formed XML" "${xml_ok}"
unenroll="$(cat "${UNENROLL_PREF}")"
assert_contains "ATAK accepts it as a pref file (<preferences)" "${unenroll}" "<preferences"
assert_contains "ATAK accepts it as a pref file (<entry key)" "${unenroll}" "<entry key"
for k in ${lock_keys}; do
  assert_contains "unenrollment unlocks ${k}" "${unenroll}" "<entry key=\"disablePreferenceItem_${k}\" class=\"class java.lang.Boolean\">false</entry>"
done
# every lock in the two settings files has its unlock, and the unenrollment file holds nothing else
locks_in_enroll="$(grep -o 'key="disablePreferenceItem_[A-Za-z]*"' "${ENROLL_PREF}" | sort | tr '\n' ' ')"
locks_in_connect="$(grep -o 'key="disablePreferenceItem_[A-Za-z]*"' "${CONNECT_PREF}" | sort | tr '\n' ' ')"
keys_in_unenroll="$(grep -o '<entry key="[^"]*"' "${UNENROLL_PREF}" | sed 's/<entry //' | sort | tr '\n' ' ')"
assert_eq "both settings files set the same lock flags" "${locks_in_connect}" "${locks_in_enroll}"
assert_eq "the unenrollment file unlocks every flag that the settings files set" "${keys_in_unenroll}" "${locks_in_enroll}"
assert_eq "standard-settings holds the role file, the two settings files and nothing else, never the unenrollment file (it would unlock everyone)" "$(ls "$(dirname "${ENROLL_PREF}")" | tr '\n' ' ')" "cims-roles.json connection_config.pref enrollment_config.pref "
assert_not_contains "the unenrollment file has no placeholder to fill in" "${unenroll}" "@"
find "${STUB_UPLOADS}" -type f -delete
upload --update-server-url "https://ops.demo.tak.nz:8443/update" "${ENROLL_PREF}" > /dev/null 2>&1
assert_eq "pushing enrollment_config.pref uploads that file only" "$(ls "${STUB_UPLOADS}" | tr '\n' ' ')" "enrollment_config.pref "
find "${STUB_UPLOADS}" -type f -delete
upload --update-server-url "https://ops.demo.tak.nz:8443/update" "${CONNECT_PREF}" > /dev/null 2>&1
assert_contains "the connection file gets the address too" "$(cat "${STUB_UPLOADS}/connection_config.pref")" ">https://ops.demo.tak.nz:8443/update</entry>"
assert_not_contains "and no placeholder is left in it" "$(cat "${STUB_UPLOADS}/connection_config.pref")" "@UPDATE_SERVER_URL@"
find "${STUB_UPLOADS}" -type f -delete
echo "== the address is filled in"
out="$(upload --update-server-url "${URL}" "${ENROLL_PREF}" 2>&1)"; rc=$?
assert_eq "exit 0" "${rc}" "0"
sent="$(cat "${STUB_UPLOADS}/enrollment_config.pref")"
assert_contains "the uploaded file has the address" "${sent}" ">${URL}</entry>"
assert_not_contains "no placeholder is left" "${sent}" "@UPDATE_SERVER_URL@"
assert_contains "the other settings are untouched" "${sent}" '<entry key="maxTransferSize"'
assert_eq "the file keeps its name" "$(ls "${STUB_UPLOADS}")" "enrollment_config.pref"
assert_contains "the output names the address" "${out}" "Update server: ${URL}"
assert_contains "the file in the repository is not changed" "$(cat "${ENROLL_PREF}")" "@UPDATE_SERVER_URL@"
assert_eq "no rendered copy is left in the temp directory" "$(find "${WORK}/tmp" -mindepth 1 | wc -l | tr -d ' ')" "0"
echo "== a file with the placeholder is refused without an address"
rm_uploads() { find "${STUB_UPLOADS}" -type f -delete; : > "${STUB_LOG}/curl.log"; }
rm_uploads
out="$(upload "${ENROLL_PREF}" 2>&1)"; rc=$?
assert_eq "exit 1" "${rc}" "1"
assert_contains "it says what to give" "${out}" "--update-server-url"
assert_eq "nothing was uploaded" "$(find "${STUB_UPLOADS}" -type f | wc -l | tr -d ' ')" "0"
assert_eq "TAK Server was not called" "$(wc -l < "${STUB_LOG}/curl.log" | tr -d ' ')" "0"
echo "== bad addresses are refused"
for bad in "http://ops.demo.tak.nz:8443/update" "https://ops.demo.tak.nz:8443/update?x=1&y=2" "https://ops demo/update" "ops.demo.tak.nz:8443/update" 'https://ops.demo.tak.nz/u|pdate' ""; do
  rm_uploads
  out="$(upload --update-server-url "${bad}" "${ENROLL_PREF}" 2>&1)"; rc=$?
  assert_eq "refused: '${bad}'" "${rc}" "1"
  assert_eq "nothing uploaded for '${bad}'" "$(find "${STUB_UPLOADS}" -type f | wc -l | tr -d ' ')" "0"
done
echo "== files without the placeholder"
printf '<preferences/>\n' > "${WORK}/other.pref"
rm_uploads
out="$(upload "${WORK}/other.pref" 2>&1)"; rc=$?
assert_eq "an ordinary file uploads as before, without the option" "${rc}" "0"
assert_eq "its content is unchanged" "$(cat "${STUB_UPLOADS}/other.pref")" "<preferences/>"
rm_uploads
out="$(upload --update-server-url "${URL}" "${WORK}/other.pref" 2>&1)"; rc=$?
assert_eq "an address nobody uses still uploads" "${rc}" "0"
assert_contains "and is reported" "${out}" "no file to upload contains @UPDATE_SERVER_URL@"
echo "== several files, only the one with the placeholder changes"
rm_uploads
upload --update-server-url "${URL}" "${ENROLL_PREF}" "${WORK}/other.pref" > /dev/null 2>&1
assert_eq "both are uploaded" "$(ls "${STUB_UPLOADS}" | sort | tr '\n' ' ')" "enrollment_config.pref other.pref "
assert_contains "the placeholder one has the address" "$(cat "${STUB_UPLOADS}/enrollment_config.pref")" ">${URL}</entry>"
assert_eq "the other is unchanged" "$(cat "${STUB_UPLOADS}/other.pref")" "<preferences/>"
echo
echo "passed: ${PASS}, failed: ${FAIL}"
[[ "${FAIL}" -eq 0 ]]
