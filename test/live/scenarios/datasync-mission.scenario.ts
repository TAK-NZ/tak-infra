/**
 * Data Sync: the mission itself with the admin certificate, which is how CloudTAK talks to TAK Server.
 * Create, read, update, keywords, password, subscriptions and roles, logs, properties, layers, invitations,
 * and the group a mission is in. tak-infra#148.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { createMission, subscribers, type MissionDoc } from '../lib/datasync.ts';
import { eventually } from '../lib/wait.ts';

describe('datasync-mission', () => {
    let ctx: Context;
    // Every mission a scenario creates stays in the memory of TAK Server's config JVM (about 5 MB each, measured on Dev, and it is
    // not given back), so scenarios that do not need a mission of their own share this one. Each uses its own uids and keys.
    let shared: { name: string; creatorUid: string };
    before(async () => { ctx = await getContext(); shared = await createMission(ctx, 'shared'); });
    after(async () => { await ctx.close(); });

    it('mission: create, read by name and by guid, list, update and delete', async () => {
        const { name, creatorUid, mission } = await createMission(ctx, 'life', { description: 'first' });
        assert.equal(mission.name, name);
        assert.equal(mission.defaultRole?.type, 'MISSION_SUBSCRIBER');
        assert.deepEqual(mission.groups, ['__ANON__']);
        assert.equal((await ctx.rest.api.Mission.getGuid(mission.guid, {})).name, name);
        assert.equal(await ctx.rest.api.Mission.access(name), true);
        const listed = await ctx.rest.api.Mission.list({ passwordProtected: true, defaultRole: true });
        assert.ok(listed.data.some((m: { name: string }) => m.name === name), 'the new mission is not in the mission list');
        const updated = await ctx.rest.api.Mission.update(name, { creatorUid, description: 'second' });
        assert.equal(updated.description, 'second');
        assert.equal((await ctx.rest.api.Mission.get(name, {})).description, 'second');
        // delete this mission only: the cleanup list also holds the mission that the other scenarios of the file share
        await ctx.rest.api.Mission.delete(name, { creatorUid });
        assert.equal(await ctx.rest.api.Mission.access(name), false, 'the mission can still be read after it was deleted');
    });

    it('mission: a mission with the owner role is hidden from the plain list and shown with defaultRole=true', async () => {
        const { name } = await createMission(ctx, 'ownerrole', { defaultRole: 'MISSION_OWNER' });
        const plain = await ctx.rest.api.Mission.list({});
        assert.ok(!plain.data.some((m: { name: string }) => m.name === name), 'an owner-role mission is in the plain list (TAK Server lists only the subscriber role for older clients)');
        const all = await ctx.rest.api.Mission.list({ defaultRole: true });
        assert.ok(all.data.some((m: { name: string }) => m.name === name), 'the owner-role mission is missing with defaultRole=true');
    });

    it('mission: keywords are set and read back', async () => {
        const { name, creatorUid } = shared;
        const m = await ctx.rest.api.Mission.setKeywords(name, ['alpha', 'beta'], undefined, creatorUid);
        assert.deepEqual([...m.keywords].sort(), ['alpha', 'beta']);
        assert.deepEqual([...(await ctx.rest.api.Mission.get(name, {})).keywords].sort(), ['alpha', 'beta']);
    });

    it('mission: a password protects the mission, it is needed to read it, and removing it opens the mission again', async () => {
        const { name, creatorUid } = await createMission(ctx, 'pw');
        const listed = async (q: { passwordProtected?: boolean } = {}): Promise<boolean> => (await ctx.rest.api.Mission.list(q)).data.some((m: { name: string }) => m.name === name);
        assert.equal((await ctx.rest.api.Mission.get(name, {})).passwordProtected, false);
        await ctx.rest.api.Mission.setPassword(name, 'scenario-password-1', undefined, creatorUid);
        assert.equal(await listed(), false, 'a password protected mission is in the plain list');
        assert.equal(await listed({ passwordProtected: true }), true, 'a password protected mission is missing from the list that asks for them');
        const protectedDoc = await ctx.rest.api.Mission.get(name, { password: 'scenario-password-1' });
        assert.equal(protectedDoc.passwordProtected, true);
        await ctx.rest.api.Mission.removePassword(name, undefined, creatorUid);
        assert.equal((await ctx.rest.api.Mission.get(name, {})).passwordProtected, false, 'the mission is still marked as password protected after removePassword');
        assert.equal((await ctx.rest.api.Mission.get(name, {})).name, name, 'the mission cannot be read without a password after removePassword');
    });

    it('mission: the plain mission list can lag after a password is removed (recorded, not asserted)', async (t) => {
        // Measured on Dev (TAK Server 5.9-RELEASE-39, 2 nodes): once a list has been read while a mission was hidden by its password, the plain list
        // showed the mission again only 366 to 377 s after the password was removed, on both nodes. The list that a fresh mission appears in
        // at once is not affected. It has not been checked whether 5.9-RELEASE-24 behaved the same. This test only records the lag in the report.
        const { name, creatorUid } = await createMission(ctx, 'pwlag');
        const listed = async (): Promise<boolean> => (await ctx.rest.api.Mission.list({})).data.some((m: { name: string }) => m.name === name);
        await ctx.rest.api.Mission.setPassword(name, 'scenario-password-2', undefined, creatorUid);
        assert.equal(await listed(), false);
        await ctx.rest.api.Mission.removePassword(name, undefined, creatorUid);
        const t0 = Date.now();
        let lag: number | undefined;
        while (Date.now() - t0 < 30_000) { if (await listed()) { lag = Math.round((Date.now() - t0) / 1000); break; } await new Promise((r) => setTimeout(r, 2_000)); }
        t.diagnostic(lag === undefined ? 'the plain mission list still hid the mission 30 s after the password was removed' : `the plain mission list showed the mission again after ${lag} s`);
    });

    it('subscription: subscribe, list, read the role, unsubscribe', async () => {
        const { name } = shared;
        const clientUid = ctx.uid('sub-client');
        const sub = await ctx.rest.api.Mission.subscribe(name, { uid: clientUid });
        assert.ok(sub.data.token, 'no mission token in the subscription');
        assert.ok((await subscribers(ctx, name)).includes(clientUid));
        const roles = await ctx.rest.api.Mission.subscriptionRoles(name);
        assert.equal(roles.data.find((r: { clientUid: string }) => r.clientUid === clientUid)?.role.type, 'MISSION_SUBSCRIBER');
        assert.equal((await ctx.rest.api.Mission.role(name)).type, 'MISSION_OWNER', 'the admin certificate is the owner of the mission');
        assert.ok((await ctx.rest.api.Mission.subscription(name, { uid: clientUid })).token);
        // TAK Server's default is disconnectOnly=true: the subscription stays so that a client can reconnect to it
        await ctx.rest.api.Mission.unsubscribe(name, { uid: clientUid });
        assert.ok((await subscribers(ctx, name)).includes(clientUid), 'unsubscribe without disconnectOnly=false removed the subscription');
        await ctx.rest.api.Mission.unsubscribe(name, { uid: clientUid, disconnectOnly: false });
        assert.ok(!(await subscribers(ctx, name)).includes(clientUid), 'the client is still subscribed after unsubscribe with disconnectOnly=false');
    });

    it('subscription: the role of a subscriber can be raised and lowered back to the default, and removeUser removes it', async () => {
        const { name, creatorUid } = await createMission(ctx, 'role', { defaultRole: 'MISSION_READONLY_SUBSCRIBER' });
        const clientUid = ctx.uid('role-client');
        // CloudTAK passes the mission token of the owner (the token of the creator's own subscription); the admin certificate is accepted without it
        const owner = await ctx.rest.api.Mission.subscribe(name, { uid: creatorUid });
        await ctx.rest.api.Mission.subscribe(name, { uid: clientUid });
        const roleOf = async (uid: string): Promise<string | undefined> =>
            (await ctx.rest.api.Mission.subscriptionRoles(name)).data.find((r: { clientUid: string }) => r.clientUid === uid)?.role.type;
        assert.equal(await roleOf(clientUid), 'MISSION_READONLY_SUBSCRIBER', 'a new subscriber gets the default role of the mission');
        await ctx.rest.api.Mission.setRole(name, { clientUid, role: 'MISSION_SUBSCRIBER' as never }, { token: owner.data.token });
        assert.equal(await roleOf(clientUid), 'MISSION_SUBSCRIBER');
        await ctx.rest.api.Mission.setRole(name, { clientUid, role: 'MISSION_OWNER' as never }, { token: owner.data.token });
        assert.equal(await roleOf(clientUid), 'MISSION_OWNER');
        await ctx.rest.api.Mission.setRole(name, { clientUid, role: 'MISSION_READONLY_SUBSCRIBER' as never }, { token: owner.data.token });
        assert.equal(await roleOf(clientUid), 'MISSION_READONLY_SUBSCRIBER');
        await ctx.rest.api.Mission.removeUser(name, { clientUid }, { token: owner.data.token });
        assert.ok(!(await subscribers(ctx, name)).includes(clientUid), 'the user is still subscribed after removeUser');
    });

    it('subscription: a role below the default role of a mission without a password is refused', async () => {
        const { name } = shared;
        const clientUid = ctx.uid('floor-client');
        await ctx.rest.api.Mission.subscribe(name, { uid: clientUid });
        await assert.rejects(
            ctx.rest.api.Mission.setRole(name, { clientUid, role: 'MISSION_READONLY_SUBSCRIBER' as never }),
            (e: { status?: number; message?: string }) => e.status === 403 && /validateRoleAssignment/.test(e.message ?? ''),
            'TAK Server accepted a role below the default role',
        );
    });

    it('logs: a log entry is created, changed and deleted, and shows in the mission', async () => {
        const { name, creatorUid } = shared;
        const logs = async (): Promise<{ id: string; content: string }[]> => ((await ctx.rest.api.Mission.get(name, { logs: true })) as unknown as MissionDoc).logs ?? [];
        await ctx.rest.api.MissionLog.create(name, { dtg: new Date().toISOString(), content: 'first entry', creatorUid, keywords: ['kw'] });
        const [entry] = await logs();
        assert.equal(entry?.content, 'first entry');
        await ctx.rest.api.MissionLog.update(name, { id: entry.id, dtg: new Date().toISOString(), content: 'second entry', creatorUid });
        assert.deepEqual((await logs()).map((l) => l.content), ['second entry']);
        await ctx.rest.api.MissionLog.delete(entry.id);
        assert.deepEqual(await logs(), []);
    });

    it('properties: set, get, list with a prefix, delete one and delete all', async () => {
        const { name, creatorUid } = shared;
        await ctx.rest.api.MissionProperty.set(name, { key: 'a.one', value: '1', creatorUid });
        await ctx.rest.api.MissionProperty.set(name, { key: 'b.two', value: '2', creatorUid });
        assert.equal((await ctx.rest.api.MissionProperty.get(name, 'a.one')).data.value, '1');
        assert.deepEqual((await ctx.rest.api.MissionProperty.list(name)).data.map((p: { key: string }) => p.key).sort(), ['a.one', 'b.two']);
        assert.deepEqual((await ctx.rest.api.MissionProperty.list(name, { prefix: 'a.' })).data.map((p: { key: string }) => p.key), ['a.one']);
        await ctx.rest.api.MissionProperty.delete(name, 'a.one', creatorUid);
        assert.deepEqual((await ctx.rest.api.MissionProperty.list(name)).data.map((p: { key: string }) => p.key), ['b.two']);
        await ctx.rest.api.MissionProperty.deleteAll(name, creatorUid);
        assert.deepEqual((await ctx.rest.api.MissionProperty.list(name)).data, []);
    });

    it('layers: a group with a layer in it can be created, read, renamed, moved and deleted', async () => {
        const { name, creatorUid } = shared;
        const grp = (await ctx.rest.api.MissionLayer.create(name, { name: 'group', type: 'GROUP' as never, creatorUid })) as unknown as { data?: { uid: string }; uid?: string };
        const grpUid = (grp.data ?? grp).uid as string;
        const lay = (await ctx.rest.api.MissionLayer.create(name, { name: 'layer', type: 'UID' as never, parentUid: grpUid, creatorUid })) as unknown as { data?: { uid: string }; uid?: string };
        const layUid = (lay.data ?? lay).uid as string;
        const listed = (await ctx.rest.api.MissionLayer.list(name)) as unknown as { data: { uid: string; name: string; mission_layers?: { uid: string }[] }[] };
        assert.equal(listed.data.find((l) => l.uid === grpUid)?.mission_layers?.[0]?.uid, layUid, 'the layer is not under its group in the list');
        assert.equal(((await ctx.rest.api.MissionLayer.get(name, layUid)) as unknown as { data: { name: string } }).data.name, 'layer');
        await ctx.rest.api.MissionLayer.rename(name, layUid, { name: 'renamed', creatorUid });
        assert.equal(((await ctx.rest.api.MissionLayer.get(name, layUid)) as unknown as { data: { name: string } }).data.name, 'renamed');
        assert.deepEqual((await ctx.rest.api.MissionLayer.latestFeats(name, layUid)).features, []);
        await ctx.rest.api.MissionLayer.setParent(name, { layerUids: [layUid], parentUid: grpUid, creatorUid });
        assert.ok(await ctx.rest.api.MissionLayer.listAsPathMap(name) !== undefined);
        await ctx.rest.api.MissionLayer.delete(name, { uid: [layUid, grpUid], creatorUid });
        assert.deepEqual(((await ctx.rest.api.MissionLayer.list(name)) as unknown as { data: unknown[] }).data, []);
    });

    it('invitations: invite a client, list the invitation for it and for the mission, then withdraw it', async () => {
        const { name, creatorUid } = shared;
        const invitee = ctx.uid('invitee');
        await ctx.rest.api.MissionInvite.invite(name, 'clientUid' as never, invitee, { creatorUid, role: 'MISSION_SUBSCRIBER' as never });
        const forMission = (await ctx.rest.api.MissionInvite.get(name)) as unknown as { data: { invitee: string }[] };
        assert.ok(forMission.data.some((i) => i.invitee === invitee), 'the invitation is not listed for the mission');
        const forClient = (await ctx.rest.api.MissionInvite.list(invitee)) as unknown as { data: { missionName: string }[] };
        assert.ok(forClient.data.some((i) => i.missionName === name), 'the invitation is not listed for the invited client');
        await ctx.rest.api.MissionInvite.uninvite(name, 'clientUid' as never, invitee, { creatorUid });
        const after = (await ctx.rest.api.MissionInvite.get(name)) as unknown as { data: { invitee: string }[] };
        assert.ok(!after.data.some((i) => i.invitee === invitee), 'the invitation is still listed after it was withdrawn');
    });

    it('changes: the changes feed shows the creation of the mission', async () => {
        const { name } = shared;
        const feed = await eventually(async () => {
            const c = await ctx.rest.api.Mission.changes(name, {});
            return c.data.length > 0 ? c : false;
        }, { describe: `the changes feed of ${name} has an entry`, timeoutMs: 15_000 });
        assert.ok(feed.data.some((c: { type: string }) => c.type === 'CREATE_MISSION'));
    });

    it('archive: the mission can be downloaded as an archive', async () => {
        const { name } = shared;
        const stream = await ctx.rest.api.Mission.getArchive(name);
        const chunks: Buffer[] = [];
        for await (const c of stream) chunks.push(c as Buffer);
        const body = Buffer.concat(chunks);
        assert.ok(body.length > 100, `archive is ${body.length} bytes`);
        assert.equal(body.subarray(0, 2).toString(), 'PK', 'the archive is not a zip');
    });
});
