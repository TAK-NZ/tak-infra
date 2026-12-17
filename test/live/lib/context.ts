import { callerAccount } from './aws.ts';
import { Cleanup } from './cleanup.ts';
import { CotClient } from './cot-client.ts';
import { loadAdminIdentity, type Identity } from './identity.ts';
import { missionName, newRunId, uid } from './names.ts';
import { flushOnExit } from './recorder.ts';
import { Rest } from './rest.ts';
import { loadTarget, type Target } from './targets.ts';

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
    return {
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
        async close() {
            for (const c of clients) c.close();
            try {
                await cleanup.runOrThrow();
            } finally {
                rest.close();
            }
        },
    };
}
