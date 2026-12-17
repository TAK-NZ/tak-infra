/**
 * Helpers for Data Sync scenarios. They exist because of how TAK Server behaves:
 *  - what a mission holds is read from `uids[].data` of the mission, never by looking for the creator's uid in the JSON
 *    (the creator uid is in the mission document anyway);
 *  - an add by CoT uid, by Mission Package or by `<marti><dest>` shows up a few seconds after the call, so every check waits;
 *  - roles can only be set on a mission that was created with a `defaultRole`.
 */
import type { Context } from './context.ts';
import { eventually } from './wait.ts';

export interface MissionDoc {
    name: string;
    guid: string;
    uids?: { data: string }[];
    contents?: { data?: { hash?: string; name?: string } }[];
    groups?: string[];
    defaultRole?: { type: string };
    keywords?: string[];
    description?: string;
    logs?: { id: string; content: string }[];
    token?: string;
}

/** True for the errors of a mission that no longer exists (404 not found, 410 gone). */
export function isGone(e: unknown): boolean {
    const status = (e as { status?: number })?.status;
    return status === 404 || status === 410;
}

/** The CoT uids a mission holds. */
export async function missionUids(ctx: Context, name: string): Promise<string[]> {
    const m = (await ctx.rest.api.Mission.get(name, {})) as unknown as MissionDoc;
    return (m.uids ?? []).map((u) => u.data).sort();
}

/** Hashes of the files a mission holds. */
export async function missionHashes(ctx: Context, name: string): Promise<string[]> {
    const m = (await ctx.rest.api.Mission.get(name, {})) as unknown as MissionDoc;
    return (m.contents ?? []).map((c) => c.data?.hash ?? '').filter(Boolean).sort();
}

/** The client uids subscribed to a mission. The SDK declares the wrong type for this call; the server returns a list of uids. */
export async function subscribers(ctx: Context, name: string): Promise<string[]> {
    const r = (await ctx.rest.api.Mission.subscriptions(name)) as unknown as { data: string[] };
    return [...r.data].sort();
}

/**
 * A CoT client that Data Sync accepts writes from. TAK Server ties `<marti><dest mission>` to the client uid of the
 * connection: the client has to announce its uid with a position report after it connects, and that uid has to be
 * subscribed to the mission (or be its creator). Without the announcement, or without the subscription, the CoT is
 * stored and delivered, and not added to the mission, with no error. ATAK and CloudTAK announce themselves at once.
 */
export async function connectWriter(ctx: Context, label: string, mission: { name: string; creatorUid?: string }, opts: { subscribe?: boolean; announce?: boolean } = {}): Promise<{ client: import('./cot-client.ts').CotClient; clientUid: string; sendTo: (uid: string, extra?: { type?: string; callsign?: string }) => void }> {
    const client = await ctx.connectCot(`writer-${label}`);
    const clientUid = mission.creatorUid ?? ctx.uid(`writer-${label}`);
    if (opts.subscribe !== false && clientUid !== mission.creatorUid) await ctx.rest.api.Mission.subscribe(mission.name, { uid: clientUid });
    if (opts.announce !== false) {
        client.sendEvent(clientUid, { callsign: `W-${label}`.toUpperCase() });
        await new Promise((r) => setTimeout(r, 2_000));
    }
    return { client, clientUid, sendTo: (uid, extra = {}) => client.sendEvent(uid, { type: extra.type ?? 'a-u-G', callsign: extra.callsign ?? uid, detail: `<marti><dest mission="${mission.name}"/></marti>` }) };
}

/** Wait until the mission holds the uid. */
export function waitForUid(ctx: Context, name: string, uid: string, timeoutMs = 20_000): Promise<string[]> {
    return eventually(async () => {
        const uids = await missionUids(ctx, name);
        return uids.includes(uid) ? uids : false;
    }, { describe: `mission ${name} holds the CoT uid ${uid}`, timeoutMs, intervalMs: 500 });
}

export function waitForUidGone(ctx: Context, name: string, uid: string, timeoutMs = 20_000): Promise<string[]> {
    return eventually(async () => {
        const uids = await missionUids(ctx, name);
        return uids.includes(uid) ? false : uids;
    }, { describe: `mission ${name} no longer holds the CoT uid ${uid}`, timeoutMs, intervalMs: 500 });
}

/**
 * Create a mission that the cleanup deletes. It gets a default role (MISSION_SUBSCRIBER), as CloudTAK's missions do,
 * so that roles can be set on it. The creator uid is returned with it.
 */
export async function createMission(ctx: Context, label: string, extra: { defaultRole?: string; description?: string; password?: string } = {}): Promise<{ name: string; creatorUid: string; mission: MissionDoc }> {
    const name = ctx.missionName(label);
    const creatorUid = ctx.uid(`${label}-creator`);
    const mission = (await ctx.rest.api.Mission.create({ name, creatorUid, defaultRole: extra.defaultRole ?? 'MISSION_SUBSCRIBER', description: extra.description, password: extra.password })) as unknown as MissionDoc;
    ctx.cleanup.add(`delete mission ${name}`, async () => {
        try {
            await ctx.rest.api.Mission.delete(name, { creatorUid });
        } catch (e) {
            // a scenario that deleted its own mission has nothing left to clean
            if (!isGone(e)) throw e;
        }
    });
    return { name, creatorUid, mission };
}

/** A small valid zip (stored, no compression) with the given entries, built in memory. */
export function zip(entries: { name: string; data: Buffer | string }[]): Buffer {
    const crcTable = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
    const crc32 = (b: Buffer): number => { let c = -1; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
    const local: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const e of entries) {
        const name = Buffer.from(e.name);
        const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
        const crc = crc32(data);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8); lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12);
        lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
        local.push(lh, name, data);
        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14);
        ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
        central.push(ch, name);
        offset += 30 + name.length + data.length;
    }
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, cd, end]);
}
