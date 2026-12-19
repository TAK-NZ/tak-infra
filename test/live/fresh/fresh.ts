/**
 * Build a one-off TAK stack in the Dev account, run the live suite against it, and tear it down (tak-infra#270).
 *
 *   npm run fresh -- plan --stack Fresh1 --mode single
 *   npm run fresh -- up   --stack Fresh1 --mode cluster --tak-infra-ref pull/123/head
 *   npm run fresh -- test --stack Fresh1 [--files smoke]
 *   npm run fresh -- down --stack Fresh1 [--delete-zone] [--no-cleanup]   (destroy, then clean up what the destroy leaves behind)
 *   npm run fresh -- run  --stack Fresh1 --mode single      (up, test, then down even when the test fails; --keep skips the down)
 *   npm run fresh -- upgrade --stack Upg1 --mode single --from-ref 55a3763 --to-ref main --to-version 5.9-RELEASE-39
 *       (up on the old ref, seed data, redeploy on the new ref, check that the data survived, run the suite; the stack stays up: run `down`)
 *   npm run fresh -- seed|verify --stack Upg1 [--to-version <v>]   (the data steps alone, against a stack that is up)
 *
 * Needs the TAK-NZ/tak-deploy checkout (--tak-deploy, or TAK_DEPLOY, or ../tak-deploy next to this repository) and a
 * directory with the TAK Server zip (--deploy-dir or TAK_FRESH_DIR) that tak-deploy also clones the layers into.
 * AWS_PROFILE must be the Dev account. The region defaults to ap-southeast-2 (not the Dev stack's ap-southeast-6, see plan.ts). The destroy runs `cdk destroy`, which some agent shells refuse; run `down` yourself.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_ACCOUNT, deployEnv, PARENT_ZONE, regionOf, residueScript, TAKSERVER_ENV, targetFor, targetName, validateStack, zoneName, type Mode, type Plan } from './plan.ts';

const here = dirname(fileURLToPath(import.meta.url));
const liveDir = resolve(here, '..');
const repoRoot = resolve(liveDir, '..', '..');

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);
const command = process.argv[2];

function usage(): never {
    console.error('usage: npm run fresh -- <plan|up|test|down|run|seed|verify|upgrade> --stack <Name> [--mode single|cluster] [--region <region>] [--tak-infra-ref <ref>] [--deploy-dir <dir>] [--tak-deploy <path>] [--files <substring>] [--keep] [--delete-zone] [--no-cleanup]');
    process.exit(2);
}
if (!['plan', 'up', 'test', 'down', 'run', 'seed', 'verify', 'upgrade'].includes(command ?? '')) usage();
const stack = arg('stack');
if (!stack) usage();
validateStack(stack);
const mode = (arg('mode') ?? 'single') as Mode;
if (mode !== 'single' && mode !== 'cluster') usage();
const fromRef = arg('from-ref');
const toRef = arg('to-ref') ?? 'main';
const toVersion = arg('to-version');
if (command === 'upgrade' && (!fromRef || !toVersion)) { console.error('upgrade needs --from-ref <ref of the previous version> and --to-version <version it must report, e.g. 5.9-RELEASE-39>; --to-ref defaults to main'); process.exit(2); }
const plan: Plan = { stack, mode, takInfraRef: (command === 'upgrade' ? fromRef : arg('tak-infra-ref')) ?? 'main', adminEmail: arg('admin-email') ?? 'admin@tak.nz', region: arg('region') };

const deployDir = arg('deploy-dir') ?? process.env.TAK_FRESH_DIR;
// next to this repository, or next to it when this is a worktree under .worktrees/
const siblingCandidates = [join(repoRoot, '..', 'tak-deploy', 'deployAllLayers'), join(repoRoot, '..', '..', '..', 'tak-deploy', 'deployAllLayers')];
const takDeploy = resolve(arg('tak-deploy') ?? process.env.TAK_DEPLOY ?? siblingCandidates.find((c) => existsSync(c)) ?? siblingCandidates[0]);

function sh(file: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; capture?: boolean } = {}): { status: number; stdout: string } {
    const r = spawnSync(file, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, encoding: 'utf8', stdio: opts.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
    return { status: r.status ?? 1, stdout: r.stdout ?? '' };
}
const aws = (args: string[]): string => {
    const r = sh('aws', [...args, '--region', regionOf(plan)], { capture: true });
    if (r.status !== 0) throw new Error(`aws ${args.slice(0, 2).join(' ')} failed`);
    return r.stdout.trim();
};

function requireDeployFiles(): string {
    if (!deployDir) throw new Error('set --deploy-dir or TAK_FRESH_DIR to the directory that holds the TAK Server zip');
    if (!existsSync(takDeploy)) throw new Error(`tak-deploy script not found at ${takDeploy} (set --tak-deploy or TAK_DEPLOY)`);
    return resolve(deployDir);
}

function checkAccount(): void {
    const account = aws(['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']);
    if (account !== DEV_ACCOUNT) throw new Error(`AWS_PROFILE is account ${account}; one-off stacks are built in the Dev account ${DEV_ACCOUNT} only`);
}

/** The sub-zone of the stack, delegated from the Dev zone. BaseInfra looks the zone up, so it has to exist first. */
function ensureZone(): void {
    const zone = zoneName(plan);
    const found = aws(['route53', 'list-hosted-zones-by-name', '--dns-name', zone, '--query', `HostedZones[?Name=='${zone}.'].Id | [0]`, '--output', 'text']);
    let id = found === 'None' ? '' : found;
    if (!id) {
        id = aws(['route53', 'create-hosted-zone', '--name', zone, '--caller-reference', `${plan.stack}-${Date.now()}`, '--query', 'HostedZone.Id', '--output', 'text']);
        console.log(`created zone ${zone} (${id})`);
    }
    const ns = aws(['route53', 'get-hosted-zone', '--id', id, '--query', 'DelegationSet.NameServers', '--output', 'text']).split(/\s+/).filter(Boolean);
    const parent = aws(['route53', 'list-hosted-zones-by-name', '--dns-name', PARENT_ZONE, '--query', `HostedZones[?Name=='${PARENT_ZONE}.'].Id | [0]`, '--output', 'text']);
    if (!parent || parent === 'None') throw new Error(`the zone ${PARENT_ZONE} is not in this account`);
    const change = { Changes: [{ Action: 'UPSERT', ResourceRecordSet: { Name: `${zone}.`, Type: 'NS', TTL: 300, ResourceRecords: ns.map((n) => ({ Value: n })) } }] };
    aws(['route53', 'change-resource-record-sets', '--hosted-zone-id', parent, '--change-batch', JSON.stringify(change)]);
    console.log(`delegated ${zone} from ${PARENT_ZONE}`);
}

function up(): void {
    const dir = requireDeployFiles();
    checkAccount();
    const started = Date.now();
    ensureZone();
    // the same Test-aligned TAK settings as Dev (tak-infra#270, drift)
    writeFileSync(join(dir, 'takserver-config.env'), TAKSERVER_ENV);
    const r = sh('bash', [takDeploy, '--r53ZoneName', zoneName(plan)], { cwd: dir, env: deployEnv(plan) });
    if (r.status !== 0) throw new Error(`deployAllLayers failed with exit code ${r.status}`);
    writeFileSync(join(liveDir, 'targets', `${targetName(plan)}.json`), `${JSON.stringify(targetFor(plan), null, 2)}\n`);
    console.log(`stack ${plan.stack} is up after ${Math.round((Date.now() - started) / 60000)} minutes; target ${targetName(plan)} written`);
}

/** Deploy the layers again with another tak-infra ref: an in-place upgrade with the change that is used for real. */
function redeploy(ref: string): void {
    const dir = requireDeployFiles();
    const started = Date.now();
    writeFileSync(join(dir, 'takserver-config.env'), TAKSERVER_ENV);
    const r = sh('bash', [takDeploy, '--r53ZoneName', zoneName(plan)], { cwd: dir, env: deployEnv({ ...plan, takInfraRef: ref }) });
    if (r.status !== 0) throw new Error(`deployAllLayers (tak-infra ${ref}) failed with exit code ${r.status}`);
    console.log(`redeployed with tak-infra ${ref} in ${Math.round((Date.now() - started) / 60000)} minutes`);
}
const manifestFile = join(liveDir, 'results', `upgrade-${plan.stack.toLowerCase()}-manifest.json`);
/** The seed and verify steps run as their own process, with the harness context of the stack's target. */
function dataStep(kind: 'seed' | 'verify'): number {
    const args = kind === 'seed' ? ['seed', '--stack', plan.stack] : ['verify', '--expect', toVersion ?? ''];
    if (kind === 'verify' && !toVersion) { console.error('verify needs --to-version <version the stack must report>'); return 2; }
    return sh('npx', ['tsx', 'fresh/upgrade-run.ts', ...args, '--manifest', manifestFile], { cwd: liveDir, env: { LIVE_TARGET: targetName(plan) } }).status;
}
/** Up on the old ref, seed, redeploy on the new ref, verify, then the suite. The stack stays up. */
function upgrade(): number {
    up();
    if (dataStep('seed') !== 0) { console.error('the seed failed; the stack is still up'); return 1; }
    redeploy(toRef);
    const verified = dataStep('verify');
    const suite = test();
    return verified !== 0 || suite !== 0 ? 1 : 0;
}
function test(): number {
    const filesArg = arg('files') ? ['--files', arg('files')!] : [];
    // compare with the Dev baseline: the differences in outcome and in configuration are the point of the run
    return sh('npx', ['tsx', 'run.ts', '--target', targetName(plan), '--require-healthy', '--baseline', 'baseline/dev-akl.json', ...filesArg], { cwd: liveDir }).status;
}

function down(): void {
    const dir = requireDeployFiles();
    const r = sh('bash', [takDeploy, '--destroy'], { cwd: dir, env: deployEnv(plan) });
    if (r.status !== 0) {
        console.error(`deployAllLayers --destroy failed with exit code ${r.status}; fix it and run \`down\` again (the clean-up of what a destroy leaves behind runs only after a successful destroy)`);
        process.exit(1);
    }
    // what the destroy leaves behind: retained secrets and CA keys, the CloudTrail bucket, log groups (and the zone with --delete-zone)
    const file = join(liveDir, 'results', `fresh-${plan.stack.toLowerCase()}-cleanup.sh`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, residueScript(plan, { deleteZone: flag('delete-zone') }), { mode: 0o755 });
    if (flag('no-cleanup')) {
        console.log(`\n--no-cleanup: the clean-up script is at ${file}; run it yourself`);
        return;
    }
    const c = sh('bash', [file]);
    if (c.status !== 0) { console.error(`the clean-up script failed (exit ${c.status}); it is at ${file}`); process.exit(1); }
}

if (command === 'plan') {
    console.log(JSON.stringify({ plan, zone: zoneName(plan), target: targetFor(plan), takDeployEnv: deployEnv(plan), takDeploy, deployDir }, null, 2));
    console.log('\nclean-up script that `down` runs after the destroy:\n' + residueScript(plan, { deleteZone: flag('delete-zone') }));
} else if (command === 'up') {
    up();
} else if (command === 'seed' || command === 'verify') {
    process.exit(dataStep(command));
} else if (command === 'upgrade') {
    process.exit(upgrade());
} else if (command === 'test') {
    process.exit(test());
} else if (command === 'down') {
    down();
} else {
    let code = 1;
    try {
        up();
        code = test();
    } finally {
        if (!flag('keep')) down(); else console.log(`--keep: the stack ${plan.stack} is still up; \`npm run fresh -- down --stack ${plan.stack}\` removes it`);
    }
    process.exit(code);
}
