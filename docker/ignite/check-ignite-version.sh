#!/bin/bash
# Checks that the Ignite version of docker/ignite/Dockerfile is the one of a TAK Server release: the servers and the TAK JVMs
# (Ignite clients) must run the same version. Usage: check-ignite-version.sh <takserver-docker[-hardened]-<version>.zip>
# Run it whenever takserver.version in cdk.json changes.
set -euo pipefail
zip="${1:?usage: $0 <takserver docker zip>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dockerfile_version="$(sed -n 's/^ARG IGNITE_VERSION=//p' "${here}/Dockerfile")"
tmp="$(mktemp -d)"
trap 'find "${tmp}" -delete 2> /dev/null' EXIT
war="$(unzip -Z1 "${zip}" | grep '/tak/takserver\.war$')"
unzip -q -o -j "${zip}" "${war}" -d "${tmp}"
tak_version="$(unzip -Z1 "${tmp}/takserver.war" | sed -n 's#.*WEB-INF/lib/ignite-core-\(.*\)\.jar#\1#p' | sed -n '1p')"
echo "docker/ignite/Dockerfile: Ignite ${dockerfile_version}; ${zip##*/}: ignite-core ${tak_version}"
[ -n "${tak_version}" ] && [ "${dockerfile_version}" = "${tak_version}" ]
