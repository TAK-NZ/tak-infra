# Enrollment signer

A small service that answers the enrollment calls of TAK Server's Microsoft CA mode (MS-WSTEP, "CES") and signs client certificates with an Enrollment CA key in AWS KMS. See `docs/KMS_CA_KEYS.md`, "Enrollment CA key in KMS".

`pkg/auth`, `pkg/soap`, `pkg/ces` and `backend/backend.go` are a trimmed copy of [Exonical/go-ces](https://github.com/Exonical/go-ces) at commit `4cc0a0537deecdcff58713b82323992e45aecb3a` (MIT, `LICENSE` in this folder), with these changes:

- the CES handler answers with a PKCS#7 that holds the certificate and its chain (upstream put the leaf alone in it, and TAK Server needs at least two certificates);
- the CES handler calls an authenticator on the WS-Security UsernameToken of the SOAP header (upstream never called one on that endpoint, and read only HTTP Basic credentials);
- whitespace in the base64 CSR is dropped;
- the CEP endpoint, the mock and smallstep backends, Kerberos and the Dockerfiles are not copied.

`backend/kms` and `cmd/enrollment-signer` are new (TAK-NZ). Run the tests with `go test ./...` in this folder (Go 1.26.4).
