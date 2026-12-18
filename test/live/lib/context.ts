import { callerAccount } from './aws.ts';
import { Authentik, type AkGroup, type AkUser } from './authentik.ts';
import { Cleanup } from './cleanup.ts';
import { CotClient } from './cot-client.ts';
import { enrollUser, EnrollmentRefused } from './enrollment.ts';
import { loadAdminIdentity, type Identity } from './identity.ts';
import { groupName, missionName, newRunId, takGroupName, uid, userName } from './names.ts';
import { flushOnExit } from './recorder.ts';
import { Rest } from './rest.ts';
import { loadTarget, type Target } from './targets.ts';
import { eventually } from './wait.ts';

/** Longest wait for a group change to reach TAK Server: the 5 minute refresh of the LDAP outpost plus margin. */
export const GROUP_PROPAGATION_MS = 7 * 60_000;

/** A user made for a run: an Authentik service account, in some groups, with an enrolled certificate. */
export interface TestUser {
    /** Authentik user name, and the common name of the certificate. */
    name: string;
    password: string;
    akUser: AkUser;
    identity: Identity;
    /** The Authentik groups the user was created in or added to. */
    groups: AkGroup[];
}

/**
 * What a scenario file gets: the target, the admin identity, a REST client, CoT clients that are
 * closed afterwards, and a cleanup list. `run.ts` sets LIVE_TARGET and LIVE_RUN_ID; a scenario file
 * started by hand needs LIVE_TARGET (the run id is made up).
 */
export interface Context {
    target: Target;
    runId: string;
    admin: Identity;
    rest: Rest;
    cleanup: Cleanup;
    /** A name for a mission this run creates. All of them start with `test-scenario-`. */
    missionName(label: string): string;
    /** A CoT uid for this run. All of them start with `zz-scenario-`. */
    uid(label: string): string;
    /** Connect a CoT client on 8089. With no identity the admin certificate is used. It is closed in `close()`. */
    connectCot(name: string, identity?: Identity): Promise<CotClient>;
    /** The Authentik API, with the token from Secrets Manager. */
    authentik(): Promise<Authentik>;
    /**
     * Make a TAK group (an Authentik group `tak_zz-scenario-<run>-<label>`; TAK sees `zz-scenario-<run>-<label>`).
     * Deleted in the cleanup. The same label gives the same group within the run.
     */
    group(label: string): Promise<AkGroup>;
    /** The name TAK Server shows for a group made with `group()`. */
    takGroup(group: AkGroup): string;
    /**
     * Make a user in the given groups (labels) and enrol a certificate for it through the LDAP route of
     * port 8446. The user and the groups are deleted in the cleanup; the certificate is not revoked.
     */
    createUser(label: string, groupLabels?: string[]): Promise<TestUser>;
    /** Put an existing user into a group, or take it out. */
    addToGroup(user: TestUser, group: AkGroup): Promise<void>;
    removeFromGroup(user: TestUser, group: AkGroup): Promise<void>;
    /** REST access with the certificate of a user (closed with the context). */
    restAs(user: TestUser): Promise<Rest>;
    /** The names of the TAK groups the user's certificate sees on `/Marti/api/groups/all`. */
    groupsSeenBy(user: TestUser): Promise<string[]>;
    /**
     * Wait until the user sees exactly these TAK groups. A change of group membership in Authentik reaches
     * TAK Server only when the LDAP outpost refreshes its cache, which it does every 5 minutes (it logs
     * "Update providers"), so the default wait is 7 minutes. A scenario that changes membership should make
     * all its changes first and then wait once.
     */
    waitForGroups(user: TestUser, expected: string[], timeoutMs?: number): Promise<void>;
    /** Close clients, then run the cleanup steps. Throws when a cleanup step failed. */
    close(): Promise<void>;
}

export async function getContext(): Promise<Context> {
    const targetName = process.env.LIVE_TARGET;
    if (!targetName) throw new Error('LIVE_TARGET is not set; start the suite with `npm run live -- --target dev-akl`');
    const target = loadTarget(targetName);
    const account = await callerAccount(target);
    if (account !== target.awsAccountId) {
        throw new Error(`AWS profile ${target.awsProfile} is account ${account}, the target ${target.name} is ${target.awsAccountId}`);
    }
    flushOnExit();
    const runId = process.env.LIVE_RUN_ID ?? newRunId();
    const admin = await loadAdminIdentity(target);
    const rest = await Rest.connect(target, admin);
    const cleanup = new Cleanup();
    const clients: CotClient[] = [];
    const extraRest: Rest[] = [];
    let ak: Authentik | undefined;
    const groups = new Map<string, AkGroup>();
    const getAk = async (): Promise<Authentik> => (ak ??= await Authentik.connect(target));
    const ctx: Context = {
        target,
        runId,
        admin,
        rest,
        cleanup,
        missionName: (label) => missionName(runId, label),
        uid: (label) => uid(runId, label),
        async connectCot(name, identity = admin) {
            const c = await CotClient.connect(name, target, identity);
            clients.push(c);
            return c;
        },
        authentik: getAk,
        async group(label) {
            const existing = groups.get(label);
            if (existing) return existing;
            const a = await getAk();
            const g = await a.createGroup(groupName(runId, label));
            groups.set(label, g);
            cleanup.add(`delete Authentik group ${g.name}`, () => a.deleteGroup(g));
            return g;
        },
        takGroup: (g) => takGroupName(g.name),
        async createUser(label, groupLabels = []) {
            const a = await getAk();
            const name = userName(runId, label);
            const password = Authentik.newPassword();
            const akUser = await a.createServiceUser(name, password);
            cleanup.add(`delete Authentik user ${name}`, () => a.deleteUser(akUser));
            const userGroups: AkGroup[] = [];
            for (const gl of groupLabels) {
                const g = await ctx.group(gl);
                await a.addUserToGroup(g, akUser);
                userGroups.push(g);
            }
            // the LDAP outpost may need a moment to know a user that was just made
            const identity = await eventually(async () => {
                try {
                    return await enrollUser(target, name, password);
                } catch (e) {
                    if (e instanceof EnrollmentRefused) return false;
                    throw e;
                }
            }, { describe: `enrolment of ${name} through the LDAP route of port ${target.ports.enroll}`, timeoutMs: 60_000, intervalMs: 2_000 });
            return { name, password, akUser, identity, groups: userGroups };
        },
        async addToGroup(user, group) {
            await (await getAk()).addUserToGroup(group, user.akUser);
            user.groups.push(group);
        },
        async removeFromGroup(user, group) {
            await (await getAk()).removeUserFromGroup(group, user.akUser);
            user.groups.splice(user.groups.findIndex((g) => g.pk === group.pk), 1);
        },
        async restAs(user) {
            const r = await Rest.connect(target, user.identity);
            extraRest.push(r);
            return r;
        },
        async groupsSeenBy(user) {
            const r = await ctx.restAs(user);
            const res = await r.raw('GET', '/Marti/api/groups/all');
            if (res.status !== 200) throw new Error(`groups/all answered ${res.status} for ${user.name}`);
            return res.json<{ data: { name: string }[] }>().data.map((g) => g.name).sort();
        },
        async waitForGroups(user, expected, timeoutMs = GROUP_PROPAGATION_MS) {
            const want = [...expected].sort();
            await eventually(async () => {
                const seen = await ctx.groupsSeenBy(user);
                return JSON.stringify(seen) === JSON.stringify(want) ? seen : false;
            }, { describe: `${user.name} sees exactly the TAK groups ${want.join(', ') || '(none)'} (Authentik group changes reach TAK Server when the LDAP outpost refreshes, every 5 minutes)`, timeoutMs, intervalMs: 5_000 });
        },
        async close() {
            for (const c of clients) c.close();
            try {
                await cleanup.runOrThrow();
            } finally {
                for (const r of extraRest) r.close();
                rest.close();
            }
        },
    };
    return ctx;
}
