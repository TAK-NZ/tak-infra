/**
 * Certificates and credentials: the status of a certificate, the revocation of one, and the enrolment of a user with the
 * password route of node-tak. A certificate that is revoked must stop working. tak-infra#150.
 * The users have no group, so they can enrol at once and the scenarios do not wait for the LDAP refresh.
 */
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { APIAuthPassword, TAKAPI } from '@tak-ps/node-tak';
import { getContext, type Context } from '../lib/context.ts';
import { enrollBearer } from '../lib/enrollment.ts';
import { instrumentApi } from '../lib/instrument.ts';
import { Rest } from '../lib/rest.ts';
import { eventually } from '../lib/wait.ts';

const firstCert = (pem: string): string => pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/)![0];

describe('api-certificates', () => {
    let ctx: Context;
    before(async () => { ctx = await getContext(); });
    after(async () => { await ctx.close(); });

    it('certificate status: the admin certificate is accepted, and a user certificate is known, not revoked and not expired', async () => {
        const probe = await ctx.rest.api.Certificate.probe();
        assert.equal(probe.accepted, true);
        assert.match(probe.version ?? '', /^5\.\d+-RELEASE-\d+/);
        const user = await ctx.createUser('cert-status', []);
        const status = await ctx.rest.api.Certificate.validate(firstCert(user.identity.cert));
        assert.equal(status.known, true, 'TAK Server does not know the certificate it issued');
        assert.equal(status.revoked, false);
        assert.equal(status.expired, false);
        assert.equal(status.username, user.name);
        const fp = new X509Certificate(firstCert(user.identity.cert)).fingerprint256.replace(/:/g, '').toLowerCase();
        assert.equal(status.fingerprint.replace(/:/g, '').toLowerCase(), fp, 'the fingerprint differs from the one of the certificate');
    });

    it('certificate list: the certificates of a user are listed with their user name, active and not revoked', async () => {
        const user = await ctx.createUser('cert-list', []);
        const list = (await ctx.rest.api.Certificate.list(user.name)).data as { hash: string; userDn: string; revocationDate?: string | null }[];
        assert.equal(list.length, 1);
        assert.equal(list[0].userDn, user.name);
        assert.ok(!list[0].revocationDate);
        const got = (await ctx.rest.api.Certificate.get(list[0].hash)) as unknown as { data?: { userDn: string }; userDn?: string };
        assert.equal((got.data ?? got).userDn, user.name);
        const active = (await ctx.rest.api.Certificate.listActive()).data as { hash: string }[];
        assert.ok(active.some((c) => c.hash === list[0].hash), 'the certificate is not in the active list');
    });

    it('revocation: a revoked certificate is reported as revoked, is listed as revoked, and no longer opens the API', async () => {
        const user = await ctx.createUser('cert-revoke', []);
        const pem = firstCert(user.identity.cert);
        const hash = ((await ctx.rest.api.Certificate.list(user.name)).data as { hash: string }[])[0].hash;
        const open = async (): Promise<number | string> => {
            const r = await Rest.connect(ctx.target, user.identity);
            try { return (await r.raw('GET', '/Marti/api/version')).status; } catch (e) { return `refused: ${(e as Error).message}`; } finally { r.close(); }
        };
        assert.equal(await open(), 200, 'the certificate does not work before it is revoked');
        await ctx.rest.api.Certificate.revoke(hash);
        const revoked = await eventually(async () => { const s = await ctx.rest.api.Certificate.validate(pem); return s.revoked ? s : false; }, { describe: 'the certificate is reported as revoked', timeoutMs: 20_000 });
        assert.equal(revoked.known, true);
        assert.ok(((await ctx.rest.api.Certificate.listRevoked()).data as { hash: string }[]).some((c) => c.hash === hash), 'the certificate is not in the revoked list');
        const after = await eventually(async () => { const s = await open(); return s === 200 ? false : s; }, { describe: 'the revoked certificate stops opening the API', timeoutMs: 20_000 });
        assert.notEqual(after, 200);
        // The CoT port refuses it as well
        await assert.rejects(ctx.connectCot('revoked-client', user.identity), 'a revoked certificate still connects to the CoT port');
    });

    it('credentials: the password route of node-tak enrols a user and returns a certificate, a chain and a key', async () => {
        const user = await ctx.createUser('cert-cred', []);
        // node-tak verifies the server certificate of the enrolment port; Dev has a staging certificate that no client trusts
        const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        try {
            // instrumented, so that the calls of this API object count for the coverage of CloudTAK's calls
            const api = instrumentApi(await TAKAPI.init(new URL(`https://${ctx.target.host}:${ctx.target.ports.enroll}`), new APIAuthPassword(user.name, user.password)));
            const creds = await api.Credentials.generate();
            assert.ok(creds.ca.length >= 2, `the chain has ${creds.ca.length} certificate(s)`);
            assert.match(creds.cert, /^-----BEGIN CERTIFICATE-----/);
            assert.match(creds.key, /^-----BEGIN PRIVATE KEY-----/);   // PKCS#8 since node-tak 12.50.0
            assert.match(new X509Certificate(creds.cert).subject, new RegExp(`CN=${user.name}`));
            // the token of the login is the one CloudTAK reads the user name from
            const token = (api.auth as unknown as { jwt: string }).jwt;
            assert.ok(token.length > 100, 'the login gave no token');
            assert.equal(ctx.rest.api.OAuth.parse(token).sub, user.name);
            // CloudTAK reads the enrolment settings through the same logged-in client before it signs a certificate
            assert.match(await api.Credentials.config(), /certificateConfig/);
        } finally {
            if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
        }
    });
    it('bearer-token enrolment: a token that the CloudTAK provider of Authentik issues gets a certificate from the enrolment port', async (t) => {
        // a stack without CloudTAK (a fresh stack) has no CloudTAK application in Authentik; nothing to test there
        if (!(await (await ctx.authentik()).hasApplication('cloudtak'))) { t.skip('Authentik has no cloudtak application'); return; }
        // the path CloudTAK tries first after a web login (stateless/lib/authentik-provider.ts, enrollUserCertificateViaM2M), before it falls back to a temporary password
        const user = await ctx.createUser('cert-bearer', []);
        const { token, claims } = await (await ctx.authentik()).accessToken('cloudtak', user.akUser);
        assert.equal(claims.preferred_username, user.name, 'the token is not for the user');
        const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        try {
            const identity = await enrollBearer(ctx.target, token, user.name);
            assert.match(new X509Certificate(firstCert(identity.cert)).subject, new RegExp(`CN=${user.name}`));
        } finally {
            if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
        }
    });
});
