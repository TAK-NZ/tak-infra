package ocspresp

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ocsp"
)

type testCA struct {
	cert *x509.Certificate
	key  *rsa.PrivateKey
}

func newCA(t *testing.T, cn string) testCA {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: cn, Organization: []string{"TAK.NZ"}},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageCRLSign}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := x509.ParseCertificate(der)
	return testCA{c, k}
}

// countingSigner counts the signatures, to see the cache at work.
type countingSigner struct {
	crypto.Signer
	n *int32
}

func (c countingSigner) Sign(_ io.Reader, d []byte, o crypto.SignerOpts) ([]byte, error) {
	atomic.AddInt32(c.n, 1)
	return c.Signer.Sign(rand.Reader, d, o)
}

func isStatus(err error, want ocsp.ResponseStatus) bool {
	var re ocsp.ResponseError
	return errors.As(err, &re) && re.Status == want
}

func request(t *testing.T, issuer, subject *x509.Certificate) []byte {
	t.Helper()
	der, err := ocsp.CreateRequest(subject, issuer, &ocsp.RequestOptions{Hash: crypto.SHA1})
	if err != nil {
		t.Fatal(err)
	}
	return der
}

func leaf(t *testing.T, ca testCA, serial *big.Int) *x509.Certificate {
	t.Helper()
	k, _ := rsa.GenerateKey(rand.Reader, 2048)
	tpl := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "u" + serial.String()}, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tpl, ca.cert, &k.PublicKey, ca.key)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := x509.ParseCertificate(der)
	return c
}

func post(t *testing.T, h http.Handler, body []byte) *ocsp.Response {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(body)))
	if ct := rec.Header().Get("Content-Type"); ct != "application/ocsp-response" {
		t.Fatalf("content type %q", ct)
	}
	return parse(t, rec.Body.Bytes(), nil)
}

func parse(t *testing.T, der []byte, issuer *x509.Certificate) *ocsp.Response {
	t.Helper()
	r, err := ocsp.ParseResponseForCert(der, nil, issuer)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	return r
}

func writeIndex(t *testing.T, path string, lines ...string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func revokedLine(serial *big.Int, reason string) string {
	return fmt.Sprintf("R\t271201000000Z\t261201010203Z,%s\t%X\tunknown\t/O=TAK/CN=x", reason, serial)
}

func TestGoodAndRevoked(t *testing.T) {
	ca := newCA(t, "Enrollment CA 02")
	idx := filepath.Join(t.TempDir(), "index.txt")
	good, bad := leaf(t, ca, big.NewInt(0x1234)), leaf(t, ca, big.NewInt(0x5678))
	writeIndex(t, idx, revokedLine(big.NewInt(0x5678), "keyCompromise"))
	h := New([]*Authority{{Cert: ca.cert, Signer: ca.key, IndexPath: idx}}, 10*time.Minute, 0)

	r := post(t, h, request(t, ca.cert, good))
	if r.Status != ocsp.Good {
		t.Fatalf("a serial that is not in the index must be good, got %d", r.Status)
	}
	if err := r.CheckSignatureFrom(ca.cert); err != nil {
		t.Fatalf("the answer must be signed by the CA: %v", err)
	}
	r = post(t, h, request(t, ca.cert, bad))
	if r.Status != ocsp.Revoked || r.RevocationReason != ocsp.KeyCompromise {
		t.Fatalf("want revoked/keyCompromise, got %d/%d", r.Status, r.RevocationReason)
	}
	if want := time.Date(2026, 12, 1, 1, 2, 3, 0, time.UTC); !r.RevokedAt.Equal(want) {
		t.Fatalf("revoked at %s, want %s", r.RevokedAt, want)
	}
	if d := r.NextUpdate.Sub(r.ThisUpdate); d < 10*time.Minute || d > 12*time.Minute {
		t.Fatalf("validity %s", d)
	}
}

func TestLongSerialIsAnsweredWhole(t *testing.T) {
	ca := newCA(t, "Enrollment CA 02")
	idx := filepath.Join(t.TempDir(), "index.txt")
	long, _ := new(big.Int).SetString("E5F090A63722810A284514F3BDAB06886FCFBF4", 16) // 156 bits
	writeIndex(t, idx, revokedLine(long, "unspecified"))
	h := New([]*Authority{{Cert: ca.cert, Signer: ca.key, IndexPath: idx}}, time.Minute, 0)
	if r := post(t, h, request(t, ca.cert, leaf(t, ca, long))); r.Status != ocsp.Revoked {
		t.Fatalf("a long serial must be found whole, got %d", r.Status)
	}
	other := new(big.Int).Rsh(long, 64)
	if r := post(t, h, request(t, ca.cert, leaf(t, ca, other))); r.Status != ocsp.Good {
		t.Fatal("a serial that shares only the upper bits is not revoked")
	}
}

func TestIndexChangeIsSeenAtOnce(t *testing.T) {
	ca := newCA(t, "Enrollment CA 02")
	idx := filepath.Join(t.TempDir(), "index.txt")
	writeIndex(t, idx)
	c := leaf(t, ca, big.NewInt(77))
	h := New([]*Authority{{Cert: ca.cert, Signer: ca.key, IndexPath: idx}}, time.Minute, time.Minute) // cache on
	if r := post(t, h, request(t, ca.cert, c)); r.Status != ocsp.Good {
		t.Fatal("not revoked yet")
	}
	writeIndex(t, idx, revokedLine(big.NewInt(77), "superseded"))
	if r := post(t, h, request(t, ca.cert, c)); r.Status != ocsp.Revoked || r.RevocationReason != ocsp.Superseded {
		t.Fatalf("a change of the index must beat the cache: got %d/%d", r.Status, r.RevocationReason)
	}
}

func TestTwoAuthorities(t *testing.T) {
	a, b := newCA(t, "Enrollment CA 01"), newCA(t, "Enrollment CA 02")
	dir := t.TempDir()
	ia, ib := filepath.Join(dir, "a.txt"), filepath.Join(dir, "b.txt")
	writeIndex(t, ia)
	writeIndex(t, ib, revokedLine(big.NewInt(9), "keyCompromise"))
	h := New([]*Authority{{Cert: a.cert, Signer: a.key, IndexPath: ia}, {Cert: b.cert, Signer: b.key, IndexPath: ib}}, time.Minute, 0)
	ra := post(t, h, request(t, a.cert, leaf(t, a, big.NewInt(9)))) // same serial, other CA: not revoked
	if ra.Status != ocsp.Good {
		t.Fatalf("serial 9 of CA 01 is not revoked, got %d", ra.Status)
	}
	if err := ra.CheckSignatureFrom(a.cert); err != nil {
		t.Fatalf("CA 01 must sign for CA 01: %v", err)
	}
	rb := post(t, h, request(t, b.cert, leaf(t, b, big.NewInt(9))))
	if rb.Status != ocsp.Revoked || rb.CheckSignatureFrom(b.cert) != nil {
		t.Fatalf("serial 9 of CA 02 is revoked and signed by CA 02, got %d", rb.Status)
	}
}

func TestUnknownIssuerAndErrors(t *testing.T) {
	ca, stranger := newCA(t, "Enrollment CA 02"), newCA(t, "Other CA")
	idx := filepath.Join(t.TempDir(), "index.txt")
	writeIndex(t, idx)
	h := New([]*Authority{{Cert: ca.cert, Signer: ca.key, IndexPath: idx}}, time.Minute, 0)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(request(t, stranger.cert, leaf(t, stranger, big.NewInt(1))))))
	if _, err := ocsp.ParseResponse(rec.Body.Bytes(), nil); !isStatus(err, ocsp.Unauthorized) {
		t.Fatalf("an issuer that is not ours must be unauthorized, got %v", err)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", strings.NewReader("garbage")))
	if _, err := ocsp.ParseResponse(rec.Body.Bytes(), nil); !isStatus(err, ocsp.Malformed) {
		t.Fatalf("garbage must be malformed, got %v", err)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("PUT: %d", rec.Code)
	}
	if err := os.Remove(idx); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(request(t, ca.cert, leaf(t, ca, big.NewInt(2))))))
	if _, err := ocsp.ParseResponse(rec.Body.Bytes(), nil); !isStatus(err, ocsp.InternalError) {
		t.Fatalf("a missing index must be an internal error (Java then uses the CRL), got %v", err)
	}
}

func TestGetRequestAndCache(t *testing.T) {
	ca := newCA(t, "Enrollment CA 02")
	idx := filepath.Join(t.TempDir(), "index.txt")
	writeIndex(t, idx)
	var n int32
	h := New([]*Authority{{Cert: ca.cert, Signer: countingSigner{ca.key, &n}, IndexPath: idx}}, time.Minute, time.Minute)
	c := leaf(t, ca, big.NewInt(4242))
	path := "/" + base64.StdEncoding.EncodeToString(request(t, ca.cert, c))
	for i := 0; i < 3; i++ {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if r := parse(t, rec.Body.Bytes(), nil); r.Status != ocsp.Good {
			t.Fatal("good expected")
		}
	}
	if n != 1 {
		t.Fatalf("three requests for one serial must cost one signature, got %d", n)
	}
}
