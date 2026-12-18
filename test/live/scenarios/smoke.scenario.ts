/**
 * Smoke scenarios: the harness itself works against the target. They need only the admin
 * certificate. Scenario names are unique in this file; the result name is `smoke::<name>`.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { eventually } from '../lib/wait.ts';

describe('smoke', () => {
    let ctx: Context;
    before(async () => {
        ctx = await getContext();
    });
    after(async () => {
        await ctx.close();
    });

    it('REST: the version call answers with the server version', async () => {
        const res = await ctx.rest.raw('GET', '/Marti/api/version');
        assert.equal(res.status, 200);
        assert.match(res.text, /^\d+\.\d+-RELEASE-\d+/);
    });

    it('REST: the version config names a node', async () => {
        const nodeId = await ctx.rest.nodeId();
        assert.ok(nodeId, 'no nodeId in /Marti/api/version/config');
    });

    it('SDK: node-tak lists missions with the admin certificate', async () => {
        const list = await ctx.rest.api.Mission.list({});
        assert.ok(Array.isArray(list.data));
    });

    it('REST: the admin certificate sees the __ANON__ group', async () => {
        const groups = await ctx.rest.api.Group.list({});
        assert.ok(groups.data.some((g: { name: string }) => g.name === '__ANON__'));
    });

    it('CoT: a client connects on the CoT port and the server answers the ping', async () => {
        const client = await ctx.connectCot('smoke-admin');
        assert.ok(client);
    });

    it('CoT: a position report is stored and readable through the API', async () => {
        const client = await ctx.connectCot('smoke-pli');
        const uid = ctx.uid('smoke-pli');
        client.sendEvent(uid, { callsign: 'SMOKE' });
        const res = await eventually(async () => {
            const r = await ctx.rest.raw('GET', `/Marti/api/cot/xml/${encodeURIComponent(uid)}`);
            return r.status === 200 && r.text.includes(uid) ? r : false;
        }, { describe: `the stored CoT of ${uid} through /Marti/api/cot/xml`, timeoutMs: 15_000 });
        assert.match(res.text, /callsign="SMOKE"/);
    });

    it('cleanup: a mission made by the suite is removed by the cleanup step', async () => {
        const name = ctx.missionName('smoke-cleanup');
        const creatorUid = ctx.uid('smoke-creator');
        await ctx.rest.api.Mission.create({ name, creatorUid, description: 'created by the live suite, removed by its cleanup' });
        ctx.cleanup.add(`delete mission ${name}`, async () => {
            await ctx.rest.api.Mission.delete(name, { creatorUid });
        });
        const got = await ctx.rest.api.Mission.get(name, {});
        assert.equal(got.name, name);

        await ctx.cleanup.runOrThrow();
        const after = await ctx.rest.raw('GET', `/Marti/api/missions/${encodeURIComponent(name)}`);
        assert.ok([404, 410].includes(after.status), `mission still readable after cleanup: ${after.status}`);
    });
});
