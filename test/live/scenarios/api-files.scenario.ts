/**
 * Files and packages: upload, list through the file manager, change keywords and expiry, download, delete; data packages
 * (mission packages) in the public list; a Mission Package uploaded as a stream; and the layers that hold uids. tak-infra#150.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { buildEvent } from '../lib/cot-client.ts';
import { createMission, waitForUid, zip } from '../lib/datasync.ts';
import { eventually } from '../lib/wait.ts';

describe('api-files', () => {
    let ctx: Context;
    before(async () => { ctx = await getContext(); });
    after(async () => { await ctx.close(); });

    /** Upload with the SDK and remove with the admin delete in the cleanup. */
    async function upload(label: string, data: Buffer, keywords: string[] = []): Promise<string> {
        const creatorUid = ctx.uid(`${label}-creator`);
        const content = await ctx.rest.api.Files.upload({ name: `${label}.bin`, contentLength: data.length, contentType: 'application/octet-stream', keywords, creatorUid }, data);
        ctx.cleanup.add(`delete file ${content.Hash.slice(0, 8)}`, async () => { await ctx.rest.api.Files.adminDelete(content.Hash).catch(() => undefined); });
        return content.Hash;
    }
    const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

    it('files: an uploaded file is listed by the file manager with its keywords, which can be changed, and its expiry set', async () => {
        const data = randomBytes(3000);
        const hash = await upload('meta', data, ['first']);
        assert.equal(hash, sha(data));
        const find = async (): Promise<{ Keywords: string; Expiration: string; Name: string } | undefined> =>
            (await ctx.rest.api.Files.metadata({ name: 'meta.bin' })).data.find((f: { Hash: string }) => f.Hash === hash);
        const listed = await eventually(async () => await find() ?? false, { describe: `the file manager lists ${hash.slice(0, 8)}`, timeoutMs: 15_000 });
        assert.equal(listed.Name, 'meta.bin');
        assert.match(listed.Keywords, /first/);
        const expiration = Math.floor(Date.now() / 1000) + 86_400;
        await ctx.rest.api.Files.update(hash, { keywords: ['first', 'second'], expiration });
        const changed = await eventually(async () => { const f = await find(); return f && /second/.test(f.Keywords) ? f : false; }, { describe: 'the new keyword shows in the file manager', timeoutMs: 15_000 });
        assert.notEqual(changed.Expiration, 'none', 'no expiry was set');
        assert.ok((await ctx.rest.api.Files.count({})) !== undefined);
    });

    it('files: a file downloads with the content that was uploaded, and the same direct path serves it by hash', async () => {
        const data = randomBytes(5000);
        const hash = await upload('down', data);
        const chunks: Buffer[] = [];
        for await (const c of (await ctx.rest.api.Files.download(hash)) as AsyncIterable<Buffer>) chunks.push(c);
        assert.equal(sha(Buffer.concat(chunks)), hash);
        const raw = await ctx.rest.raw('GET', `/Marti/sync/content?hash=${hash}`);
        assert.equal(raw.status, 200);
        assert.equal((await ctx.rest.raw('GET', '/Marti/sync/content?hash=')).status, 400, 'a request with no hash is not refused');
    });

    it('files: a file is removed by the admin delete and then cannot be downloaded', async () => {
        const hash = await upload('gone', randomBytes(500));
        await ctx.rest.api.Files.adminDelete(hash);
        assert.equal((await ctx.rest.raw('GET', `/Marti/sync/content?hash=${hash}`)).status, 404);
    });

    it('files: the delete that CloudTAK calls removes the file (DELETE /Marti/sync/delete)', async () => {
        // Known failing (baseline/known-failing.json): DELETE /Marti/sync/delete answers 403 and the file stays. TAK Server's security-context.xml
        // (-24 and -39 alike) denies DELETE for every /Marti/** path without a DELETE rule of its own. GET and POST on the same path, and
        // DELETE /Marti/api/files/{hash}, delete the file. CloudTAK's file delete route calls node-tak Files.delete(), which is this DELETE.
        const hash = await upload('delete', randomBytes(500));
        await ctx.rest.api.Files.delete(hash);
        assert.equal((await ctx.rest.raw('GET', `/Marti/sync/content?hash=${hash}`)).status, 404, 'the file is still there after Files.delete');
    });

    it('files: the other methods on the delete path remove the file (GET and POST), recorded as they are', async () => {
        for (const method of ['GET', 'POST']) {
            const hash = await upload(`del-${method.toLowerCase()}`, randomBytes(300));
            const res = await ctx.rest.raw(method, `/Marti/sync/delete?hash=${hash}`);
            assert.equal(res.status, 200, `${method} /Marti/sync/delete answered ${res.status}`);
            assert.equal((await ctx.rest.raw('GET', `/Marti/sync/content?hash=${hash}`)).status, 404, `${method} did not delete the file`);
        }
    });

    it('data packages: a package uploaded for the public list is found by its hash, then removed', async () => {
        const body = zip([{ name: 'readme.txt', data: `scenario ${ctx.runId}` }]);
        const hash = sha(body);
        const where = await ctx.rest.api.Files.uploadPackage({ name: `scenario-${ctx.runId}.zip`, creatorUid: ctx.uid('pkg-creator'), hash, keywords: ['scenario'], mimetype: 'application/zip' }, body);
        assert.match(where, new RegExp(`hash=${hash}`), 'the answer does not name the stored hash');
        ctx.cleanup.add(`delete package ${hash.slice(0, 8)}`, async () => { await ctx.rest.api.Files.adminDelete(hash).catch(() => undefined); });
        const found = await eventually(async () => { const r = await ctx.rest.api.Package.list({ uid: hash }); return r.results.length > 0 ? r : false; }, { describe: `the package list has ${hash.slice(0, 8)}`, timeoutMs: 15_000 });
        assert.equal(found.results[0].Hash, hash);
        assert.ok(/missionpackage/.test(String(found.results[0].Keywords)), 'the package does not have the missionpackage keyword that puts it in the public list');
    });

    it('mission package: a package sent as a stream adds its CoT to the mission, and the CoT can be put in a layer', async () => {
        const { name, creatorUid } = await createMission(ctx, 'stream-pkg');
        const uid = ctx.uid('stream-pkg-poi');
        const body = zip([
            { name: 'changes.json', data: JSON.stringify({ missionChanges: [{ type: 'ADD_CONTENT', contentUid: uid, timestamp: new Date().toISOString() }] }) },
            { name: `0/${uid}.cot`, data: buildEvent(uid, { type: 'a-u-G', callsign: 'STREAMPKG' }) },
        ]);
        await ctx.rest.api.Mission.upload(name, creatorUid, Readable.from([body]));
        await waitForUid(ctx, name, uid);
        const created = (await ctx.rest.api.MissionLayer.create(name, { name: 'layer', type: 'UID' as never, creatorUid })) as unknown as { data?: { uid: string }; uid?: string };
        const layerUid = (created.data ?? created).uid as string;
        const empty = (await ctx.rest.api.MissionLayer.get(name, layerUid)) as unknown as { data: never };
        assert.equal(ctx.rest.api.MissionLayer.isEmpty(empty.data), true, 'a new layer is not empty');
        await ctx.rest.api.MissionLayer.attachUids(name, layerUid, { uids: [uid], creatorUid });
        const full = (await ctx.rest.api.MissionLayer.get(name, layerUid)) as unknown as { data: { uids?: { data: string }[] } & never };
        assert.ok((full.data as { uids?: { data: string }[] }).uids?.some((u) => u.data === uid), 'the uid is not in the layer');
        assert.equal(ctx.rest.api.MissionLayer.isEmpty(full.data), false, 'a layer with a uid is empty');
    });
});
