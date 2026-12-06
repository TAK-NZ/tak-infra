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
source "$(dirname "${BASH_SOURCE[0]}")/keystore-pass.sh"
keystore_pass_init || exit 1
printf 'pass = "%s"\n' "${KS_PASS}" \
  | curl -ks --cert /opt/tak/certs/files/admin.pem --key /opt/tak/certs/files/admin.key -K - \
      https://localhost:8443/actuator/health/readiness || exit 1
