#!/bin/bash
# Shared by generate-config-pref.sh and push-device-profiles.sh (sourced, not run).
#
# Finds the TAK Server stack of an environment and reads what the device profile tools need from it:
# the address of the update server, the address of the admin API and the admin certificate.

DEVICEPROFILES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC2034  # used by the scripts that source this file
UPDATE_SERVER_PLACEHOLDER='@UPDATE_SERVER_URL@'
# The standard settings: one file per profile, and the ATAK role file that goes to both (docs/DEVICE_PROFILES.md)
# shellcheck disable=SC2034
ROLES_FILE="${DEVICEPROFILES_DIR}/standard-settings/cims-roles.json"
# shellcheck disable=SC2034
ENROLLMENT_FILE="${DEVICEPROFILES_DIR}/standard-settings/enrollment_config.pref"
# shellcheck disable=SC2034
CONNECTION_FILE="${DEVICEPROFILES_DIR}/standard-settings/connection_config.pref"

die() { echo "Error: $*" >&2; exit 1; }

# The update server address must be a plain https address: it goes into a file with sed and into XML.
validate_update_server_url() {
    [[ "$1" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$ ]] \
        || die "the update server address must be an https:// address without spaces or special characters, e.g. https://ops.demo.tak.nz:8443/update (got '$1')"
}

# Environment selection. The caller sets ENV_NAME, or STACK_NAME with REGION (and optionally AWS_PROFILE_NAME);
# --region and --aws-profile override what the environment has.
# Sets STACK_NAME, REGION, EXPECTED_ACCOUNT and exports AWS_PROFILE and AWS_REGION for the aws CLI.
resolve_environment() {
    command -v jq > /dev/null || die "jq is required"
    command -v aws > /dev/null || die "the aws CLI is required"
    EXPECTED_ACCOUNT=""
    if [ -n "${ENV_NAME:-}" ]; then
        local envfile="${DEVICEPROFILES_DIR}/environments.json"
        jq -e --arg e "$ENV_NAME" '.[$e]' "$envfile" > /dev/null 2>&1 \
            || die "unknown environment '${ENV_NAME}'; known: $(jq -r 'keys | join(", ")' "$envfile") (or use --stack and --region)"
        [ -n "${STACK_NAME:-}" ] || STACK_NAME="$(jq -r --arg e "$ENV_NAME" '.[$e].stack' "$envfile")"
        [ -n "${REGION:-}" ] || REGION="$(jq -r --arg e "$ENV_NAME" '.[$e].region' "$envfile")"
        [ -n "${AWS_PROFILE_NAME:-}" ] || AWS_PROFILE_NAME="$(jq -r --arg e "$ENV_NAME" '.[$e].awsProfile' "$envfile")"
        EXPECTED_ACCOUNT="$(jq -r --arg e "$ENV_NAME" '.[$e].account // ""' "$envfile")"
    fi
    [ -n "${STACK_NAME:-}" ] && [ -n "${REGION:-}" ] || die "give --env <name>, or --stack <name> and --region <region>"
    [ -z "${AWS_PROFILE_NAME:-}" ] || export AWS_PROFILE="$AWS_PROFILE_NAME"
    export AWS_REGION="$REGION" AWS_DEFAULT_REGION="$REGION"

    ACCOUNT="$(aws sts get-caller-identity --query Account --output text 2> /dev/null)" \
        || die "the aws CLI has no working credentials for profile '${AWS_PROFILE:-default}' (try: aws sso login --profile ${AWS_PROFILE:-default})"
    if [ -n "$EXPECTED_ACCOUNT" ] && [ "$ACCOUNT" != "$EXPECTED_ACCOUNT" ]; then
        die "environment '${ENV_NAME}' is account ${EXPECTED_ACCOUNT}, but profile '${AWS_PROFILE:-default}' is account ${ACCOUNT}; nothing was done"
    fi
}

stack_output() {
    local v
    v="$(aws cloudformation describe-stacks --stack-name "$STACK_NAME" \
        --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text 2> /dev/null)" \
        || die "stack '${STACK_NAME}' not found in ${REGION} (account ${ACCOUNT})"
    [ -n "$v" ] && [ "$v" != "None" ] || die "stack '${STACK_NAME}' has no output '$1'"
    printf '%s' "$v"
}

# The address devices use for the update server: the host of TakServiceUrl, port 8443, path /update.
discover_update_server_url() {
    local svc
    svc="$(stack_output TakServiceUrl)"
    [[ "$svc" =~ ^https://([A-Za-z0-9.-]+)(:[0-9]+)?/?$ ]] || die "cannot read a host from the stack output TakServiceUrl '${svc}'"
    UPDATE_SERVER_URL="https://${BASH_REMATCH[1]}:8443/update"
    validate_update_server_url "$UPDATE_SERVER_URL"
}
