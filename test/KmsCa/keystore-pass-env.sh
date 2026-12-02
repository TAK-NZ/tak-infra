#!/bin/bash
# Sourced by the PKI tests: the per-stack keystore passphrase (A-12) that the scripts under test get as TAK_KEYSTORE_PASS,
# new at every run, 32 letters and digits. A test that needs the passphrase of the old flow sets PKI_KMS_CA_KEYS empty or
# leaves an old-flow ca.pem without pki-state.json (keystore-pass.sh), and uses ${TEST_KS_LEGACY} then.
TEST_KS_PASS="${TEST_KS_PASS:-$(openssl rand -hex 16)}"
TEST_KS_LEGACY="atakatak"
export TEST_KS_PASS TEST_KS_LEGACY TAK_KEYSTORE_PASS="${TEST_KS_PASS}"
