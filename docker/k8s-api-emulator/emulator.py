#!/usr/bin/env python3
"""Minimal stand-in for the two Kubernetes API calls TAK Server 5.9 makes in cluster mode.

  1. coordination.k8s.io/v1 Lease: list, get, create, replace, delete (KubernetesLeaseStore).
  2. core/v1 Endpoints of one service (Ignite's TcpDiscoveryKubernetesIpFinder), answered from a DNS name.

State is a dict in memory. Optimistic concurrency on `resourceVersion` is the only rule that the lease store relies on.
Configuration by environment variables:
  EMU_PORT        listen port (default 8443)
  EMU_CERT/EMU_KEY  PEM files for TLS
  EMU_TOKEN       when set, only this bearer token is accepted (default: any non-empty token)
  EMU_ENDPOINTS   comma separated  <service>=<dns name>  pairs, e.g. takserver-ignite=ignite.tak-demo.local
"""
import json
import os
import socket
import ssl
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

LOCK = threading.Lock()
LEASES = {}          # (namespace, name) -> lease object
RV = [0]             # global resource version counter
TOKEN = os.environ.get("EMU_TOKEN", "")
ENDPOINTS = dict(p.split("=", 1) for p in os.environ.get("EMU_ENDPOINTS", "").split(",") if "=" in p)
LEASE_BASE = "/apis/coordination.k8s.io/v1/namespaces/"


def now():
    return time.strftime("%H:%M:%S", time.gmtime()) + ".%03d" % (int(time.time() * 1000) % 1000)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # one line per request, to stdout
        pass

    def _send(self, code, body=None):
        data = json.dumps(body).encode() if body is not None else b""
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        print("%s %s %s -> %d" % (now(), self.command, self.path.split("?")[0][-70:], code), flush=True)

    def _status(self, code, reason, message):
        self._send(code, {"kind": "Status", "apiVersion": "v1", "status": "Failure", "message": message, "reason": reason, "code": code})

    def _auth(self):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or len(auth) < 8 or (TOKEN and auth[7:] != TOKEN):
            self._status(401, "Unauthorized", "Unauthorized")
            return False
        return True

    def _body(self):
        n = int(self.headers.get("Content-Length", "0") or 0)
        return json.loads(self.rfile.read(n) or b"{}") if n else {}

    def _route(self):
        u = urlparse(self.path)
        parts = [p for p in u.path.split("/") if p]
        return u, parts, parse_qs(u.query)

    # /apis/coordination.k8s.io/v1/namespaces/<ns>/leases[/<name>]
    def _lease_target(self, parts):
        if len(parts) >= 6 and parts[:3] == ["apis", "coordination.k8s.io", "v1"] and parts[3] == "namespaces" and parts[5] == "leases":
            return parts[4], (parts[6] if len(parts) > 6 else None)
        return None

    def do_GET(self):
        if not self._auth():
            return
        u, parts, q = self._route()
        t = self._lease_target(parts)
        if t:
            ns, name = t
            with LOCK:
                if name is None:
                    sel = (q.get("labelSelector") or [""])[0]
                    items = [v for (n, _), v in LEASES.items() if n == ns and self._matches(v, sel)]
                    return self._send(200, {"apiVersion": "coordination.k8s.io/v1", "kind": "LeaseList", "metadata": {"resourceVersion": str(RV[0])}, "items": items})
                lease = LEASES.get((ns, name))
            if lease is None:
                return self._status(404, "NotFound", 'leases.coordination.k8s.io "%s" not found' % name)
            return self._send(200, lease)
        if len(parts) == 6 and parts[:3] == ["api", "v1", "namespaces"] and parts[4] == "endpoints":
            return self._endpoints(parts[3], parts[5])
        return self._status(404, "NotFound", "the server could not find the requested resource")

    @staticmethod
    def _matches(lease, selector):
        if not selector:
            return True
        labels = lease.get("metadata", {}).get("labels", {})
        return all(labels.get(k) == v for k, v in (s.split("=", 1) for s in selector.split(",") if "=" in s))

    def do_POST(self):
        if not self._auth():
            return
        _, parts, _ = self._route()
        t = self._lease_target(parts)
        if not t or t[1] is not None:
            return self._status(404, "NotFound", "the server could not find the requested resource")
        ns = t[0]
        body = self._body()
        name = body.get("metadata", {}).get("name")
        if not name:
            return self._status(422, "Invalid", "metadata.name is required")
        with LOCK:
            if (ns, name) in LEASES:
                return self._status(409, "AlreadyExists", 'leases.coordination.k8s.io "%s" already exists' % name)
            RV[0] += 1
            body["metadata"]["resourceVersion"] = str(RV[0])
            body["metadata"]["namespace"] = ns
            body["metadata"]["uid"] = "emu-%d" % RV[0]
            LEASES[(ns, name)] = body
        return self._send(201, body)

    def do_PUT(self):
        if not self._auth():
            return
        _, parts, _ = self._route()
        t = self._lease_target(parts)
        if not t or t[1] is None:
            return self._status(404, "NotFound", "the server could not find the requested resource")
        ns, name = t
        body = self._body()
        with LOCK:
            cur = LEASES.get((ns, name))
            if cur is None:
                return self._status(404, "NotFound", 'leases.coordination.k8s.io "%s" not found' % name)
            if body.get("metadata", {}).get("resourceVersion") != cur["metadata"]["resourceVersion"]:
                return self._status(409, "Conflict", "the object has been modified; please apply your changes to the latest version and try again")
            RV[0] += 1
            body["metadata"]["resourceVersion"] = str(RV[0])
            body["metadata"]["namespace"] = ns
            body["metadata"]["uid"] = cur["metadata"].get("uid")
            LEASES[(ns, name)] = body
        return self._send(200, body)

    def do_DELETE(self):
        if not self._auth():
            return
        _, parts, _ = self._route()
        t = self._lease_target(parts)
        if not t or t[1] is None:
            return self._status(404, "NotFound", "the server could not find the requested resource")
        ns, name = t
        body = self._body()
        want = (body.get("preconditions") or {}).get("resourceVersion")
        with LOCK:
            cur = LEASES.get((ns, name))
            if cur is None:
                return self._status(404, "NotFound", 'leases.coordination.k8s.io "%s" not found' % name)
            if want is not None and want != cur["metadata"]["resourceVersion"]:
                return self._status(409, "Conflict", "Precondition failed: UID/resourceVersion in precondition does not match")
            del LEASES[(ns, name)]
        return self._send(200, {"kind": "Status", "apiVersion": "v1", "status": "Success"})

    def _endpoints(self, ns, svc):
        host = ENDPOINTS.get(svc)
        if not host:
            return self._status(404, "NotFound", 'endpoints "%s" not found' % svc)
        try:
            ips = sorted({r[4][0] for r in socket.getaddrinfo(host, None, socket.AF_INET, socket.SOCK_STREAM)})
        except socket.gaierror:
            ips = []
        subsets = [{"addresses": [{"ip": ip} for ip in ips], "ports": [{"port": 47500, "protocol": "TCP"}]}] if ips else []
        return self._send(200, {"kind": "Endpoints", "apiVersion": "v1", "metadata": {"name": svc, "namespace": ns}, "subsets": subsets})


def main():
    port = int(os.environ.get("EMU_PORT", "8443"))
    srv = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    srv.daemon_threads = True
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(os.environ["EMU_CERT"], os.environ["EMU_KEY"])
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    print("%s emulator listening on :%d, endpoints=%s" % (now(), port, ENDPOINTS), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    sys.exit(main())
