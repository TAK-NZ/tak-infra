#!/bin/bash
# Locate the TAK Server distribution zip for a version.
#
# TAK Product Center publishes the Docker bundle as either
#   takserver-docker-<version>.zip            (regular)
#   takserver-docker-hardened-<version>.zip   (hardened, the only form from 5.9)
# Both contain the same layout, so either is accepted and no renaming is needed.
#
# Usage: find-tak-zip.sh <dir> <version>
#   <version> is e.g. 5.9-RELEASE-24. A leading "takserver-docker-" (the TAK_VERSION
#   form used by the Dockerfile) is ignored.
# Prints the path of the single matching zip. Exits 1 if there is none, or if both
# the regular and the hardened zip exist for that version.
set -euo pipefail
DIR="${1:?Usage: $0 <dir> <version>}"
VERSION="${2:?Usage: $0 <dir> <version>}"
VERSION="${VERSION#takserver-docker-}"
VERSION="${VERSION#hardened-}"
matches=()
for name in "takserver-docker-${VERSION}.zip" "takserver-docker-hardened-${VERSION}.zip"; do
    if [ -f "${DIR}/${name}" ]; then
        matches+=("${DIR}/${name}")
    fi
done
if [ "${#matches[@]}" -eq 0 ]; then
    echo "ERROR: no TAK Server zip for ${VERSION} in ${DIR} (expected takserver-docker-${VERSION}.zip or takserver-docker-hardened-${VERSION}.zip)" >&2
    exit 1
fi
if [ "${#matches[@]}" -gt 1 ]; then
    echo "ERROR: both regular and hardened TAK Server zips exist for ${VERSION} in ${DIR}; remove one: ${matches[*]}" >&2
    exit 1
fi
echo "${matches[0]}"
