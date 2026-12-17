/**
 * The CoT store and routing with the admin certificate: a position that moves, the history and situational awareness
 * queries, chat, a delete task, a large CoT, and extensions inside <detail> that must come back unchanged. tak-infra#148.
 * Two connections of one identity receive each other's CoT, so one certificate is enough for the delivery checks.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { eventually, staysFalse } from '../lib/wait.ts';

const iso = (offsetSeconds = 0): string => new Date(Date.now() + offsetSeconds * 1000).toISOString();

describe('cot-store', () => {
    let ctx: Context;
    before(async () => { ctx = await getContext(); });
    after(async () => { await ctx.close(); });

    const stored = async (uid: string): Promise<{ status: number; text: string }> => {
        const r = await ctx.rest.raw('GET', `/Marti/api/cot/xml/${encodeURIComponent(uid)}`);
        return { status: r.status, text: r.text };
    };

    it('position: a moving client is stored with its latest position, and the history keeps both positions', async () => {
        const client = await ctx.connectCot('pos');
        const uid = ctx.uid('pos');
        client.sendEvent(uid, { callsign: 'MOVER', lat: -36.85, lon: 174.76 });
        await eventually(async () => (await stored(uid)).status === 200, { describe: `${uid} is stored`, timeoutMs: 15_000 });
        await new Promise((r) => setTimeout(r, 1_500));
        client.sendEvent(uid, { callsign: 'MOVER', lat: -41.29, lon: 174.78 });
        const feat = await eventually(async () => {
            const f = (await ctx.rest.api.Query.singleFeat(uid)) as unknown as { geometry?: { coordinates: number[] } };
            return f.geometry?.coordinates[1] === -41.29 ? f : false;
        }, { describe: `the stored position of ${uid} is the second one`, timeoutMs: 15_000 });
        assert.deepEqual((feat as { geometry: { coordinates: number[] } }).geometry.coordinates.slice(0, 2), [174.78, -41.29]);
        const history = (await ctx.rest.api.Query.historyFeats(uid, { secago: '600' })) as unknown as { geometry?: { coordinates: number[] } }[];
        const lats = Object.values(history).map((f) => f.geometry?.coordinates[1]);
        assert.deepEqual([...lats].sort((x, y) => (x ?? 0) - (y ?? 0)), [-41.29, -36.85], 'the history does not hold both positions');
    });

    it('queries: the situational awareness query lists a recent client, and the client and contact lists show it', async () => {
        const client = await ctx.connectCot('sa');
        const uid = ctx.uid('sa');
        client.sendEvent(uid, { callsign: 'SA-CLIENT' });
        await eventually(async () => {
            const sa = (await ctx.rest.api.Query.saFeats({ secago: 600 })) as unknown as { id?: string; properties?: { callsign?: string } }[];
            return Object.values(sa).some((f) => f.id === uid || f.properties?.callsign === 'SA-CLIENT');
        }, { describe: `${uid} is in the situational awareness query`, timeoutMs: 15_000 });
        const clients = await ctx.rest.api.Client.list({});
        assert.ok(clients.data.some((c: { uid: string }) => c.uid === uid), 'the client is not in the client list');
        const contacts = (await ctx.rest.api.Contacts.list()) as { uid: string; callsign: string }[];
        assert.ok(contacts.some((c) => c.uid === uid && c.callsign === 'SA-CLIENT'), 'the client is not in the contact list');
    });

    it('chat: a GeoChat message reaches a second connection with its text intact', async () => {
        const a = await ctx.connectCot('chat-a');
        const b = await ctx.connectCot('chat-b');
        const senderUid = ctx.uid('chat-sender');
        const text = `scenario chat <&> "quoted" ${ctx.runId}`;
        const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        a.sendRaw(`<event version="2.0" uid="GeoChat.${senderUid}.All Chat Rooms.${ctx.runId}" type="b-t-f" how="h-g-i-g-o" time="${iso()}" start="${iso()}" stale="${iso(300)}">`
            + `<point lat="-36.85" lon="174.76" hae="0" ce="10" le="10"/><detail><__chat id="All Chat Rooms" chatroom="All Chat Rooms" senderCallsign="CHAT-A" groupOwner="false"><chatgrp uid0="${senderUid}" uid1="All Chat Rooms" id="All Chat Rooms"/></__chat>`
            + `<link uid="${senderUid}" type="a-f-G-U-C" relation="p-p"/><remarks source="${senderUid}" to="All Chat Rooms" time="${iso()}">${escaped}</remarks></detail></event>`);
        const got = await b.waitFor((m) => m.type === 'b-t-f' && m.xml.includes(ctx.runId), 'the chat message', 15_000);
        // compare the text after the XML escapes are resolved: the receiver may write a quote as `"` or as `&quot;`
        const unescape = (x: string): string => x.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
        const remarks = /<remarks[^>]*>([\s\S]*?)<\/remarks>/.exec(got.xml)?.[1] ?? '';
        assert.equal(unescape(remarks), text, `the chat text changed on the way: ${got.xml.slice(0, 400)}`);
    });

    it('delete task: the delete is delivered to other clients (the stored latest CoT stays; recorded as it is)', async () => {
        const a = await ctx.connectCot('del-a');
        const b = await ctx.connectCot('del-b');
        const uid = ctx.uid('del');
        a.sendEvent(uid, { callsign: 'TO-DELETE' });
        await b.waitFor((m) => m.uid === uid, `the CoT ${uid} before it is deleted`);
        a.sendRaw(`<event version="2.0" uid="${uid}-del" type="t-x-d-d" how="h-g-i-g-o" time="${iso()}" start="${iso()}" stale="${iso(60)}"><point lat="0" lon="0" hae="0" ce="9999999" le="9999999"/>`
            + `<detail><link uid="${uid}" type="a-f-G-U-C" relation="p-p"/><__forcedelete/></detail></event>`);
        await b.waitFor((m) => m.type === 't-x-d-d' && m.xml.includes(uid), 'the delete task of the CoT', 15_000);
        // On Dev (TAK Server 5.9-RELEASE-39) the latest CoT stays in the store after a delete task, in /Marti/api/cot/xml and in the
        // situational awareness query. It has not been checked whether that is TAK Server's design or a change since 5.9-RELEASE-24.
        // If this starts to fail because the CoT is gone, TAK Server now removes it: change the assertion to expect 404.
        await staysFalse(async () => (await stored(uid)).status === 404, {
            describe: 'the stored CoT is removed by a delete task',
            reason: 'the delete reaches other clients in under 2 s and the store is written at the same time; 6 s is three times that',
            windowMs: 6_000,
        });
    });

    it('large CoT: a CoT with 150 KB of remarks is stored and delivered whole', async () => {
        const a = await ctx.connectCot('big-a');
        const b = await ctx.connectCot('big-b');
        const uid = ctx.uid('big');
        const remarks = `${'0123456789'.repeat(15_000)}END`;
        a.sendRaw(`<event version="2.0" uid="${uid}" type="a-u-G" how="h-g-i-g-o" time="${iso()}" start="${iso()}" stale="${iso(600)}"><point lat="-36.8" lon="174.7" hae="0" ce="10" le="10"/><detail><contact callsign="BIG"/><remarks>${remarks}</remarks></detail></event>`);
        const got = await b.waitFor((m) => m.uid === uid, 'the large CoT', 20_000);
        assert.ok(got.xml.includes(remarks), 'the delivered CoT lost part of its remarks');
        const s = await eventually(async () => { const r = await stored(uid); return r.status === 200 ? r : false; }, { describe: `${uid} is stored`, timeoutMs: 15_000 });
        assert.ok(s.text.includes(remarks), 'the stored CoT lost part of its remarks');
    });

    it('extensions: an unknown element inside <detail> with attributes, nesting and escaped text comes back unchanged', async () => {
        const a = await ctx.connectCot('ext-a');
        const b = await ctx.connectCot('ext-b');
        const uid = ctx.uid('ext');
        const extension = '<__scenario a="1" b="x &amp; y"><nested c="two">text &amp; more</nested><nested c="three"/></__scenario>';
        a.sendRaw(`<event version="2.0" uid="${uid}" type="a-u-G" how="h-g-i-g-o" time="${iso()}" start="${iso()}" stale="${iso(600)}"><point lat="-36.8" lon="174.7" hae="0" ce="10" le="10"/><detail><contact callsign="EXT"/>${extension}</detail></event>`);
        const got = await b.waitFor((m) => m.uid === uid, 'the CoT with an extension', 15_000);
        assert.match(got.xml, /<__scenario[^>]*\ba="1"/, `the delivered CoT lost the extension: ${got.xml.slice(0, 400)}`);
        assert.ok(got.xml.includes('text &amp; more'), 'the escaped text of the extension changed on delivery');
        const s = await eventually(async () => { const r = await stored(uid); return r.status === 200 ? r : false; }, { describe: `${uid} is stored`, timeoutMs: 15_000 });
        assert.ok(s.text.includes(extension), `the stored CoT changed the extension: ${(s.text.match(/<__scenario[\s\S]*?<\/__scenario>/) ?? [''])[0]}`);
    });
});
