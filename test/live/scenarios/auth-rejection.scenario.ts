/**
 * Who is let in: the CoT port (8089) and the API port (8443) must refuse a connection that has no client certificate (the
 * `authRequired` gap of the 5.8 era, where an anonymous connection was admitted with zero groups) and a connection whose
 * certificate no CA of the server issued. A connection with the admin certificate is the control: without it a "refused" could
 * just be a network problem. tak-infra#149.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { createSelfSignedCertificate } from '../lib/csr.ts';
import { probeTls } from '../lib/tlsprobe.ts';

describe('auth-rejection', () => {
    let ctx: Context;
    before(async () => { ctx = await getContext(); });
    after(async () => { await ctx.close(); });
    const ports = (): { name: string; port: number }[] => [{ name: 'CoT port', port: ctx.target.ports.cot }, { name: 'API port', port: ctx.target.ports.api }];

    it('control: a client with the admin certificate stays connected on the CoT port and the API port', async () => {
        for (const { name, port } of ports()) {
            const r = await probeTls({ host: ctx.target.host, port, cert: ctx.admin.cert, key: ctx.admin.key });
            assert.equal(r.refused, false, `${name} ${port} refused the admin certificate (${r.detail})`);
        }
    });
    it('no client certificate: the CoT port and the API port refuse the connection', async () => {
        for (const { name, port } of ports()) {
            const r = await probeTls({ host: ctx.target.host, port });
            assert.equal(r.refused, true, `${name} ${port} admitted a connection without a client certificate`);
        }
    });
    it('a certificate that no CA of the server issued: the CoT port and the API port refuse the connection', async () => {
        const foreign = createSelfSignedCertificate(`zz-scenario-${ctx.runId}-foreign`);
        for (const { name, port } of ports()) {
            const r = await probeTls({ host: ctx.target.host, port, cert: foreign.cert, key: foreign.key });
            assert.equal(r.refused, true, `${name} ${port} admitted a self-signed certificate`);
        }
    });
});
