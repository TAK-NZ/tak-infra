import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { Authentik } from '../lib/authentik.ts';
import { createCsr, derLength, oid } from '../lib/csr.ts';
import { requestHeaders } from '../lib/http.ts';
import { certificateChain, nameEntries } from '../lib/enrollment.ts';
import { groupName, runIdOf, takGroupName, userName } from '../lib/names.ts';

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

describe('DER helpers', () => {
    it('encodes lengths', () => {
        assert.deepEqual([...derLength(5)], [5]);
        assert.deepEqual([...derLength(127)], [127]);
        assert.deepEqual([...derLength(128)], [0x81, 128]);
        assert.deepEqual([...derLength(300)], [0x82, 1, 44]);
    });
    it('encodes object identifiers', () => {
        assert.equal(oid('2.5.4.3').toString('hex'), '0603550403');
        assert.equal(oid('1.2.840.113549.1.1.11').toString('hex'), '06092a864886f70d01010b');
    });
});

describe('CSR', () => {
    it('is accepted and verified by openssl, with the subject asked for', { skip: !hasOpenssl && 'openssl is not installed' }, () => {
        const { csr, privateKey } = createCsr({ commonName: 'zz-scenario-test-a', organization: 'TAK', organizationUnit: 'TAK Unit' });
        assert.match(csr, /^-----BEGIN CERTIFICATE REQUEST-----\n/);
        assert.match(privateKey, /^-----BEGIN PRIVATE KEY-----/);
        const out = execFileSync('openssl', ['req', '-noout', '-verify', '-subject'], { input: csr }).toString();
        assert.match(out, /subject=.*CN\s*=\s*zz-scenario-test-a/);
        assert.match(out, /O\s*=\s*TAK/);
        assert.match(out, /OU\s*=\s*TAK Unit/);
    });
    it('works without O and OU', { skip: !hasOpenssl && 'openssl is not installed' }, () => {
        const { csr } = createCsr({ commonName: 'only-cn' });
        assert.match(execFileSync('openssl', ['req', '-noout', '-verify', '-subject'], { input: csr }).toString(), /CN\s*=\s*only-cn/);
    });
    it('makes a different key every time', () => {
        assert.notEqual(createCsr({ commonName: 'a' }).privateKey, createCsr({ commonName: 'a' }).privateKey);
    });
});

describe('enrolment parsing', () => {
    const xml = '<ns2:certificateConfig xmlns:ns2="com.bbn.marti.config"><nameEntries><nameEntry name="O" value="TAK.NZ"/><nameEntry value="TAK Unit" name="OU"/></nameEntries></ns2:certificateConfig>';
    it('reads O and OU whatever the attribute order', () => {
        assert.deepEqual(nameEntries(xml), { organization: 'TAK.NZ', organizationUnit: 'TAK Unit' });
    });
    it('returns nothing for a config without name entries', () => {
        assert.deepEqual(nameEntries('<x/>'), { organization: undefined, organizationUnit: undefined });
    });
    it('builds a PEM chain, leaf first, from the JSON of signClient/v2', () => {
        const pem = certificateChain({ signedCert: 'QUJD', ca1: 'Q0M=', ca0: 'QkI=', other: 'x' });
        const bodies = [...pem.matchAll(/-----BEGIN CERTIFICATE-----\n([^-]*)\n-----END CERTIFICATE-----/g)].map((m) => m[1]);
        assert.deepEqual(bodies, ['QUJD', 'QkI=', 'Q0M=']);
    });
    it('accepts a signedCert that already has PEM armor', () => {
        assert.equal((certificateChain({ signedCert: '-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----\n' }).match(/BEGIN CERTIFICATE/g) ?? []).length, 1);
    });
    it('refuses a response with no certificate', () => {
        assert.throws(() => certificateChain({ ca0: 'x' }), /no signedCert/);
    });
});

describe('Authentik guards and names', () => {
    it('refuses to touch a user or group that is not a scenario name', () => {
        assert.throws(() => Authentik.assertUserName('akadmin'), /not a scenario name/);
        assert.throws(() => Authentik.assertUserName('ldapservice'), /not a scenario name/);
        assert.throws(() => Authentik.assertGroupName('tak_ADMIN'), /not a scenario name/);
        assert.throws(() => Authentik.assertGroupName('authentik Admins'), /not a scenario name/);
        Authentik.assertUserName('zz-scenario-20261217t000000-abcdef-a');
        Authentik.assertGroupName('tak_zz-scenario-20261217t000000-abcdef-g');
    });
    it('makes passwords that differ and are long', () => {
        const a = Authentik.newPassword();
        assert.ok(a.length >= 30);
        assert.notEqual(a, Authentik.newPassword());
    });
    it('names a group so that TAK sees it without the tak_ prefix, and the run id can be read back', () => {
        const run = '20261217t031500-a1b2c3';
        const g = groupName(run, 'Team A');
        assert.equal(g, 'tak_zz-scenario-20261217t031500-a1b2c3-team-a');
        assert.equal(takGroupName(g), 'zz-scenario-20261217t031500-a1b2c3-team-a');
        assert.equal(runIdOf(g), run);
        assert.equal(runIdOf(userName(run, 'u')), run);
    });
});

describe('request headers', () => {
    it('adds the length of a body, counting bytes and not characters', () => {
        assert.equal(requestHeaders({ 'Content-Type': 'application/xml' }, 'h\u00e9llo')['Content-Length'], '6');
        assert.equal(requestHeaders(undefined, Buffer.alloc(10))['Content-Length'], '10');
    });
    it('keeps a length that the caller set, whatever its case, and sends none without a body', () => {
        assert.equal(requestHeaders({ 'content-length': '99' }, 'abc')['Content-Length'], undefined);
        assert.equal(requestHeaders({ 'Content-Length': '99' }, 'abc')['Content-Length'], '99');
        assert.deepEqual(requestHeaders({ Accept: 'x' }, undefined), { Accept: 'x' });
    });
});
