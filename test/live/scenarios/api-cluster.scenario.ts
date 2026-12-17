/**
 * Cluster consistency (tak-infra#150): what is written through one TAK node is read through the other. The load balancer
 * picks the node for each connection and every answer carries the id of the node (`nodeId`), so the scenarios make
 * requests until both nodes have answered. They skip on a single node stack.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { createMission } from '../lib/datasync.ts';
import { Rest } from '../lib/rest.ts';
import { eventually } from '../lib/wait.ts';

describe('api-cluster', () => {
    let ctx: Context;
    let nodes: string[] = [];
    before(async () => {
        ctx = await getContext();
        const seen = new Set<string>();
        for (let i = 0; i < 30 && seen.size < 2; i++) { const id = await ctx.rest.nodeId(); if (id) seen.add(id); }
        nodes = [...seen];
    });
    after(async () => { await ctx.close(); });

    /** Run `fn` through new connections until it has run once on each of the two nodes; returns the node of each run. */
    async function onEachNode<T>(fn: (rest: Rest) => Promise<T>): Promise<Map<string, T>> {
        const out = new Map<string, T>();
        for (let i = 0; i < 40 && out.size < nodes.length; i++) {
            const rest = await Rest.connect(ctx.target, ctx.admin);
            try {
                const node = await rest.nodeId();
                if (node && !out.has(node)) out.set(node, await fn(rest));
            } finally { rest.close(); }
        }
        return out;
    }

    it('files: a file uploaded through one node is listed and downloaded through both', async (t) => {
        if (nodes.length < 2) { t.skip('one node answered; this needs a cluster'); return; }
        const data = randomBytes(2000);
        const hash = createHash('sha256').update(data).digest('hex');
        const up = await ctx.rest.api.Files.upload({ name: 'cluster.bin', contentLength: data.length, contentType: 'application/octet-stream', keywords: [], creatorUid: ctx.uid('cluster-file') }, data);
        ctx.cleanup.add(`delete file ${hash.slice(0, 8)}`, async () => { await ctx.rest.api.Files.adminDelete(hash).catch(() => undefined); });
        assert.equal(up.Hash, hash);
        const results = await onEachNode(async (rest) => {
            const content = await eventually(async () => { const r = await rest.raw('GET', `/Marti/sync/content?hash=${hash}`); return r.status === 200 ? r : false; }, { describe: 'the file downloads through this node', timeoutMs: 15_000 });
            const listed = await eventually(async () => (await rest.raw('GET', '/Marti/api/files/metadata?name=cluster.bin')).text.includes(hash), { describe: 'the file manager of this node lists the file', timeoutMs: 15_000 });
            return { size: content.text.length, listed };
        });
        assert.equal(results.size, 2, `the file was read through ${results.size} node(s)`);
        for (const [node, r] of results) assert.equal(r.listed, true, `node ${node.slice(-4)} does not list the file`);
    });

    it('missions: a mission written through one node is read and changed through the other', async (t) => {
        if (nodes.length < 2) { t.skip('one node answered; this needs a cluster'); return; }
        const m = await createMission(ctx, 'cluster-mission', { description: 'made through one node' });
        const read = await onEachNode(async (rest) => (await rest.api.Mission.get(m.name, {})).description);
        assert.equal(read.size, 2);
        for (const [node, d] of read) assert.equal(d, 'made through one node', `node ${node.slice(-4)} reads another description`);
        // change it through each node in turn, then read it through the other
        const writes = await onEachNode(async (rest) => { await rest.api.Mission.update(m.name, { creatorUid: m.creatorUid, description: `changed ${Date.now()}` }); return rest.nodeId(); });
        assert.equal(writes.size, 2);
        const finalRead = await onEachNode(async (rest) => (await rest.api.Mission.get(m.name, {})).description);
        assert.equal(new Set(finalRead.values()).size, 1, 'the two nodes read different descriptions after a change');
    });

    it('contacts and clients: a client connected through one node is listed through both nodes', async (t) => {
        if (nodes.length < 2) { t.skip('one node answered; this needs a cluster'); return; }
        const client = await ctx.connectCot('cluster-contact');
        const uid = ctx.uid('cluster-contact');
        client.sendEvent(uid, { callsign: 'CLUSTERCONTACT' });
        const results = await onEachNode(async (rest) => {
            const contacts = await eventually(async () => { const c = (await rest.api.Contacts.list()) as { uid: string }[]; return c.some((x) => x.uid === uid); }, { describe: 'the contact list of this node has the client', timeoutMs: 20_000 });
            const subs = await eventually(async () => (await rest.api.Subscription.list({ sortBy: 'CALLSIGN', direction: 'ASCENDING', page: -1, limit: -1 })).data.some((s: { clientUid: string }) => s.clientUid === uid), { describe: 'the subscription list of this node has the client', timeoutMs: 20_000 });
            return { contacts, subs };
        });
        assert.equal(results.size, 2, `read through ${results.size} node(s)`);
    });
});
