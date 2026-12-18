/**
 * Data Sync: what a mission holds. CoT is added by the `<marti><dest mission>` route on the TLS port (how CloudTAK adds
 * CoT), by uid with the REST call, and by Mission Package; files by hash; a subscriber is told live; and the changes
 * feed follows. The CoT of the checks is never the mission creator's uid. tak-infra#148.
 *
 * About the REST add by uid (`PUT /missions/:name/contents` with `uids`): TAK Server adds the uid only when the call
 * carries `creatorUid`. The node-tak SDK (`Mission.attachContents`) sends none, and the call then returns 200 and adds nothing.
 * CloudTAK adds files by hash through the SDK and CoT by `<marti><dest>`, so it is not affected; the scenario for the
 * uid add therefore calls the REST endpoint with `creatorUid`, and another scenario records what the SDK call does.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { buildEvent } from '../lib/cot-client.ts';
import { connectWriter, createMission, missionHashes, missionUids, waitForUid, waitForUidGone, zip } from '../lib/datasync.ts';
import { eventually, staysFalse } from '../lib/wait.ts';

describe('datasync-content', () => {
    let ctx: Context;
    // One mission for the file: a mission stays in the memory of TAK Server's config JVM (about 5 MB each), and every scenario here
    // uses its own CoT uids and its own client uids, so they do not disturb each other.
    let shared: { name: string; creatorUid: string; mission: unknown };
    before(async () => { ctx = await getContext(); shared = await createMission(ctx, 'shared'); });
    after(async () => { await ctx.close(); });

    /** A CoT of this run that is sent to the server; `send()` puts it on a connection that announced itself. */
    async function storedCot(label: string): Promise<{ uid: string; send: () => void }> {
        const client = await ctx.connectCot(`content-${label}`);
        const uid = ctx.uid(label);
        return { uid, send: () => client.sendEvent(uid, { callsign: label.toUpperCase(), type: 'a-u-G' }) };
    }

    it('CoT stream: a CoT with <marti><dest mission> on the TLS port is added to the mission', async () => {
        const m = shared;
        const w = await connectWriter(ctx, 'stream', { name: m.name });
        const uid = ctx.uid('stream-poi');
        w.sendTo(uid);
        await waitForUid(ctx, m.name, uid);
        assert.notEqual(uid, m.creatorUid, 'the CoT of this check must not be the creator uid');
    });

    it('CoT stream: the same CoT is not added when the connection did not announce its client uid', async () => {
        const m = shared;
        const w = await connectWriter(ctx, 'noannounce', { name: m.name }, { announce: false });
        const uid = ctx.uid('noannounce-poi');
        w.sendTo(uid);
        await eventually(async () => (await ctx.rest.raw('GET', `/Marti/api/cot/xml/${encodeURIComponent(uid)}`)).status === 200, { describe: `${uid} is in the CoT store` });
        await staysFalse(async () => (await missionUids(ctx, m.name)).includes(uid), {
            describe: 'a CoT from a connection that did not announce its client uid is added to the mission',
            reason: 'with the announcement the add takes under 1 s; the CoT is already stored, so 10 s is ten times that',
            windowMs: 10_000,
        });
    });

    it('CoT stream: the same CoT is not added when the client uid is not subscribed to the mission', async () => {
        const m = shared;
        const w = await connectWriter(ctx, 'nosub', { name: m.name }, { subscribe: false });
        const uid = ctx.uid('nosub-poi');
        w.sendTo(uid);
        await eventually(async () => (await ctx.rest.raw('GET', `/Marti/api/cot/xml/${encodeURIComponent(uid)}`)).status === 200, { describe: `${uid} is in the CoT store` });
        await staysFalse(async () => (await missionUids(ctx, m.name)).includes(uid), {
            describe: 'a CoT from a client uid that is not subscribed to the mission is added to it',
            reason: 'with the subscription the add takes under 1 s; the CoT is already stored, so 10 s is ten times that',
            windowMs: 10_000,
        });
    });

    it('REST add by uid: the uid is added when the call carries creatorUid', async () => {
        const { name, creatorUid } = shared;
        const poi = await storedCot('attach-poi');
        poi.send();
        await eventually(async () => (await ctx.rest.raw('GET', `/Marti/api/cot/xml/${encodeURIComponent(poi.uid)}`)).status === 200, { describe: `${poi.uid} is in the CoT store` });
        const res = await ctx.rest.raw('PUT', `/Marti/api/missions/${encodeURIComponent(name)}/contents?creatorUid=${encodeURIComponent(creatorUid)}`, {
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uids: [poi.uid] }),
        });
        assert.equal(res.status, 200, res.text.slice(0, 200));
        await waitForUid(ctx, name, poi.uid, 15_000);
    });

    it('REST add by uid: the node-tak SDK call (no creatorUid) answers 200 and adds nothing (known behaviour of the SDK call)', async () => {
        const { name } = shared;
        const poi = await storedCot('sdkattach-poi');
        poi.send();
        await eventually(async () => (await ctx.rest.raw('GET', `/Marti/api/cot/xml/${encodeURIComponent(poi.uid)}`)).status === 200, { describe: `${poi.uid} is in the CoT store` });
        await ctx.rest.api.Mission.attachContents(name, { uids: [poi.uid] });
        // Recorded as it is: when this starts to add the uid, the SDK or TAK Server changed and this scenario should be rewritten.
        await staysFalse(async () => (await missionUids(ctx, name)).includes(poi.uid), {
            describe: 'the SDK call without creatorUid adds the uid',
            reason: 'the call with creatorUid adds the uid within 1 s; 8 s is eight times that',
            windowMs: 8_000,
        });
    });

    it('Mission Package: a package with a changes.json adds a CoT to the mission', async () => {
        const { name, creatorUid } = shared;
        const uid = ctx.uid('package-poi');
        const now = new Date().toISOString();
        const body = zip([
            { name: 'changes.json', data: JSON.stringify({ missionChanges: [{ type: 'ADD_CONTENT', contentUid: uid, timestamp: now }] }) },
            { name: `0/${uid}.cot`, data: buildEvent(uid, { type: 'a-u-G', callsign: 'PACKAGE' }) },
        ]);
        const res = await ctx.rest.raw('PUT', `/Marti/api/missions/${encodeURIComponent(name)}/contents/missionpackage?creatorUid=${encodeURIComponent(creatorUid)}`, { headers: { 'Content-Type': 'application/zip' }, body });
        assert.equal(res.status, 200, res.text.slice(0, 200));
        await waitForUid(ctx, name, uid);
    });

    it('files: a file is uploaded, attached to the mission by hash, downloaded and detached', async () => {
        const { name, creatorUid } = shared;
        const data = randomBytes(4096);
        const hash = createHash('sha256').update(data).digest('hex');
        const content = await ctx.rest.api.Files.upload({ name: 'scenario.bin', contentLength: data.length, contentType: 'application/octet-stream', keywords: [], creatorUid }, data);
        assert.equal(content.Hash, hash, 'TAK Server computed another hash than the SHA-256 of the file');
        await ctx.rest.api.Mission.attachContents(name, { hashes: [hash] });
        await eventually(async () => (await missionHashes(ctx, name)).includes(hash), { describe: `mission ${name} holds the file ${hash.slice(0, 8)}`, timeoutMs: 15_000 });
        const down = await ctx.rest.api.Files.download(hash);
        const chunks: Buffer[] = [];
        for await (const c of down as AsyncIterable<Buffer>) chunks.push(c);
        assert.equal(createHash('sha256').update(Buffer.concat(chunks)).digest('hex'), hash, 'the downloaded file differs from the uploaded file');
        await ctx.rest.api.Mission.detachContents(name, { hash });
        await eventually(async () => !(await missionHashes(ctx, name)).includes(hash), { describe: `mission ${name} no longer holds the file`, timeoutMs: 15_000 });
        await ctx.rest.api.Files.adminDelete(hash);
    });

    it('detach: a CoT removed from the mission leaves it, and the changes feed shows it squashed or in full', async () => {
        const { name } = shared;
        const w = await connectWriter(ctx, 'detach', { name });
        const uid = ctx.uid('detach-poi');
        w.sendTo(uid);
        await waitForUid(ctx, name, uid);
        await ctx.rest.api.Mission.detachContents(name, { uid });
        await waitForUidGone(ctx, name, uid);
        const types = async (squashed: boolean): Promise<string[]> =>
            ((await ctx.rest.api.Mission.changes(name, { squashed })).data as { type: string; contentUid?: string }[]).filter((x) => x.contentUid === uid).map((x) => x.type).sort();
        // the feed is squashed by default: the add that was removed again is folded into the remove
        await eventually(async () => (await types(true)).includes('REMOVE_CONTENT'), { describe: `the squashed changes feed of ${name} has REMOVE_CONTENT for ${uid}`, timeoutMs: 15_000 });
        assert.deepEqual(await types(true), ['REMOVE_CONTENT']);
        assert.deepEqual(await types(false), ['ADD_CONTENT', 'REMOVE_CONTENT']);
        const defaults = ((await ctx.rest.api.Mission.changes(name, {})).data as { type: string; contentUid?: string }[]).filter((x) => x.contentUid === uid).map((x) => x.type);
        assert.deepEqual(defaults, ['REMOVE_CONTENT'], 'the default of the changes feed is the squashed view');
    });

    it('latest CoT and contacts: the mission returns the stored CoT of its uids', async () => {
        const { name } = shared;
        const w = await connectWriter(ctx, 'latest', { name });
        const poi = { uid: ctx.uid('latest-poi') };
        w.sendTo(poi.uid, { callsign: 'LATEST-POI' });
        await waitForUid(ctx, name, poi.uid);
        const xml = await eventually(async () => {
            const x = String(await ctx.rest.api.Mission.latestCots(name));
            return x.includes(poi.uid) ? x : false;
        }, { describe: `latestCots of ${name} contains ${poi.uid}`, timeoutMs: 15_000 });
        assert.match(xml, /callsign="LATEST-POI"/);
        assert.ok(Array.isArray(await ctx.rest.api.Mission.contacts(name)));
    });

    it('live notification: a subscriber that is connected is told when a CoT is added to the mission', async () => {
        const m = shared;
        // as ATAK does: connect, announce the client uid, let the server register it, then subscribe to the mission
        const sub = await ctx.connectCot('notify-subscriber');
        const subUid = ctx.uid('notify-subscriber');
        sub.sendEvent(subUid, { callsign: 'NOTIFY-SUB' });
        await new Promise((r) => setTimeout(r, 2_000));
        await ctx.rest.api.Mission.subscribe(m.name, { uid: subUid });
        await new Promise((r) => setTimeout(r, 1_000));
        const w = await connectWriter(ctx, 'notify', { name: m.name });
        const uid = ctx.uid('notify-poi');
        w.sendTo(uid);
        await sub.waitFor((x) => x.uid === uid, `the CoT ${uid} that was added to the mission`, 15_000);
        const change = await sub.waitFor((x) => x.type === 't-x-m-c' && x.xml.includes(m.name), `a mission change notification for ${m.name}`, 15_000);
        assert.match(change.xml, /ADD_CONTENT|MissionChange|missionChange/i);
    });
});
