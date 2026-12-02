#!/bin/bash
# Tests for an Enrollment CA whose key is in KMS (PKI_ENROLLMENT_KMS=1, set by pki.kmsCa.enrollmentCaKms, which is on with the PKI): rotation/enrollment.sh `create` and
# `switch` with PKI_ENROLLMENT_KMS=1, the CRL, the admin certificate and the revocation through kms-ca.sh, and
# enrollment-signer.sh. The Intermediate CA and Root CA rotations are in test-rotation-kms-cl.sh.
#
# Same set-up as test-rotation-enrollment.sh: SoftHSM2 tokens stand in for the KMS keys (enrollment-ca-02 is one more),
# a stub `aws` for Secrets Manager and the rest, stubs for java and curl (TAK Server). The scenario runs inside
# pki-rotate.sh, as in the container.
# Needs: openssl 3 with the libp11 "pkcs11" engine, softhsm2, opensc, jq, keytool, curl.
# Run from the repository root:  test/KmsCa/test-enrollment-kms.sh
# shellcheck source=KmsCa/keystore-pass-env.sh
source "$(dirname "${BASH_SOURCE[0]}")/keystore-pass-env.sh"
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/pki-harness.sh"
BOOTSTRAP="${REPO_ROOT}/docker-container/scripts/pki-bootstrap.sh"
ROT="${REPO_ROOT}/docker-container/scripts/pki-rotate.sh"
REVOKE="${REPO_ROOT}/docker-container/scripts/revoke-cert.sh"
SIGNER_SH="${REPO_ROOT}/docker-container/scripts/enrollment-signer.sh"
export StackName=TAK-Test CLUSTER_LOCK_POLL=0.2 ECS_Cluster_Name=test-cluster ECS_Service_Name=test-service PKI_ROTATE_RETRY_DELAY=0
# --- stubs (as in test-rotation-enrollment.sh) -----------------------------------------------
cat > "${WORK}/bin/java-stub" <<'EOF'
#!/bin/bash
shift 2
fp() { openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2; }
echo "$1 $2 fp=$(fp "$3")" >> "${STUB_LOG}/java.log"
case "$1 $2" in
  "certmod -A") fp "$3" > "${STUB_LOG}/registered"; exit 0 ;;
  "certmod -s") printf "\tUsername:      'admin'\n\tRole:          ROLE_ADMIN\n\tFingerprint:   %s\n" "$(cat "${STUB_LOG}/registered" 2> /dev/null)" >&2; exit 0 ;;
esac
exit 2
EOF
printf '#!/bin/bash\nprintf 200\n' > "${WORK}/bin/curl-stub"
printf '#!/bin/bash\nexit 0\n' > "${WORK}/leaf.sh"
printf '#!/bin/bash\necho 0\n' > "${WORK}/coverage.sh"
chmod +x "${WORK}/bin/java-stub" "${WORK}/bin/curl-stub" "${WORK}/leaf.sh" "${WORK}/coverage.sh"
export JAVA_BIN="${WORK}/bin/java-stub" CURL_BIN="${WORK}/bin/curl-stub" TAK_USER_MANAGER_JAR=/nonexistent/UserManager.jar
export PKI_ROTATE_LEAF_SCRIPTS="${WORK}/leaf.sh" PKI_ROTATE_COVERAGE_CMD="${WORK}/coverage.sh"
export PKI_ROOT_DAYS=700 PKI_INTERMEDIATE_DAYS=600 PKI_ENROLLMENT_CA_DAYS=100 PKI_SERVER_CERT_DAYS=30 PKI_ADMIN_CERT_DAYS=30
export PKI_CLIENT_CERT_DAYS=20 PKI_ROTATION_BUFFER_DAYS=10 PKI_ENROLLMENT_CA_ROTATION_DAYS=10 PKI_ADMIN_CERT_RENEW_DAYS=10
T=$(date +%s)
DAY=86400
at() { echo $(( T + $1 * DAY )); }
new_stack() {
  fresh "$1"
  export StackName="TAK-$1"
  "${BOOTSTRAP}" > "${WORK}/bootstrap.log" 2>&1 || { echo "bootstrap of $1 failed"; tail -5 "${WORK}/bootstrap.log"; exit 1; }
  local f; for f in metrics ecs aws sns java coverage-args delete; do : > "${STUB_LOG}/${f}.log"; done
}
orch() { # day task-started-day
  env PKI_ROTATION_NOW="$(at "$1")" PKI_ROTATE_TASK_STARTED="$(at "${2:-0}")" PKI_ALERT_TOPIC_ARN="arn:aws:sns:ap-southeast-6:1:alert" "${ROT}" run > "${WORK}/run.log" 2>&1
  echo $?
}
state() { jq -r "$1" "${FILES}/pki-state.json"; }
fp() { openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2; }
issuer_ok() { openssl verify -no_check_time -partial_chain -CAfile "$2" <(openssl x509 -in "$1") > /dev/null 2>&1 && echo yes || echo no; }
secret_file() { echo "${STUB_SECRETS}/$(echo "$1" | tr '/:' '__')"; }

echo "kms-ca.sh knows the Enrollment CA labels"
KMS="${WORK}/kms-ca-wrapper.sh"
assert_contains "common-name for an Enrollment CA" "$("${KMS}" common-name enrollment-ca-02)" "Enrollment CA 02"
mkdir -p "${WORK}/k"
export PKI_KMS_CA_KEYS="${PKI_KMS_CA_KEYS},enrollment-ca-02=33333333-3333-4333-8333-333333333333"
assert_eq "an Enrollment CA key cannot issue CA certificates" "$("${KMS}" issue-ca enrollment-ca-02 /dev/null /dev/null /dev/null 10 2>&1 | grep -c 'signs client certificates, not CA certificates')" "1"

echo "a stack with a software Enrollment CA 01"
new_stack main
export PKI_ENROLLMENT_KMS=1
OLD_FP="$(fp "${FILES}/enrollment-ca.pem")"
assert_eq "day 11: exit 0 (create and switch)" "$(orch 11 0)" "0"
assert_contains "the log says the key is in KMS" "$(cat "${WORK}/run.log")" "(key in KMS)"
assert_eq "the generation is listed as a KMS generation" "$(state '.kmsEnrollment | join(",")')" "2"
assert_eq "the current number is 2" "$(state .numbers.enrollment)" "2"
assert_eq "no signing secret is current" "$(state '.enrollmentSecret // "none"')" "none"
assert_eq "no secret was made for Enrollment CA 02" "$([[ -e "$(secret_file "${StackName}/TAK-Server/Enrollment-CA-02")" ]] && echo yes || echo no)" "no"
assert_no_file "no signing keystore in tmpfs (p12)" "${TMPFS}/intermediate-ca-signing.p12"
assert_no_file "no signing keystore in tmpfs (jks)" "${TMPFS}/intermediate-ca-signing.jks"
NEW_FP="$(fp "${FILES}/enrollment-ca.pem")"
assert_eq "enrollment-ca.pem is the new certificate" "$([[ "${NEW_FP}" != "${OLD_FP}" ]] && echo new)" "new"
assert_eq "it chains to S and R" "$(openssl verify -CAfile "${FILES}/root-ca.pem" -untrusted "${FILES}/intermediate-ca.pem" "${FILES}/enrollment-ca.pem" > /dev/null 2>&1 && echo yes)" "yes"
assert_contains "it is a CA with pathlen 0" "$(openssl x509 -in "${FILES}/enrollment-ca.pem" -noout -ext basicConstraints)" "pathlen:0"
assert_eq "its public key is the one of the KMS token (SoftHSM)" "$(openssl x509 -in "${FILES}/enrollment-ca.pem" -noout -pubkey | openssl sha256)" \
  "$(pkcs11-tool --module "${SOFTHSM_LIB}" --token-label enrollment-ca-02 --login --pin 1234 --read-object --type pubkey --label enrollment-ca-02 2> /dev/null | openssl pkey -pubin -inform DER -pubout 2> /dev/null | openssl sha256)"
assert_file "the CRL of the KMS generation exists" "${FILES}/crl/enrollment-ca-02.crl"
assert_eq "its CRL was signed by the KMS key (verifies against the certificate)" "$(openssl crl -in "${FILES}/crl/enrollment-ca-02.crl" -CAfile "${FILES}/enrollment-ca.pem" -noout -verify 2>&1 | head -1)" "verify OK"
assert_file "the old CRL stays" "${FILES}/crl/enrollment-ca-01.crl"
assert_eq "the combined CRL file holds both" "$(grep -c 'BEGIN X509 CRL' "${FILES}/crl/00-all.crl")" "2"

echo "the admin certificate is signed with the KMS key"
assert_eq "day 15, a task that started after the switch: exit 0" "$(orch 15 12)" "0"
assert_eq "the admin certificate is signed by Enrollment CA 02" "$(issuer_ok "${FILES}/admin.pem" "${FILES}/enrollment-ca.pem")" "yes"
assert_eq "TAK Server registered it" "$(grep -c 'certmod -A' "${STUB_LOG}/java.log")" "1"
assert_eq "the chain in admin.p12 has Enrollment CA, S and R" "$(openssl pkcs12 -in "${FILES}/admin.p12" -passin "pass:${TEST_KS_PASS}" -nokeys 2> /dev/null | grep -c 'BEGIN CERTIFICATE')" "4"

echo "revocation: the CRL of a KMS generation is signed through kms-ca.sh"
openssl req -new -newkey rsa:2048 -nodes -keyout "${WORK}/c.key" -out "${WORK}/c.csr" -subj "/O=TAK.NZ/CN=client1" 2> /dev/null
printf '[ client ]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=critical,clientAuth\n' > "${WORK}/c.ext"
"${KMS}" sign enrollment-ca-02 "${FILES}/enrollment-ca.pem" "${WORK}/c.csr" "${WORK}/c.pem" 20 client "${WORK}/c.ext" > /dev/null 2>&1
assert_eq "a client certificate signed with the KMS key verifies" "$(openssl verify -CAfile "${FILES}/root-ca.pem" -untrusted <(cat "${FILES}/enrollment-ca.pem" "${FILES}/intermediate-ca.pem") "${WORK}/c.pem" 2> /dev/null | tail -1)" "${WORK}/c.pem: OK"
SERIAL="$(openssl x509 -in "${WORK}/c.pem" -noout -serial | cut -d= -f2)"
env PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" "${WORK}/c.pem" --no-restart > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh: exit 0" "$?" "0"
assert_contains "the serial is in the CRL of Enrollment CA 02" "$(openssl crl -in "${FILES}/crl/enrollment-ca-02.crl" -noout -text)" "Serial Number: ${SERIAL}"
assert_eq "the new CRL verifies against the KMS certificate" "$(openssl crl -in "${FILES}/crl/enrollment-ca-02.crl" -CAfile "${FILES}/enrollment-ca.pem" -noout -verify 2>&1 | head -1)" "verify OK"
assert_eq "the combined file is the CRL of both, in order" "$(cmp "${FILES}/crl/00-all.crl" <(cat "${FILES}/crl/enrollment-ca-01.crl" "${FILES}/crl/enrollment-ca-02.crl") && echo same)" "same"

echo "revocation of a certificate with a serial of more than 64 bits"
"${KMS}" sign enrollment-ca-02 "${FILES}/enrollment-ca.pem" "${WORK}/c.csr" "${WORK}/c2.pem" 20 client "${WORK}/c.ext" > /dev/null 2>&1
# a certificate with a 128-bit serial, made with the KMS key by openssl directly (kms-ca.sh uses 64-bit serials)
LONG=7351248F33D8CA528224CCD5C890A666
OPENSSL_CONF="${WORK}/openssl-engine.cnf" openssl x509 -req -sha256 -days 20 -in "${WORK}/c.csr" -CA "${FILES}/enrollment-ca.pem" -CAkeyform engine -engine pkcs11 \
  -CAkey "pkcs11:token=enrollment-ca-02" -set_serial "0x${LONG}" -extensions client -extfile "${WORK}/c.ext" -out "${WORK}/c3.pem" > /dev/null 2>&1
assert_eq "the test certificate has the 128-bit serial" "$(openssl x509 -in "${WORK}/c3.pem" -noout -serial | cut -d= -f2)" "${LONG}"
env PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" "${WORK}/c3.pem" --no-restart > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh: exit 0" "$?" "0"
assert_contains "the whole serial is in the CRL, not its last 64 bits" "$(openssl crl -in "${FILES}/crl/enrollment-ca-02.crl" -noout -text)" "Serial Number: ${LONG}"

echo "revocation with OCSP on: the live connections of the CN are dropped through the API"
mkdir -p "${WORK}/fakecurl"
cat > "${WORK}/fakecurl/curl" <<'CURL'
#!/bin/bash
echo "$*" >> "${CURL_LOG}"
# the config that curl reads from its standard input (-K -): the passphrase is there, not in the arguments
case " $* " in *" -K - "*) cat >> "${CURL_LOG}.stdin" ;; esac
case "$*" in
  *subscriptions/all*) echo '{"data":[{"dn":"CN=client1, OU=TAK Unit, O=TAK.NZ","subscriptionUid":"tls:1"},{"dn":"CN=other, O=TAK.NZ","subscriptionUid":"tls:2"},{"dn":"CN=client1,O=X","subscriptionUid":"tls:3"},{"dn":"CN=client10, O=X","subscriptionUid":"tls:4"}]}' ;;
esac
CURL
chmod +x "${WORK}/fakecurl/curl"
printf '#!/bin/bash\ncase "$1" in ocsp) exit 0 ;; ocsp-healthy) [ -z "${OCSP_UNHEALTHY:-}" ] ;; *) exit 1 ;; esac\n' > "${WORK}/ocsp-on.sh"; printf '#!/bin/bash\nexit 1\n' > "${WORK}/ocsp-off.sh"; chmod +x "${WORK}/ocsp-on.sh" "${WORK}/ocsp-off.sh"
export CURL_LOG="${WORK}/curl.log"; : > "${CURL_LOG}"; : > "${CURL_LOG}.stdin"
env PATH="${WORK}/fakecurl:${PATH}" ENROLLMENT_SIGNER_SCRIPT="${WORK}/ocsp-on.sh" PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" "${WORK}/c2.pem" --no-restart > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh with OCSP on: exit 0" "$?" "0"
assert_contains "it lists the connections with the admin certificate" "$(cat "${CURL_LOG}")" "--cert-type P12 -K -"
assert_contains "the certificate and its passphrase reach curl on its standard input" "$(cat "${CURL_LOG}.stdin")" "cert = \"${FILES}/admin.p12:${TEST_KS_PASS}\""
assert_not_contains "the passphrase is not in the arguments of curl" "$(cat "${CURL_LOG}")" "${TEST_KS_PASS}"
assert_contains "it drops tls:1 (CN=client1)" "$(cat "${CURL_LOG}")" "-X DELETE"
assert_eq "it drops the two connections of CN=client1 and no other" "$(grep -c -- '-X DELETE' "${CURL_LOG}"):$(grep -c 'delete/tls:1$\|delete/tls:3$' "${CURL_LOG}")" "2:2"
assert_contains "the log says how many" "$(cat "${WORK}/run.log")" "dropped 2 live connection(s) of client1"
assert_contains "the log says the certificate has no OCSP address (it was made without one)" "$(cat "${WORK}/run.log")" "has no OCSP address"
echo "revocation with OCSP off: nothing is dropped"
"${KMS}" sign enrollment-ca-02 "${FILES}/enrollment-ca.pem" "${WORK}/c.csr" "${WORK}/c4.pem" 20 client "${WORK}/c.ext" > /dev/null 2>&1
: > "${CURL_LOG}"
env PATH="${WORK}/fakecurl:${PATH}" ENROLLMENT_SIGNER_SCRIPT="${WORK}/ocsp-off.sh" PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" "${WORK}/c4.pem" --no-restart > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh with OCSP off: exit 0" "$?" "0"
assert_eq "no call to the API" "$(wc -c < "${CURL_LOG}" | tr -d ' ')" "0"
echo "revocation with OCSP on and a certificate that carries the OCSP address: no rolling deployment"
printf '[ client_ocsp ]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=critical,clientAuth\nauthorityInfoAccess=OCSP;URI:http://127.0.0.1:2560\n' > "${WORK}/c-ocsp.ext"
for n in o1 o2 o3; do "${KMS}" sign enrollment-ca-02 "${FILES}/enrollment-ca.pem" "${WORK}/c.csr" "${WORK}/${n}.pem" 20 client_ocsp "${WORK}/c-ocsp.ext" > /dev/null 2>&1; done
assert_contains "the test certificate carries the OCSP address" "$(openssl x509 -in "${WORK}/o1.pem" -noout -ext authorityInfoAccess 2>&1)" "OCSP - URI:http://127.0.0.1:2560"
deploys() { grep -c 'ecs update-service' "${STUB_LOG}/aws.log" 2> /dev/null || true; }
D0="$(deploys)"; : > "${CURL_LOG}"
env PATH="${WORK}/fakecurl:${PATH}" ENROLLMENT_SIGNER_SCRIPT="${WORK}/ocsp-on.sh" PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" "${WORK}/o1.pem" > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh (no --no-restart): exit 0" "$?" "0"
assert_eq "no rolling deployment was started" "$(( $(deploys) - D0 ))" "0"
assert_contains "the log says OCSP covers it" "$(cat "${WORK}/run.log")" "OCSP covers this certificate: no rolling deployment"
assert_contains "the live connections are still dropped" "$(cat "${WORK}/run.log")" "dropped 2 live connection(s) of client1"
assert_contains "the serial is in the CRL on disk" "$(openssl crl -in "${FILES}/crl/enrollment-ca-02.crl" -noout -text)" "Serial Number: $(openssl x509 -in "${WORK}/o1.pem" -noout -serial | cut -d= -f2)"
echo "  with --restart the deployment is started anyway"
D0="$(deploys)"
env PATH="${WORK}/fakecurl:${PATH}" ENROLLMENT_SIGNER_SCRIPT="${WORK}/ocsp-on.sh" PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" "${WORK}/o2.pem" --restart > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh --restart: exit 0, one deployment" "$?/$(( $(deploys) - D0 ))" "0/1"
echo "  the responder does not answer: the deployment is started"
D0="$(deploys)"
env OCSP_UNHEALTHY=1 PATH="${WORK}/fakecurl:${PATH}" ENROLLMENT_SIGNER_SCRIPT="${WORK}/ocsp-on.sh" PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" "${WORK}/o3.pem" > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh with an unhealthy responder: exit 0, one deployment" "$?/$(( $(deploys) - D0 ))" "0/1"
assert_contains "the log warns about the responder" "$(cat "${WORK}/run.log")" "the OCSP responder does not answer"
echo "  a certificate without the address: the deployment is started"
"${KMS}" sign enrollment-ca-02 "${FILES}/enrollment-ca.pem" "${WORK}/c.csr" "${WORK}/c5.pem" 20 client "${WORK}/c.ext" > /dev/null 2>&1
D0="$(deploys)"
env PATH="${WORK}/fakecurl:${PATH}" ENROLLMENT_SIGNER_SCRIPT="${WORK}/ocsp-on.sh" PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" "${WORK}/c5.pem" > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh without an OCSP address: exit 0, one deployment" "$?/$(( $(deploys) - D0 ))" "0/1"
echo "a revocation by serial (no certificate at hand) takes the CN from --subject"
: > "${CURL_LOG}"
env PATH="${WORK}/fakecurl:${PATH}" ENROLLMENT_SIGNER_SCRIPT="${WORK}/ocsp-on.sh" PKI_ROTATION_NOW="$(at 16)" "${REVOKE}" --serial 0ABC12 --ca enrollment-ca-02 --subject /O=TAK.NZ/CN=client1 --not-after "$(date -u -d '+10 days' '+%b %d %H:%M:%S %Y GMT')" --no-restart > "${WORK}/run.log" 2>&1
assert_eq "revoke-cert.sh --serial: exit 0" "$?" "0"
assert_contains "the connections of CN=client1 are dropped" "$(cat "${WORK}/run.log")" "dropped 2 live connection(s) of client1"
echo "restore at start: no keystore to restore"
find "${TMPFS}" -mindepth 1 -delete 2> /dev/null
assert_eq "pki-bootstrap.sh on a later start: exit 0" "$("${BOOTSTRAP}" > "${WORK}/bootstrap.log" 2>&1; echo $?)" "0"
assert_contains "it says the key is in KMS" "$(cat "${WORK}/bootstrap.log")" "has its key in KMS"
assert_no_file "no signing keystore was restored" "${TMPFS}/intermediate-ca-signing.p12"

# The Intermediate CA and Root CA rotations on a stack with an Enrollment CA key in KMS: test-rotation-kms-cl.sh

echo "a KMS key that is not configured"
new_stack nokey
SAVED_KEYS="${PKI_KMS_CA_KEYS}"
export PKI_KMS_CA_KEYS="root-ca-01=11111111-1111-4111-8111-111111111111,intermediate-ca-01=22222222-2222-4222-8222-222222222222"
orch 11 0 > /dev/null
assert_contains "create says what to configure" "$(cat "${WORK}/run.log")" "PKI_KMS_CA_KEYS has no enrollment-ca-02"
assert_eq "nothing changed: still generation 1" "$(state .numbers.enrollment)" "1"
export PKI_KMS_CA_KEYS="${SAVED_KEYS}"

echo "enrollment-signer.sh"
export PKI_FILES_DIR="${WORK}/main/files" PKI_TMPFS_DIR="${WORK}/main/tmpfs"
assert_eq "active for the stack with the KMS generation" "$("${SIGNER_SH}" active && echo yes || echo no)" "yes"
P1="$("${SIGNER_SH}" password)"
assert_eq "the password is 32 hex digits" "$([[ "${P1}" =~ ^[0-9a-f]{32}$ ]] && echo yes)" "yes"
assert_eq "it does not change" "$("${SIGNER_SH}" password)" "${P1}"
assert_eq "not active for a stack with a software Enrollment CA" "$(PKI_FILES_DIR="${WORK}/nokey/files" "${SIGNER_SH}" active && echo yes || echo no)" "no"
assert_contains "start does nothing then" "$(PKI_FILES_DIR="${WORK}/nokey/files" PKI_TMPFS_DIR="${WORK}/nokey/tmpfs" "${SIGNER_SH}" start 2>&1)" "TAK Server signs by itself"
# a stand-in for the service: an https server with the files that enrollment-signer.sh passes, and the env it exports
cat > "${WORK}/fake-signer.sh" <<'EOF'
#!/bin/bash
echo "$*" > "${PKI_TMPFS_DIR}/args-seen"
while [[ $# -gt 0 ]]; do case "$1" in -tls-cert) C="$2"; shift 2 ;; -tls-key) K="$2"; shift 2 ;; -kms-key) echo "$2" > "${PKI_TMPFS_DIR}/kms-key-seen"; shift 2 ;; -ca-chain) echo "$2" > "${PKI_TMPFS_DIR}/chain-seen"; shift 2 ;; *) shift ;; esac; done
echo "${ENROLLMENT_SIGNER_USER}:${ENROLLMENT_SIGNER_PASSWORD}" > "${PKI_TMPFS_DIR}/creds-seen"
exec openssl s_server -accept 127.0.0.1:${ENROLLMENT_SIGNER_PORT:-8447} -cert "$C" -key "$K" -www -quiet
EOF
chmod +x "${WORK}/fake-signer.sh"
export ENROLLMENT_SIGNER_BIN="${WORK}/fake-signer.sh" ENROLLMENT_SIGNER_PORT=18447
assert_eq "start: exit 0 (the service answers)" "$("${SIGNER_SH}" start > "${WORK}/run.log" 2>&1; echo $?)" "0"
assert_contains "it is ready" "$(cat "${WORK}/run.log")" "ready"
assert_eq "the service got the KMS key of enrollment-ca-02" "$(cat "${PKI_TMPFS_DIR}/kms-key-seen")" "33333333-3333-4333-8333-333333333333"
assert_eq "the service got user and password" "$(cat "${PKI_TMPFS_DIR}/creds-seen")" "takserver:${P1}"
assert_eq "the chain file starts with the Enrollment CA certificate" "$(openssl x509 -in "${PKI_TMPFS_DIR}/enrollment-signer/ca-chain.pem" -noout -fingerprint -sha256 | cut -d= -f2)" "$(fp "${WORK}/main/files/enrollment-ca.pem")"
assert_eq "the chain file has Enrollment CA, S and R" "$(grep -c 'BEGIN CERTIFICATE' "${PKI_TMPFS_DIR}/enrollment-signer/ca-chain.pem")" "3"
assert_eq "TAK Server's truststore for the service trusts its certificate" "$(keytool -list -keystore "${PKI_TMPFS_DIR}/enrollment-signer/truststore.jks" -storepass "${TEST_KS_PASS}" 2> /dev/null | grep -c trustedCertEntry)" "1"
assert_eq "a TLS client with that truststore's certificate and the name localhost connects" \
  "$(curl -s -o /dev/null -w '%{http_code}' --cacert "${PKI_TMPFS_DIR}/enrollment-signer/tls.pem" "https://localhost:18447/")" "200"
pkill -f "openssl s_server -accept 127.0.0.1:18447" 2> /dev/null
pkill -f "fake-signer.sh" 2> /dev/null
pkill -f "enrollment-signer.sh start" 2> /dev/null

echo "enrollment-signer.sh: OCSP"
export PKI_OCSP_API_SECURITY="${WORK}/ocsp-api.security" CERT_METRICS_SCRIPT=/bin/true
unset PKI_ENROLLMENT_OCSP
assert_eq "ocsp: off when PKI_ENROLLMENT_OCSP is not set" "$("${SIGNER_SH}" ocsp && echo yes || echo no)" "no"
"${SIGNER_SH}" start > "${WORK}/run.log" 2>&1
assert_eq "without OCSP the service gets no OCSP argument" "$(grep -c 'ocsp' "${PKI_TMPFS_DIR}/args-seen")" "0"
assert_eq "without OCSP there is no Java property file" "$([[ -e "${PKI_OCSP_API_SECURITY}" ]] && echo yes || echo no)" "no"
pkill -f "openssl s_server -accept 127.0.0.1:18447" 2> /dev/null; pkill -f "fake-signer.sh" 2> /dev/null; pkill -f "enrollment-signer.sh start" 2> /dev/null
export PKI_ENROLLMENT_OCSP=1
assert_eq "ocsp: on with PKI_ENROLLMENT_OCSP=1 and a KMS generation" "$("${SIGNER_SH}" ocsp && echo yes || echo no)" "yes"
assert_eq "ocsp: off for a stack with a software Enrollment CA" "$(PKI_FILES_DIR="${WORK}/nokey/files" "${SIGNER_SH}" ocsp && echo yes || echo no)" "no"
"${SIGNER_SH}" start > "${WORK}/run.log" 2>&1
ARGS="$(cat "${PKI_TMPFS_DIR}/args-seen")"
assert_contains "the service listens for OCSP on the loopback address" "${ARGS}" "-ocsp-listen 127.0.0.1:2560"
assert_contains "certificates get the responder address" "${ARGS}" "-ocsp-url http://127.0.0.1:2560"
assert_contains "it answers for Enrollment CA 02 with its KMS key and its index" "${ARGS}" "-ocsp-ca ${WORK}/main/files/$(jq -r '.trust.entries[] | select(.alias == "enrollment-ca-02") | .file' "${WORK}/main/files/pki-state.json")=${WORK}/main/files/crl/db/enrollment-ca-02/index.txt=33333333-3333-4333-8333-333333333333"
assert_eq "only the KMS generation is served (the software CA 01 has no key here)" "$(grep -o -- '-ocsp-ca' <<< "${ARGS}" | wc -l | tr -d ' ')" "1"
assert_eq "the Java property file for the API process is written" "$(cat "${PKI_OCSP_API_SECURITY}")" "ocsp.enable=true"
assert_contains "the log says OCSP is on" "$(cat "${WORK}/run.log")" "OCSP is on"
pkill -f "openssl s_server -accept 127.0.0.1:18447" 2> /dev/null; pkill -f "fake-signer.sh" 2> /dev/null; pkill -f "enrollment-signer.sh start" 2> /dev/null
unset PKI_ENROLLMENT_OCSP
"${SIGNER_SH}" start > "${WORK}/run.log" 2>&1
assert_eq "a start without OCSP removes the property file again" "$([[ -e "${PKI_OCSP_API_SECURITY}" ]] && echo yes || echo no)" "no"
pkill -f "openssl s_server -accept 127.0.0.1:18447" 2> /dev/null; pkill -f "fake-signer.sh" 2> /dev/null; pkill -f "enrollment-signer.sh start" 2> /dev/null
echo "first boot with the Enrollment CA key in KMS"
RESET="${REPO_ROOT}/docker-container/scripts/pki-legacy-reset.sh"
export PKI_KMS_CA_KEYS="${SAVED_KEYS},enrollment-ca-01=44444444-4444-4444-8444-444444444444"
unset PKI_ROTATE_TASK_STARTED PKI_ROTATION_NOW
echo placeholder > "$(secret_file "${PKI_ENROLLMENT_CA_SECRET}")"   # the secret of the stack: a CDK resource, empty
new_stack boot
assert_eq "Enrollment CA 01 is a KMS generation" "$(state '.kmsEnrollment | join(",")')" "1"
assert_eq "the current number is 1" "$(state .numbers.enrollment)" "1"
assert_eq "no signing secret is current" "$(state '.enrollmentSecret // "none"')" "none"
assert_no_file "no signing keystore in tmpfs" "${TMPFS}/intermediate-ca-signing.p12"
assert_no_file "no signing keystore name on the files directory" "${FILES}/intermediate-ca-signing.jks"
assert_eq "the secret of the stack was not written" "$(cat "$(secret_file "${PKI_ENROLLMENT_CA_SECRET}")")" "placeholder"
assert_eq "it chains to S and R" "$(openssl verify -CAfile "${FILES}/root-ca.pem" -untrusted "${FILES}/intermediate-ca.pem" "${FILES}/enrollment-ca.pem" > /dev/null 2>&1 && echo yes)" "yes"
assert_contains "it is a CA with pathlen 0" "$(openssl x509 -in "${FILES}/enrollment-ca.pem" -noout -ext basicConstraints)" "pathlen:0"
assert_eq "its public key is the one of the KMS token" "$(openssl x509 -in "${FILES}/enrollment-ca.pem" -noout -pubkey | openssl sha256)" \
  "$(pkcs11-tool --module "${SOFTHSM_LIB}" --token-label enrollment-ca-01 --login --pin 1234 --read-object --type pubkey --label enrollment-ca-01 2> /dev/null | openssl pkey -pubin -inform DER -pubout 2> /dev/null | openssl sha256)"
assert_eq "the admin certificate is signed by it" "$(issuer_ok "${FILES}/admin.pem" "${FILES}/enrollment-ca.pem")" "yes"
assert_eq "the chain in admin.p12 has Enrollment CA, S and R" "$(openssl pkcs12 -in "${FILES}/admin.p12" -passin "pass:${TEST_KS_PASS}" -nokeys 2> /dev/null | grep -c 'BEGIN CERTIFICATE')" "4"
assert_eq "its CRL verifies against it" "$(openssl crl -in "${FILES}/crl/enrollment-ca-01.crl" -CAfile "${FILES}/enrollment-ca.pem" -noout -verify 2>&1 | head -1)" "verify OK"
assert_eq "the server truststore has it" "$(keytool -list -keystore "${FILES}/truststore-intermediate-ca.jks" -storepass "${TEST_KS_PASS}" 2> /dev/null | grep -c 'enrollment-ca-01')" "1"
assert_eq "the enrollment signer is active for this stack" "$("${SIGNER_SH}" active && echo yes || echo no)" "yes"
find "${TMPFS}" -mindepth 1 -delete 2> /dev/null
assert_eq "a later start restores nothing and exits 0" "$("${BOOTSTRAP}" > "${WORK}/bootstrap.log" 2>&1; echo $?)" "0"
assert_contains "it says the key is in KMS" "$(cat "${WORK}/bootstrap.log")" "has its key in KMS"
assert_eq "the first Enrollment CA rotation makes generation 2, also in KMS" "$(env PKI_ROTATION_NOW="$(at 11)" PKI_ROTATE_TASK_STARTED="$(at 0)" "${ROT}" start enrollment > "${WORK}/run.log" 2>&1; env PKI_ROTATION_NOW="$(at 11)" PKI_ROTATE_TASK_STARTED="$(at 0)" "${ROT}" run >> "${WORK}/run.log" 2>&1; state '.kmsEnrollment | join(",")')/$(state .numbers.enrollment)" "1,2/2"

echo "Enrollment CA 01 stays a software key when its KMS key is not configured"
SAVED2="${PKI_KMS_CA_KEYS}"
export PKI_KMS_CA_KEYS="${SAVED_KEYS}"
new_stack softboot
assert_eq "no KMS generation" "$(state '.kmsEnrollment // "none"')" "none"
assert_file "the signing keystore is there" "${TMPFS}/intermediate-ca-signing.p12"
export PKI_KMS_CA_KEYS="${SAVED2}"

echo "pki-legacy-reset.sh reset --rebuild"
echo placeholder > "$(secret_file "${PKI_ENROLLMENT_CA_SECRET}")"
new_stack rebuild
OLD_ROOT_FP="$(fp "${FILES}/root-ca.pem")"
assert_eq "reset without --rebuild refuses a stack with the first-boot PKI" "$("${RESET}" reset > "${WORK}/run.log" 2>&1; echo $?)" "1"
assert_contains "it says so" "$(cat "${WORK}/run.log")" "reset --rebuild builds it again"
assert_eq "--rebuild --dry-run: exit 0" "$("${RESET}" reset --rebuild --dry-run > "${WORK}/run.log" 2>&1; echo $?)" "0"
assert_contains "it lists pki-state.json" "$(cat "${WORK}/run.log")" "pki-state.json"
assert_contains "it lists the CRLs" "$(cat "${WORK}/run.log")" "    crl"
assert_file "nothing moved" "${FILES}/pki-state.json"
assert_eq "--rebuild: exit 0" "$("${RESET}" reset --rebuild > "${WORK}/run.log" 2>&1; echo $?)" "0"
LEGACY="$(ls -d "${FILES}"/legacy-pki-* | head -1)"
assert_no_file "the state file moved" "${FILES}/pki-state.json"
assert_no_file "ca.pem moved" "${FILES}/ca.pem"
assert_no_file "the CRLs moved" "${FILES}/crl"
assert_file "the state file is in the legacy directory" "${LEGACY}/pki-state.json"
assert_file "the CRLs are in the legacy directory" "${LEGACY}/crl/enrollment-ca-01.crl"
assert_file "the admin certificate is too" "${LEGACY}/admin.p12"
assert_eq "restore puts the first-boot PKI back" "$("${RESET}" restore "$(basename "${LEGACY}")" > "${WORK}/run.log" 2>&1; echo $?)/$(state .names.enrollment | grep -c 'Enrollment CA 01')/$([[ -f "${FILES}/ca.pem" && -d "${FILES}/crl" ]] && echo back)" "0/1/back"
assert_eq "reset --rebuild again: exit 0" "$("${RESET}" reset --rebuild > "${WORK}/run.log" 2>&1; echo $?)" "0"
assert_eq "the next start builds a new PKI: exit 0" "$("${BOOTSTRAP}" > "${WORK}/bootstrap.log" 2>&1; echo $?)" "0"
assert_contains "it says it bootstraps" "$(cat "${WORK}/bootstrap.log")" "bootstrapping"
assert_eq "the new PKI is a new one (another Root CA certificate)" "$([[ "$(fp "${FILES}/root-ca.pem")" != "${OLD_ROOT_FP}" ]] && echo new)" "new"
assert_eq "Enrollment CA 01 of the new PKI is in KMS, as the settings say" "$(state '.kmsEnrollment | join(",")')" "1"
LEGACY2="$(ls -d "${FILES}"/legacy-pki-* | head -1)"
assert_eq "purge deletes the old PKI" "$("${RESET}" purge "$(basename "${LEGACY2}")" > "${WORK}/run.log" 2>&1; echo $?)/$([[ -d "${LEGACY2}" ]] && echo there || echo gone)" "0/gone"

echo
echo "${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 ]]
