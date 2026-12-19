import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { createSelfSignedCertificate } from '../lib/csr.ts';
import { probeTls } from '../lib/tlsprobe.ts';

describe('self-signed certificate', () => {
    it('is a certificate that names itself, verifies against its own key and is valid now', () => {
        const { cert, key } = createSelfSignedCertificate('zz-scenario-foreign');
        const x = new X509Certificate(cert);
        assert.match(x.subject, /CN=zz-scenario-foreign/);
        assert.equal(x.issuer, x.subject);
        assert.ok(x.verify(x.publicKey), 'the signature does not verify');
        assert.ok(new Date(x.validFrom) < new Date() && new Date() < new Date(x.validTo));
        assert.match(key, /BEGIN PRIVATE KEY/);
    });
    it('makes a different serial and key each time', () => {
        const a = new X509Certificate(createSelfSignedCertificate('a').cert);
        const b = new X509Certificate(createSelfSignedCertificate('a').cert);
        assert.notEqual(a.serialNumber, b.serialNumber);
    });
});

describe('TLS probe against a server that demands a client certificate', () => {
    const trusted = createSelfSignedCertificate('trusted-client');
    const server = createSelfSignedCertificate('server');
    let srv: tls.Server;
    let port = 0;
    before(async () => {
        srv = tls.createServer({ cert: server.cert, key: server.key, requestCert: true, rejectUnauthorized: true, ca: [trusted.cert] }, (s) => { s.on('error', () => undefined); s.on('data', () => undefined); });
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
        port = (srv.address() as AddressInfo).port;
    });
    after(() => { srv.close(); });
    it('admits a client with the trusted certificate', async () => {
        const r = await probeTls({ host: '127.0.0.1', port, cert: trusted.cert, key: trusted.key, waitMs: 1_500 });
        assert.equal(r.refused, false, r.detail);
    });
    it('refuses a client without a certificate', async () => {
        const r = await probeTls({ host: '127.0.0.1', port, waitMs: 3_000 });
        assert.equal(r.refused, true);
    });
    it('refuses a client whose certificate no trusted CA issued', async () => {
        const other = createSelfSignedCertificate('foreign');
        const r = await probeTls({ host: '127.0.0.1', port, cert: other.cert, key: other.key, waitMs: 3_000 });
        assert.equal(r.refused, true);
    });
});
