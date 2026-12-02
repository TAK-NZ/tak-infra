#!/bin/bash
# Tests of keystore-pass.sh (A-12): which passphrase a script uses, when it fails closed, that it reaches CoreConfig.xml and
# the health check without being on a command line, and that the default does not appear anywhere else in the scripts.
# Needs: bash, openssl, keytool, xmlstarlet (createCoreConfig.sh), git. No SoftHSM.
# shellcheck source=keystore-pass-env.sh
source "$(dirname "${BASH_SOURCE[0]}")/keystore-pass-env.sh"
set -u
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPTS="${REPO_ROOT}/docker-container/scripts"
WORK="$(mktemp -d)"
trap 'find "${WORK}" -delete 2> /dev/null' EXIT
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; [[ -n "${2:-}" ]] && echo "       $2"; }
assert_eq() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1" "expected '$3', got '$2'"; }
assert_contains() { [[ "$2" == *"$3"* ]] && pass "$1" || fail "$1" "expected to contain '$3', got '$2'"; }
assert_not_contains() { [[ "$2" != *"$3"* ]] && pass "$1" || fail "$1" "must not contain '$3'"; }

# Runs keystore_pass_init in a fresh shell with the given environment; prints "<rc> <mode> <pass>"
init_in() { # NAME=value ...
  env -i PATH="${PATH}" "$@" bash -c 'source "$1"; keystore_pass_init 2> /dev/null; rc=$?; echo "${rc} ${KS_PASS_MODE:-none} ${KS_PASS:-none}"' _ "${SCRIPTS}/keystore-pass.sh"
}
FILES="${WORK}/files"
mkdir -p "${FILES}"
GOOD="$(openssl rand -hex 16)"

echo "which passphrase"
assert_eq "no first-boot PKI configured: the TAK default, whatever the secret says" \
  "$(init_in TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 legacy ${TEST_KS_LEGACY}"
assert_eq "no first-boot PKI configured and no secret: the TAK default" \
  "$(init_in PKI_FILES_DIR="${FILES}")" "0 legacy ${TEST_KS_LEGACY}"
assert_eq "first-boot PKI, no files yet: the secret" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 random ${GOOD}"
echo '{}' > "${FILES}/pki-state.json"; : > "${FILES}/ca.pem"
assert_eq "first-boot PKI built (state file and ca.pem): the secret" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 random ${GOOD}"
find "${FILES}/pki-state.json" -delete
assert_eq "set up for the first-boot PKI but ca.pem without a state file (old PKI waiting for the reset): the TAK default" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 legacy ${TEST_KS_LEGACY}"
find "${FILES}/ca.pem" -delete
assert_eq "after the reset (the old files are moved away): the secret again" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 random ${GOOD}"

echo "a first-boot PKI that was built with the default passphrase (before this change)"
mk_jks() { # file passphrase
  keytool -genkeypair -alias takserver -keyalg RSA -keysize 2048 -dname "CN=takserver" -validity 2 -keystore "$1" -storepass "$2" -keypass "$2" > /dev/null 2>&1
}
echo '{}' > "${FILES}/pki-state.json"
assert_eq "state file but no takserver.jks: the secret" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 random ${GOOD}"
mk_jks "${FILES}/takserver.jks" "${TEST_KS_LEGACY}"
assert_eq "takserver.jks opens with the default and not with the secret: the default, until the rebuild" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 legacy ${TEST_KS_LEGACY}"
assert_contains "...and says so" \
  "$(env -i PATH="${PATH}" PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}" bash -c 'source "$1"; keystore_pass_init' _ "${SCRIPTS}/keystore-pass.sh" 2>&1)" "pki-legacy-reset.sh reset --rebuild"
assert_eq "...an invalid secret is still refused" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS=short PKI_FILES_DIR="${FILES}" | cut -d' ' -f1)" "1"
find "${FILES}/takserver.jks" -delete
mk_jks "${FILES}/takserver.jks" "${GOOD}"
assert_eq "takserver.jks opens with the secret: the secret" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 random ${GOOD}"
find "${FILES}/takserver.jks" -delete
mk_jks "${FILES}/takserver.jks" "someOtherPassphrase1234567890"
assert_eq "takserver.jks opens with neither: the secret (the restore then fails closed)" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${GOOD}" PKI_FILES_DIR="${FILES}")" "0 random ${GOOD}"
find "${FILES}/takserver.jks" "${FILES}/pki-state.json" -delete
echo "fail closed"
assert_eq "first-boot PKI and no secret: the task must not start" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x PKI_FILES_DIR="${FILES}" | cut -d' ' -f1)" "1"
assert_eq "first-boot PKI and an empty secret" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS= PKI_FILES_DIR="${FILES}" | cut -d' ' -f1)" "1"
for bad in 'short1' 'has space inside it 123456789012' 'punctuation&in|it0123456789012345' "quote'in0123456789012345678" 'back\slash0123456789012345678' "$(printf 'x%.0s' $(seq 1 129))"; do
  assert_eq "a value that sed, XML or the shell would trip on is refused: '${bad:0:24}'" \
    "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS="${bad}" PKI_FILES_DIR="${FILES}" | cut -d' ' -f1)" "1"
done
assert_eq "the shortest accepted value is 24 letters and digits" \
  "$(init_in PKI_KMS_CA_KEYS=root-ca-01=x TAK_KEYSTORE_PASS=abcdefghijklmnopqrstuvwx PKI_FILES_DIR="${FILES}" | cut -d' ' -f1)" "0"

echo "CoreConfig.xml"
# createCoreConfig.sh with a minimal environment; every Pass attribute must carry the passphrase of the mode
cc() { # outfile NAME=value ...
  local out="$1"; shift
  ( cd "${WORK}" && env -i PATH="${PATH}" PostgresUsername=u PostgresPassword=p PostgresURL=jdbc:postgresql://h/db \
      TAK_VERSION=takserver-docker-5.6-RELEASE-1 LDAP_DN=dc=ldap,dc=tak LDAP_SECURE_URL=ldaps://x:636 StackName=S LDAP_Password=x \
      "$@" bash "${SCRIPTS}/createCoreConfig.sh" "${out}" > "${out}.log" 2>&1 )
}
passes() { grep -o '\(keystore\|truststore\)Pass="[^"]*"' "$1" | sort -u | tr '\n' ' '; }
if command -v xmlstarlet > /dev/null; then
  cc "${WORK}/random.xml" PKI_KMS_CA_KEYS=root-ca-01=x PKI_FILES_DIR="${FILES}" TAK_KEYSTORE_PASS="${GOOD}"
  assert_eq "random mode: every keystore and truststore of TAK Server has the passphrase of the stack (the LDAPS constant stays)" \
    "$(passes "${WORK}/random.xml")" "keystorePass=\"${GOOD}\" truststorePass=\"${GOOD}\" "
  assert_not_contains "random mode: the default is nowhere in CoreConfig.xml" "$(cat "${WORK}/random.xml")" "${TEST_KS_LEGACY}"
  # A stack with a first-boot PKI from before the passphrase: its CoreConfig.xml holds a <federation> section that CoreConfig
  # regeneration keeps (an admin may have changed it). Its keystores of ours take the passphrase of the stack; one that an
  # admin added from elsewhere keeps its own.
  cat > "${WORK}/fed.xml" <<XML
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Configuration xmlns="http://bbn.com/marti/xml/config">
  <federation enabled="true">
    <federation-server port="9000" v1Enabled="false">
      <tls keystore="JKS" keystoreFile="/opt/tak/certs/files/takserver.jks" keystorePass="${TEST_KS_LEGACY}" truststore="JKS" truststoreFile="/opt/tak/certs/files/fed-truststore.jks" truststorePass="${TEST_KS_LEGACY}" context="TLSv1.2" keymanager="SunX509"/>
      <federation-port port="9000" tlsVersion="TLSv1.2"/>
    </federation-server>
    <federation-outgoing displayName="partner" address="partner.example.com" port="9001" protocolVersion="2" enabled="true" reconnectInterval="10" maxRetries="10" unlimitedRetries="true" fallbackWait="30"/>
    <other-tls><tls keystore="JKS" keystoreFile="/srv/partner/own.jks" keystorePass="${TEST_KS_LEGACY}" truststore="JKS" truststoreFile="/opt/tak/certs/files/truststore-phone.jks" truststorePass="${TEST_KS_LEGACY}"/></other-tls>
  </federation>
</Configuration>
XML
  cp "${WORK}/fed.xml" "${WORK}/fed-random.xml"
  cc "${WORK}/fed-random.xml" PKI_KMS_CA_KEYS=root-ca-01=x PKI_FILES_DIR="${FILES}" TAK_KEYSTORE_PASS="${GOOD}"
  fed="$(xmllint --xpath "//*[local-name()='federation-server']/*[local-name()='tls']" "${WORK}/fed-random.xml" 2> /dev/null)"
  assert_contains "random mode: the preserved federation server has the passphrase of the stack (keystore)" "${fed}" "keystorePass=\"${GOOD}\""
  assert_contains "random mode: the preserved federation server has the passphrase of the stack (truststore)" "${fed}" "truststorePass=\"${GOOD}\""
  other="$(xmllint --xpath "//*[local-name()='other-tls']" "${WORK}/fed-random.xml" 2> /dev/null)"
  assert_contains "random mode: a keystore from elsewhere keeps its own passphrase" "${other}" "keystoreFile=\"/srv/partner/own.jks\" keystorePass=\"${TEST_KS_LEGACY}\""
  assert_contains "random mode: the phone truststore keeps its constant" "${other}" "truststoreFile=\"/opt/tak/certs/files/truststore-phone.jks\" truststorePass=\"${TEST_KS_LEGACY}\""
  assert_contains "random mode: the admin's federation-outgoing is kept" "$(cat "${WORK}/fed-random.xml")" 'address="partner.example.com"'
  assert_not_contains "random mode: the log has no passphrase" "$(cat "${WORK}/fed-random.xml.log")" "${GOOD}"
  cp "${WORK}/fed.xml" "${WORK}/fed-legacy.xml"
  cc "${WORK}/fed-legacy.xml" PKI_FILES_DIR="${FILES}"
  assert_eq "legacy mode: the preserved federation section is not touched" \
    "$(xmllint --xpath "//*[local-name()='federation-server']/*[local-name()='tls']" "${WORK}/fed-legacy.xml" 2> /dev/null | grep -o '\(keystore\|truststore\)Pass="[^"]*"' | sort -u | tr '\n' ' ')" "keystorePass=\"${TEST_KS_LEGACY}\" truststorePass=\"${TEST_KS_LEGACY}\" "
  cc "${WORK}/legacy.xml" PKI_FILES_DIR="${FILES}"
  assert_eq "legacy mode: the TAK default, as before" \
    "$(passes "${WORK}/legacy.xml")" "keystorePass=\"${TEST_KS_LEGACY}\" truststorePass=\"${TEST_KS_LEGACY}\" "
  if cc "${WORK}/empty.xml" PKI_KMS_CA_KEYS=root-ca-01=x PKI_FILES_DIR="${FILES}"; then
    fail "an empty secret on a first-boot PKI stack must stop createCoreConfig.sh"
  else
    pass "an empty secret on a first-boot PKI stack stops createCoreConfig.sh"
  fi
  assert_eq "and writes no CoreConfig.xml" "$(test -e "${WORK}/empty.xml" && echo yes || echo no)" "no"
  # the enrollment signer's truststore password, and the CA keystore (software Enrollment CA): the same passphrase
  stub="${WORK}/signer-stub.sh"
  printf '#!/bin/bash\ncase "$1" in active) exit 0 ;; password) echo secret-pw ;; esac\n' > "${stub}"; chmod +x "${stub}"
  cc "${WORK}/signer.xml" PKI_KMS_CA_KEYS=root-ca-01=x PKI_FILES_DIR="${FILES}" TAK_KEYSTORE_PASS="${GOOD}" ENROLLMENT_SIGNER_SCRIPT="${stub}"
  assert_contains "the enrollment signer's truststore has the passphrase of the stack" "$(cat "${WORK}/signer.xml")" "truststorePass=\"${GOOD}\" svcUrl="
  cc "${WORK}/software-ca.xml" PKI_KMS_CA_KEYS=root-ca-01=x PKI_FILES_DIR="${FILES}" TAK_KEYSTORE_PASS="${GOOD}"
  assert_contains "the software Enrollment CA keystore has the passphrase of the stack" "$(cat "${WORK}/software-ca.xml")" "keystoreFile=\"/opt/tak/certs/files/intermediate-ca-signing.jks\" keystorePass=\"${GOOD}\""
else
  echo "  skip xmlstarlet is not installed: CoreConfig.xml tests not run"
fi

echo "health check"
mkdir -p "${WORK}/bin"
cat > "${WORK}/bin/curl" <<'CURL'
#!/bin/bash
echo "$*" > "${HC_ARGS}"
cat > "${HC_STDIN}"
echo '{"status":"UP"}'
CURL
chmod +x "${WORK}/bin/curl"
export HC_ARGS="${WORK}/hc.args" HC_STDIN="${WORK}/hc.stdin"
out="$(env -i PATH="${WORK}/bin:${PATH}" HC_ARGS="${HC_ARGS}" HC_STDIN="${HC_STDIN}" PKI_KMS_CA_KEYS=root-ca-01=x PKI_FILES_DIR="${FILES}" TAK_KEYSTORE_PASS="${GOOD}" bash "${SCRIPTS}/health-check.sh"; echo "rc=$?")"
assert_contains "health-check.sh: the readiness endpoint answers, exit 0" "${out}" "rc=0"
assert_contains "health-check.sh: calls the readiness endpoint with the admin certificate" "$(cat "${HC_ARGS}")" "--cert /opt/tak/certs/files/admin.pem --key /opt/tak/certs/files/admin.key"
assert_eq "health-check.sh: the passphrase reaches curl on its standard input" "$(cat "${HC_STDIN}")" "pass = \"${GOOD}\""
assert_not_contains "health-check.sh: the passphrase is not in the arguments of curl" "$(cat "${HC_ARGS}")" "${GOOD}"
out="$(env -i PATH="${WORK}/bin:${PATH}" HC_ARGS="${HC_ARGS}" HC_STDIN="${HC_STDIN}" PKI_KMS_CA_KEYS=root-ca-01=x PKI_FILES_DIR="${FILES}" bash "${SCRIPTS}/health-check.sh" 2>&1; echo "rc=$?")"
assert_contains "health-check.sh: without the secret on a first-boot PKI stack it fails (rc 1)" "${out}" "rc=1"
# A stack without the first-boot PKI (the Demo pipeline: no PKI_KMS_CA_KEYS, no secret) keeps the default passphrase, as the
# inline health check command had it
: > "${HC_ARGS}"; : > "${HC_STDIN}"
out="$(env -i PATH="${WORK}/bin:${PATH}" HC_ARGS="${HC_ARGS}" HC_STDIN="${HC_STDIN}" PKI_FILES_DIR="${FILES}" bash "${SCRIPTS}/health-check.sh" 2>&1; echo "rc=$?")"
assert_contains "health-check.sh: a stack without the first-boot PKI works, rc 0" "${out}" "rc=0"
assert_eq "health-check.sh: ...with the TAK default on curl's standard input" "$(cat "${HC_STDIN}")" "pass = \"${TEST_KS_LEGACY}\""
assert_not_contains "health-check.sh: ...and not in the arguments of curl" "$(cat "${HC_ARGS}")" "${TEST_KS_LEGACY}"

echo "upload-device-profile.sh (operator script)"
mkdir -p "${WORK}/upl"
cat > "${WORK}/upl/curl" <<'CURL'
#!/bin/bash
echo "$*" >> "${UPL_ARGS}"
while [ $# -gt 0 ]; do if [ "$1" = "-K" ]; then cat "$2" >> "${UPL_CFG}"; echo "$2" > "${UPL_CFGFILE}"; fi; shift; done
echo 000
CURL
chmod +x "${WORK}/upl/curl"
export UPL_ARGS="${WORK}/upl/args" UPL_CFG="${WORK}/upl/cfg" UPL_CFGFILE="${WORK}/upl/cfgfile"
echo cert > "${WORK}/upl/c.pem"; echo key > "${WORK}/upl/k.key"; echo data > "${WORK}/upl/f.txt"
UPLOAD="${REPO_ROOT}/scripts/deviceprofiles/upload-device-profile.sh"
: > "${UPL_ARGS}"; : > "${UPL_CFG}"
SPECIAL='abc"def\ghi123'
env PATH="${WORK}/upl:${PATH}" UPL_ARGS="${UPL_ARGS}" UPL_CFG="${UPL_CFG}" UPL_CFGFILE="${UPL_CFGFILE}" ADMIN_PASS="${SPECIAL}" \
  bash "${UPLOAD}" --server https://x:8443 --cert "${WORK}/upl/c.pem" --key "${WORK}/upl/k.key" --key-pass-env ADMIN_PASS --profile P "${WORK}/upl/f.txt" > "${WORK}/upl/out" 2>&1
assert_contains "the passphrase reaches curl in a config file, escaped for curl" "$(cat "${UPL_CFG}")" 'pass = "abc\"def\\ghi123"'
assert_not_contains "the passphrase is not in the arguments of curl" "$(cat "${UPL_ARGS}")" "ghi123"
assert_not_contains "the server certificate is verified by default (no -k)" " $(cat "${UPL_ARGS}") " " -k "
assert_eq "the private config file is gone when the script ends" "$(test -e "$(cat "${UPL_CFGFILE}")" && echo present || echo removed)" "removed"
: > "${UPL_ARGS}"
env PATH="${WORK}/upl:${PATH}" UPL_ARGS="${UPL_ARGS}" UPL_CFG="${UPL_CFG}" UPL_CFGFILE="${UPL_CFGFILE}" \
  bash "${UPLOAD}" --server https://x:8443 --cert "${WORK}/upl/c.pem" --key "${WORK}/upl/k.key" --cacert "${WORK}/upl/c.pem" --profile P "${WORK}/upl/f.txt" > "${WORK}/upl/out" 2>&1
assert_contains "--cacert is handed to curl" "$(cat "${UPL_ARGS}")" "--cacert ${WORK}/upl/c.pem"
: > "${UPL_ARGS}"
env PATH="${WORK}/upl:${PATH}" UPL_ARGS="${UPL_ARGS}" UPL_CFG="${UPL_CFG}" UPL_CFGFILE="${UPL_CFGFILE}" \
  bash "${UPLOAD}" --server https://x:8443 --cert "${WORK}/upl/c.pem" --key "${WORK}/upl/k.key" --insecure --profile P "${WORK}/upl/f.txt" > "${WORK}/upl/out" 2>&1
assert_contains "--insecure is the explicit way to skip the check, and says so" "$(cat "${UPL_ARGS}") $(cat "${WORK}/upl/out")" "-k"
assert_contains "...with a warning" "$(cat "${WORK}/upl/out")" "the certificate of the server is not verified"
assert_eq "--cacert and --insecure exclude each other" \
  "$(env PATH="${WORK}/upl:${PATH}" bash "${UPLOAD}" --server https://x --cert "${WORK}/upl/c.pem" --key "${WORK}/upl/k.key" --cacert "${WORK}/upl/c.pem" --insecure --profile P "${WORK}/upl/f.txt" > /dev/null 2>&1; echo $?)" "1"

echo "no default passphrase left in the scripts"
hits="$(cd "${REPO_ROOT}" && grep -rn "atakatak" docker-container lib docker scripts 2> /dev/null | grep -v "^docker-container/scripts/keystore-pass.sh:" | grep -v "^scripts/deviceprofiles/" || true)"
assert_eq "the default is only in keystore-pass.sh (and in the operator notes of upload-device-profile.sh)" "${hits}" ""
assert_eq "keystore-pass.sh names it twice: the legacy value and the phone truststore constant" \
  "$(grep -c 'atakatak' "${SCRIPTS}/keystore-pass.sh" | tr -d ' ')" "$(grep -c '^KS_PASS_LEGACY="atakatak"$\|^PHONE_TRUSTSTORE_PASS="atakatak"$' "${SCRIPTS}/keystore-pass.sh" | tr -d ' ')"
cmdline="$(cd "${REPO_ROOT}" && grep -rnE -- '(-passin|-passout) +"?pass:|-(src|dest)?storepass +"|-destkeypass +"|--pass +"|--cert +"[^"]*:\$\{KS_PASS' docker-container/scripts | grep -v "keystore-pass.sh" || true)"
assert_eq "no script gives openssl, keytool or curl the passphrase on a command line" "${cmdline}" ""

echo
echo "${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 ]]
