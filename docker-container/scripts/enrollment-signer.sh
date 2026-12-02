#!/bin/bash
# enrollment-signer.sh - the service that signs client certificates with the Enrollment CA key in KMS.
#
# When the current Enrollment CA has its key in KMS (pki-state.json `.kmsEnrollment`, set by the Enrollment CA rotation
# with pki.kmsCa.enrollmentCaKms), TAK Server runs in its Microsoft CA mode: createCoreConfig.sh writes
# <certificateSigning CA="MicrosoftCA"> and TAK Server sends each CSR to this service (MS-WSTEP, https://localhost:8447/CES).
# The service (docker/enrollment-signer, Go) signs with kms:Sign and returns the certificate and its chain. TAK Server then
# never holds a key that can sign a client certificate.
#
# Commands:
#   start       when the current Enrollment CA is a KMS generation: write the TLS files and the chain into tmpfs, start the
#               service in the background (restarted if it exits). Does nothing otherwise. Exit 0.
#   password    the password of the UsernameToken that TAK Server sends (derived from takserver.key, so every node of a
#               stack computes the same one; only the processes in this container reach the loopback port)
#   active      exit 0 when the current Enrollment CA is a KMS generation, 1 otherwise
#   ocsp-healthy  exit 0 when OCSP is on and the responder answers with a signature that verifies (what revoke-cert.sh asks
#               before it skips the rolling deployment)
#   ocsp        exit 0 when OCSP is on: the current Enrollment CA is a KMS generation and PKI_ENROLLMENT_OCSP is 1/true.
#               createCoreConfig.sh then writes enableOCSP="true" and start-tak.sh needs nothing else (this script writes
#               the Java security property file for the API process).
#
# Environment:
#   PKI_KMS_CA_KEYS   <label>=<kms key id> pairs (set by the CDK stack)
#   PKI_CLIENT_CERT_DAYS (365)   lifetime of a client certificate (cut to what the Enrollment CA has left)
#   ENROLLMENT_SIGNER_CHANNELS (true)   add the "channels enabled" key usage to every client certificate
#   PKI_FILES_DIR (/opt/tak/certs/files) PKI_TMPFS_DIR (/dev/shm/tak-pki) ENROLLMENT_SIGNER_BIN (/opt/tak/bin/enrollment-signer)
#   ENROLLMENT_SIGNER_PORT (8447)
#   PKI_ENROLLMENT_OCSP (unset = off)   1/true: every client certificate carries the OCSP responder address, and the signer
#               answers OCSP requests on 127.0.0.1:ENROLLMENT_SIGNER_OCSP_PORT (2560) for every Enrollment CA with a key
#               in KMS, from the revocation index of revoke-cert.sh (crl/db/<alias>/index.txt). TAK Server asks it for each
#               new connection, so a revocation is in force within a second, without a restart (see docs/KMS_CA_KEYS.md).
#               The CRL stays: it is the answer when the responder is down.
#   PKI_OCSP_API_SECURITY (/opt/tak/ocsp-api.security)   Java security properties file for the API process
#   CERT_METRICS_SCRIPT (/opt/tak/scripts/cert-metrics.sh)   OCSP_HEALTH_SECONDS (300)
set -euo pipefail

FILES_DIR="${PKI_FILES_DIR:-/opt/tak/certs/files}"
TMPFS_DIR="${PKI_TMPFS_DIR:-/dev/shm/tak-pki}"
STATE_FILE="${FILES_DIR}/pki-state.json"
BIN="${ENROLLMENT_SIGNER_BIN:-/opt/tak/bin/enrollment-signer}"
PORT="${ENROLLMENT_SIGNER_PORT:-8447}"
OCSP_PORT="${ENROLLMENT_SIGNER_OCSP_PORT:-2560}"
OCSP_API_SECURITY="${PKI_OCSP_API_SECURITY:-/opt/tak/ocsp-api.security}"
METRICS="${CERT_METRICS_SCRIPT:-/opt/tak/scripts/cert-metrics.sh}"
RUN_DIR="${TMPFS_DIR}/enrollment-signer"
# shellcheck source=keystore-pass.sh
source "$(dirname "${BASH_SOURCE[0]}")/keystore-pass.sh"
SIGNER_USER="takserver"

log() { echo "TAK Server - enrollment signer: $*"; }
die() { echo "TAK Server - enrollment signer: ERROR: $*" >&2; exit 1; }

current_number() { jq -r '.numbers.enrollment // empty' "${STATE_FILE}" 2> /dev/null; }
is_active() {
  local n
  [[ -s "${STATE_FILE}" ]] || return 1
  n="$(current_number)"
  [[ -n "${n}" ]] || return 1
  jq -e --argjson n "${n}" '(.kmsEnrollment // []) | index($n) != null' "${STATE_FILE}" > /dev/null 2>&1
}

ocsp_wanted() { [[ "${PKI_ENROLLMENT_OCSP:-}" =~ ^(1|true|TRUE|True)$ ]]; }
cmd_password() {
  [[ -s "${FILES_DIR}/takserver.key" ]] || die "${FILES_DIR}/takserver.key is missing"
  { printf 'enrollment-signer:'; cat "${FILES_DIR}/takserver.key"; } | sha256sum | cut -c1-32
}

key_id_of() { # label
  local pair
  IFS=',' read -ra pairs <<< "${PKI_KMS_CA_KEYS:-}"
  for pair in "${pairs[@]}"; do
    [[ "${pair%%=*}" == "$1" ]] && { echo "${pair#*=}"; return 0; }
  done
  return 1
}

# -ocsp-ca arguments: every Enrollment CA of the trust manifest whose key is in KMS (a generation in .kmsEnrollment)
# and that has a revocation index. One argument per line: <ca certificate>=<index file>=<KMS key id>
ocsp_ca_args() {
  local alias n file key_id idx
  [[ -s "${STATE_FILE}" ]] || return 0
  while IFS=$'\t' read -r alias file; do
    n=$(( 10#${alias##*-} ))
    jq -e --argjson n "${n}" '(.kmsEnrollment // []) | index($n) != null' "${STATE_FILE}" > /dev/null 2>&1 || continue
    key_id="$(key_id_of "${alias}")" || continue
    idx="${FILES_DIR}/crl/db/${alias}/index.txt"
    [[ -s "${FILES_DIR}/${file}" ]] || continue
    printf '%s\n' "-ocsp-ca" "${FILES_DIR}/${file}=${idx}=${key_id}"
  done < <(jq -r '.trust.entries[]? | select(.alias | test("^enrollment-ca-[0-9]{2}$")) | [.alias, .file] | @tsv' "${STATE_FILE}" 2> /dev/null)
}
# One OCSP request for a serial that was never issued: the answer must be signed by the current Enrollment CA.
ocsp_probe() {
  timeout 15 openssl ocsp -issuer "${FILES_DIR}/enrollment-ca.pem" -serial 0x1 -url "http://127.0.0.1:${OCSP_PORT}" \
    -CAfile "${FILES_DIR}/enrollment-ca.pem" -no_nonce -timeout 10 2>&1 | grep -q "Response verify OK"
}
# Every OCSP_HEALTH_SECONDS: the responder answers with a good signature, or the metric OcspResponderUnhealthy is 1 (alert).
ocsp_health_loop() {
  sleep 45
  while true; do
    if ocsp_probe; then "${METRICS}" emit OcspResponderUnhealthy 0 || true
    else log "ERROR: the OCSP responder does not answer; TAK Server falls back to the CRL"; "${METRICS}" emit OcspResponderUnhealthy 1 || true; fi
    sleep "${OCSP_HEALTH_SECONDS:-300}"
  done
}
write_files() {
  keystore_pass_init || die "no keystore passphrase"
  mkdir -p "${RUN_DIR}"; chmod 700 "${RUN_DIR}"
  # the chain: the Enrollment CA certificate, then the certificates above it up to the Root CA
  [[ -s "${FILES_DIR}/enrollment-ca.pem" && -s "${FILES_DIR}/enrollment-chain.pem" ]] || die "enrollment-ca.pem or enrollment-chain.pem is missing in ${FILES_DIR}"
  ( umask 077; cat "${FILES_DIR}/enrollment-ca.pem" "${FILES_DIR}/enrollment-chain.pem" > "${RUN_DIR}/ca-chain.pem" )
  # the TLS certificate of the service: self-signed, for localhost, new at every start; TAK Server's truststore for it
  # holds this one certificate
  ( umask 077
    openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 30 -keyout "${RUN_DIR}/tls.key" -out "${RUN_DIR}/tls.pem" \
      -subj "/O=TAK.NZ/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" -addext "basicConstraints=critical,CA:FALSE" \
      -addext "keyUsage=critical,digitalSignature,keyEncipherment" -addext "extendedKeyUsage=serverAuth" 2> /dev/null ) || die "could not make the TLS certificate"
  rm -f "${RUN_DIR}/truststore.jks"
  keytool -importcert -noprompt -alias enrollment-signer -file "${RUN_DIR}/tls.pem" -keystore "${RUN_DIR}/truststore.jks" \
    -storetype JKS -storepass:env KS_PASS > /dev/null 2>&1 || die "could not make the truststore"
  chmod 644 "${RUN_DIR}/truststore.jks" "${RUN_DIR}/tls.pem"
}

cmd_ocsp() { is_active && ocsp_wanted; }
cmd_ocsp_healthy() { cmd_ocsp && ocsp_probe; }
cmd_start() {
  find "${OCSP_API_SECURITY}" -delete 2> /dev/null || true
  is_active || { log "the Enrollment CA key is not in KMS: TAK Server signs by itself"; return 0; }
  local n label key_id
  n="$(current_number)"
  label="$(printf 'enrollment-ca-%02d' "${n}")"
  key_id="$(key_id_of "${label}")" || die "PKI_KMS_CA_KEYS has no ${label}"
  [[ -x "${BIN}" ]] || die "${BIN} is not there"
  write_files
  ENROLLMENT_SIGNER_USER="${SIGNER_USER}" ENROLLMENT_SIGNER_PASSWORD="$(cmd_password)"
  export ENROLLMENT_SIGNER_USER ENROLLMENT_SIGNER_PASSWORD
  local ocsp_args=()
  if ocsp_wanted; then
    local line
    while IFS= read -r line; do ocsp_args+=("${line}"); done < <(ocsp_ca_args)
    ocsp_args+=(-ocsp-listen "127.0.0.1:${OCSP_PORT}" -ocsp-url "http://127.0.0.1:${OCSP_PORT}")
    # TAK Server's API process (port 8443) asks the responder only when this Java property is set; the messaging process
    # (port 8089) sets it itself. start-tak's JVM flags read the file; a missing file changes nothing.
    ( umask 022; printf 'ocsp.enable=true\n' > "${OCSP_API_SECURITY}" ) || die "could not write ${OCSP_API_SECURITY}"
    log "OCSP is on: the responder answers on 127.0.0.1:${OCSP_PORT}"
  fi
  log "starting the service for ${label} (key ${key_id}) on 127.0.0.1:${PORT}"
  # restarted if it exits; its output goes to the container log
  (
    while true; do
      "${BIN}" -addr "127.0.0.1:${PORT}" -tls-cert "${RUN_DIR}/tls.pem" -tls-key "${RUN_DIR}/tls.key" -kms-key "${key_id}" \
        -ca-chain "${RUN_DIR}/ca-chain.pem" -validity-days "${PKI_CLIENT_CERT_DAYS:-365}" -channels="${ENROLLMENT_SIGNER_CHANNELS:-true}" "${ocsp_args[@]}" || true
      echo "TAK Server - enrollment signer: the service exited, starting it again in 3 seconds" >&2
      sleep 3
    done
  ) &
  if ocsp_wanted; then ocsp_health_loop & fi
  # wait until it answers (TLS handshake), so the first enrolment does not fail on a start race
  for _ in $(seq 1 30); do
    if curl -s -o /dev/null --max-time 2 --cacert "${RUN_DIR}/tls.pem" "https://localhost:${PORT}/CES"; then log "ready"; return 0; fi
    sleep 1
  done
  die "the service does not answer on port ${PORT}"
}

case "${1:-}" in
  start)    cmd_start ;;
  password) cmd_password ;;
  active)   is_active ;;
  ocsp)     cmd_ocsp ;;
  ocsp-healthy) cmd_ocsp_healthy ;;
  *) echo "Usage: enrollment-signer.sh start|password|active|ocsp|ocsp-healthy" >&2; exit 2 ;;
esac
