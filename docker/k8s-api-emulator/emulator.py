#!/usr/bin/env python3
"""Stand-in for the two Kubernetes API calls that TAK Server 5.9 makes in cluster mode (tak-infra#254).

  1. coordination.k8s.io/v1 Lease: list, get, create, replace, delete (TAK's KubernetesLeaseStore). TAK uses them to decide which cluster
     node runs outgoing federation connections, multicast inputs, static subscriptions and the cleanup of departed nodes.
  2. core/v1 Endpoints of one service (Ignite's TcpDiscoveryKubernetesIpFinder), answered from a DNS name.

The only rule the lease store relies on is optimistic concurrency on `resourceVersion`. State is a dict in memory, so exactly ONE task must run:
two would hand out their own leases. Losing the state is harmless: the TAK nodes claim their work again (feasibility study tak-k8s-lease-emulation).

Environment:
  EMU_PORT             listen port (default 443; TAK has it fixed)
  EMU_TOKEN            the bearer token that TAK presents (required)
  EMU_ENDPOINTS        comma separated <service>=<dns name>, e.g. takserver-ignite=ignite.tak-demo.local
  EMU_PKI_SECRET_ID    Secrets Manager secret that holds the CA and the server key pair (see pki.py)
  EMU_CA_SECRET_ID     Secrets Manager secret that receives the CA certificate for the TAK tasks
  EMU_CERT / EMU_KEY   instead of the two secrets: PEM files (tests)
"""
import hmac
import json
import os
import re
import socket
import ssl
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import pki

NAMES = ("kubernetes.default.svc.cluster.local", "kubernetes.default.svc", "kubernetes.default", "kubernetes")
MAX_BODY = 64 * 1024        # a TAK lease is about 1 KiB
MAX_LEASES = 1000           # TAK has a few leases per federation, input and subscription
SOCKET_TIMEOUT = 10         # seconds; a client that stalls does not hold a thread
NAME_RE = re.compile(r"^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$")
LEASE_BASE = ["apis", "coordination.k8s.io", "v1", "namespaces"]

LOCK = threading.Lock()
LEASES = {}        # (namespace, name) -> lease object
RV = [0]           # resource version counter
CONFIG = {"token": "", "endpoints": {}}


def log(message):
    print("%s %s" % (time.strftime("%H:%M:%S", time.gmtime()), message), flush=True)


def parse_endpoints(text):
    pairs = {}
    for item in (text or "").split(","):
        if "=" in item:
            service, host = item.split("=", 1)
            pairs[service.strip()] = host.strip()
    return pairs


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = SOCKET_TIMEOUT

    def log_message(self, fmt, *args):  # replaced by one line per request in _send
        pass

    def send_error(self, code, message=None, explain=None):
        """Errors of the HTTP layer itself (a verb that is not handled, a malformed request line) in the same JSON form"""
        self._status(code, "Error", message or "error")

    def _send(self, code, body=None):
        data = json.dumps(body).encode() if body is not None else b""
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        # the path without the query: no token or label values in the log
        log("%s %s -> %d" % (self.command, urlparse(self.path).path[-90:], code))

    def _status(self, code, reason, message):
        self._send(code, {"kind": "Status", "apiVersion": "v1", "status": "Failure", "message": message, "reason": reason, "code": code})

    def _auth(self):
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer ") or not hmac.compare_digest(header[7:].encode(), CONFIG["token"].encode()):
            self._status(401, "Unauthorized", "Unauthorized")
            return False
        return True

    def _body(self):
        """The JSON body, or None after an error response has been sent"""
        try:
            length = int(self.headers.get("Content-Length", "0") or 0)
        except ValueError:
            self._status(400, "BadRequest", "bad Content-Length")
            return None
        if length > MAX_BODY:
            self.close_connection = True
            self._status(413, "RequestEntityTooLarge", "request body too large")
            return None
        try:
            body = json.loads(self.rfile.read(length) or b"{}") if length else {}
        except ValueError:
            self._status(400, "BadRequest", "body is not JSON")
            return None
        if not isinstance(body, dict):
            self._status(400, "BadRequest", "body is not an object")
            return None
        return body

    def _lease_target(self, parts):
        """(namespace, name or None) for /apis/coordination.k8s.io/v1/namespaces/<ns>/leases[/<name>], else None"""
        if len(parts) in (6, 7) and parts[:4] == LEASE_BASE and parts[5] == "leases":
            namespace, name = parts[4], (parts[6] if len(parts) == 7 else None)
            if NAME_RE.match(namespace) and (name is None or NAME_RE.match(name)):
                return namespace, name
        return None

    @staticmethod
    def _matches(lease, selector):
        labels = lease.get("metadata", {}).get("labels", {})
        wanted = [s.split("=", 1) for s in selector.split(",") if "=" in s]
        return all(labels.get(k) == v for k, v in wanted)

    # ---- verbs -------------------------------------------------------------------------------------------------------------------
    def do_GET(self):
        if self.path == "/livez":
            return self._send(200, {"status": "ok"})
        if not self._auth():
            return
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        target = self._lease_target(parts)
        if target:
            namespace, name = target
            with LOCK:
                if name is None:
                    selector = (parse_qs(url.query).get("labelSelector") or [""])[0]
                    items = [v for (ns, _), v in LEASES.items() if ns == namespace and self._matches(v, selector)]
                    return self._send(200, {"apiVersion": "coordination.k8s.io/v1", "kind": "LeaseList",
                                            "metadata": {"resourceVersion": str(RV[0])}, "items": items})
                lease = LEASES.get((namespace, name))
            if lease is None:
                return self._status(404, "NotFound", 'leases.coordination.k8s.io "%s" not found' % name)
            return self._send(200, lease)
        if len(parts) == 6 and parts[:3] == ["api", "v1", "namespaces"] and parts[4] == "endpoints" \
                and NAME_RE.match(parts[3]) and NAME_RE.match(parts[5]):
            return self._endpoints(parts[3], parts[5])
        return self._status(404, "NotFound", "the server could not find the requested resource")

    def do_POST(self):
        if not self._auth():
            return
        target = self._lease_target([p for p in urlparse(self.path).path.split("/") if p])
        if not target or target[1] is not None:
            return self._status(404, "NotFound", "the server could not find the requested resource")
        body = self._body()
        if body is None:
            return
        metadata = body.get("metadata")
        name = metadata.get("name") if isinstance(metadata, dict) else None
        if not isinstance(name, str) or not NAME_RE.match(name):
            return self._status(422, "Invalid", "metadata.name is required and must be a valid name")
        namespace = target[0]
        with LOCK:
            if (namespace, name) in LEASES:
                return self._status(409, "AlreadyExists", 'leases.coordination.k8s.io "%s" already exists' % name)
            if len(LEASES) >= MAX_LEASES:
                return self._status(429, "TooManyRequests", "too many leases")
            RV[0] += 1
            metadata.update({"resourceVersion": str(RV[0]), "namespace": namespace, "uid": "emu-%d" % RV[0]})
            LEASES[(namespace, name)] = body
        return self._send(201, body)

    def do_PUT(self):
        if not self._auth():
            return
        target = self._lease_target([p for p in urlparse(self.path).path.split("/") if p])
        if not target or target[1] is None:
            return self._status(404, "NotFound", "the server could not find the requested resource")
        body = self._body()
        if body is None:
            return
        namespace, name = target
        with LOCK:
            current = LEASES.get((namespace, name))
            if current is None:
                return self._status(404, "NotFound", 'leases.coordination.k8s.io "%s" not found' % name)
            metadata = body.get("metadata")
            if not isinstance(metadata, dict):
                return self._status(422, "Invalid", "metadata is required")
            if metadata.get("resourceVersion") != current["metadata"]["resourceVersion"]:
                return self._status(409, "Conflict", "the object has been modified; please apply your changes to the latest version and try again")
            RV[0] += 1
            metadata.update({"resourceVersion": str(RV[0]), "namespace": namespace, "name": name, "uid": current["metadata"].get("uid")})
            LEASES[(namespace, name)] = body
        return self._send(200, body)

    def do_DELETE(self):
        if not self._auth():
            return
        target = self._lease_target([p for p in urlparse(self.path).path.split("/") if p])
        if not target or target[1] is None:
            return self._status(404, "NotFound", "the server could not find the requested resource")
        body = self._body()
        if body is None:
            return
        namespace, name = target
        preconditions = body.get("preconditions")
        wanted = preconditions.get("resourceVersion") if isinstance(preconditions, dict) else None
        with LOCK:
            current = LEASES.get((namespace, name))
            if current is None:
                return self._status(404, "NotFound", 'leases.coordination.k8s.io "%s" not found' % name)
            if wanted is not None and wanted != current["metadata"]["resourceVersion"]:
                return self._status(409, "Conflict", "Precondition failed: resourceVersion in the precondition does not match")
            del LEASES[(namespace, name)]
        return self._send(200, {"kind": "Status", "apiVersion": "v1", "status": "Success"})

    def _endpoints(self, namespace, service):
        host = CONFIG["endpoints"].get(service)
        if not host:
            return self._status(404, "NotFound", 'endpoints "%s" not found' % service)
        try:
            ips = sorted({r[4][0] for r in socket.getaddrinfo(host, None, socket.AF_INET, socket.SOCK_STREAM)})
        except socket.gaierror:
            ips = []
        subsets = [{"addresses": [{"ip": ip} for ip in ips], "ports": [{"port": 47500, "protocol": "TCP"}]}] if ips else []
        return self._send(200, {"kind": "Endpoints", "apiVersion": "v1", "metadata": {"name": service, "namespace": namespace}, "subsets": subsets})


class QuietServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        """A client that fails the TLS handshake or drops the connection (a health check, a port scan) is one line, not a traceback"""
        error = sys.exc_info()[1]
        log("connection from %s failed: %s" % (client_address[0], type(error).__name__))


# ---- server -------------------------------------------------------------------------------------------------------------------------
def make_server(port, cert_file, key_file, token, endpoints):
    """The HTTPS server (not started) and its SSL context, so that the certificate can be reloaded"""
    CONFIG["token"], CONFIG["endpoints"] = token, endpoints
    server = QuietServer(("0.0.0.0", port), Handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(cert_file, key_file)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    return server, context


def write_pem_files(material):
    """The server certificate and key as files that the SSL context can load: a private directory in memory (/dev/shm) when there is one, so the
    read-only root file system of the container is not a problem and the key never reaches a disk"""
    shm = "/dev/shm" if os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK) else None
    directory = tempfile.mkdtemp(prefix="emu-", dir=shm)
    cert_file, key_file = os.path.join(directory, "server.crt"), os.path.join(directory, "server.key")
    for path, text in ((cert_file, material["server_cert"]), (key_file, material["server_key"])):
        with open(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600), "w") as handle:
            handle.write(text)
    return cert_file, key_file


def renew_loop(secrets, context, material, pki_id, ca_id, interval=86400):
    """Once a day: issue the server certificate again from the stored CA when it is near its end, and load it for new connections"""
    while True:
        time.sleep(interval)
        try:
            if pki.needs_renewal(material, NAMES):
                renewed = pki.load_or_create(secrets, pki_id, ca_id, NAMES)
                material.update(renewed)
                cert_file, key_file = write_pem_files(material)
                context.load_cert_chain(cert_file, key_file)
                log("server certificate renewed")
        except Exception as error:  # noqa: BLE001 - keep serving with the certificate in use
            log("certificate renewal failed: %s" % error)


def main():
    token = os.environ.get("EMU_TOKEN", "")
    if len(token) < 16:
        sys.exit("EMU_TOKEN is required (at least 16 characters)")
    port = int(os.environ.get("EMU_PORT", "443"))
    endpoints = parse_endpoints(os.environ.get("EMU_ENDPOINTS"))
    secrets, material = None, None
    if os.environ.get("EMU_PKI_SECRET_ID"):
        import boto3  # only in the container
        secrets = boto3.client("secretsmanager")
        pki_id, ca_id = os.environ["EMU_PKI_SECRET_ID"], os.environ["EMU_CA_SECRET_ID"]
        material = pki.load_or_create(secrets, pki_id, ca_id, NAMES)
        cert_file, key_file = write_pem_files(material)
    else:
        cert_file, key_file = os.environ["EMU_CERT"], os.environ["EMU_KEY"]
    server, context = make_server(port, cert_file, key_file, token, endpoints)
    if secrets:
        threading.Thread(target=renew_loop, args=(secrets, context, material, pki_id, ca_id), daemon=True).start()
    log("emulator listening on :%d, endpoints=%s" % (port, endpoints))
    server.serve_forever()


if __name__ == "__main__":
    main()
