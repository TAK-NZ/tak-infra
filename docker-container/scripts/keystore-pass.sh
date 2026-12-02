#!/bin/bash
# keystore-pass.sh - the passphrase of the keystores and truststores that only TAK Server and these scripts read (A-12).
#
# Sourced, never run. `keystore_pass_init` sets and exports KS_PASS and KS_PASS_MODE, and fails (returns 1, with a message
# on stderr) when it cannot decide. Scripts hand the value on in the environment (`openssl -passin env:KS_PASS`,
# `keytool -storepass:env KS_PASS`), never on a command line.
#
#   random  the per-stack value TAK_KEYSTORE_PASS (a Secrets Manager secret that the CDK stack injects). 24 to 128 letters
#           and digits, nothing else: the value is substituted by sed into CoreConfig.xml (a quote, `&`, `|` or `\` would
#           break it), written into XML attributes, and passed to openssl and keytool.
#   legacy  the TAK default, for the stack that has not built the first-boot PKI:
#             - the first-boot PKI is not configured (PKI_KMS_CA_KEYS is empty): the PKI of the TAK Server scripts, whose
#               files the vendor scripts wrote with their default passphrase; or
#             - the stack was set up for the first-boot PKI but still has the old PKI (ca.pem and no pki-state.json): until
#               pki-legacy-reset.sh moves it aside, the next start builds the new PKI with the random value; or
#             - the stack has a first-boot PKI (pki-state.json) that was built before this passphrase existed: its
#               takserver.jks opens with the TAK default and not with the secret. It keeps running on the default until
#               `pki-legacy-reset.sh reset --rebuild` builds the PKI again, with the random value. The files are protected
#               with the default already, so this is no weaker; without it the first start after the deploy would stop at
#               the restore of the keystores and ECS would roll the deployment back.
#           Everything else is `random`, and an empty TAK_KEYSTORE_PASS there is an error (fail closed): the task does not
#           start, and ECS keeps the previous deployment.
#
# What the passphrase protects: takserver.jks/.p12, admin.p12 and admin.key, letsencrypt.jks, the signing keystore of a
# software Enrollment CA, the truststores that TAK Server reads (truststore-intermediate-ca, fed-truststore) and the
# keystores of the enrollment signer. The one exception is truststore-phone.p12: it goes into data packages that a person
# imports by hand, and it holds public CA certificates only, so it keeps a documented constant (PHONE_TRUSTSTORE_PASS).
# The LDAPS truststore (aws-acm-root.jks, public certificates) is a constant of its own in createCoreConfig.sh.
#
# Environment: TAK_KEYSTORE_PASS, PKI_KMS_CA_KEYS, PKI_FILES_DIR (/opt/tak/certs/files)

# Not a secret: the TAK default, public in the vendor's documentation. Only used for the stacks described above.
KS_PASS_LEGACY="atakatak"
# Not a secret: truststore-phone.p12 holds public certificates; the passphrase is what TAK's own documentation tells a
# person to type when a data package asks for it. Declared in a data package as caPassword0.
PHONE_TRUSTSTORE_PASS="atakatak"

# Does the keystore open with this passphrase? The passphrase goes in by environment variable, never on a command line.
_keystore_opens() { # file passphrase
  [[ -s "$1" ]] && command -v keytool > /dev/null && KS_PROBE_PASS="$2" keytool -list -keystore "$1" -storepass:env KS_PROBE_PASS > /dev/null 2>&1
}
keystore_pass_init() {
  local dir="${PKI_FILES_DIR:-/opt/tak/certs/files}"
  if [[ -z "${PKI_KMS_CA_KEYS:-}" ]]; then
    KS_PASS_MODE="legacy"
  elif [[ ! -f "${dir}/pki-state.json" && -f "${dir}/ca.pem" ]]; then
    KS_PASS_MODE="legacy"
    echo "TAK Server - keystore passphrase: this stack still has the PKI of the old flow (${dir}/ca.pem, no pki-state.json); keeping the default passphrase until pki-legacy-reset.sh runs" >&2
  else
    KS_PASS_MODE="random"
    if [[ -z "${TAK_KEYSTORE_PASS:-}" ]]; then
      echo "TAK Server - keystore passphrase: ERROR: TAK_KEYSTORE_PASS is empty, and this stack uses the first-boot PKI (no default passphrase)" >&2
      return 1
    fi
    if [[ ! "${TAK_KEYSTORE_PASS}" =~ ^[A-Za-z0-9]{24,128}$ ]]; then
      echo "TAK Server - keystore passphrase: ERROR: TAK_KEYSTORE_PASS must be 24 to 128 letters and digits" >&2
      return 1
    fi
    if [[ -f "${dir}/pki-state.json" ]] && ! _keystore_opens "${dir}/takserver.jks" "${TAK_KEYSTORE_PASS}" \
      && _keystore_opens "${dir}/takserver.jks" "${KS_PASS_LEGACY}"; then
      KS_PASS_MODE="legacy"
      echo "TAK Server - keystore passphrase: the first-boot PKI of this stack was built with the default passphrase (${dir}/takserver.jks does not open with TAK_KEYSTORE_PASS); keeping the default until pki-legacy-reset.sh reset --rebuild builds the PKI again" >&2
    fi
  fi
  if [[ "${KS_PASS_MODE}" == "legacy" ]]; then
    KS_PASS="${KS_PASS_LEGACY}"
  else
    KS_PASS="${TAK_KEYSTORE_PASS}"
  fi
  export KS_PASS KS_PASS_MODE KS_PASS_LEGACY PHONE_TRUSTSTORE_PASS
}
