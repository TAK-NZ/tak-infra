"""Tests of the Kubernetes API emulator (tak-infra#254). Run in docker/k8s-api-emulator:  python3 -m unittest -v
Needs the packages of requirements.txt (cryptography; boto3 is not used, Secrets Manager is a fake)."""
import datetime
import http.client
import json
import os
import ssl
import tempfile
import threading
import unittest

from cryptography import x509

import emulator
import pki

TOKEN = "test-token-0123456789"
HOST = "localhost"
LABEL = "app.kubernetes.io/part-of=tak-work"
BASE = "/apis/coordination.k8s.io/v1/namespaces/tak/leases"


class FakeSecrets:
    """The two calls of the Secrets Manager client that pki.py uses"""

    def __init__(self, values=None):
        self.values = dict(values or {})
        self.puts = []

    def get_secret_value(self, SecretId):
        return {"SecretString": self.values.get(SecretId)}

    def put_secret_value(self, SecretId, SecretString):
        self.values[SecretId] = SecretString
        self.puts.append(SecretId)


class PkiTest(unittest.TestCase):
    def test_empty_secrets_create_a_pki_that_verifies(self):
        secrets = FakeSecrets({"pki": "{}", "ca": "abcdefghijklmnop"})
        material = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        ca = x509.load_pem_x509_certificate(material["ca_cert"].encode())
        server = x509.load_pem_x509_certificate(material["server_cert"].encode())
        server.verify_directly_issued_by(ca)
        san = server.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.DNSName)
        self.assertIn("kubernetes.default.svc.cluster.local", san)
        self.assertEqual(json.loads(secrets.values["pki"]).keys(), set(pki.PKI_KEYS))
        self.assertEqual(secrets.values["ca"], material["ca_cert"], "the CA certificate secret holds the certificate")
        self.assertNotIn("PRIVATE KEY", secrets.values["ca"], "and never a key")

    def test_a_secret_with_garbage_is_replaced(self):
        for garbage in (None, "", "not json", "[]", '{"ca_cert": "x"}'):
            secrets = FakeSecrets({"pki": garbage, "ca": ""})
            material = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
            self.assertTrue(pki._pki_valid(material), garbage)

    def test_a_valid_pki_is_reused(self):
        secrets = FakeSecrets({"pki": "{}", "ca": ""})
        first = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        secrets.puts.clear()
        second = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        self.assertEqual(first, second)
        self.assertEqual(secrets.puts, [], "nothing is written when nothing changed")

    def test_the_ca_secret_is_repaired_when_it_differs(self):
        secrets = FakeSecrets({"pki": "{}", "ca": ""})
        material = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        secrets.values["ca"] = "something else"
        pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        self.assertEqual(secrets.values["ca"], material["ca_cert"])

    def test_a_server_certificate_near_its_end_is_issued_again_from_the_same_ca(self):
        secrets = FakeSecrets({"pki": "{}", "ca": ""})
        material = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        ca_cert = x509.load_pem_x509_certificate(material["ca_cert"].encode())
        ca_key = pki._load_key(material["ca_key"])
        old_days = pki.SERVER_DAYS
        pki.SERVER_DAYS = 30  # shorter than RENEW_BEFORE
        try:
            cert, key = pki.new_server_cert(ca_cert, ca_key, emulator.NAMES)
        finally:
            pki.SERVER_DAYS = old_days
        material["server_cert"], material["server_key"] = pki._pem_cert(cert), pki._pem_key(key)
        secrets.values["pki"] = json.dumps(material)
        self.assertTrue(pki.needs_renewal(material, emulator.NAMES))
        renewed = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        self.assertEqual(renewed["ca_cert"], material["ca_cert"], "the CA does not change, so the TAK tasks need no restart")
        self.assertNotEqual(renewed["server_cert"], material["server_cert"])
        self.assertFalse(pki.needs_renewal(renewed, emulator.NAMES))

    def test_a_server_certificate_without_a_name_is_issued_again(self):
        secrets = FakeSecrets({"pki": "{}", "ca": ""})
        material = pki.load_or_create(secrets, "pki", "ca", ["only.example"])
        self.assertTrue(pki.needs_renewal(material, emulator.NAMES))

    def test_a_server_certificate_signed_by_another_ca_is_replaced_with_a_new_pki(self):
        secrets = FakeSecrets({"pki": "{}", "ca": ""})
        material = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        other_ca, other_key = pki.new_ca()
        cert, key = pki.new_server_cert(other_ca, other_key, emulator.NAMES)
        material["server_cert"], material["server_key"] = pki._pem_cert(cert), pki._pem_key(key)
        secrets.values["pki"] = json.dumps(material)
        replaced = pki.load_or_create(secrets, "pki", "ca", emulator.NAMES)
        self.assertNotEqual(replaced["ca_cert"], material["ca_cert"])
        self.assertTrue(pki._pki_valid(replaced))


class ApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        names = list(emulator.NAMES) + [HOST]
        ca_cert, ca_key = pki.new_ca()
        cert, key = pki.new_server_cert(ca_cert, ca_key, names)
        cls.dir = tempfile.mkdtemp()
        cert_file, key_file = os.path.join(cls.dir, "s.crt"), os.path.join(cls.dir, "s.key")
        for path, text in ((cert_file, pki._pem_cert(cert)), (key_file, pki._pem_key(key))):
            with open(path, "w") as handle:
                handle.write(text)
        cls.client_context = ssl.create_default_context(cadata=pki._pem_cert(ca_cert))
        cls.server, _ = emulator.make_server(0, cert_file, key_file, TOKEN, {"takserver-ignite": "localhost"})
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        emulator.LEASES.clear()
        emulator.RV[0] = 0

    def call(self, method, path, body=None, token=TOKEN, raw=None):
        connection = http.client.HTTPSConnection(HOST, self.port, context=self.client_context, timeout=5)
        headers = {"Authorization": "Bearer " + token} if token is not None else {}
        data = raw if raw is not None else (json.dumps(body) if body is not None else None)
        if data is not None:
            headers["Content-Type"] = "application/json"
        connection.request(method, path, data, headers)
        response = connection.getresponse()
        payload = response.read()
        connection.close()
        return response.status, (json.loads(payload) if payload else None)

    @staticmethod
    def lease(name, holder="pod-a"):
        return {"apiVersion": "coordination.k8s.io/v1", "kind": "Lease",
                "metadata": {"name": name, "labels": {"app.kubernetes.io/part-of": "tak-work"}, "annotations": {"tak.work/key": name}},
                "spec": {"holderIdentity": holder, "leaseDurationSeconds": 15}}

    def test_the_certificate_is_checked_with_the_host_name(self):
        wrong = http.client.HTTPSConnection("127.0.0.1", self.port, context=self.client_context, timeout=5)
        with self.assertRaises(ssl.SSLCertVerificationError):
            wrong.request("GET", "/livez")

    def test_livez_needs_no_token(self):
        self.assertEqual(self.call("GET", "/livez", token=None)[0], 200)

    def test_every_other_path_needs_the_token(self):
        for token in (None, "", "wrong", TOKEN[:-1], TOKEN + "x"):
            for method, path in (("GET", BASE), ("POST", BASE), ("PUT", BASE + "/x"), ("DELETE", BASE + "/x"),
                                 ("GET", "/api/v1/namespaces/tak/endpoints/takserver-ignite")):
                status, _ = self.call(method, path, {} if method != "GET" else None, token=token)
                self.assertEqual(status, 401, "%s %s token=%r" % (method, path, token))

    def test_lease_life_cycle_with_conflicts(self):
        self.assertEqual(self.call("GET", BASE + "?labelSelector=" + LABEL), (200, {
            "apiVersion": "coordination.k8s.io/v1", "kind": "LeaseList", "metadata": {"resourceVersion": "0"}, "items": []}))
        self.assertEqual(self.call("GET", BASE + "/tak-work-a")[0], 404)
        status, created = self.call("POST", BASE, self.lease("tak-work-a"))
        self.assertEqual(status, 201)
        first = created["metadata"]["resourceVersion"]
        self.assertEqual(self.call("POST", BASE, self.lease("tak-work-a", "pod-b"))[0], 409)
        self.assertEqual(self.call("GET", BASE + "/tak-work-a")[1]["spec"]["holderIdentity"], "pod-a")
        status, replaced = self.call("PUT", BASE + "/tak-work-a", {**self.lease("tak-work-a", "pod-a"), "metadata": {**created["metadata"]}})
        self.assertEqual(status, 200)
        self.assertNotEqual(replaced["metadata"]["resourceVersion"], first)
        stale = {**self.lease("tak-work-a", "pod-b"), "metadata": {**created["metadata"], "resourceVersion": first}}
        self.assertEqual(self.call("PUT", BASE + "/tak-work-a", stale)[0], 409)
        self.assertEqual(self.call("DELETE", BASE + "/tak-work-a", {"preconditions": {"resourceVersion": first}})[0], 409)
        self.assertEqual(self.call("DELETE", BASE + "/tak-work-a", {"preconditions": {"resourceVersion": replaced["metadata"]["resourceVersion"]}})[0], 200)
        self.assertEqual(self.call("GET", BASE + "/tak-work-a")[0], 404)
        self.assertEqual(self.call("DELETE", BASE + "/tak-work-a", {})[0], 404)
        self.assertEqual(self.call("PUT", BASE + "/tak-work-a", stale)[0], 404)

    def test_list_filters_by_label_and_namespace(self):
        self.call("POST", BASE, self.lease("tak-work-a"))
        other = self.lease("other")
        other["metadata"]["labels"] = {"app": "x"}
        self.call("POST", BASE, other)
        self.call("POST", "/apis/coordination.k8s.io/v1/namespaces/elsewhere/leases", self.lease("tak-work-z"))
        names = lambda path: sorted(i["metadata"]["name"] for i in self.call("GET", path)[1]["items"])  # noqa: E731
        self.assertEqual(names(BASE + "?labelSelector=" + LABEL), ["tak-work-a"])
        self.assertEqual(names(BASE), ["other", "tak-work-a"])

    def test_bad_input_is_refused(self):
        self.assertEqual(self.call("POST", BASE, {"metadata": {}})[0], 422)
        self.assertEqual(self.call("POST", BASE, {"metadata": {"name": "Bad_Name"}})[0], 422)
        self.assertEqual(self.call("POST", BASE, {"metadata": ["x"]})[0], 422)
        self.assertEqual(self.call("POST", BASE, raw="not json")[0], 400)
        self.assertEqual(self.call("POST", BASE, raw="[1]")[0], 400)
        self.assertEqual(self.call("PUT", BASE + "/x", {"metadata": "x"})[0], 404)
        self.call("POST", BASE, self.lease("x"))
        self.assertEqual(self.call("PUT", BASE + "/x", {"metadata": "x"})[0], 422)
        self.assertEqual(self.call("GET", "/apis/coordination.k8s.io/v1/namespaces/BAD_NS/leases")[0], 404)
        self.assertEqual(self.call("GET", "/apis/coordination.k8s.io/v1/namespaces/tak/leases/../x")[0], 404)

    def test_a_large_body_is_refused(self):
        big = self.lease("tak-work-big")
        big["spec"]["note"] = "x" * (emulator.MAX_BODY + 10)
        self.assertEqual(self.call("POST", BASE, big)[0], 413)

    def test_the_number_of_leases_is_limited(self):
        old = emulator.MAX_LEASES
        emulator.MAX_LEASES = 2
        try:
            self.assertEqual(self.call("POST", BASE, self.lease("a1"))[0], 201)
            self.assertEqual(self.call("POST", BASE, self.lease("a2"))[0], 201)
            self.assertEqual(self.call("POST", BASE, self.lease("a3"))[0], 429)
        finally:
            emulator.MAX_LEASES = old

    def test_endpoints_come_from_dns(self):
        status, body = self.call("GET", "/api/v1/namespaces/tak/endpoints/takserver-ignite")
        self.assertEqual(status, 200)
        self.assertEqual(body["subsets"][0]["addresses"], [{"ip": "127.0.0.1"}])
        self.assertEqual(self.call("GET", "/api/v1/namespaces/tak/endpoints/unknown")[0], 404)

    def test_endpoints_of_a_name_that_does_not_resolve_are_empty(self):
        emulator.CONFIG["endpoints"]["gone"] = "does-not-exist.invalid"
        try:
            status, body = self.call("GET", "/api/v1/namespaces/tak/endpoints/gone")
            self.assertEqual((status, body["subsets"]), (200, []))
        finally:
            del emulator.CONFIG["endpoints"]["gone"]

    def test_unknown_paths_and_verbs(self):
        self.assertEqual(self.call("GET", "/version")[0], 404)
        self.assertEqual(self.call("POST", BASE + "/x", {})[0], 404)
        self.assertEqual(self.call("PUT", BASE, {})[0], 404)
        self.assertEqual(self.call("PATCH", BASE + "/x", {})[0], 501)

    def test_parse_endpoints(self):
        self.assertEqual(emulator.parse_endpoints("a=b.local, c = d.local,junk"), {"a": "b.local", "c": "d.local"})
        self.assertEqual(emulator.parse_endpoints(None), {})
        self.assertEqual(emulator.parse_endpoints(""), {})


if __name__ == "__main__":
    unittest.main()
