// Package ocspresp is a small OCSP responder for the Enrollment CAs of the TAK.NZ PKI (RFC 6960). It answers from the
// `openssl ca` index files that revoke-cert.sh keeps for every Enrollment CA (one line per revoked certificate), and
// signs with the Enrollment CA key in AWS KMS, so the key never leaves KMS. The CA signs the answers itself: no
// delegated responder certificate is needed.
//
// TAK Server asks it on each new connection (enableOCSP="true") for every client certificate that carries the
// responder address in its Authority Information Access extension. A serial that is not in the index is `good`: the
// index lists revocations only, not issued certificates. Anything that goes wrong is answered with an OCSP error
// status, which makes Java fall back to the CRL; the revocation is then in force at the next start of TAK Server.
//
// A nonce in the request is not echoed: TAK Server (Java) does not send one by default.
//
// Design and tests: TAK-NZ/feasibility-studies, folder ocsp-revocation.
package ocspresp

import (
	"bufio"
	"bytes"
	"crypto"
	"crypto/sha1" // #nosec G505 -- the hash that OCSP clients use to name the issuer (RFC 6960), not a signature
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"io"
	"log"
	"math/big"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ocsp"
)

// Authority is one Enrollment CA that the responder answers for.
type Authority struct {
	// Cert is the Enrollment CA certificate; it names the issuer in a request.
	Cert *x509.Certificate
	// Signer signs the answers with the CA key (a KMS key).
	Signer crypto.Signer
	// IndexPath is the `openssl ca` index file of the CA.
	IndexPath string

	mu      sync.Mutex
	mtime   time.Time
	size    int64
	revoked map[string]revocation
}

type revocation struct {
	at     time.Time
	reason int
}

var reasonCodes = map[string]int{
	"unspecified": 0, "keyCompromise": 1, "CACompromise": 2, "affiliationChanged": 3,
	"superseded": 4, "cessationOfOperation": 5, "certificateHold": 6,
}

// index returns the revoked serials, read again when the file's modification time or size changed, and a version
// that changes with the contents.
func (a *Authority) index() (map[string]revocation, string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	st, err := os.Stat(a.IndexPath)
	if err != nil {
		return nil, "", err
	}
	if a.revoked != nil && st.ModTime().Equal(a.mtime) && st.Size() == a.size {
		return a.revoked, a.version(), nil
	}
	f, err := os.Open(a.IndexPath) // #nosec G304 -- path comes from the start script
	if err != nil {
		return nil, "", err
	}
	defer f.Close()
	m := map[string]revocation{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		p := strings.Split(sc.Text(), "\t")
		if len(p) < 4 || p[0] != "R" {
			continue
		}
		rev := strings.SplitN(p[2], ",", 2)
		t, err := time.Parse("060102150405Z", rev[0])
		if err != nil {
			continue
		}
		r := revocation{at: t}
		if len(rev) == 2 {
			r.reason = reasonCodes[rev[1]]
		}
		n, ok := new(big.Int).SetString(p[3], 16)
		if !ok {
			continue
		}
		m[n.String()] = r
	}
	if err := sc.Err(); err != nil {
		return nil, "", err
	}
	a.revoked, a.mtime, a.size = m, st.ModTime(), st.Size()
	return m, a.version(), nil
}

func (a *Authority) version() string {
	return a.mtime.UTC().Format(time.RFC3339Nano) + "/" + big.NewInt(a.size).String()
}

func digest(h crypto.Hash, b []byte) []byte {
	switch h {
	case crypto.SHA1:
		s := sha1.Sum(b) // #nosec G401
		return s[:]
	case crypto.SHA256:
		s := sha256.Sum256(b)
		return s[:]
	}
	return nil
}

// names reports whether the request names this CA as its issuer.
func (a *Authority) names(req *ocsp.Request) bool {
	var spki struct {
		Algorithm pkix.AlgorithmIdentifier
		PublicKey asn1.BitString
	}
	if _, err := asn1.Unmarshal(a.Cert.RawSubjectPublicKeyInfo, &spki); err != nil {
		return false
	}
	nh, kh := digest(req.HashAlgorithm, a.Cert.RawSubject), digest(req.HashAlgorithm, spki.PublicKey.RightAlign())
	return nh != nil && bytes.Equal(nh, req.IssuerNameHash) && bytes.Equal(kh, req.IssuerKeyHash)
}

// Responder is an http.Handler for OCSP requests (POST, or GET with the base64 request in the path).
type Responder struct {
	cas      []*Authority
	validity time.Duration
	cacheTTL time.Duration
	now      func() time.Time

	cmu   sync.Mutex
	cache map[string]cached
}

type cached struct {
	der     []byte
	expires time.Time
}

// maxCache bounds the response cache; it is emptied when it is full.
const maxCache = 20000

// New returns a Responder. validity is how long an answer is valid (nextUpdate); cacheTTL is how long a signed answer
// is reused for the same serial and index version (0 turns the cache off), which spares kms:Sign calls when many
// clients reconnect at once.
func New(cas []*Authority, validity, cacheTTL time.Duration) *Responder {
	return &Responder{cas: cas, validity: validity, cacheTTL: cacheTTL, now: time.Now, cache: map[string]cached{}}
}

func (r *Responder) reply(w http.ResponseWriter, der []byte) {
	w.Header().Set("Content-Type", "application/ocsp-response")
	_, _ = w.Write(der)
}

// ServeHTTP answers one request. Errors become OCSP error responses (HTTP 200), as RFC 6960 asks.
func (r *Responder) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	start := r.now()
	var der []byte
	var err error
	switch req.Method {
	case http.MethodPost:
		der, err = io.ReadAll(io.LimitReader(req.Body, 1<<14))
	case http.MethodGet:
		der, err = base64.StdEncoding.DecodeString(strings.TrimPrefix(req.URL.Path, "/"))
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var or *ocsp.Request
	if err == nil {
		or, err = ocsp.ParseRequest(der)
	}
	if err != nil {
		r.reply(w, ocsp.MalformedRequestErrorResponse)
		log.Printf("ocsp: malformed request")
		return
	}
	var ca *Authority
	for _, c := range r.cas {
		if c.names(or) {
			ca = c
			break
		}
	}
	if ca == nil {
		r.reply(w, ocsp.UnauthorizedErrorResponse)
		log.Printf("ocsp: serial=%X no Enrollment CA of this stack issued it", or.SerialNumber)
		return
	}
	idx, version, err := ca.index()
	if err != nil {
		r.reply(w, ocsp.InternalErrorErrorResponse)
		log.Printf("ocsp: cannot read the index of %q: %v", ca.Cert.Subject.CommonName, err)
		return
	}
	now := r.now().UTC()
	key := ca.IndexPath + "/" + or.SerialNumber.String() + "/" + version
	if r.cacheTTL > 0 {
		r.cmu.Lock()
		c, ok := r.cache[key]
		r.cmu.Unlock()
		if ok && now.Before(c.expires) {
			r.reply(w, c.der)
			return
		}
	}
	tpl := ocsp.Response{Status: ocsp.Good, SerialNumber: or.SerialNumber, ThisUpdate: now.Add(-time.Minute), NextUpdate: now.Add(r.validity)}
	state := "good"
	if rv, ok := idx[or.SerialNumber.String()]; ok {
		tpl.Status, tpl.RevokedAt, tpl.RevocationReason = ocsp.Revoked, rv.at, rv.reason
		state = "revoked"
	}
	resp, err := ocsp.CreateResponse(ca.Cert, ca.Cert, tpl, ca.Signer)
	if err != nil {
		r.reply(w, ocsp.InternalErrorErrorResponse)
		log.Printf("ocsp: cannot sign the answer for serial=%X: %v", or.SerialNumber, err)
		return
	}
	if r.cacheTTL > 0 {
		r.cmu.Lock()
		if len(r.cache) >= maxCache {
			r.cache = map[string]cached{}
		}
		r.cache[key] = cached{der: resp, expires: now.Add(r.cacheTTL)}
		r.cmu.Unlock()
	}
	r.reply(w, resp)
	if state == "revoked" {
		log.Printf("ocsp: serial=%X revoked (answered in %d ms)", or.SerialNumber, r.now().Sub(start).Milliseconds())
	}
}
