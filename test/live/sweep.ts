/**
 * Remove what a failed run left behind: missions named `test-scenario-<run>-...` older than the
 * given age (default 1 hour, so a run that is still going is not touched).
 *
 *   npm run sweep -- --target dev-akl [--min-age-minutes 60] [--dry-run]
 */
import { callerAccount } from './lib/aws.ts';
import { loadAdminIdentity } from './lib/identity.ts';
import { isScenarioMission, runIdOf, runIdToDate } from './lib/names.ts';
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
const rest = await Rest.connect(target, await loadAdminIdentity(target));
// defaultRole and passwordProtected make the list include every mission the admin can see
const list = await rest.api.Mission.list({ passwordProtected: true, defaultRole: true });
let removed = 0;
for (const m of list.data) {
    if (!isScenarioMission(m.name)) continue;
    const run = runIdOf(m.name);
    const started = run ? runIdToDate(run) : undefined;
    if (started && Date.now() - started.getTime() < minAgeMs) { console.log(`skip (too new): ${m.name}`); continue; }
    console.log(`${dry ? 'would delete' : 'delete'}: ${m.name}`);
    if (!dry) { await rest.api.Mission.delete(m.name, { creatorUid: m.creatorUid ?? undefined }); removed++; }
}
console.log(`${dry ? 'dry run: nothing deleted' : `deleted ${removed} mission(s)`}`);
rest.close();
