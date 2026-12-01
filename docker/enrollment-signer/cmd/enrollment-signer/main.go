// enrollment-signer answers the enrollment calls of TAK Server's Microsoft CA mode (MS-WSTEP, the "CES" service) and
// signs the client certificates with the Enrollment CA key in AWS KMS. It listens on the loopback address of the TAK
// Server container; enrollment-signer.sh starts it and writes its TLS files.
package main

import (
	"context"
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
	"time"

	"github.com/aws/aws-sdk-go-v2/config"
	awskms "github.com/aws/aws-sdk-go-v2/service/kms"

	"github.com/tak-nz/tak-infra/enrollment-signer/backend/kms"
	"github.com/tak-nz/tak-infra/enrollment-signer/pkg/auth"
	"github.com/tak-nz/tak-infra/enrollment-signer/pkg/ces"
)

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
