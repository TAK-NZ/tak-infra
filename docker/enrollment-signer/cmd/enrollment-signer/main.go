// enrollment-signer answers the enrollment calls of TAK Server's Microsoft CA mode (MS-WSTEP, the "CES" service) and
// signs the client certificates with the Enrollment CA key in AWS KMS. It listens on the loopback address of the TAK
// Server container; enrollment-signer.sh starts it and writes its TLS files.
package main

import (
	"context"
	"crypto"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/config"
	awskms "github.com/aws/aws-sdk-go-v2/service/kms"

	"github.com/tak-nz/tak-infra/enrollment-signer/backend/kms"
	"github.com/tak-nz/tak-infra/enrollment-signer/pkg/auth"
	"github.com/tak-nz/tak-infra/enrollment-signer/pkg/ces"
	"github.com/tak-nz/tak-infra/enrollment-signer/pkg/ocspresp"
)

// stringList is a repeatable string flag.
type stringList []string

func (l *stringList) String() string     { return strings.Join(*l, ",") }
func (l *stringList) Set(v string) error { *l = append(*l, v); return nil }

// startOCSP runs the OCSP responder (RFC 6960) on a loopback address, for the Enrollment CAs given as
// <ca certificate PEM>=<openssl ca index file>=<KMS key id>. A failure is logged and does not stop the enrollment:
// TAK Server then falls back to the CRL, and the health check of the start script raises the alarm.
func startOCSP(api kms.API, listen string, cas []string, validity, cacheTTL time.Duration) {
	host, _, err := net.SplitHostPort(listen)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		log.Fatalf("-ocsp-listen %q: only a loopback IP address is allowed", listen)
	}
	var auths []*ocspresp.Authority
	for _, c := range cas {
		p := strings.SplitN(c, "=", 3)
		if len(p) != 3 {
			log.Fatalf("-ocsp-ca %q: want <ca.pem>=<index file>=<KMS key id>", c)
		}
		certs, err := certsFromPEM(p[0])
		if err != nil || len(certs) < 1 {
			log.Printf("ocsp: no answers for %s: %v", p[0], err)
			continue
		}
		ks, err := kms.NewKeySigner(context.Background(), api, p[2])
		if err != nil {
			log.Printf("ocsp: no answers for %q: %v", certs[0].Subject.CommonName, err)
			continue
		}
		if pub, ok := ks.Public().(interface{ Equal(crypto.PublicKey) bool }); !ok || !pub.Equal(certs[0].PublicKey) {
			log.Printf("ocsp: no answers for %q: the KMS key is not the key of the certificate", certs[0].Subject.CommonName)
			continue
		}
		auths = append(auths, &ocspresp.Authority{Cert: certs[0], Signer: ks, IndexPath: p[1]})
		log.Printf("ocsp: answers for %q (index %s)", certs[0].Subject.CommonName, p[1])
	}
	srv := &http.Server{
		Addr:              listen,
		Handler:           ocspresp.New(auths, validity, cacheTTL),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	go func() { log.Printf("ocsp: the responder stopped: %v", srv.ListenAndServe()) }()
}

func certsFromPEM(path string) ([]*x509.Certificate, error) {
	data, err := os.ReadFile(path) // #nosec G304 -- path comes from the start script
	if err != nil {
		return nil, err
	}
	var out []*x509.Certificate
	for {
		var b *pem.Block
		b, data = pem.Decode(data)
		if b == nil {
			break
		}
		c, err := x509.ParseCertificate(b.Bytes)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, nil
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8447", "listen address (must be a loopback address)")
	tlsCert := flag.String("tls-cert", "", "TLS certificate (PEM)")
	tlsKey := flag.String("tls-key", "", "TLS key (PEM)")
	keyID := flag.String("kms-key", "", "KMS key id of the Enrollment CA key")
	chainFile := flag.String("ca-chain", "", "PEM file: the Enrollment CA certificate first, then the certificates above it up to the Root CA")
	validityDays := flag.Int("validity-days", 365, "lifetime of a client certificate in days (cut to what the Enrollment CA has left)")
	channels := flag.Bool("channels", true, "add the channels-enabled key usage to every client certificate (what TAK Server's own CA does for clients that ask)")
	ocspListen := flag.String("ocsp-listen", "", "address of the OCSP responder (a loopback address); empty turns the responder off")
	ocspURL := flag.String("ocsp-url", "", "OCSP responder address to put into every client certificate (Authority Information Access); empty adds none")
	ocspValidity := flag.Duration("ocsp-validity", 10*time.Minute, "how long an OCSP answer is valid (nextUpdate)")
	ocspCache := flag.Duration("ocsp-cache", time.Minute, "how long a signed OCSP answer is reused for the same serial (0 turns it off)")
	var ocspCAs stringList
	flag.Var(&ocspCAs, "ocsp-ca", "an Enrollment CA that the OCSP responder answers for: <ca.pem>=<openssl ca index file>=<KMS key id> (repeatable)")
	flag.Parse()

	user, pass := os.Getenv("ENROLLMENT_SIGNER_USER"), os.Getenv("ENROLLMENT_SIGNER_PASSWORD")
	if *keyID == "" || *chainFile == "" || *tlsCert == "" || *tlsKey == "" || user == "" || pass == "" {
		log.Fatal("need -kms-key, -ca-chain, -tls-cert, -tls-key, ENROLLMENT_SIGNER_USER and ENROLLMENT_SIGNER_PASSWORD")
	}
	host, _, err := net.SplitHostPort(*addr)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		log.Fatalf("-addr %q: only a loopback IP address is allowed", *addr)
	}
	if *validityDays < 1 || *validityDays > 3650 {
		log.Fatal("-validity-days must be 1 to 3650")
	}
	chain, err := certsFromPEM(*chainFile)
	if err != nil || len(chain) < 2 {
		log.Fatalf("-ca-chain needs the Enrollment CA certificate and the certificates above it: %v", err)
	}
	cfg, err := config.LoadDefaultConfig(context.Background())
	if err != nil {
		log.Fatal(err)
	}
	rest := make([][]byte, 0, len(chain)-1)
	for _, c := range chain[1:] {
		rest = append(rest, c.Raw)
	}
	signer, err := kms.New(context.Background(), awskms.NewFromConfig(cfg), *keyID, chain[0], rest, time.Duration(*validityDays)*24*time.Hour, *channels)
	if err != nil {
		log.Fatal(err)
	}
	signer.WithOCSP(*ocspURL)
	if *ocspListen != "" {
		startOCSP(awskms.NewFromConfig(cfg), *ocspListen, ocspCAs, *ocspValidity, *ocspCache)
	}
	authn := &auth.UsernamePasswordAuthenticator{Validate: func(u, p string) error {
		okUser := subtle.ConstantTimeCompare([]byte(u), []byte(user))
		okPass := subtle.ConstantTimeCompare([]byte(p), []byte(pass))
		if okUser&okPass == 1 {
			return nil
		}
		log.Printf("auth: refused user %q", u)
		return errors.New("bad credentials")
	}}
	mux := http.NewServeMux()
	mux.Handle("/CES", ces.NewHandler(signer).WithAuthenticator(authn))
	srv := &http.Server{
		Addr:              *addr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12},
	}
	log.Printf("enrollment-signer: %s signs for %q on %s", chain[0].Subject.CommonName, *keyID, *addr)
	log.Fatal(srv.ListenAndServeTLS(*tlsCert, *tlsKey))
}
