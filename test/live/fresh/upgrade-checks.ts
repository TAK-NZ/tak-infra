/**
 * The data side of an upgrade-path run (tak-infra#270): put recognisable data into a stack that runs the previous TAK Server
 * version (`seed`), and after the in-place upgrade check that all of it survived (`verify`). Nothing here deploys anything.
 *
 * The seed deliberately does not call `ctx.close()`: the users, groups, missions and files must still be there after the
 * upgrade. The stack is thrown away with `down` afterwards, so there is nothing to clean up. The manifest holds the password
 * and the private key of the test user, so it stays under `results/` (not committed) and belongs to a one-off stack.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import type { Context } from '../lib/context.ts';
import { connectWriter, createMission, missionHashes, missionUids, waitForUid, type MissionDoc } from '../lib/datasync.ts';
import { Rest } from '../lib/rest.ts';
import { eventually } from '../lib/wait.ts';

export interface SeededFile { name: string; hash: string; sha256: string; size: number }
export interface SeededMission { name: string; creatorUid: string; description: string; keywords: string[]; uids: string[]; fileHashes: string[]; logText: string }
export interface Manifest {
    version: 1;
    stack: string;
    runId: string;
    createdAt: string;
    /** The version the stack reported when it was seeded, e.g. 5.9-RELEASE-24. */
    seededOn: string;
    takGroup: string;
    user: { name: string; password: string; cert: string; key: string };
    revoked: { name: string; cert: string; key: string; hash: string };
    files: SeededFile[];
    missions: SeededMission[];
    cot: { uid: string; callsign: string }[];
}

export interface Check { name: string; ok: boolean; detail: string }

export const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** Summary lines for a list of checks, and whether all of them passed. */
export function summarize(checks: Check[]): { text: string; ok: boolean } {
    const text = checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `: ${c.detail}`}`).join('\n');
    return { text, ok: checks.every((c) => c.ok) };
}

/** Run one check and keep going when it fails, so that one report shows everything that did not survive. */
async function check(checks: Check[], name: string, fn: () => Promise<string | void>): Promise<void> {
    try {
        checks.push({ name, ok: true, detail: (await fn()) ?? '' });
    } catch (e) {
        checks.push({ name, ok: false, detail: e instanceof Error ? e.message.split('\n')[0] : String(e) });
    }
}

async function serverVersion(ctx: Context): Promise<string> {
    const probe = await ctx.rest.api.Certificate.probe();
    return probe.version ?? 'unknown';
}

/** The status the API gives with a user's certificate, or why it was refused. */
async function openWith(ctx: Context, identity: { name: string; cert: string; key: string }): Promise<number | string> {
    const r = await Rest.connect(ctx.target, identity);
    try {
        return (await r.raw('GET', '/Marti/api/version')).status;
    } catch (e) {
        return `refused: ${(e as Error).message}`;
    } finally {
        r.close();
    }
}

export async function seed(ctx: Context, stack: string): Promise<Manifest> {
    // 1. a user in a group, with an enrolled certificate
    const group = await ctx.group('up-group');
    const takGroup = ctx.takGroup(group);
    const user = await ctx.createUser('up-user', ['up-group']);
    await ctx.waitForGroups(user, [takGroup]);
    // 2. a second user whose certificate is revoked
    const rv = await ctx.createUser('up-revoked', []);
    const hash = ((await ctx.rest.api.Certificate.list(rv.name)).data as { hash: string }[])[0].hash;
    await ctx.rest.api.Certificate.revoke(hash);
    await eventually(async () => ((await openWith(ctx, rv.identity)) === 200 ? false : true), { describe: 'the revoked certificate stops opening the API', timeoutMs: 30_000 });
    // 3. files with known content
    const files: SeededFile[] = [];
    for (const [label, size] of [['small', 4_096], ['large', 262_144]] as const) {
        const data = randomBytes(size);
        const name = `${ctx.uid(label)}.bin`;
        const content = await ctx.rest.api.Files.upload({ name, contentLength: data.length, contentType: 'application/octet-stream', keywords: ['upgrade-path'], creatorUid: ctx.uid(`${label}-creator`) }, data);
        files.push({ name, hash: content.Hash, sha256: sha256(data), size });
    }
    // 4. missions with CoT, a file, keywords, a description and a log entry
    const missions: SeededMission[] = [];
    for (const label of ['up-a', 'up-b']) {
        const description = `upgrade-path mission ${label}`;
        const { name, creatorUid } = await createMission(ctx, label, { description });
        const keywords = ['upgrade-path', label];
        await ctx.rest.api.Mission.setKeywords(name, keywords, undefined, creatorUid);
        const w = await connectWriter(ctx, label, { name, creatorUid });
        const uids = [ctx.uid(`${label}-1`), ctx.uid(`${label}-2`), ctx.uid(`${label}-3`)];
        for (const u of uids) w.sendTo(u);
        for (const u of uids) await waitForUid(ctx, name, u);
        const fileHashes = label === 'up-a' ? [files[0].hash] : [files[1].hash];
        await ctx.rest.api.Mission.attachContents(name, { hashes: fileHashes });
        const logText = `seed log entry of ${label}`;
        await ctx.rest.api.MissionLog.create(name, { dtg: new Date().toISOString(), content: logText, creatorUid, keywords: ['kw'] });
        await eventually(async () => ((await missionHashes(ctx, name)).includes(fileHashes[0]) ? true : false), { describe: `mission ${name} holds its file`, timeoutMs: 20_000 });
        missions.push({ name, creatorUid, description, keywords, uids: uids.sort(), fileHashes, logText });
    }
    // 5. a stored position report
    const cotUid = ctx.uid('up-pli');
    const callsign = 'UPGRADE';
    (await ctx.connectCot('up-pli')).sendEvent(cotUid, { callsign });
    await eventually(async () => { const r = await ctx.rest.raw('GET', `/Marti/api/cot/xml/${encodeURIComponent(cotUid)}`); return r.status === 200 && r.text.includes(callsign) ? true : false; }, { describe: 'the stored position report', timeoutMs: 15_000 });
    return {
        version: 1,
        stack,
        runId: ctx.runId,
        createdAt: new Date().toISOString(),
        seededOn: await serverVersion(ctx),
        takGroup,
        user: { name: user.name, password: user.password, cert: user.identity.cert, key: user.identity.key },
        revoked: { name: rv.name, cert: rv.identity.cert, key: rv.identity.key, hash },
        files,
        missions,
        cot: [{ uid: cotUid, callsign }],
    };
}

/** Check that what the seed put in survived the upgrade. Every check runs; the caller decides what a failure means. */
export async function verify(ctx: Context, m: Manifest, expectedVersion: string): Promise<Check[]> {
    const checks: Check[] = [];
    await check(checks, `the server runs ${expectedVersion}`, async () => {
        const v = await serverVersion(ctx);
        // the server reports e.g. 5.9-RELEASE-39-HEAD
        assert.ok(v === expectedVersion || v.startsWith(`${expectedVersion}-`), `the server reports ${v}`);
        assert.notEqual(v, m.seededOn, 'the version did not change since the seed');
        return `${m.seededOn} -> ${v}`;
    });
    for (const mission of m.missions) {
        await check(checks, `mission ${mission.name}: the CoT uids, the file, the description, the keywords and the log entry are still there`, async () => {
            const doc = (await ctx.rest.api.Mission.get(mission.name, { logs: true })) as unknown as MissionDoc;
            assert.equal(doc.description, mission.description, 'description changed');
            assert.deepEqual([...(doc.keywords ?? [])].sort(), [...mission.keywords].sort(), 'keywords changed');
            assert.deepEqual(await missionUids(ctx, mission.name), mission.uids, 'the CoT uids of the mission changed');
            assert.deepEqual(await missionHashes(ctx, mission.name), [...mission.fileHashes].sort(), 'the files of the mission changed');
            assert.ok((doc.logs ?? []).some((l) => l.content === mission.logText), 'the log entry is gone');
        });
    }
    for (const f of m.files) {
        await check(checks, `file ${f.name}: downloads with the same ${f.size} bytes`, async () => {
            const chunks: Buffer[] = [];
            for await (const c of (await ctx.rest.api.Files.download(f.hash)) as AsyncIterable<Buffer>) chunks.push(c);
            const data = Buffer.concat(chunks);
            assert.equal(data.length, f.size, `${data.length} bytes`);
            assert.equal(sha256(data), f.sha256, 'the content changed');
        });
    }
    await check(checks, `the certificate of ${m.user.name} (issued before the upgrade) opens the API and sees the same groups`, async () => {
        assert.equal(await openWith(ctx, m.user), 200, 'the API refused the certificate');
        const r = await Rest.connect(ctx.target, m.user);
        try {
            const res = await r.raw('GET', '/Marti/api/groups/all');
            assert.equal(res.status, 200);
            const seen = res.json<{ data: { name: string }[] }>().data.map((g) => g.name).sort();
            assert.deepEqual(seen, [m.takGroup], 'the groups changed');
        } finally {
            r.close();
        }
    });
    await check(checks, `the certificate of ${m.user.name} opens a CoT connection on the CoT port`, async () => {
        const c = await ctx.connectCot('upgrade-user', { name: m.user.name, cert: m.user.cert, key: m.user.key });
        c.sendEvent(ctx.uid('after-upgrade'), { callsign: 'AFTER' });
    });
    await check(checks, `the revoked certificate of ${m.revoked.name} is still refused by the API and by the CoT port`, async () => {
        const status = await openWith(ctx, m.revoked);
        assert.notEqual(status, 200, 'the API accepts the revoked certificate');
        await assert.rejects(ctx.connectCot('upgrade-revoked', { name: m.revoked.name, cert: m.revoked.cert, key: m.revoked.key }), 'the CoT port accepts the revoked certificate');
    });
    for (const c of m.cot) {
        await check(checks, `the stored position report ${c.uid} is still readable`, async () => {
            const r = await ctx.rest.raw('GET', `/Marti/api/cot/xml/${encodeURIComponent(c.uid)}`);
            assert.equal(r.status, 200, `status ${r.status}`);
            assert.ok(r.text.includes(c.callsign), 'the callsign is missing');
        });
    }
    return checks;
}
