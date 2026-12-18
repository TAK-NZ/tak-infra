/**
 * The admin APIs CloudTAK uses with its admin certificate: video connections, injectors, repeaters, groups, the
 * list of connected clients, the KML and KMZ export, and the file configuration. tak-infra#150.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { eventually } from '../lib/wait.ts';

describe('api-admin', () => {
    let ctx: Context;
    before(async () => { ctx = await getContext(); });
    after(async () => { await ctx.close(); });

    it('video: a connection is created, listed, read, changed and deleted', async () => {
        const uuid = ctx.uid('video');
        const feedUuid = `${uuid}-feed`;
        ctx.cleanup.add(`delete video connection ${uuid}`, async () => { await ctx.rest.api.Video.delete(uuid).catch(() => undefined); });
        const made = await ctx.rest.api.Video.create({ uuid, active: true, alias: `scenario ${ctx.runId}`, feeds: [{ uuid: feedUuid, active: true, alias: 'feed', url: 'rtsp://example.invalid:8554/scenario' }] });
        assert.equal(made.alias, `scenario ${ctx.runId}`);
        assert.ok((await ctx.rest.api.Video.list({})).videoConnections.some((v: { uuid: string }) => v.uuid === uuid), 'the connection is not in the list');
        const got = await ctx.rest.api.Video.get(uuid);
        assert.equal(got.feeds[0].url, 'rtsp://example.invalid:8554/scenario');
        await ctx.rest.api.Video.update({ uuid, active: true, alias: `scenario ${ctx.runId} b`, feeds: [{ uuid: feedUuid, active: true, alias: 'feed2', url: 'rtsp://example.invalid:8554/scenario2' }] });
        const changed = await ctx.rest.api.Video.get(uuid);
        assert.equal(changed.alias, `scenario ${ctx.runId} b`);
        assert.equal(changed.feeds[0].url, 'rtsp://example.invalid:8554/scenario2');
        await ctx.rest.api.Video.delete(uuid);
        assert.ok(!(await ctx.rest.api.Video.list({})).videoConnections.some((v: { uuid: string }) => v.uuid === uuid), 'the connection is still listed after the delete');
    });

    it('injectors: an injector is created, listed and read, and deleted (the server wraps the text in an element)', async () => {
        const uid = ctx.uid('injector');
        const injector = { uid, toInject: 'inject-me' };
        ctx.cleanup.add(`delete injector ${uid}`, async () => { await ctx.rest.api.Injectors.delete(injector).catch(() => undefined); });
        await ctx.rest.api.Injectors.create(injector);
        const listed = (await ctx.rest.api.Injectors.list()).data.find((i: { uid: string }) => i.uid === uid);
        assert.equal(listed?.toInject, '<inject-me/>', 'TAK Server stores the text as an element');
        assert.equal((await ctx.rest.api.Injectors.get(uid)).data[0]?.uid, uid);
        await ctx.rest.api.Injectors.delete(injector);
        assert.ok(!(await ctx.rest.api.Injectors.list()).data.some((i: { uid: string }) => i.uid === uid), 'the injector is still listed after the delete');
    });

    it('repeaters: the list answers and deleting an unknown repeater does not fail', async () => {
        assert.ok(Array.isArray((await ctx.rest.api.Repeater.list()).data));
        await ctx.rest.api.Repeater.delete(ctx.uid('no-repeater'));
    });

    it('groups: the list holds the anonymous group, and an update that changes nothing leaves the groups as they are', async () => {
        const before = (await ctx.rest.api.Group.list({ useCache: false })).data;
        assert.ok(before.some((g: { name: string }) => g.name === '__ANON__'));
        await ctx.rest.api.Group.update(before, {});
        const after = (await ctx.rest.api.Group.list({ useCache: false })).data;
        assert.deepEqual(after.map((g: { name: string; active: boolean }) => `${g.name}:${g.active}`).sort(), before.map((g: { name: string; active: boolean }) => `${g.name}:${g.active}`).sort());
        assert.ok(after.every((g: { active: boolean }) => g.active), 'a group is inactive, which stops the Data Sync API from working for it');
    });

    it('connected clients: the subscription list shows a connected client with its uid, protocol and groups', async () => {
        const client = await ctx.connectCot('sub-list');
        const uid = ctx.uid('sub-list');
        client.sendEvent(uid, { callsign: 'SUBLIST' });
        const sub = await eventually(async () => {
            const r = await ctx.rest.api.Subscription.list({ sortBy: 'CALLSIGN', direction: 'ASCENDING', page: -1, limit: -1 });
            return r.data.find((s: { clientUid: string }) => s.clientUid === uid) ?? false;
        }, { describe: `the subscription list shows the connected client ${uid}`, timeoutMs: 15_000 });
        assert.equal(sub.callsign, 'SUBLIST');
        assert.equal(sub.protocol, 'tls');
        assert.ok(sub.groups.some((g: { name: string }) => g.name === '__ANON__'), 'the client is not in the anonymous group');
    });

    it('export: the KML export of a time window is XML and the KMZ export is a zip', async () => {
        const read = async (format: 'kml' | 'kmz'): Promise<Buffer> => {
            const stream = await ctx.rest.api.Export.export({ startTime: new Date(Date.now() - 3_600_000).toISOString(), endTime: new Date().toISOString(), groups: ['__ANON__'], format });
            const chunks: Buffer[] = [];
            for await (const c of stream as AsyncIterable<Buffer>) chunks.push(c);
            return Buffer.concat(chunks);
        };
        const kml = await read('kml');
        assert.match(kml.subarray(0, 120).toString(), /<kml/);
        assert.equal((await read('kmz')).subarray(0, 2).toString(), 'PK');
    });

    it('file configuration: the upload size limit is served at /Marti/api/files/config', async () => {
        const res = await ctx.rest.raw('GET', '/Marti/api/files/config');
        assert.equal(res.status, 200);
        assert.equal(typeof res.json<{ uploadSizeLimit: number }>().uploadSizeLimit, 'number');
    });

    it('file configuration: node-tak reads the upload size limit with Files.config()', async () => {
        // Known failing on TAK Server 5.9-RELEASE-39 (baseline/known-failing.json): -24 served /files/api/config, -39 moved it to
        // /Marti/api/files/config, and node-tak 12.43.0 still asks the old path. CloudTAK calls Files.config() when it
        // checks a TAK Server connection (stateless/routes/server.ts), so that check fails against -39.
        const config = await ctx.rest.api.Files.config();
        assert.equal(typeof config.uploadSizeLimit, 'number');
    });
});
