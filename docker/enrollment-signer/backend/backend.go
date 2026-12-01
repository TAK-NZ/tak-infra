// Package backend defines the signer interface behind the CES (MS-WSTEP) handler.
package backend

import (
	"context"
	"crypto/x509"
)

// EnrollmentStatus represents the outcome state of a certificate enrollment.
type EnrollmentStatus int

const (
	// Issued indicates the certificate was successfully signed and returned.
	Issued EnrollmentStatus = iota
	// Pending indicates the request was accepted but requires further action.
	Pending
	// Rejected indicates the request was denied.
	Rejected
)

// EnrollmentResult represents the outcome of a certificate enrollment request.
type EnrollmentResult struct {
	// Status indicates whether the cert was issued, is pending, or was rejected.
	Status EnrollmentStatus
	// Certificate is the signed X.509 certificate (non-nil when Status == Issued).
	Certificate *x509.Certificate
	// CertificateRaw is the DER-encoded certificate bytes.
	CertificateRaw []byte
	// ChainRaw holds the DER-encoded issuing CA certificates (issuer first, root
	// last). When set, the CES response PKCS#7 carries the leaf plus this chain.
	ChainRaw [][]byte

	// RequestID is an opaque identifier for pending requests (used for polling).
	RequestID string
	// Message is a human-readable description (e.g. rejection reason).
	Message string
}

// Signer handles certificate signing requests — the core CES backend operation.
type Signer interface {
	// Enroll processes a PKCS#10 CSR for the named template.
	// The templateName corresponds to the CertificateTemplateName from the
	// MS-WSTEP AdditionalContext.
	Enroll(ctx context.Context, csr *x509.CertificateRequest, templateName string) (*EnrollmentResult, error)

	// Poll checks the status of a previously pending enrollment request.
	Poll(ctx context.Context, requestID string) (*EnrollmentResult, error)

	// Renew handles certificate renewal given the existing cert and a new CSR.
	Renew(ctx context.Context, oldCert *x509.Certificate, csr *x509.CertificateRequest) (*EnrollmentResult, error)
}
