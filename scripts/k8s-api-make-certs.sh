#!/usr/bin/env bash
# SPIKE: throwaway CA and server certificate for the Kubernetes API emulator, in docker/k8s-api-emulator/certs (git-ignored). The server
# certificate carries the name TAK uses (KUBERNETES_SERVICE_HOST). The CA certificate goes to the TAK tasks as /var/run/secrets/.../ca.crt.
set -euo pipefail
cd "$(dirname "$0")/../docker/k8s-api-emulator"; mkdir -p certs; cd certs
[ -f ca.crt ] && { echo "certs exist in $(pwd)"; exit 0; }
openssl req -x509 -newkey rsa:2048 -nodes -days 90 -subj "/CN=tak-k8s-api-emulator-ca" -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=kubernetes.default.svc.cluster.local" -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:kubernetes.default.svc.cluster.local\n' > san.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 90 -extfile san.ext -out server.crt 2>/dev/null
unlink ca.key; unlink server.csr; unlink san.ext; unlink ca.srl
echo "certs in $(pwd)"
