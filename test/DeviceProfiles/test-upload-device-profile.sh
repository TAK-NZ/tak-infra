#!/bin/bash
# Tests for scripts/deviceprofiles/upload-device-profile.sh: the update server address that is filled into the files of a
# profile, and that a file with the placeholder never goes up without it. A stub `curl` stands in for TAK Server and records
# what is uploaded. Needs bash, jq and coreutils.
# Run from the repository root:  test/DeviceProfiles/test-upload-device-profile.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UPLOAD="${REPO_ROOT}/scripts/deviceprofiles/upload-device-profile.sh"
CONFIG_PREF="${REPO_ROOT}/scripts/deviceprofiles/standard-settings/config.pref"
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
echo "== the shipped config.pref"
xml_ok="$(command -v xmllint > /dev/null && xmllint --noout "${CONFIG_PREF}" 2>&1 && echo valid || echo "$(command -v xmllint > /dev/null && echo invalid || echo skipped)")"
[[ "${xml_ok}" == valid || "${xml_ok}" == skipped ]] && pass "config.pref is well-formed XML (${xml_ok})" || fail "config.pref is well-formed XML" "${xml_ok}"
content="$(cat "${CONFIG_PREF}")"
assert_contains "it enables the update server" "${content}" '<entry key="appMgmtEnableUpdateServer" class="class java.lang.Boolean">true</entry>'
assert_contains "it sets the address from the placeholder" "${content}" '<entry key="atakUpdateServerUrl" class="class java.lang.String">@UPDATE_SERVER_URL@</entry>'
assert_contains "it turns on Auto Sync" "${content}" '<entry key="repoStartupSync" class="class java.lang.Boolean">true</entry>'
assert_contains "it shows coordinates as Decimal Degrees" "${content}" '<entry key="coord_display_pref" class="class java.lang.String">DD</entry>'
assert_contains "it disables EUD Link" "${content}" '<entry key="eud_api_disable_option" class="class java.lang.Boolean">true</entry>'
# every preference entry is in the block ATAK reads as its default preferences or its civilian preferences
assert_eq "eud_api_disable_option is in com.atakmap.app_preferences" "$(awk '/<preference /{blk=$0} /eud_api_disable_option/{print blk}' "${CONFIG_PREF}" | grep -c 'name="com.atakmap.app_preferences"')" "1"
echo "== the identity lock and the unenrollment file"
assert_contains "the setting that is locked is on: an enrolled device only asks for the Connection profile with it" "${content}" '<entry key="deviceProfileEnableOnConnect" class="class java.lang.Boolean">true</entry>'
lock_keys="locationCallsign locationTeam atakRoleTypeAction deviceProfileEnableOnConnect"
for k in ${lock_keys}; do
  assert_contains "config.pref locks ${k} (disabled, not hidden)" "${content}" "<entry key=\"disablePreferenceItem_${k}\" class=\"class java.lang.Boolean\">true</entry>"
  assert_eq "config.pref has no hide flag for ${k}" "$(grep -c "hidePreferenceItem_${k}" "${CONFIG_PREF}")" "0"
done
assert_eq "the four locks are in com.atakmap.app_preferences, the store ATAK reads them from" "$(awk '/<preference /{blk=$0} /disablePreferenceItem_/{print blk}' "${CONFIG_PREF}" | grep -c 'name="com.atakmap.app_preferences"')" "4"
xml_ok="$(command -v xmllint > /dev/null && xmllint --noout "${UNENROLL_PREF}" 2>&1 && echo valid || echo "$(command -v xmllint > /dev/null && echo invalid || echo skipped)")"
[[ "${xml_ok}" == valid || "${xml_ok}" == skipped ]] && pass "unenrollment_config.pref is well-formed XML (${xml_ok})" || fail "unenrollment_config.pref is well-formed XML" "${xml_ok}"
unenroll="$(cat "${UNENROLL_PREF}")"
assert_contains "ATAK accepts it as a pref file (<preferences)" "${unenroll}" "<preferences"
assert_contains "ATAK accepts it as a pref file (<entry key)" "${unenroll}" "<entry key"
for k in ${lock_keys}; do
  assert_contains "unenrollment unlocks ${k}" "${unenroll}" "<entry key=\"disablePreferenceItem_${k}\" class=\"class java.lang.Boolean\">false</entry>"
done
# every lock in config.pref has its unlock, and the unenrollment file holds nothing else
locks_in_config="$(grep -o 'key="disablePreferenceItem_[A-Za-z]*"' "${CONFIG_PREF}" | sort | tr '\n' ' ')"
keys_in_unenroll="$(grep -o '<entry key="[^"]*"' "${UNENROLL_PREF}" | sed 's/<entry //' | sort | tr '\n' ' ')"
assert_eq "the unenrollment file unlocks exactly what config.pref locks" "${keys_in_unenroll}" "${locks_in_config}"
assert_eq "the unenrollment file is not in standard-settings (a push of that folder would unlock everyone)" "$(ls "$(dirname "${CONFIG_PREF}")" | tr '\n' ' ')" "config.pref "
assert_not_contains "the unenrollment file has no placeholder to fill in" "${unenroll}" "@"
rm_uploads_early() { find "${STUB_UPLOADS}" -type f -delete; }
rm_uploads_early
upload --update-server-url "https://ops.demo.tak.nz:8443/update" "${CONFIG_PREF}" > /dev/null 2>&1
assert_eq "pushing config.pref uploads that file only" "$(ls "${STUB_UPLOADS}" | tr '\n' ' ')" "config.pref "
echo "== the address is filled in"
out="$(upload --update-server-url "${URL}" "${CONFIG_PREF}" 2>&1)"; rc=$?
assert_eq "exit 0" "${rc}" "0"
sent="$(cat "${STUB_UPLOADS}/config.pref")"
assert_contains "the uploaded file has the address" "${sent}" ">${URL}</entry>"
assert_not_contains "no placeholder is left" "${sent}" "@UPDATE_SERVER_URL@"
assert_contains "the other settings are untouched" "${sent}" '<entry key="maxTransferSize"'
assert_eq "the file keeps its name" "$(ls "${STUB_UPLOADS}")" "config.pref"
assert_contains "the output names the address" "${out}" "Update server: ${URL}"
assert_contains "the file in the repository is not changed" "$(cat "${CONFIG_PREF}")" "@UPDATE_SERVER_URL@"
assert_eq "no rendered copy is left in the temp directory" "$(find "${WORK}/tmp" -mindepth 1 | wc -l | tr -d ' ')" "0"
echo "== a file with the placeholder is refused without an address"
rm_uploads() { find "${STUB_UPLOADS}" -type f -delete; : > "${STUB_LOG}/curl.log"; }
rm_uploads
out="$(upload "${CONFIG_PREF}" 2>&1)"; rc=$?
assert_eq "exit 1" "${rc}" "1"
assert_contains "it says what to give" "${out}" "--update-server-url"
assert_eq "nothing was uploaded" "$(find "${STUB_UPLOADS}" -type f | wc -l | tr -d ' ')" "0"
assert_eq "TAK Server was not called" "$(wc -l < "${STUB_LOG}/curl.log" | tr -d ' ')" "0"
echo "== bad addresses are refused"
for bad in "http://ops.demo.tak.nz:8443/update" "https://ops.demo.tak.nz:8443/update?x=1&y=2" "https://ops demo/update" "ops.demo.tak.nz:8443/update" 'https://ops.demo.tak.nz/u|pdate' ""; do
  rm_uploads
  out="$(upload --update-server-url "${bad}" "${CONFIG_PREF}" 2>&1)"; rc=$?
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
upload --update-server-url "${URL}" "${CONFIG_PREF}" "${WORK}/other.pref" > /dev/null 2>&1
assert_eq "both are uploaded" "$(ls "${STUB_UPLOADS}" | sort | tr '\n' ' ')" "config.pref other.pref "
assert_contains "the placeholder one has the address" "$(cat "${STUB_UPLOADS}/config.pref")" ">${URL}</entry>"
assert_eq "the other is unchanged" "$(cat "${STUB_UPLOADS}/other.pref")" "<preferences/>"
echo
echo "passed: ${PASS}, failed: ${FAIL}"
[[ "${FAIL}" -eq 0 ]]
