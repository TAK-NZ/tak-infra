#!/bin/bash
# revoke-cert.sh - revoke a client certificate of an Enrollment CA (#204).
#
#   revoke-cert.sh <cert.pem> [--reason REASON] [--no-restart | --restart]
#   revoke-cert.sh --serial HEX --ca enrollment-ca-NN --subject /O=TAK.NZ/CN=name --not-after DATE [--reason REASON] [--no-restart]
#   revoke-cert.sh --list
#
# The certificate goes into the CRL of the Enrollment CA that issued it (pki-crl-lib.sh), which is signed with that
# CA's key and written to /opt/tak/certs/files/crl. TAK Server reads CRLs only at start, so unless --no-restart is
# given the script starts a rolling deployment (4 to 9 minutes until the revocation is in force; the old task keeps
# serving until the new one is healthy). The revocation is per certificate: another certificate with the same CN keeps
# working. Reasons: unspecified (default), keyCompromise, CACompromise, affiliationChanged, superseded,
# cessationOfOperation, certificateHold. For a certificate that TAK Server issued itself through enrolment, TAK
# Server's own revocation (certadmin API) is immediate and needs no restart; this is for certificates it does not
# know, such as the admin certificate, and for a leaked key.
# With OCSP on (PKI_ENROLLMENT_OCSP, enrollment-signer.sh ocsp) a certificate that carries the responder address is
# refused for new connections within a second, on port 8089 and on the API port 8443, because the responder reads the
# same index; the script then also drops the live connections of that CN through the API (/Marti/api/subscriptions,
# admin certificate), since an open connection is not checked again. **No rolling deployment is started then**, if the
# responder answers (enrollment-signer.sh ocsp-healthy): the CRL file is current on disk and TAK Server loads it at its
# next start, whenever that is (a deployment, a rotation). The rolling deployment is still started when the
# certificate has no OCSP address (issued before OCSP was on, or a revocation by --serial, where the address is not
# known), when the responder does not answer, or when --restart is given. --no-restart never starts one.
# Emits the metric CertificateRevoked (alert, #129). Takes the cluster lock `pki-rotation`.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKI_BOOTSTRAP_SOURCE_ONLY=1
# shellcheck source=pki-bootstrap.sh
source "${SCRIPT_DIR}/pki-bootstrap.sh"
# shellcheck source=pki-rotate-common.sh
source "${SCRIPT_DIR}/pki-rotate-common.sh"
usage() { sed -n '3,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 64; }
list() {
  local a
  while IFS= read -r a; do
    echo "${a} ($(crl_file "${a}")):"
    awk -F'\t' '$1 == "R" {print "  serial " $4 "  " $6 "  revoked " $3}' "${CRL_DIR}/db/${a}/index.txt" 2> /dev/null
    [[ -s "${CRL_DIR}/db/${a}/index.txt" ]] || echo "  (nothing revoked)"
  done < <(crl_aliases)
}
ENROLLMENT_SIGNER_SCRIPT="${ENROLLMENT_SIGNER_SCRIPT:-/opt/tak/scripts/enrollment-signer.sh}"
TAK_API_URL="${TAK_API_URL:-https://localhost:8443}"
ocsp_on() { [[ -x "${ENROLLMENT_SIGNER_SCRIPT}" ]] && "${ENROLLMENT_SIGNER_SCRIPT}" ocsp; }
# Drops the live connections of one CN: the subscriptions of TAK Server whose DN has that CN. Another certificate of the
# same CN that is still valid reconnects at once. Best effort: a failure is logged and does not fail the revocation.
kick_connections() { # cn
  local cn="$1" api="${TAK_API_URL}/Marti/api/subscriptions" p12="${FILES_DIR}/admin.p12" uids uid n=0
  [[ -n "${cn}" ]] || return 0
  [[ -s "${p12}" ]] || { log "no admin certificate (${p12}): the live connections of ${cn} are not dropped"; return 0; }
  # The passphrase goes to curl on its standard input (a config line), not on the command line
  uids="$(printf 'cert = "%s:%s"\n' "${p12}" "${KS_PASS}" | curl -sk -m 20 --cert-type P12 -K - "${api}/all" 2> /dev/null \
    | jq -r --arg cn "${cn}" '.data[]? | select(((.dn // "") | split(",") | map(sub("^ +"; "")) | any(. == ("CN=" + $cn)))) | .subscriptionUid' 2> /dev/null)" \
    || { log "could not list the connections of TAK Server: the live connections of ${cn} are not dropped"; return 0; }
  while IFS= read -r uid; do
    [[ "${uid}" =~ ^[A-Za-z0-9:._-]+$ ]] || continue
    if printf 'cert = "%s:%s"\n' "${p12}" "${KS_PASS}" | curl -sk -m 20 -X DELETE --cert-type P12 -K - "${api}/delete/${uid}" > /dev/null 2>&1; then n=$((n + 1)); else log "could not drop connection ${uid}"; fi
  done <<< "${uids}"
  log "dropped ${n} live connection(s) of ${cn}"
}
cn_of_subject() { sed -n 's#\(^\|.*[/,]\)CN=\([^/,]*\).*#\2#p' <<< "$1" | head -1; }
main() {
  local covered=0 force=0 pem="" serial="" ca="" subject="" notafter="" reason="unspecified" restart=1 do_list=0 rc=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --serial) serial="${2:-}"; shift ;;
      --ca) ca="${2:-}"; shift ;;
      --subject) subject="${2:-}"; shift ;;
      --not-after) notafter="${2:-}"; shift ;;
      --reason) reason="${2:-}"; shift ;;
      --no-restart) restart=0 ;;
      --restart) force=1 ;;
      --list) do_list=1 ;;
      -h | --help) usage ;;
      -*) usage ;;
      *) [[ -z "${pem}" ]] || usage; pem="$1" ;;
    esac
    shift
  done
  [[ -f "${STATE_FILE}" ]] || { log "revoke-cert: not applicable (no first-boot PKI on this stack)"; exit 0; }
  trust_ensure_manifest || die "cannot write the trust manifest"
  if (( do_list )); then list; exit 0; fi
  if [[ -n "${pem}" && -z "${serial}" ]]; then
    with_cluster_lock pki-rotation crl_revoke_cert "${pem}" "${reason}" || rc=$?
  elif [[ -z "${pem}" && -n "${serial}" && -n "${ca}" && -n "${subject}" && -n "${notafter}" ]]; then
    with_cluster_lock pki-rotation crl_revoke_serial "${ca}" "${serial}" "${notafter}" "${subject}" "${reason}" || rc=$?
  else
    usage
  fi
  if (( rc == 10 )); then
    "${METRICS}" emit CertificateRevoked 1 || true
    if ocsp_on; then
      local cn=""
      if [[ -n "${pem}" ]]; then
        cn="$(cn_of_subject "$(openssl x509 -in "${pem}" -noout -subject -nameopt RFC2253 2> /dev/null | sed 's/^subject= *//')")"
        if openssl x509 -in "${pem}" -noout -ext authorityInfoAccess 2> /dev/null | grep -q 'OCSP'; then
          if "${ENROLLMENT_SIGNER_SCRIPT}" ocsp-healthy; then
            covered=1; log "OCSP: new connections with this certificate are refused from now on"
          else
            log "WARNING: the OCSP responder does not answer: the certificate is refused only after the next start of TAK Server"
          fi
        else
          log "this certificate has no OCSP address: it is refused after the next start of TAK Server"
        fi
      else
        cn="$(cn_of_subject "${subject}")"
        log "OCSP: a certificate with an OCSP address is refused from now on, one without it after the next start of TAK Server"
      fi
      kick_connections "${cn}"
    fi
    if (( restart && covered && !force )); then
      log "OCSP covers this certificate: no rolling deployment (the CRL on disk is current for the next start of TAK Server; --restart starts one now)"
    elif (( restart )); then
      trigger_deployment || { log "ERROR: the rolling deployment could not be started: the revocation is in force after the next start of TAK Server"; exit 1; }
    else
      if ocsp_on; then log "no restart requested: the CRL is current after the next start of TAK Server (certificates without an OCSP address, and the case that the responder is down)"
      else log "no restart requested: the revocation is in force after the next start of TAK Server"; fi
    fi
    exit 0
  fi
  exit "${rc}"
}
main "$@"
