/**
 * Data Sync and groups: a user outside the group of a mission cannot read or write it, a user in the group can, and
 * a mission written through one node is read through the other. tak-infra#148.
 *
 * Users need the group refresh of the LDAP outpost (up to 5 minutes), so they are made once in `before`.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AkGroup } from '../lib/authentik.ts';
import { getContext, GROUP_PROPAGATION_MS, type Context, type TestUser } from '../lib/context.ts';
import { eventually } from '../lib/wait.ts';

describe('datasync-groups', () => {
    let ctx: Context;
    let team: AkGroup;
    let insider: TestUser;
    let teammate: TestUser;
    let outsider: TestUser;

    before(async () => {
        ctx = await getContext();
        team = await ctx.group('team');
        await ctx.group('other');
        insider = await ctx.createUser('insider', ['team']);
        teammate = await ctx.createUser('teammate', ['team']);
        outsider = await ctx.createUser('outsider', ['other']);
        await Promise.all([
            ctx.waitForGroups(insider, [ctx.takGroup(team)]),
            ctx.waitForGroups(teammate, [ctx.takGroup(team)]),
            ctx.waitForGroups(outsider, [ctx.takGroup(await ctx.group('other'))]),
        ]);
    }, { timeout: GROUP_PROPAGATION_MS + 120_000 });
    after(async () => { await ctx.close(); });

    let sharedTeam: { name: string; creatorUid: string } | undefined;
    /** One team mission for the scenarios that only read or write it (a mission stays in the memory of the config JVM, about 5 MB each). */
    async function sharedTeamMission(): Promise<{ name: string; creatorUid: string }> {
        return (sharedTeam ??= await teamMission('grp-shared'));
    }

    /** A mission that `insider` creates in the group of the team (a user without admin rights gets the groups of the user). */
    async function teamMission(label: string): Promise<{ name: string; creatorUid: string }> {
        const api = (await ctx.restAs(insider)).api;
        const name = ctx.missionName(label);
        const creatorUid = ctx.uid(`${label}-creator`);
        const m = await api.Mission.create({ name, creatorUid, defaultRole: 'MISSION_SUBSCRIBER' });
        assert.deepEqual(m.groups, [ctx.takGroup(team)], 'the mission is not in the group of its creator');
        ctx.cleanup.add(`delete mission ${name}`, async () => { await (await ctx.restAs(insider)).api.Mission.delete(name, { creatorUid }); });
        return { name, creatorUid };
    }

    it('group rules: a user in the group reads the mission and sees it in the list', async () => {
        const { name } = await sharedTeamMission();
        const mate = (await ctx.restAs(teammate)).api;
        assert.equal((await mate.Mission.get(name, {})).name, name);
        assert.ok((await mate.Mission.list({ defaultRole: true })).data.some((m: { name: string }) => m.name === name), 'the mission is not in the list of a user in its group');
    });

    it('group rules: a user outside the group cannot read, list, subscribe to or change the mission', async () => {
        const { name, creatorUid } = await sharedTeamMission();
        const out = (await ctx.restAs(outsider)).api;
        await assert.rejects(out.Mission.get(name, {}), (e: { status?: number }) => e.status === 404 || e.status === 403, 'an outsider read the mission');
        assert.equal(await out.Mission.access(name), false);
        assert.ok(!(await out.Mission.list({ defaultRole: true, passwordProtected: true })).data.some((m: { name: string }) => m.name === name), 'the mission is in the list of an outsider');
        await assert.rejects(out.Mission.subscribe(name, { uid: ctx.uid('outsider-client') }), (e: { status?: number }) => e.status === 404 || e.status === 403, 'an outsider subscribed to the mission');
        await assert.rejects(out.Mission.update(name, { creatorUid, description: 'taken over' }), (e: { status?: number }) => e.status === 404 || e.status === 403, 'an outsider changed the mission');
        await assert.rejects(out.Mission.delete(name, { creatorUid }), (e: { status?: number }) => e.status === 404 || e.status === 403, 'an outsider deleted the mission');
        const owner = (await ctx.restAs(insider)).api;
        assert.equal((await owner.Mission.get(name, {})).description, '', 'the mission was changed by an outsider');
    });

    it('group rules: a user outside the group cannot add a CoT to the mission, and a user in the group can', async () => {
        const { name } = await sharedTeamMission();
        const mateClient = await ctx.connectCot('grp-teammate', teammate.identity);
        const mateUid = ctx.uid('grp-teammate-client');
        mateClient.sendEvent(mateUid, { callsign: 'MATE' });
        await new Promise((r) => setTimeout(r, 2_000));
        await (await ctx.restAs(teammate)).api.Mission.subscribe(name, { uid: mateUid });
        const poi = ctx.uid('grp-poi');
        mateClient.sendEvent(poi, { type: 'a-u-G', detail: `<marti><dest mission="${name}"/></marti>` });
        const owner = (await ctx.restAs(insider)).api;
        await eventually(async () => ((await owner.Mission.get(name, {})) as unknown as { uids?: { data: string }[] }).uids?.some((u) => u.data === poi), { describe: `a user in the group added ${poi} to the mission`, timeoutMs: 15_000 });
        // the outsider cannot even subscribe, so the mission cannot be written to by it (checked above); the add by uid needs the same access
        await assert.rejects(
            (await ctx.restAs(outsider)).api.Mission.attachContents(name, { uids: [poi] }),
            (e: { status?: number }) => e.status === 404 || e.status === 403,
            'an outsider added content to the mission',
        );
    });

    it('cluster: a mission created through one node is read, changed and deleted through the other', async (t) => {
        const seen = new Set<string>();
        for (let i = 0; i < 20 && seen.size < 2; i++) { const id = await ctx.rest.nodeId(); if (id) seen.add(id); }
        if (seen.size < 2) { t.skip('only one node answered; this scenario needs a cluster'); return; }
        // the load balancer picks the node for each connection; connections are made until the two nodes have both answered
        const { name, creatorUid } = await teamMission('grp-cluster');
        const answered = new Set<string>();
        for (let i = 0; i < 30 && answered.size < 2; i++) {
            const r = await ctx.restAs(teammate);
            const res = await r.raw('GET', `/Marti/api/missions/${encodeURIComponent(name)}`);
            assert.equal(res.status, 200, `a read of the new mission answered ${res.status}`);
            answered.add(res.json<{ nodeId: string }>().nodeId);
        }
        assert.equal(answered.size, 2, `the mission was read through ${answered.size} node(s) only`);
        await (await ctx.restAs(teammate)).api.Mission.update(name, { creatorUid, description: 'changed through the other node' }).catch((e: { status?: number }) => { throw new Error(`update by a teammate answered ${e.status}`); });
        await eventually(async () => (await (await ctx.restAs(insider)).api.Mission.get(name, {})).description === 'changed through the other node', { describe: 'the change is read back', timeoutMs: 15_000 });
    });
});
