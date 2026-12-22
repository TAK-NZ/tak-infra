#!/bin/bash
#
# Writes the standard ATAK settings files with the address of the ATAK update server filled in: enrollment_config.pref (the file
# of the Enrollment profile, all the settings) and connection_config.pref (the file of the Connection profile, only the settings
# that are enforced). Without --profile it writes both. It does not talk to TAK Server and does not change any device profile:
# use it to look at the files, to hand them to someone, or to import one into ATAK by hand (for example on a device that was
# enrolled before "Apply TAK Server profile updates" was on: either file switches it on). push-device-profiles.sh sends the same
# files to the device profiles.
#
# Usage:
#   generate-config-pref.sh (--env demo|test | --stack <name> --region <region> [--aws-profile <p>] | --update-server-url <url>)
#                           [--profile enrollment|connection] [--out-dir <dir> | --out <file>]
#
#   --env NAME              the address comes from the stack of that environment (environments.json). Needs the aws CLI.
#   --stack, --region       the same for a stack that is not in environments.json
#   --update-server-url URL give the address yourself, e.g. https://ops.demo.tak.nz:8443/update. No aws CLI needed.
#   --profile NAME          write only one file: enrollment or connection. Without it, both are written.
#   --out-dir DIR           the folder to write the files to; default the current folder. The files are named
#                           enrollment_config.pref and connection_config.pref.
#   --out FILE              with --profile only: write that one file there. "-" writes it to standard output.
#
# Examples:
#   ./generate-config-pref.sh --env demo                      # both files in the current folder
#   ./generate-config-pref.sh --env demo --out-dir /tmp/demo
#   ./generate-config-pref.sh --env demo --profile connection
#   ./generate-config-pref.sh --update-server-url https://ops.example.nz:8443/update --profile enrollment --out /tmp/e.pref
# shellcheck disable=SC2034  # REGION, AWS_PROFILE_NAME and the like are read by lib/common.sh
set -euo pipefail
# shellcheck source=lib/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

usage() { awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"; exit 1; }

ENV_NAME=""; STACK_NAME=""; REGION=""; AWS_PROFILE_NAME=""; UPDATE_SERVER_URL=""; OUT=""; OUT_DIR=""; KIND=""
while [ $# -gt 0 ]; do
    case "$1" in
        --env) ENV_NAME="${2:?}"; shift 2 ;;
        --stack) STACK_NAME="${2:?}"; shift 2 ;;
        --region) REGION="${2:?}"; shift 2 ;;
        --aws-profile) AWS_PROFILE_NAME="${2:?}"; shift 2 ;;
        --update-server-url) UPDATE_SERVER_URL="${2:?}"; shift 2 ;;
        --profile) KIND="${2:?}"; shift 2 ;;
        --out) OUT="${2:?}"; shift 2 ;;
        --out-dir) OUT_DIR="${2:?}"; shift 2 ;;
        -h|--help) usage ;;
        *) echo "Error: unknown option '$1'" >&2; usage ;;
    esac
done

case "$KIND" in
    ""|enrollment|connection) ;;
    *) die "--profile must be enrollment or connection (got '${KIND}'); without it both files are written" ;;
esac
if [ -z "$KIND" ]; then
    [ -z "$OUT" ] || die "--out names one file, so it needs --profile enrollment|connection; use --out-dir for both files"
elif [ -n "$OUT" ] && [ -n "$OUT_DIR" ]; then
    die "--out and --out-dir exclude each other"
fi
if [ -n "$OUT_DIR" ]; then
    [ -d "$OUT_DIR" ] || die "no such folder: $OUT_DIR"
fi
if [ -n "$UPDATE_SERVER_URL" ]; then
    [ -z "$ENV_NAME$STACK_NAME" ] || die "--update-server-url and --env/--stack exclude each other"
    validate_update_server_url "$UPDATE_SERVER_URL"
else
    [ -n "$ENV_NAME$STACK_NAME" ] || { echo "Error: give --env, --stack, or --update-server-url" >&2; usage; }
    resolve_environment
    discover_update_server_url
fi

render() { sed "s|${UPDATE_SERVER_PLACEHOLDER}|${UPDATE_SERVER_URL}|g" "$1"; }
write_one() { # kind template out
    [ -f "$2" ] || die "template not found: $2"
    if [ "$3" = "-" ]; then
        render "$2"
    else
        render "$2" > "$3"
        echo "Wrote $3 (${1}, update server ${UPDATE_SERVER_URL})" >&2
    fi
}
DIR="${OUT_DIR:-.}"
case "$KIND" in
    enrollment) write_one enrollment "$ENROLLMENT_FILE" "${OUT:-${DIR}/enrollment_config.pref}" ;;
    connection) write_one connection "$CONNECTION_FILE" "${OUT:-${DIR}/connection_config.pref}" ;;
    *)
        write_one enrollment "$ENROLLMENT_FILE" "${DIR}/enrollment_config.pref"
        write_one connection "$CONNECTION_FILE" "${DIR}/connection_config.pref"
        ;;
esac
