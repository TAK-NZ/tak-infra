#!/bin/bash
# health-check.sh - the ECS container health check of TAK Server: the readiness endpoint, called with the admin certificate.
#
# The key of the admin certificate (admin.key) is protected with the keystore passphrase of the stack (keystore-pass.sh),
# which curl gets as a config line on its standard input. It is never on a command line: this runs every 30 seconds, and the
# task definition (readable with ecs:DescribeTaskDefinition) holds only this file name.
#
# -k: the target is localhost, where the certificate of the connector (Let's Encrypt, or the stack's own) does not have to
# match the name. The check is about the service answering and about the admin certificate working, not about the server's
# identity.
#
# In cluster mode (TAK_IGNITE_HOST set) it also needs a 200 answer that says UP; see below.
source "$(dirname "${BASH_SOURCE[0]}")/keystore-pass.sh"
keystore_pass_init || exit 1
readiness() { # extra curl options
  printf 'pass = "%s"\n' "${KS_PASS}" \
    | curl -ks "$@" --cert /opt/tak/certs/files/admin.pem --key /opt/tak/certs/files/admin.key -K - \
        https://localhost:8443/actuator/health/readiness
}
if [[ -z "${TAK_IGNITE_HOST:-}" ]]; then
  # Single-node stack: any answer of the connector counts (curl does not fail on an HTTP error status).
  readiness || exit 1
  exit 0
fi
# Cluster mode (#8): the TAK JVMs are Ignite clients. When every Ignite server is gone at once, they reconnect but their caches stay
# stopped, and the API answers HTTP 500 until the task is restarted (checked on Dev, 5.9-RELEASE-24). The readiness endpoint itself
# answers 500 then, and 200 {"status":"UP"} when healthy, so only the status makes this check see it: --fail, and the body must say UP.
# A task of a cluster whose readiness answers anything else is replaced by ECS (retries and start period: tak-server.ts).
body="$(readiness --fail --max-time 25)" || exit 1
printf '%s\n' "${body}"
[[ "${body}" == *'"status":"UP"'* ]]
