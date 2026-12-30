#!/bin/bash
# Helpers shared by the rotation scripts server-cert-rotate.sh (#131) and admin-cert-rotate.sh (#132).
# Sourced after pki-bootstrap.sh (which provides log and the settings). Defines no state of its own.
_ROTATE_COMMON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
METRICS="${_ROTATE_COMMON_DIR}/cert-metrics.sh"
emit() { "${METRICS}" emit "$1" 1 || true; }
days_left() { # pem -> whole days until notAfter (negative when expired)
  local end
  end="$(openssl x509 -in "$1" -noout -enddate | cut -d= -f2)" || return 1
  echo $(( ($(date -d "${end}" +%s) - $(date +%s)) / 86400 ))
}
pub_of_cert() { openssl x509 -in "$1" -noout -pubkey 2> /dev/null | openssl sha256 2> /dev/null; }
pub_of_key() { openssl pkey -in "$1" -pubout 2> /dev/null | openssl sha256 2> /dev/null; }
fp_of_cert() { openssl x509 -in "$1" -noout -fingerprint -sha256 2> /dev/null; }
# A rolling deployment makes every node load new keystores and CoreConfig.xml (TAK Server reads them only at start).
# PKI_ROTATE_NO_DEPLOY=1 skips it (tests; the old name SERVER_CERT_ROTATE_NO_DEPLOY works too).
# In a cluster (ECS_Control_Service_Name) the nodes take CoreConfig.xml from the control task, so that task is replaced first
# and the nodes only once it is up again. On the control task itself the order is the other way round: its replacement
# ends the script.
ecs_redeploy() { # service
  local i
  for i in 1 2 3; do
    aws ecs update-service --cluster "${ECS_Cluster_Name}" --service "$1" --force-new-deployment > /dev/null 2>&1 && return 0
    sleep "${PKI_ROTATE_RETRY_DELAY:-${SERVER_CERT_ROTATE_RETRY_DELAY:-5}}"
  done
  return 1
}
trigger_deployment() {
  if [[ "${PKI_ROTATE_NO_DEPLOY:-${SERVER_CERT_ROTATE_NO_DEPLOY:-0}}" == "1" ]]; then log "deployment skipped (PKI_ROTATE_NO_DEPLOY=1)"; return 0; fi
  if [[ -z "${ECS_Cluster_Name:-}" || -z "${ECS_Service_Name:-}" ]]; then log "ECS_Cluster_Name or ECS_Service_Name is not set"; return 1; fi
  local control="${ECS_Control_Service_Name:-}"
  if [[ -n "${control}" && "${TAK_ROLE:-}" != "control" ]]; then
    ecs_redeploy "${control}" || return 1
    log "waiting for the new control task before the node tasks are replaced (a few minutes). If this session ends before that, run: aws ecs update-service --cluster ${ECS_Cluster_Name} --service ${ECS_Service_Name} --force-new-deployment"
    trap '' HUP # a dropped ECS Exec session must not leave the node tasks on the old files
    aws ecs wait services-stable --cluster "${ECS_Cluster_Name}" --services "${control}" > /dev/null 2>&1 \
      || log "WARNING: the control task is not stable yet; the node tasks are replaced anyway"
  fi
  ecs_redeploy "${ECS_Service_Name}" || return 1
  log "rolling deployment started: every node loads the new certificates"
  if [[ -n "${control}" && "${TAK_ROLE:-}" == "control" ]]; then ecs_redeploy "${control}" || return 1; fi
  return 0
}

# Mission tokens. TAK Server signs the token of a mission subscription with the private key of <security><tls>
# (takserver.jks). A token signed with a replaced key stops working: a password protected mission answers 403, and in an
# open mission the holder drops to the default role. createCoreConfig.sh therefore lists every keystore kept here as
# <missionTls>, which TAK Server uses to verify tokens and never to sign them. Call this before takserver.jks is replaced.
# The copy is protected with KS_PASS_NEW, else TAK_KEYSTORE_PASS, else the TAK default. Returns 1 if nothing was kept.
retain_mission_key() { # takserver.jks
  local src="$1" dir="${FILES_DIR}/mission-keys" pass old="" fp dest
  local new="${KS_PASS_NEW:-${TAK_KEYSTORE_PASS:-${KS_PASS_LEGACY}}}"
  [[ -s "${src}" ]] || { log "mission tokens: there is no ${src} to keep"; return 1; }
  for pass in "${KS_PASS:-}" "${TAK_KEYSTORE_PASS:-}" "${KS_PASS_LEGACY}"; do
    [[ -n "${pass}" ]] || continue
    if MK_OLD="${pass}" keytool -list -keystore "${src}" -storepass:env MK_OLD > /dev/null 2>&1; then old="${pass}"; break; fi
  done
  [[ -n "${old}" ]] || { log "mission tokens: cannot open ${src}"; return 1; }
  fp="$(MK_OLD="${old}" keytool -exportcert -rfc -alias takserver -keystore "${src}" -storepass:env MK_OLD 2> /dev/null \
    | openssl x509 -noout -fingerprint -sha256 2> /dev/null | cut -d= -f2 | tr -d ':' | cut -c1-16)"
  [[ -n "${fp}" ]] || { log "mission tokens: ${src} has no certificate takserver"; return 1; }
  dest="${dir}/takserver-${fp}.jks"
  [[ -s "${dest}" ]] && return 0
  ( umask 077; mkdir -p "${dir}" ) || { log "mission tokens: cannot create ${dir}"; return 1; }
  rm -f "${dest}.new"
  if ! MK_OLD="${old}" MK_NEW="${new}" keytool -importkeystore -noprompt \
      -srckeystore "${src}" -srcalias takserver -srcstorepass:env MK_OLD -srckeypass:env MK_OLD \
      -destkeystore "${dest}.new" -destalias takserver -deststoretype JKS -deststorepass:env MK_NEW -destkeypass:env MK_NEW > /dev/null 2>&1; then
    rm -f "${dest}.new"
    log "mission tokens: could not copy the key of ${src}"
    return 1
  fi
  chmod 600 "${dest}.new" && mv -f "${dest}.new" "${dest}" || { log "mission tokens: cannot write ${dest}"; return 1; }
  log "mission tokens: kept the current server key as ${dest}, so that tokens signed with it stay valid"
}
