// Package kms is a backend.Signer that issues TAK client certificates with an RSA key held in AWS KMS. The private key
// never leaves KMS: every signature is a kms:Sign call on the digest of the certificate.
//
// It replaces TAK Server's in-process signing (CA="TAKServer") when TAK Server runs in its Microsoft CA mode and points
// at this service. What TAK Server's own CA adds to a client certificate (the channels key usage, a validity from the
// token, an OCSP address) is not available in that mode: the policy of the certificate is here, below.
package kms

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1" // #nosec G505 -- RFC 5280 key identifier, not a security hash
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/kms"
	"github.com/aws/aws-sdk-go-v2/service/kms/types"

	"github.com/tak-nz/tak-infra/enrollment-signer/backend"
)

// API is the part of the KMS client that is used.
type API interface {
	Sign(ctx context.Context, in *kms.SignInput, opts ...func(*kms.Options)) (*kms.SignOutput, error)
	GetPublicKey(ctx context.Context, in *kms.GetPublicKeyInput, opts ...func(*kms.Options)) (*kms.GetPublicKeyOutput, error)
}

// kmsTimeout bounds every KMS call: GetPublicKey at the start of the service and every Sign. The deadline covers the
// credential lookup and the retries of the SDK as well. Without it a KMS endpoint that accepts the connection and never
// answers keeps a starting service from opening its port (and from logging anything), because the callers pass
// context.Background(). A variable so that the tests can shorten it.
var kmsTimeout = 10 * time.Second

// keySigner implements crypto.Signer on top of a KMS RSA key.
type keySigner struct {
	api   API
	keyID string
	pub   crypto.PublicKey
}

func newKeySigner(ctx context.Context, api API, keyID string) (*keySigner, error) {
	ctx, cancel := context.WithTimeout(ctx, kmsTimeout)
	defer cancel()
	out, err := api.GetPublicKey(ctx, &kms.GetPublicKeyInput{KeyId: &keyID})
	if err != nil {
		return nil, fmt.Errorf("kms get public key: %w", err)
	}
	pub, err := x509.ParsePKIXPublicKey(out.PublicKey)
	if err != nil {
		return nil, err
	}
	return &keySigner{api: api, keyID: keyID, pub: pub}, nil
}

// NewKeySigner returns a crypto.Signer that signs with the RSA key in KMS (the key never leaves KMS). It is for
// callers that sign something other than a certificate, such as the OCSP responder.
func NewKeySigner(ctx context.Context, api API, keyID string) (crypto.Signer, error) {
	return newKeySigner(ctx, api, keyID)
}
func (k *keySigner) Public() crypto.PublicKey { return k.pub }

// Sign is called by x509.CreateCertificate with the digest of the TBS certificate. Certificates are signed with
// PKCS#1 v1.5 (the algorithm of the Intermediate CA certificate that issued this CA).
func (k *keySigner) Sign(_ io.Reader, digest []byte, opts crypto.SignerOpts) ([]byte, error) {
	if _, pss := opts.(*rsa.PSSOptions); pss {
		return nil, errors.New("kms: PSS is not used for certificates")
	}
	var alg types.SigningAlgorithmSpec
	switch opts.HashFunc() {
	case crypto.SHA256:
		alg = types.SigningAlgorithmSpecRsassaPkcs1V15Sha256
	case crypto.SHA384:
		alg = types.SigningAlgorithmSpecRsassaPkcs1V15Sha384
	case crypto.SHA512:
		alg = types.SigningAlgorithmSpecRsassaPkcs1V15Sha512
	default:
		return nil, errors.New("kms: unsupported hash")
	}
	ctx, cancel := context.WithTimeout(context.Background(), kmsTimeout)
	defer cancel()
	out, err := k.api.Sign(ctx, &kms.SignInput{
		KeyId:            &k.keyID,
		Message:          digest,
		MessageType:      types.MessageTypeDigest,
		SigningAlgorithm: alg,
	})
	if err != nil {
		return nil, fmt.Errorf("kms sign: %w", err)
	}
	return out.Signature, nil
}

// Signer issues client certificates signed by the KMS key.
type Signer struct {
	key      *keySigner
	issuer   *x509.Certificate
	chainRaw [][]byte
	validity time.Duration
	channels bool
	ocspURL  string
	now      func() time.Time
}

// New returns a Signer. issuer is the certificate of the KMS key, chain the DER certificates above it (root last).
// validity is the lifetime of a client certificate; it is cut to what the issuer has left. channels adds the "channels
// enabled" key usage to every certificate (see channelsEKU).
func New(ctx context.Context, api API, keyID string, issuer *x509.Certificate, chain [][]byte, validity time.Duration, channels bool) (*Signer, error) {
	ks, err := newKeySigner(ctx, api, keyID)
	if err != nil {
		return nil, err
	}
	if !publicKeysEqual(ks.pub, issuer.PublicKey) {
		return nil, errors.New("kms: the issuer certificate does not hold the public key of the KMS key")
	}
	if !issuer.IsCA {
		return nil, errors.New("kms: the issuer certificate is not a CA certificate")
	}
	if validity < 24*time.Hour {
		return nil, errors.New("kms: the validity of a client certificate must be at least one day")
	}
	return &Signer{key: ks, issuer: issuer, chainRaw: append([][]byte{issuer.Raw}, chain...), validity: validity, channels: channels, now: time.Now}, nil
}

func publicKeysEqual(a, b crypto.PublicKey) bool {
	x, ok := a.(interface{ Equal(crypto.PublicKey) bool })
	return ok && x.Equal(b)
}

// checkCSR is the policy for what may be signed: a key that is strong enough, a name, and nothing from the request
// beyond the subject and the public key (extensions and subject alternative names in a CSR are ignored).
func checkCSR(csr *x509.CertificateRequest) error {
	switch k := csr.PublicKey.(type) {
	case *rsa.PublicKey:
		if k.N.BitLen() < 2048 {
			return fmt.Errorf("RSA key of %d bits: at least 2048 are needed", k.N.BitLen())
		}
	case *ecdsa.PublicKey:
		if k.Curve != elliptic.P256() && k.Curve != elliptic.P384() {
			return errors.New("ECDSA key: only P-256 and P-384 are accepted")
		}
	default:
		return errors.New("the key type is not accepted (RSA or ECDSA)")
	}
	if csr.Subject.CommonName == "" || len(csr.Subject.CommonName) > 64 {
		return errors.New("the subject needs a common name of 1 to 64 characters")
	}
	return nil
}

// keyID is the RFC 5280 method 1 key identifier: SHA-1 of the subjectPublicKey bits.
func keyID(pub crypto.PublicKey) ([]byte, error) {
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, err
	}
	var spki struct {
		Algorithm pkix.AlgorithmIdentifier
		Key       asn1.BitString
	}
	if _, err := asn1.Unmarshal(der, &spki); err != nil {
		return nil, err
	}
	sum := sha1.Sum(spki.Key.Bytes) // #nosec G401
	return sum[:], nil
}

// WithOCSP makes every certificate carry url as its OCSP responder address (Authority Information Access), which is
// what TAK Server's OCSP check (enableOCSP) reads. An empty url adds nothing. Certificates that are already issued
// are not changed.
func (s *Signer) WithOCSP(url string) *Signer {
	s.ocspURL = url
	return s
}

// channelsEKU is the extended key usage with which TAK Server marks a client certificate as "channels enabled"
// (CertManager.getClientExtKeyUsage adds KnownOIDs.ChallengePassword next to clientAuth). TAK Server's own CA adds it when the
// client calls signClient with a version; in the Microsoft CA mode that flag does not reach this service, so it is added to
// every certificate (the channels setting). CloudTAK shows it as "Channels Enabled" and its ETL connections need it.
var channelsEKU = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 9, 7}

// Enroll signs the CSR. The template name is accepted and ignored: TAK Server sends one fixed value.
func (s *Signer) Enroll(_ context.Context, csr *x509.CertificateRequest, _ string) (*backend.EnrollmentResult, error) {
	if err := checkCSR(csr); err != nil {
		log.Printf("enroll: refused subject=%q: %v", csr.Subject.String(), err)
		return &backend.EnrollmentResult{Status: backend.Rejected, Message: err.Error()}, nil
	}
	// 63 random bits, like the serials of the other certificates of this PKI (positive, at most 64 bits: the shell
	// scripts that revoke a certificate by serial count in 64 bits)
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 63))
	if err != nil {
		return nil, err
	}
	serial.Add(serial, big.NewInt(1))
	ski, err := keyID(csr.PublicKey)
	if err != nil {
		return nil, err
	}
	now := s.now()
	notAfter := now.Add(s.validity)
	// a certificate does not outlive its issuer
	if latest := s.issuer.NotAfter.Add(-24 * time.Hour); notAfter.After(latest) {
		notAfter = latest
	}
	if !notAfter.After(now) {
		return nil, errors.New("kms: the Enrollment CA certificate has expired or is about to")
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               csr.Subject,
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              notAfter,
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		BasicConstraintsValid: true,
		SubjectKeyId:          ski,
		// as TAK Server's own CA: one extended key usage extension, not critical
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	if s.ocspURL != "" {
		tmpl.OCSPServer = []string{s.ocspURL}
	}
	if s.channels {
		tmpl.UnknownExtKeyUsage = []asn1.ObjectIdentifier{channelsEKU}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, s.issuer, csr.PublicKey, s.key)
	if err != nil {
		return nil, err
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	log.Printf("enroll: issued serial=%X subject=%q notAfter=%s issuer=%q", cert.SerialNumber, cert.Subject.String(), cert.NotAfter.UTC().Format(time.RFC3339), s.issuer.Subject.String())
	return &backend.EnrollmentResult{Status: backend.Issued, Certificate: cert, CertificateRaw: der, ChainRaw: s.chainRaw}, nil
}

// Poll is not used: every request is answered at once.
func (s *Signer) Poll(context.Context, string) (*backend.EnrollmentResult, error) {
	return nil, errors.New("kms: polling is not supported")
}

// Renew is not used by TAK Server.
func (s *Signer) Renew(context.Context, *x509.Certificate, *x509.CertificateRequest) (*backend.EnrollmentResult, error) {
	return nil, errors.New("kms: renewal is not supported")
}
