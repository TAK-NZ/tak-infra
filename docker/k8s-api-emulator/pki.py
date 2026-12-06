"""Certificates of the Kubernetes API emulator, kept in AWS Secrets Manager (tak-infra#254).

TAK Server 5.9 verifies the certificate of the Kubernetes API against /var/run/secrets/kubernetes.io/serviceaccount/ca.crt, with host name
verification (Java HttpClient). So the emulator needs a CA, a server certificate for the name TAK uses, and the CA certificate in every TAK task.

Two secrets, both created empty by CDK and written by the emulator:
  * the PKI secret (JSON: ca_cert, ca_key, server_cert, server_key), readable by the emulator only;
  * the CA certificate secret (the PEM of the CA certificate alone), read by the TAK tasks when they start (ECS secrets).
The CA key stays out of the second secret on purpose: whoever can read it can sign a certificate for the emulator's name.

A fresh start with an empty PKI secret generates everything. Later starts reuse it. The server certificate is issued again from the stored CA when
it is within RENEW_BEFORE of its end (or does not carry the name any more), so the CA certificate in the TAK tasks never changes. To rotate the CA,
empty the PKI secret and restart the emulator, then replace the TAK tasks (they read the CA certificate when they start).
"""
import datetime
import json

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

CA_DAYS = 3650
SERVER_DAYS = 825
RENEW_BEFORE = datetime.timedelta(days=60)
PKI_KEYS = ("ca_cert", "ca_key", "server_cert", "server_key")


def _now():
    return datetime.datetime.now(datetime.timezone.utc)


def _pem_cert(cert):
    return cert.public_bytes(serialization.Encoding.PEM).decode()


def _pem_key(key):
    return key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()


def _load_cert(pem):
    return x509.load_pem_x509_certificate(pem.encode())


def _load_key(pem):
    return serialization.load_pem_private_key(pem.encode(), password=None)


def new_ca():
    """A CA key pair and its self-signed certificate: (cert, key)"""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "TAK Kubernetes API emulator CA")])
    now = _now()
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=CA_DAYS))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=False, content_commitment=False, key_encipherment=False, data_encipherment=False,
                key_agreement=False, key_cert_sign=True, crl_sign=True, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    return cert, key


def new_server_cert(ca_cert, ca_key, names):
    """A server certificate for the DNS names, signed by the CA: (cert, key)"""
    key = ec.generate_private_key(ec.SECP256R1())
    now = _now()
    cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, names[0])]))
        .issuer_name(ca_cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=SERVER_DAYS))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(n) for n in names]), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    return cert, key


def _server_cert_ok(pki, names):
    """Does the stored server certificate carry the names and is it good for longer than RENEW_BEFORE?"""
    try:
        cert = _load_cert(pki["server_cert"])
        san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.DNSName)
        return set(names) <= set(san) and cert.not_valid_after_utc - _now() > RENEW_BEFORE
    except Exception:  # noqa: BLE001 - a malformed value means "issue again"
        return False


def _pki_valid(pki):
    """The stored PKI has the four values and the server certificate is signed by the stored CA"""
    try:
        if not all(isinstance(pki.get(k), str) and pki[k].strip() for k in PKI_KEYS):
            return False
        ca = _load_cert(pki["ca_cert"])
        _load_key(pki["ca_key"])
        _load_key(pki["server_key"])
        _load_cert(pki["server_cert"]).verify_directly_issued_by(ca)
        return True
    except Exception:  # noqa: BLE001
        return False


def load_or_create(secrets, pki_secret_id, ca_secret_id, names):
    """The PKI as a dict (ca_cert, ca_key, server_cert, server_key), created or renewed when needed and written back.

    `secrets` is a Secrets Manager client (get_secret_value, put_secret_value). The CA certificate secret is rewritten whenever it differs.
    """
    try:
        pki = json.loads(secrets.get_secret_value(SecretId=pki_secret_id).get("SecretString") or "{}")
        if not isinstance(pki, dict):
            pki = {}
    except (ValueError, KeyError):
        pki = {}
    changed = False
    if not _pki_valid(pki):
        ca_cert, ca_key = new_ca()
        server_cert, server_key = new_server_cert(ca_cert, ca_key, names)
        pki = {
            "ca_cert": _pem_cert(ca_cert), "ca_key": _pem_key(ca_key),
            "server_cert": _pem_cert(server_cert), "server_key": _pem_key(server_key),
        }
        changed = True
    elif not _server_cert_ok(pki, names):
        server_cert, server_key = new_server_cert(_load_cert(pki["ca_cert"]), _load_key(pki["ca_key"]), names)
        pki["server_cert"], pki["server_key"] = _pem_cert(server_cert), _pem_key(server_key)
        changed = True
    if changed:
        secrets.put_secret_value(SecretId=pki_secret_id, SecretString=json.dumps(pki))
    current = secrets.get_secret_value(SecretId=ca_secret_id).get("SecretString") or ""
    if current.strip() != pki["ca_cert"].strip():
        secrets.put_secret_value(SecretId=ca_secret_id, SecretString=pki["ca_cert"])
    return pki


def needs_renewal(pki, names):
    """True when the server certificate should be issued again (used by the daily check of the running emulator)"""
    return not _server_cert_ok(pki, names)
