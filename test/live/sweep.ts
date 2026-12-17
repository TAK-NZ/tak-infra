/**
 * Remove what a failed run left behind, older than the given age (default 1 hour, so a run that is
 * still going is not touched):
 *   - TAK missions named `test-scenario-<run>-...`
 *   - Authentik users `zz-scenario-<run>-...` and groups `tak_zz-scenario-<run>-...`
 *   - injectors and video connections whose uid starts with `zz-scenario-`
 * Certificates issued to the users are not revoked; they expire with their validity.
 *
 *   npm run sweep -- --target dev-akl [--min-age-minutes 60] [--dry-run]
 */
import { callerAccount } from './lib/aws.ts';
import { Authentik } from './lib/authentik.ts';
import { loadAdminIdentity } from './lib/identity.ts';
import { isScenarioMission, isScenarioUid, runIdOf, runIdToDate } from './lib/names.ts';
import { Rest } from './lib/rest.ts';
import { loadTarget } from './lib/targets.ts';

const arg = (n: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const targetName = arg('target');
if (!targetName) { console.error('usage: npm run sweep -- --target <name> [--min-age-minutes 60] [--dry-run]'); process.exit(2); }
const dry = process.argv.includes('--dry-run');
const minAgeMs = Number(arg('min-age-minutes') ?? '60') * 60_000;

const target = loadTarget(targetName);
const account = await callerAccount(target);
if (account !== target.awsAccountId) { console.error(`refused: AWS account ${account} is not ${target.awsAccountId}`); process.exit(2); }

/** True when the name belongs to a run that is too recent to be a leftover. */
function tooNew(name: string): boolean {
    const run = runIdOf(name);
    const started = run ? runIdToDate(run) : undefined;
    return started !== undefined && Date.now() - started.getTime() < minAgeMs;
}

let removed = 0;
const act = async (what: string, name: string, fn: () => Promise<void>): Promise<void> => {
    if (tooNew(name)) { console.log(`skip (too new): ${what} ${name}`); return; }
    console.log(`${dry ? 'would delete' : 'delete'}: ${what} ${name}`);
    if (!dry) { await fn(); removed++; }
};

const rest = await Rest.connect(target, await loadAdminIdentity(target));
// defaultRole and passwordProtected make the list include every mission the admin can see
const missions = await rest.api.Mission.list({ passwordProtected: true, defaultRole: true });
for (const m of missions.data) {
    if (isScenarioMission(m.name)) await act('mission', m.name, async () => { await rest.api.Mission.delete(m.name, { creatorUid: m.creatorUid ?? undefined }); });
}
const injectors = (await rest.api.Injectors.list()).data as { uid: string; toInject: string }[];
for (const i of injectors) {
    if (isScenarioUid(i.uid)) await act('injector', i.uid, async () => { // the list shows the text as an element (`<text/>`); delete wants the text it was created with, and answers 500 for the element
        await rest.api.Injectors.delete({ uid: i.uid, toInject: i.toInject.replace(/^<|\/>$/g, '') }); });
}
const videos = (await rest.api.Video.list({})).videoConnections as { uuid: string }[];
for (const v of videos) {
    if (isScenarioUid(v.uuid)) await act('video connection', v.uuid, async () => { await rest.api.Video.delete(v.uuid); });
}
rest.close();

const ak = await Authentik.connect(target);
for (const u of await ak.listScenarioUsers()) await act('Authentik user', u.username, () => ak.deleteUser(u));
for (const g of await ak.listScenarioGroups()) await act('Authentik group', g.name, () => ak.deleteGroup(g));
console.log(dry ? 'dry run: nothing deleted' : `deleted ${removed} object(s)`);
