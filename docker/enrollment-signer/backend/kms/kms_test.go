package kms

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/kms"

	"github.com/tak-nz/tak-infra/enrollment-signer/backend"
)

// fakeKMS signs with a local RSA key, the way KMS does with DIGEST input.
type fakeKMS struct {
	key   *rsa.PrivateKey
	calls *int
}

func (f fakeKMS) Sign(_ context.Context, in *kms.SignInput, _ ...func(*kms.Options)) (*kms.SignOutput, error) {
	if string(in.MessageType) != "DIGEST" {
		panic("the certificate digest must be sent as a DIGEST")
	}
	*f.calls++
	sig, err := rsa.SignPKCS1v15(rand.Reader, f.key, crypto.SHA256, in.Message)
	return &kms.SignOutput{Signature: sig}, err
}

func (f fakeKMS) GetPublicKey(context.Context, *kms.GetPublicKeyInput, ...func(*kms.Options)) (*kms.GetPublicKeyOutput, error) {
	der, err := x509.MarshalPKIXPublicKey(&f.key.PublicKey)
	return &kms.GetPublicKeyOutput{PublicKey: der}, err
}

func newCA(t *testing.T, notAfter time.Time) (*rsa.PrivateKey, *x509.Certificate) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Test Enrollment CA"}, IsCA: true,
		BasicConstraintsValid: true, NotBefore: time.Now().Add(-time.Hour), NotAfter: notAfter, KeyUsage: x509.KeyUsageCertSign,
		SubjectKeyId: []byte{1, 2, 3}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	return key, cert
}

func csrFor(t *testing.T, cn string, key crypto.Signer) *x509.CertificateRequest {
	t.Helper()
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{
		Subject:  pkix.Name{CommonName: cn, Organization: []string{"TAK"}},
		DNSNames: []string{"must-not-be-copied.example"},
	}, key)
	if err != nil {
		t.Fatal(err)
	}
	csr, _ := x509.ParseCertificateRequest(der)
	return csr
}

func newSigner(t *testing.T, caNotAfter time.Time) (*Signer, *x509.Certificate, *int) {
	t.Helper()
	caKey, ca := newCA(t, caNotAfter)
	calls := 0
	s, err := New(context.Background(), fakeKMS{caKey, &calls}, "k", ca, [][]byte{[]byte("root")}, 365*24*time.Hour, true)
	if err != nil {
		t.Fatal(err)
	}
	return s, ca, &calls
}

func TestEnrollIssuesClientCertificateSignedThroughKMS(t *testing.T) {
	s, ca, calls := newSigner(t, time.Now().AddDate(3, 0, 0))
	clientKey, _ := rsa.GenerateKey(rand.Reader, 2048)
	res, err := s.Enroll(context.Background(), csrFor(t, "user1", clientKey), "TAKClient")
	if err != nil || res.Status != backend.Issued {
		t.Fatalf("status %v err %v", res.Status, err)
	}
	if *calls != 1 {
		t.Fatalf("%d kms:Sign calls, want 1", *calls)
	}
	c := res.Certificate
	if err := c.CheckSignatureFrom(ca); err != nil {
		t.Fatal(err)
	}
	if c.SerialNumber.Sign() <= 0 || c.SerialNumber.BitLen() > 63 {
		t.Fatalf("serial %X: must be positive and at most 63 bits (revoke-cert.sh counts in 64 bits)", c.SerialNumber)
	}
	if c.IsCA || len(c.DNSNames) != 0 {
		t.Fatal("a client certificate is not a CA and takes no names from the CSR")
	}
	if len(c.ExtKeyUsage) != 1 || c.ExtKeyUsage[0] != x509.ExtKeyUsageClientAuth {
		t.Fatalf("want clientAuth, got %v", c.ExtKeyUsage)
	}
	// "channels enabled": the same extended key usage list as TAK Server's own CA, one extension, not critical
	if len(c.UnknownExtKeyUsage) != 1 || !c.UnknownExtKeyUsage[0].Equal(channelsEKU) {
		t.Fatalf("want the channels key usage, got %v", c.UnknownExtKeyUsage)
	}
	for _, e := range c.Extensions {
		if e.Id.Equal(asn1.ObjectIdentifier{2, 5, 29, 37}) && e.Critical {
			t.Fatal("TAK Server's own CA does not mark the extended key usage critical")
		}
	}
	if len(c.SubjectKeyId) != 20 || len(c.AuthorityKeyId) == 0 {
		t.Fatal("key identifiers are missing")
	}
	if got := c.NotAfter.Sub(c.NotBefore); got < 364*24*time.Hour || got > 366*24*time.Hour {
		t.Fatalf("validity %v", got)
	}
	if len(res.ChainRaw) != 2 || string(res.ChainRaw[0]) != string(ca.Raw) {
		t.Fatal("the chain starts with the Enrollment CA certificate")
	}
}

func TestEnrollCutsValidityToTheIssuer(t *testing.T) {
	s, ca, _ := newSigner(t, time.Now().AddDate(0, 0, 100))
	clientKey, _ := rsa.GenerateKey(rand.Reader, 2048)
	res, err := s.Enroll(context.Background(), csrFor(t, "user1", clientKey), "")
	if err != nil {
		t.Fatal(err)
	}
	if !res.Certificate.NotAfter.Before(ca.NotAfter) {
		t.Fatalf("certificate ends %v, issuer %v", res.Certificate.NotAfter, ca.NotAfter)
	}
}

func TestEnrollRefusesWeakOrUnusualRequests(t *testing.T) {
	s, _, calls := newSigner(t, time.Now().AddDate(3, 0, 0))
	weak, _ := rsa.GenerateKey(rand.Reader, 1024)
	p224, _ := ecdsa.GenerateKey(elliptic.P224(), rand.Reader)
	good, _ := rsa.GenerateKey(rand.Reader, 2048)
	for name, csr := range map[string]*x509.CertificateRequest{
		"RSA 1024":       csrFor(t, "u", weak),
		"ECDSA P-224":    csrFor(t, "u", p224),
		"no common name": csrFor(t, "", good),
	} {
		res, err := s.Enroll(context.Background(), csr, "")
		if err != nil || res.Status != backend.Rejected {
			t.Errorf("%s: status %v err %v, want Rejected", name, res.Status, err)
		}
	}
	if *calls != 0 {
		t.Fatalf("a refused request must not reach KMS (%d calls)", *calls)
	}
}

func TestEnrollWithoutChannels(t *testing.T) {
	caKey, ca := newCA(t, time.Now().AddDate(3, 0, 0))
	calls := 0
	s, err := New(context.Background(), fakeKMS{caKey, &calls}, "k", ca, nil, 48*time.Hour, false)
	if err != nil {
		t.Fatal(err)
	}
	k, _ := rsa.GenerateKey(rand.Reader, 2048)
	res, err := s.Enroll(context.Background(), csrFor(t, "u", k), "")
	if err != nil || res.Status != backend.Issued {
		t.Fatalf("status %v err %v", res.Status, err)
	}
	if len(res.Certificate.UnknownExtKeyUsage) != 0 {
		t.Fatal("channels switched off: no channels key usage")
	}
}

func TestEnrollAcceptsP256(t *testing.T) {
	s, _, _ := newSigner(t, time.Now().AddDate(3, 0, 0))
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	res, err := s.Enroll(context.Background(), csrFor(t, "u", k), "")
	if err != nil || res.Status != backend.Issued {
		t.Fatalf("status %v err %v", res.Status, err)
	}
}

func TestNewRejectsAMismatchedIssuer(t *testing.T) {
	a, _ := rsa.GenerateKey(rand.Reader, 2048)
	_, otherCA := newCA(t, time.Now().AddDate(1, 0, 0))
	calls := 0
	if _, err := New(context.Background(), fakeKMS{a, &calls}, "k", otherCA, nil, 48*time.Hour, true); err == nil {
		t.Fatal("expected an error: the certificate belongs to another key")
	}
}

func TestOCSPAddressInCertificate(t *testing.T) {
	s, _, _ := newSigner(t, time.Now().AddDate(3, 0, 0))
	k, _ := rsa.GenerateKey(rand.Reader, 2048)
	csr := csrFor(t, "u", k)
	s.WithOCSP("http://127.0.0.1:2560")
	res, err := s.Enroll(context.Background(), csr, "")
	if err != nil || res.Status != backend.Issued {
		t.Fatalf("enroll: %v %v", res, err)
	}
	if got := res.Certificate.OCSPServer; len(got) != 1 || got[0] != "http://127.0.0.1:2560" {
		t.Fatalf("the certificate must carry the OCSP address, got %v", got)
	}
	s.WithOCSP("")
	res, _ = s.Enroll(context.Background(), csr, "")
	if len(res.Certificate.OCSPServer) != 0 {
		t.Fatal("without an address the certificate must not carry one")
	}
}

// hungKMS accepts every call and never answers, until the context of the call ends (what a KMS endpoint that takes the
// connection and says nothing does to the SDK).
type hungKMS struct{}

func (hungKMS) Sign(ctx context.Context, _ *kms.SignInput, _ ...func(*kms.Options)) (*kms.SignOutput, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}
func (hungKMS) GetPublicKey(ctx context.Context, _ *kms.GetPublicKeyInput, _ ...func(*kms.Options)) (*kms.GetPublicKeyOutput, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

// shortTimeout makes the KMS time-out 100 ms for one test, and requires that the call returns well before the test would
// notice a hang.
func shortTimeout(t *testing.T) {
	t.Helper()
	old := kmsTimeout
	kmsTimeout = 100 * time.Millisecond
	t.Cleanup(func() { kmsTimeout = old })
}
func within(t *testing.T, what string, limit time.Duration, f func() error) error {
	t.Helper()
	start := time.Now()
	done := make(chan error, 1)
	go func() { done <- f() }()
	select {
	case err := <-done:
		if d := time.Since(start); d > limit {
			t.Errorf("%s took %s, more than %s", what, d, limit)
		}
		return err
	case <-time.After(5 * time.Second):
		t.Fatalf("%s did not return: no time-out on the KMS call", what)
		return nil
	}
}
func TestStartGivesUpOnAHungKMS(t *testing.T) {
	shortTimeout(t)
	_, ca := newCA(t, time.Now().Add(24*time.Hour*365))
	err := within(t, "New", time.Second, func() error {
		_, err := New(context.Background(), hungKMS{}, "k", ca, nil, 365*24*time.Hour, true)
		return err
	})
	if err == nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("want a deadline error from New, got %v", err)
	}
	err = within(t, "NewKeySigner", time.Second, func() error {
		_, err := NewKeySigner(context.Background(), hungKMS{}, "k")
		return err
	})
	if err == nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("want a deadline error from NewKeySigner (the OCSP responder), got %v", err)
	}
}
func TestSignGivesUpOnAHungKMS(t *testing.T) {
	shortTimeout(t)
	ks := &keySigner{api: hungKMS{}, keyID: "k"}
	err := within(t, "Sign", time.Second, func() error {
		_, err := ks.Sign(nil, make([]byte, 32), crypto.SHA256)
		return err
	})
	if err == nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("want a deadline error from Sign, got %v", err)
	}
}
func TestTheDefaultTimeoutIsTenSeconds(t *testing.T) {
	if kmsTimeout != 10*time.Second {
		t.Fatalf("kmsTimeout is %s; the documented value is 10 s", kmsTimeout)
	}
}
