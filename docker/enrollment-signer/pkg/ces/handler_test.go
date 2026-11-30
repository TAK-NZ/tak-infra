package ces

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/xml"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/tak-nz/tak-infra/enrollment-signer/backend"
	"github.com/tak-nz/tak-infra/enrollment-signer/pkg/auth"
)

// stubSigner issues a certificate signed by a throwaway CA and returns that CA as the chain.
type stubSigner struct {
	ca     *x509.Certificate
	caKey  *rsa.PrivateKey
	called int
}

func newStubSigner(t *testing.T) *stubSigner {
	t.Helper()
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Stub CA"}, IsCA: true, BasicConstraintsValid: true,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageCertSign}
	der, _ := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	ca, _ := x509.ParseCertificate(der)
	return &stubSigner{ca: ca, caKey: key}
}

func (s *stubSigner) Enroll(_ context.Context, csr *x509.CertificateRequest, _ string) (*backend.EnrollmentResult, error) {
	s.called++
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(42), Subject: csr.Subject, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour),
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, s.ca, csr.PublicKey, s.caKey)
	if err != nil {
		return nil, err
	}
	return &backend.EnrollmentResult{Status: backend.Issued, CertificateRaw: der, ChainRaw: [][]byte{s.ca.Raw}}, nil
}
func (s *stubSigner) Poll(context.Context, string) (*backend.EnrollmentResult, error) {
	return nil, nil
}
func (s *stubSigner) Renew(context.Context, *x509.Certificate, *x509.CertificateRequest) (*backend.EnrollmentResult, error) {
	return nil, nil
}

// request is what TAK Server's WSTEPClient sends: a UsernameToken in the header, the CSR (PEM body with line breaks)
// in a BinarySecurityToken and the template name in AdditionalContext.
func request(csrB64, user, pass string) string {
	return `<?xml version="1.0"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope"><SOAP-ENV:Header>` +
		`<To xmlns="http://www.w3.org/2005/08/addressing">https://localhost:8447/CES</To>` +
		`<Action xmlns="http://www.w3.org/2005/08/addressing">http://schemas.microsoft.com/windows/pki/2009/01/enrollment/RST/wstep</Action>` +
		`<MessageID xmlns="http://www.w3.org/2005/08/addressing">uuid:1</MessageID>` +
		`<wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><wsse:UsernameToken>` +
		`<wsse:Username>` + user + `</wsse:Username><wsse:Password>` + pass + `</wsse:Password></wsse:UsernameToken></wsse:Security>` +
		`</SOAP-ENV:Header><SOAP-ENV:Body><RequestSecurityToken xmlns="http://docs.oasis-open.org/ws-sx/ws-trust/200512">` +
		`<TokenType>http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-x509-token-profile-1.0#X509v3</TokenType>` +
		`<RequestType>http://docs.oasis-open.org/ws-sx/ws-trust/200512/Issue</RequestType>` +
		`<BinarySecurityToken xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" ValueType="http://schemas.microsoft.com/windows/pki/2009/01/enrollment#PKCS10" EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd#base64binary">` + csrB64 + `</BinarySecurityToken>` +
		`<AdditionalContext xmlns="http://schemas.xmlsoap.org/ws/2006/12/authorization"><ContextItem Name="CertificateTemplate"><Value>TAKClient</Value></ContextItem></AdditionalContext>` +
		`</RequestSecurityToken></SOAP-ENV:Body></SOAP-ENV:Envelope>`
}

func csrB64WithLineBreaks(t *testing.T) string {
	t.Helper()
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "user1"}}, key)
	if err != nil {
		t.Fatal(err)
	}
	b := base64.StdEncoding.EncodeToString(der)
	var sb strings.Builder
	for len(b) > 64 {
		sb.WriteString(b[:64] + "\n")
		b = b[64:]
	}
	sb.WriteString(b + "\n")
	return sb.String()
}

func serve(h http.Handler, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/CES", strings.NewReader(body))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func authn(user, pass string) auth.Authenticator {
	return &auth.UsernamePasswordAuthenticator{Validate: func(u, p string) error {
		if u == user && p == pass {
			return nil
		}
		return &auth.AuthError{Code: http.StatusForbidden, Message: "bad credentials"}
	}}
}

// What TAK Server's WSTEPClient.parseResponse needs: one RequestSecurityTokenResponse with exactly two
// BinarySecurityToken, the first a PKCS#7 with at least two certificates (the client certificate and its CA chain).
func TestEnrollAnswersTheWayTakServerReadsIt(t *testing.T) {
	signer := newStubSigner(t)
	h := NewHandler(signer).WithAuthenticator(authn("takserver", "pw"))
	w := serve(h, request(csrB64WithLineBreaks(t), "takserver", "pw"))
	if w.Code != http.StatusOK {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	var env struct {
		Body struct {
			Resp struct {
				Tokens []struct {
					Value string `xml:",chardata"`
				} `xml:"BinarySecurityToken"`
				Nested []struct {
					Value string `xml:",chardata"`
				} `xml:"RequestedSecurityToken>BinarySecurityToken"`
			} `xml:"RequestSecurityTokenResponseCollection>RequestSecurityTokenResponse"`
		} `xml:"Body"`
	}
	if err := xml.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatal(err)
	}
	r := env.Body.Resp
	if len(r.Tokens) != 1 || len(r.Nested) != 1 {
		t.Fatalf("want 1 token on the response and 1 in RequestedSecurityToken, got %d and %d", len(r.Tokens), len(r.Nested))
	}
	p7, err := base64.StdEncoding.DecodeString(strings.TrimSpace(r.Tokens[0].Value))
	if err != nil {
		t.Fatal(err)
	}
	var ci contentInfo
	if _, err := asn1.Unmarshal(p7, &ci); err != nil {
		t.Fatal(err)
	}
	var sd signedData
	if _, err := asn1.Unmarshal(ci.Content.Bytes, &sd); err != nil {
		t.Fatal(err)
	}
	certs, err := x509.ParseCertificates(sd.Certificates.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if len(certs) < 2 {
		t.Fatalf("the PKCS#7 holds %d certificates, TAK Server needs at least 2", len(certs))
	}
	var clients int
	for _, c := range certs {
		for _, u := range c.ExtKeyUsage {
			if u == x509.ExtKeyUsageClientAuth {
				clients++
			}
		}
	}
	if clients != 1 {
		t.Fatalf("%d certificates with the clientAuth usage, TAK Server needs exactly 1", clients)
	}
}

func TestWrongCredentialsIssueNothing(t *testing.T) {
	signer := newStubSigner(t)
	h := NewHandler(signer).WithAuthenticator(authn("takserver", "pw"))
	w := serve(h, request(csrB64WithLineBreaks(t), "takserver", "wrong"))
	if w.Code == http.StatusOK || signer.called != 0 {
		t.Fatalf("status %d, signer called %d times", w.Code, signer.called)
	}
}

func TestNoCredentialsIssueNothing(t *testing.T) {
	signer := newStubSigner(t)
	h := NewHandler(signer).WithAuthenticator(authn("takserver", "pw"))
	body := strings.Replace(request(csrB64WithLineBreaks(t), "x", "y"), "<wsse:Security", "<wsse:Other", 1)
	w := serve(h, body)
	if w.Code == http.StatusOK || signer.called != 0 {
		t.Fatalf("status %d, signer called %d times", w.Code, signer.called)
	}
}
