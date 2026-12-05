#!/bin/bash
# Check a TAK Server distribution zip against the pinned SHA-256 in takserver-zip.sha256.
#
# Usage: verify-tak-zip.sh <zip> [checksum-file]
#   checksum-file defaults to takserver-zip.sha256 next to this script.
# Exits 0 when the file name has a line in the checksum file and the hash matches.
# Exits 1 when the file is missing, has no line (fail closed), or the hash differs.
# There is no switch to skip the check; to accept a new zip, add its line to the checksum file.
set -euo pipefail
ZIP="${1:?Usage: $0 <zip> [checksum-file]}"
SUMS="${2:-$(dirname "${BASH_SOURCE[0]}")/takserver-zip.sha256}"
if [ ! -f "${ZIP}" ]; then
    echo "ERROR: ${ZIP} not found" >&2
    exit 1
fi
if [ ! -f "${SUMS}" ]; then
    echo "ERROR: checksum file ${SUMS} not found" >&2
    exit 1
fi
NAME="$(basename "${ZIP}")"
# Lines are "<64 hex>  <file name>"; a line with the exact name, ignoring comments.
# No {64} interval in the regex: mawk on Ubuntu 22.04 does not support it (the image base was 22.04 until the move to 24.04).
EXPECTED="$(awk -v n="${NAME}" '$1 !~ /^#/ && NF == 2 && $2 == n && length($1) == 64 && $1 ~ /^[0-9a-fA-F]+$/ {print tolower($1)}' "${SUMS}")"
if [ -z "${EXPECTED}" ]; then
    echo "ERROR: ${NAME} has no SHA-256 line in ${SUMS}. Add one after checking the file against tak.gov (docs/DEPLOYMENT_GUIDE.md)." >&2
    exit 1
fi
if [ "$(printf '%s\n' "${EXPECTED}" | wc -l)" -ne 1 ]; then
    echo "ERROR: ${NAME} has more than one line in ${SUMS}" >&2
    exit 1
fi
ACTUAL="$(sha256sum "${ZIP}" | cut -d' ' -f1)"
if [ "${ACTUAL}" != "${EXPECTED}" ]; then
    echo "ERROR: SHA-256 of ${NAME} does not match ${SUMS}" >&2
    echo "  expected ${EXPECTED}" >&2
    echo "  actual   ${ACTUAL}" >&2
    exit 1
fi
echo "OK: ${NAME} matches the pinned SHA-256 (${ACTUAL})"
