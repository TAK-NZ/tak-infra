#!/bin/bash
#
# Pushes the standard ATAK settings to the Enrollment AND the Connection device profile of an environment: enrollment_config.pref
# to the first, connection_config.pref to the second. The ATAK role file cims-roles.json goes to both.
# Point it at an environment; it finds the rest itself:
#   - the TAK Server address, the update server address and the admin certificate come from the stack and its secrets
#     (read with the aws CLI, so log in to the AWS account of the environment first),
#   - the admin certificate and key are unpacked into a private temporary directory that is removed on exit,
#   - the files go to both profiles through upload-device-profile.sh.
#
# Why both: a device gets the Enrollment profile once, when it enrolls. A device that is enrolled already only gets the
# Connection profile, and only if "Apply TAK Server profile updates" (deviceProfileEnableOnConnect, which both files turn on) is
# on in its ATAK. ATAK asks once per start of ATAK, on the first successful connect: a change reaches an enrolled device the
# next time ATAK is started. A device enrolled before that setting was on never asks (docs/DEVICE_PROFILES.md).
# Why two files: ATAK writes every setting of an imported file again each time the profile changes, which sets back what a user
# changed. enrollment_config.pref has the defaults a user may change and the enforced settings, and is applied once. The Connection
# profile gets connection_config.pref, which has only the enforced settings (the locks, the update server, EUD Link).
# New devices get both files, which is harmless: the enforced settings are the same.
#
# Usage:
#   push-device-profiles.sh (--env demo|test | --stack <name> --region <region> [--aws-profile <p>])
#                           [--dry-run] [--yes] [--update-server-url <url>]
#                           [--enrollment-profile <name>] [--connection-profile <name>]
#                           [<file-or-dir> ...]
#
#   --env NAME           environment from environments.json (stack, region, AWS profile, expected account)
#   --stack, --region    a stack that is not in environments.json; --aws-profile picks the AWS CLI profile
#   --dry-run            show what would be pushed (account, stack, server, profiles) and change nothing
#   --yes                do not ask for confirmation (needed when there is no terminal)
#   --update-server-url  use this address instead of https://<host of TakServiceUrl>:8443/update
#   --enrollment-profile name of the Enrollment profile; default TAK-NZ-Enrollment
#   --connection-profile name of the Connection profile; default TAK-NZ-Connection
#   files                more files to push to both profiles, besides the standard settings of each
#
# A profile that does not exist is created and applies to all groups. A profile that exists keeps its groups. The script
# stops when a profile of that name has the other type. It prints the AWS account, region and stack before it pushes,
# and stops when the account is not the one of the environment.
#
# Examples:
#   ./push-device-profiles.sh --env demo --dry-run
#   ./push-device-profiles.sh --env demo
#   ./push-device-profiles.sh --env test --yes
# shellcheck disable=SC2034  # REGION, AWS_PROFILE_NAME and the like are read by lib/common.sh
set -euo pipefail
# shellcheck source=lib/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

usage() { awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"; exit 1; }

ENV_NAME=""; STACK_NAME=""; REGION=""; AWS_PROFILE_NAME=""; UPDATE_SERVER_URL=""
DRY_RUN=false; ASSUME_YES=false
ENROLLMENT_PROFILE="TAK-NZ-Enrollment"; CONNECTION_PROFILE="TAK-NZ-Connection"
declare -a INPUTS=()
while [ $# -gt 0 ]; do
    case "$1" in
        --env) ENV_NAME="${2:?}"; shift 2 ;;
        --stack) STACK_NAME="${2:?}"; shift 2 ;;
        --region) REGION="${2:?}"; shift 2 ;;
        --aws-profile) AWS_PROFILE_NAME="${2:?}"; shift 2 ;;
        --update-server-url) UPDATE_SERVER_URL="${2:?}"; shift 2 ;;
        --enrollment-profile) ENROLLMENT_PROFILE="${2:?}"; shift 2 ;;
        --connection-profile) CONNECTION_PROFILE="${2:?}"; shift 2 ;;
        --dry-run) DRY_RUN=true; shift ;;
        --yes) ASSUME_YES=true; shift ;;
        -h|--help) usage ;;
        -*) echo "Error: unknown option '$1'" >&2; usage ;;
        *) INPUTS+=("$1"); shift ;;
    esac
done
[ -n "$ENV_NAME$STACK_NAME" ] || { echo "Error: give --env or --stack" >&2; usage; }
[ "$ENROLLMENT_PROFILE" != "$CONNECTION_PROFILE" ] || die "the two profiles need different names"
for p in ${INPUTS[@]+"${INPUTS[@]}"}; do [ -e "$p" ] || die "no such file or directory: $p"; done
[ -f "$ENROLLMENT_FILE" ] && [ -f "$CONNECTION_FILE" ] && [ -f "$ROLES_FILE" ] || die "standard settings not found in ${DEVICEPROFILES_DIR}/standard-settings"
command -v curl > /dev/null || die "curl is required"
command -v openssl > /dev/null || die "openssl is required"

WORK=""
cleanup() {
    if [ -n "$WORK" ] && [ -d "$WORK" ]; then
        find "$WORK" -type f -delete 2> /dev/null || true
        find "$WORK" -depth -type d -delete 2> /dev/null || true
    fi
}
trap cleanup EXIT

resolve_environment
SERVER="$(stack_output TakServerUrl)"; SERVER="${SERVER%/}"
[[ "$SERVER" =~ ^https://[A-Za-z0-9.:-]+$ ]] || die "unexpected stack output TakServerUrl '${SERVER}'"
if [ -n "$UPDATE_SERVER_URL" ]; then validate_update_server_url "$UPDATE_SERVER_URL"; else discover_update_server_url; fi

# --- the admin certificate ---------------------------------------------------------------------------------------
WORK="$(umask 077; mktemp -d)"
secret_text() { aws secretsmanager get-secret-value --secret-id "${STACK_NAME}/TAK-Server/$1" --query "$2" --output text 2> /dev/null; }
P12_B64="$(secret_text Admin-Cert SecretBinary)" || true
{ [ -n "$P12_B64" ] && [ "$P12_B64" != "None" ]; } \
    || die "cannot read the secret ${STACK_NAME}/TAK-Server/Admin-Cert (needs secretsmanager:GetSecretValue)"
printf '%s' "$P12_B64" | base64 -d > "${WORK}/admin.p12" || die "the secret Admin-Cert is not a base64 PKCS12 file"
# The passphrase is the secret Keystore-Pass, or TAK's default on a stack that still has the PKI of TAK Server's own scripts
# (docs/CERT_ROTATION.md). The p12 of that PKI uses legacy encryption, which OpenSSL 3 only opens with -legacy.
declare -a PASS_CANDIDATES=()
SECRET_PASS="$(secret_text Keystore-Pass SecretString)" || true
{ [ -z "$SECRET_PASS" ] || [ "$SECRET_PASS" = "None" ]; } || PASS_CANDIDATES+=("$SECRET_PASS")
PASS_CANDIDATES+=("atakatak")
unpack() { openssl pkcs12 -in "${WORK}/admin.p12" -passin env:ADMIN_PASS "$@" 2> /dev/null || openssl pkcs12 -in "${WORK}/admin.p12" -legacy -passin env:ADMIN_PASS "$@" 2> /dev/null; }
OPENED=false
for ADMIN_PASS in "${PASS_CANDIDATES[@]}"; do
    export ADMIN_PASS
    if unpack -nokeys -clcerts -out "${WORK}/admin.pem"; then OPENED=true; break; fi
done
[ "$OPENED" = true ] && unpack -nocerts -nodes -out "${WORK}/admin.key" \
    || die "cannot open the admin p12 of ${STACK_NAME} with the secret Keystore-Pass or with TAK's default passphrase"
# the p12 holds the CA chain of the stack, which is what verifies the server certificate
unpack -nokeys -cacerts -out "${WORK}/ca.pem" || true
[ -s "${WORK}/ca.pem" ] || die "the admin p12 has no CA certificates to verify ${SERVER} with"
declare -a TLS=(--cacert "${WORK}/ca.pem" --cert "${WORK}/admin.pem" --key "${WORK}/admin.key")

# --- what is on the server ---------------------------------------------------------------------------------------
# curl checks that the certificate of the server names the host. A stack with the PKI of TAK Server's own scripts has a server
# certificate that only names "takserver"; then the same call goes to the same host under that name (the CA is still verified).
CALL_SERVER="$SERVER"; declare -a CONNECT=()
list_profiles() { curl -fsS "${TLS[@]}" ${CONNECT[@]+"${CONNECT[@]}"} "${CALL_SERVER}/Marti/api/device/profile"; }
RC=0; LIST="$(list_profiles 2> "${WORK}/curl.err")" || RC=$?
if [ "$RC" -eq 60 ] && [[ "$SERVER" =~ ^https://([A-Za-z0-9.-]+)(:[0-9]+)?$ ]]; then
    HOST="${BASH_REMATCH[1]}"; PORT="${BASH_REMATCH[2]#:}"; PORT="${PORT:-443}"
    CALL_SERVER="https://takserver:${PORT}"; CONNECT=(--connect-to "takserver:${PORT}:${HOST}:${PORT}")
    RC=0; LIST="$(list_profiles 2> "${WORK}/curl.err")" || RC=$?
    [ "$RC" -ne 0 ] || echo "Note: the server certificate does not name ${HOST} but takserver (the PKI of TAK Server's own scripts); verified under that name."
fi
[ "$RC" -eq 0 ] || { cat "${WORK}/curl.err" >&2; die "cannot list the device profiles at ${SERVER} (is the admin certificate valid, and is the server reachable?)"; }
profile_state() { # name type -> "new" | "exists" ; dies when the type differs
    local have
    have="$(jq -r --arg n "$1" '[.data[]? | select(.name == $n) | .type][0] // ""' <<< "$LIST")"
    if [ -z "$have" ]; then echo new
    elif [ "$have" = "$2" ]; then echo exists
    else die "profile '$1' exists with type ${have}, not ${2}; choose another name with --enrollment-profile/--connection-profile"
    fi
}
ENROLL_STATE="$(profile_state "$ENROLLMENT_PROFILE" Enrollment)"
CONN_STATE="$(profile_state "$CONNECTION_PROFILE" Connection)"

echo "Environment:    ${ENV_NAME:-custom}"
echo "AWS account:    ${ACCOUNT} (profile ${AWS_PROFILE:-default}, region ${REGION})"
echo "Stack:          ${STACK_NAME}"
echo "TAK Server:     ${SERVER}"
echo "Update server:  ${UPDATE_SERVER_URL}"
echo "Enrollment:     ${ENROLLMENT_PROFILE} ($([ "$ENROLL_STATE" = new ] && echo 'will be created, all groups' || echo 'exists, groups are kept'))"
echo "Connection:     ${CONNECTION_PROFILE} ($([ "$CONN_STATE" = new ] && echo 'will be created, all groups' || echo 'exists, groups are kept'))"
echo "Enrollment file: $(basename "$ENROLLMENT_FILE")"
echo "Connection file: $(basename "$CONNECTION_FILE")"
echo "Role file:      $(basename "$ROLES_FILE") (both profiles)"
[ ${#INPUTS[@]} -eq 0 ] || echo "More files:     ${INPUTS[*]}"
echo
if [ "$DRY_RUN" = true ]; then echo "Dry run: nothing was changed."; exit 0; fi
if [ "$ASSUME_YES" != true ]; then
    [ -t 0 ] || die "there is no terminal to ask on; add --yes"
    read -r -p "Push to both profiles? [y/N] " answer
    [[ "$answer" =~ ^[Yy]$ ]] || { echo "Cancelled."; exit 1; }
fi

push() { # name type state file
    local groups=()
    [ "$3" = new ] && groups=(--all-groups)
    echo "=== $1 ($2)"
    "${DEVICEPROFILES_DIR}/upload-device-profile.sh" --server "$CALL_SERVER" --cacert "${WORK}/ca.pem" ${CONNECT[@]+"${CONNECT[@]}"} \
        --cert "${WORK}/admin.pem" --key "${WORK}/admin.key" --update-server-url "$UPDATE_SERVER_URL" \
        --profile "$1" --type "$2" ${groups[@]+"${groups[@]}"} "$4" "$ROLES_FILE" ${INPUTS[@]+"${INPUTS[@]}"}
}
FAILED=0
push "$ENROLLMENT_PROFILE" Enrollment "$ENROLL_STATE" "$ENROLLMENT_FILE" || FAILED=1
push "$CONNECTION_PROFILE" Connection "$CONN_STATE" "$CONNECTION_FILE" || FAILED=1
echo
if [ "$FAILED" -eq 0 ]; then
    echo "Done: both profiles are up to date. Enrolled devices pick up the Connection profile the next time ATAK is started, if \"Apply TAK Server profile updates\" is on."
else
    echo "FAILED: at least one profile was not updated, see above." >&2
    exit 1
fi
