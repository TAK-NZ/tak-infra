#!/bin/bash
# Tests for the Intermediate CA and Root CA rotations on a stack whose Enrollment CA has its key in KMS (first boot with
# PKI_ENROLLMENT_KMS=1). Those rotations rebuilt the signing keystore of the Enrollment CA; with the key in KMS there is
# none, and only the chain file (enrollment-chain.pem) changes. The complete scenarios with a software key are in
# test-rotation-intermediate.sh and test-rotation-root.sh; this one follows the same days and checks what is different.
#
# Same set-up as those tests (test/KmsCa/pki-harness.sh): SoftHSM2 tokens for the KMS keys, a stub `aws`, stubs for `java`
# and `curl`, a coverage check that prints a number from a file, a clock that the test moves.
# Needs: openssl 3 with the libp11 "pkcs11" engine, softhsm2, opensc, jq, keytool.
# Run from the repository root:  test/KmsCa/test-rotation-kms-cl.sh
# shellcheck source=keystore-pass-env.sh
source "$(dirname "${BASH_SOURCE[0]}")/keystore-pass-env.sh"
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/pki-harness.sh"
BOOTSTRAP="${REPO_ROOT}/docker-container/scripts/pki-bootstrap.sh"
ROT="${REPO_ROOT}/docker-container/scripts/pki-rotate.sh"
export StackName=TAK-Test CLUSTER_LOCK_POLL=0.2 ECS_Cluster_Name=test-cluster ECS_Service_Name=test-service PKI_ROTATE_RETRY_DELAY=0
export PKI_KMS_CA_KEYS="${PKI_KMS_CA_KEYS},root-ca-02=33333333-3333-4333-8333-333333333333,intermediate-ca-02=44444444-4444-4444-8444-444444444444,enrollment-ca-01=55555555-5555-4555-8555-555555555555,enrollment-ca-02=66666666-6666-4666-8666-666666666666,enrollment-ca-03=77777777-7777-4777-8777-777777777777"
export PKI_ENROLLMENT_KMS=1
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
cat > "${WORK}/coverage.sh" <<'EOF'
#!/bin/bash
case "$*" in
  *--json*) echo '{"stragglers":0,"unknown":0,"activeDays":30,"users":[]}' ;;
  *--list*) echo "(nobody)" ;;
  *) cat "${STUB_LOG}/coverage.count" 2> /dev/null || echo 0 ;;
esac
EOF
chmod +x "${WORK}/bin/java-stub" "${WORK}/bin/curl-stub" "${WORK}/leaf.sh" "${WORK}/coverage.sh"
export JAVA_BIN="${WORK}/bin/java-stub" CURL_BIN="${WORK}/bin/curl-stub" TAK_USER_MANAGER_JAR=/nonexistent/UserManager.jar
export PKI_ROTATE_LEAF_SCRIPTS="${WORK}/leaf.sh" PKI_ROTATE_COVERAGE_CMD="${WORK}/coverage.sh"
export PKI_ROOT_DAYS=700 PKI_INTERMEDIATE_DAYS=500 PKI_ENROLLMENT_CA_DAYS=100 PKI_SERVER_CERT_DAYS=30 PKI_ADMIN_CERT_DAYS=30
export PKI_CLIENT_CERT_DAYS=20 PKI_ROTATION_BUFFER_DAYS=10 PKI_ENROLLMENT_CA_ROTATION_DAYS=10 PKI_ADMIN_CERT_RENEW_DAYS=10 PKI_SERVER_CERT_RENEW_DAYS=10
T=$(date +%s)
DAY=86400
at() { echo $(( T + $1 * DAY )); }
new_stack() {
  fresh "$1"
  export StackName="TAK-$1"
  "${BOOTSTRAP}" > "${WORK}/bootstrap.log" 2>&1 || { echo "bootstrap of $1 failed"; tail -5 "${WORK}/bootstrap.log"; exit 1; }
  local f; for f in metrics ecs aws sns java coverage-args delete; do : > "${STUB_LOG}/${f}.log"; done
  echo 0 > "${STUB_LOG}/coverage.count"
}
orch() { # day task-started-day
  env PKI_ROTATION_NOW="$(at "$1")" PKI_ROTATE_TASK_STARTED="$(at "${2:-0}")" PKI_ALERT_TOPIC_ARN="arn:aws:sns:ap-southeast-6:1:alert" "${ROT}" run > "${WORK}/run.log" 2>&1
  echo $?
}
rot() { env PKI_ROTATION_NOW="$(at "${NOWDAY:-0}")" "${ROT}" "$@" > "${WORK}/run.log" 2>&1; echo $?; }
state() { jq -r "$1" "${FILES}/pki-state.json"; }
rstate() { jq -r "$1" "${FILES}/rotation-state.json"; }
ncerts() { grep -c 'BEGIN CERTIFICATE' "$1"; }
secret_file() { echo "${STUB_SECRETS}/$(echo "$1" | tr '/:' '__')"; }
# a client certificate signed with the current Enrollment CA key in KMS, checked against the chain that enrolments carry
issue_and_check() { # name -> yes/no
  local label
  label="$(printf 'enrollment-ca-%02d' "$(state .numbers.enrollment)")"
  openssl req -new -newkey rsa:2048 -nodes -keyout "${WORK}/lk.key" -out "${WORK}/lk.csr" -subj "/O=TAK.NZ/CN=$1" 2> /dev/null
  printf '[ client ]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=critical,clientAuth\nauthorityKeyIdentifier=keyid:always\n' > "${WORK}/lk.ext"
  "${WORK}/kms-ca-wrapper.sh" sign "${label}" "${FILES}/enrollment-ca.pem" "${WORK}/lk.csr" "${WORK}/leaf-$1.pem" 5 client "${WORK}/lk.ext" > /dev/null 2>&1 || { echo no; return; }
  # what the enrollment signer returns: [Enrollment CA, chain of enrollment-chain.pem]; the root is the last certificate
  local chain="${WORK}/signer-chain.pem"
  cat "${FILES}/enrollment-ca.pem" "${FILES}/enrollment-chain.pem" > "${chain}"
  local root="${WORK}/root-last.pem"
  awk '/BEGIN CERTIFICATE/ {n++} {b[n] = b[n] $0 "\n"} END {printf "%s", b[n]}' "${chain}" > "${root}"
  openssl verify -CAfile "${root}" -untrusted "${chain}" "${WORK}/leaf-$1.pem" > /dev/null 2>&1 && echo yes || echo no
}
no_signing_keystore() { [[ ! -e "${TMPFS}/intermediate-ca-signing.p12" && ! -e "${FILES}/intermediate-ca-signing.p12" ]] && echo none || echo present; }

echo "Intermediate CA rotation with the Enrollment CA key in KMS"
new_stack inter
assert_eq "Enrollment CA 01 is in KMS" "$(state '.kmsEnrollment | join(",")')" "1"
S_OLD="${WORK}/s-old.pem"; cp "${FILES}/intermediate-ca.pem" "${S_OLD}"
assert_eq "day 80: create and bridge: exit 0" "$(orch 80 0)" "0"
assert_eq "no error in the log" "$(grep -c ERROR "${WORK}/run.log")" "0"
assert_eq "the bridge made Enrollment CA 02 in KMS too" "$(state '.kmsEnrollment | join(",")')/$(state .numbers.enrollment)" "1,2/2"
assert_eq "no secret for it" "$([[ -e "$(secret_file "${StackName}/TAK-Server/Enrollment-CA-02")" ]] && echo yes || echo no)" "no"
A="${FILES}/trust-certs/intermediate-ca-02-bridge.pem"
assert_eq "Enrollment CA 02 chains to R through A and S_old" "$(openssl verify -CAfile "${FILES}/root-ca.pem" -untrusted <(cat "${A}" "${S_OLD}") "${FILES}/enrollment-ca.pem" > /dev/null 2>&1 && echo yes)" "yes"
assert_eq "enrollment-chain.pem is [A, S_old, R]" "$(cmp "${FILES}/enrollment-chain.pem" <(cat "${A}" "${S_OLD}" "${FILES}/root-ca.pem") && echo same)" "same"
assert_eq "no signing keystore" "$(no_signing_keystore)" "none"
assert_eq "an enrolment (KMS key) verifies through A and S_old to R" "$(issue_and_check bridge)" "yes"
assert_eq "day 82: the admin step: exit 0" "$(orch 82 81)" "0"
assert_eq "the admin certificate is signed by Enrollment CA 02" "$(openssl verify -no_check_time -partial_chain -CAfile "${FILES}/enrollment-ca.pem" <(openssl x509 -in "${FILES}/admin.pem") > /dev/null 2>&1 && echo yes)" "yes"
assert_eq "day 111: exit 0" "$(orch 111 81)" "0"
assert_eq "day 113: approval needed: exit 0" "$(orch 113 81)" "0"
assert_eq "the cut waits for its approval" "$(rstate '.active.waitingFor')" "approval"
assert_eq "approve" "$(NOWDAY=113 rot approve intermediate cut)" "0"
assert_eq "day 113, approved: exit 0" "$(orch 113 81)" "0"
assert_eq "no error in the log" "$(grep -c ERROR "${WORK}/run.log")" "0"
assert_contains "the log says only the chain file changes" "$(cat "${WORK}/run.log")" "has its key in KMS: only the chain file changes"
B="${FILES}/trust-certs/intermediate-ca-02.pem"
assert_eq "S_new (B) is the Intermediate CA" "$(cmp "${FILES}/intermediate-ca.pem" "${B}" && echo same)/$(state .numbers.intermediate)" "same/2"
assert_eq "enrollment-chain.pem is [B, R]" "$(cmp "${FILES}/enrollment-chain.pem" <(cat "${B}" "${FILES}/root-ca.pem") && echo same)" "same"
assert_eq "still no signing keystore" "$(no_signing_keystore)" "none"
assert_eq "an enrolment after the cut verifies through B to R" "$(issue_and_check cut)" "yes"
assert_eq "the admin certificate is signed by Enrollment CA 02 and chains through B" "$(openssl verify -CAfile "${FILES}/root-ca.pem" -untrusted <(cat "${FILES}/enrollment-ca.pem" "${B}") <(openssl x509 -in "${FILES}/admin.pem") > /dev/null 2>&1 && echo yes)" "yes"
assert_eq "day 142: exit 0" "$(orch 142 114)" "0"
assert_eq "day 145: exit 0" "$(orch 145 114)" "0"
assert_eq "retire waits for its approval" "$(rstate '.active.waitingFor')" "approval"
assert_eq "approve" "$(NOWDAY=145 rot approve intermediate retire)" "0"
assert_eq "day 145, approved: exit 0" "$(orch 145 114)" "0"
assert_eq "the rotation is finished" "$(rstate '.active') $(rstate '.history[-1].result')" "null done"
assert_eq "the manifest has R, B and Enrollment CA 02" "$(state '[.trust.entries[].alias] | join(",")')" "root-ca-01,enrollment-ca-02,intermediate-ca-02"
assert_eq "an enrolment after the retire still verifies" "$(issue_and_check retired)" "yes"

echo "Root CA rotation with the Enrollment CA key in KMS"
new_stack root
assert_eq "Enrollment CA 01 is in KMS" "$(state '.kmsEnrollment | join(",")')" "1"
assert_eq "day 160: create and switch: exit 0" "$(orch 160 0)" "0"
assert_eq "no error in the log" "$(grep -c ERROR "${WORK}/run.log")" "0"
assert_contains "the log says only the chain file changes" "$(cat "${WORK}/run.log")" "has its key in KMS: only the chain file changes"
assert_eq "enrollment-chain.pem is [C, R_new]" "$(ncerts "${FILES}/enrollment-chain.pem")" "2"
assert_eq "no signing keystore" "$(no_signing_keystore)" "none"
assert_eq "an enrolment carries the new root and verifies" "$(issue_and_check newroot)" "yes"
assert_eq "day 162: the admin step: exit 0" "$(orch 162 161)" "0"
assert_eq "day 191: exit 0" "$(orch 191 161)" "0"
assert_eq "day 193: approval needed: exit 0" "$(orch 193 161)" "0"
assert_eq "retire waits for its approval" "$(rstate '.active.waitingFor')" "approval"
assert_eq "approve" "$(NOWDAY=193 rot approve root retire)" "0"
assert_eq "day 193, approved: exit 0" "$(orch 193 161)" "0"
assert_eq "the rotation is finished" "$(rstate '.active') $(rstate '.history[-1].result')" "null done"
assert_eq "an enrolment after the retire verifies" "$(issue_and_check afterroot)" "yes"

echo
echo "${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 ]]
