#!/bin/bash
#
# Writes a standard ATAK settings file with the address of the ATAK update server filled in: enrollment_config.pref (the file
# of the Enrollment profile, all the settings) or connection_config.pref (the file of the Connection profile, only the settings
# that are enforced). It does not talk to TAK Server and does not change any device profile: use it to look at the file, to hand
# it to someone, or to import it into ATAK by hand (for example on a device that was enrolled before "Apply TAK Server profile
# updates" was on: either file switches it on). push-device-profiles.sh sends the same files to the device profiles.
#
# Usage:
#   generate-config-pref.sh (--env demo|test | --stack <name> --region <region> [--aws-profile <p>] | --update-server-url <url>)
#                           [--profile enrollment|connection] [--out <file>]
#
#   --env NAME              the address comes from the stack of that environment (environments.json). Needs the aws CLI.
#   --stack, --region       the same for a stack that is not in environments.json
#   --update-server-url URL give the address yourself, e.g. https://ops.demo.tak.nz:8443/update. No aws CLI needed.
#   --profile NAME          which file: enrollment (default) or connection
#   --out FILE              where to write the file; default ./enrollment_config.pref or ./connection_config.pref.
#                           "-" writes to standard output.
#
# Examples:
#   ./generate-config-pref.sh --env demo
#   ./generate-config-pref.sh --env demo --profile connection
#   ./generate-config-pref.sh --update-server-url https://ops.example.nz:8443/update --out /tmp/enrollment_config.pref
# shellcheck disable=SC2034  # REGION, AWS_PROFILE_NAME and the like are read by lib/common.sh
set -euo pipefail
# shellcheck source=lib/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

usage() { awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"; exit 1; }

ENV_NAME=""; STACK_NAME=""; REGION=""; AWS_PROFILE_NAME=""; UPDATE_SERVER_URL=""; OUT=""; KIND="enrollment"
while [ $# -gt 0 ]; do
    case "$1" in
        --env) ENV_NAME="${2:?}"; shift 2 ;;
        --stack) STACK_NAME="${2:?}"; shift 2 ;;
        --region) REGION="${2:?}"; shift 2 ;;
        --aws-profile) AWS_PROFILE_NAME="${2:?}"; shift 2 ;;
        --update-server-url) UPDATE_SERVER_URL="${2:?}"; shift 2 ;;
        --profile) KIND="${2:?}"; shift 2 ;;
        --out) OUT="${2:?}"; shift 2 ;;
        -h|--help) usage ;;
        *) echo "Error: unknown option '$1'" >&2; usage ;;
    esac
done

case "$KIND" in
    enrollment) TEMPLATE="$ENROLLMENT_FILE" ;;
    connection) TEMPLATE="$CONNECTION_FILE" ;;
    *) die "--profile must be enrollment or connection (got '${KIND}')" ;;
esac
[ -n "$OUT" ] || OUT="${KIND}_config.pref"
if [ -n "$UPDATE_SERVER_URL" ]; then
    [ -z "$ENV_NAME$STACK_NAME" ] || die "--update-server-url and --env/--stack exclude each other"
    validate_update_server_url "$UPDATE_SERVER_URL"
else
    [ -n "$ENV_NAME$STACK_NAME" ] || { echo "Error: give --env, --stack, or --update-server-url" >&2; usage; }
    resolve_environment
    discover_update_server_url
fi

[ -f "$TEMPLATE" ] || die "template not found: $TEMPLATE"
render() { sed "s|${UPDATE_SERVER_PLACEHOLDER}|${UPDATE_SERVER_URL}|g" "$TEMPLATE"; }
if [ "$OUT" = "-" ]; then
    render
else
    render > "$OUT"
    echo "Wrote ${OUT} (update server ${UPDATE_SERVER_URL})" >&2
fi
