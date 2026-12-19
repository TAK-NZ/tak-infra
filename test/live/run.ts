/**
 * Run the live scenarios against a target and compare with the baseline.
 *
 *   npm run live -- --target dev-akl [--files smoke] [--baseline path] [--write-baseline] [--no-baseline]
 *
 * Exit code 1 when a scenario that passed in the baseline fails, or a scenario that is not in the
 * baseline fails. Not part of `npm test` and not run by CI.
 */
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { callerAccount } from './lib/aws.ts';
import { captureConfig, checkConfigService } from './lib/capture.ts';
import { loadAdminIdentity } from './lib/identity.ts';
import { newRunId } from './lib/names.ts';
import { merge, type Recorded } from './lib/recorder.ts';
import { compare, formatComparison, isFailure, type Known, type RunResult, type ScenarioResult } from './lib/report.ts';
import { Rest } from './lib/rest.ts';
import { loadTarget } from './lib/targets.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

const targetName = arg('target');
if (!targetName) {
    console.error('usage: npm run live -- --target <name> [--files <substring>] [--baseline <file>] [--write-baseline] [--no-baseline]');
    process.exit(2);
}

const target = loadTarget(targetName); // refuses a target that is not on the allow-list
const account = await callerAccount(target);
if (account !== target.awsAccountId) {
    console.error(`refused: AWS profile ${target.awsProfile} is account ${account}, target ${target.name} is ${target.awsAccountId}`);
    process.exit(2);
}

const runId = newRunId();
process.env.LIVE_TARGET = target.name;
process.env.LIVE_RUN_ID = runId;
const covDir = join(here, 'results', `.coverage-${runId}`);
process.env.LIVE_COVERAGE_DIR = covDir;

console.log(`run ${runId} against ${target.name} (${target.host})`);
const startedAt = new Date().toISOString();
const admin = await loadAdminIdentity(target);
const rest = await Rest.connect(target, admin);
const config = await captureConfig(target, rest);
const configCheck = await checkConfigService(rest);
console.log(configCheck.ok ? configCheck.message : `WARNING: ${configCheck.message}`);
if (!configCheck.ok && flag('require-healthy')) { console.error('refused: --require-healthy and the config service is not healthy'); process.exit(2); }
rest.close();
console.log(`TAK Server ${config.takServer.version}, ${config.clusterMode ? 'cluster' : 'single node'}, ${config.nodeIdsSeen.length} node id(s) seen, image ${config.image}`);

const filter = arg('files');
const scenarioDir = join(here, 'scenarios');
const files = readdirSync(scenarioDir)
    .filter((f) => f.endsWith('.scenario.ts') && (!filter || f.includes(filter)))
    .map((f) => join(scenarioDir, f));
if (files.length === 0) {
    console.error('no scenario files match');
    process.exit(2);
}

const results: ScenarioResult[] = [];
const stream = run({ files, concurrency: 1, timeout: 900_000, execArgv: ['--import', 'tsx'] });
// a scenario that calls t.skip() at run time ends as a pass event that carries `skip`
stream.on('test:pass', (e) => record(e, (e as { skip?: unknown }).skip ? 'skip' : 'pass'));
stream.on('test:fail', (e) => record(e, 'fail'));
stream.on('test:skip', (e) => record(e, 'skip'));

interface TestEvent {
    skip?: unknown;
    name: string;
    file?: string;
    details: { type?: string; duration_ms: number; error?: { message?: string; cause?: { message?: string } } };
}

function record(e: TestEvent, outcome: ScenarioResult['outcome']): void {
    if (e.details.type === 'suite') return;
    const err = e.details.error?.cause?.message ?? e.details.error?.message;
    results.push({
        name: `${basename(e.file ?? 'unknown').replace(/\.scenario\.ts$/, '')}::${e.name}`,
        outcome,
        durationMs: Math.round(e.details.duration_ms),
        ...(err ? { error: err.split('\n').slice(0, 4).join(' | ').slice(0, 600) } : {}),
    });
}

await new Promise<void>((resolve) => {
    stream.compose(spec).pipe(process.stdout);
    stream.on('end', resolve);
    stream.on('close', resolve);
});

// merge what each scenario process recorded, then remove those small files
const covFiles = existsSync(covDir) ? readdirSync(covDir).filter((f) => f.endsWith('.json')) : [];
const coverage = merge(covFiles.map((f) => JSON.parse(readFileSync(join(covDir, f), 'utf8')) as Recorded));
for (const f of covFiles) unlinkSync(join(covDir, f));

const result: RunResult = { runId, startedAt, finishedAt: new Date().toISOString(), config, results: results.sort((a, b) => a.name.localeCompare(b.name)), coverage };
mkdirSync(join(here, 'results'), { recursive: true });
const outFile = join(here, 'results', `${target.name}-${runId}.json`);
writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
console.log(`\nresult file: ${outFile}`);

const baselineFile = arg('baseline') ?? join(here, 'baseline', `${target.name}.json`);
const knownFile = join(here, 'baseline', 'known-failing.json');
const known: Known[] = existsSync(knownFile) ? (JSON.parse(readFileSync(knownFile, 'utf8')) as Known[]) : [];

if (flag('write-baseline')) {
    writeFileSync(baselineFile, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`baseline written: ${baselineFile}`);
}

const baseline: RunResult | undefined = !flag('no-baseline') && existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, 'utf8')) as RunResult) : undefined;
if (!baseline && !flag('no-baseline')) console.log('no baseline yet; every scenario counts as new');
const cmp = compare(flag('write-baseline') ? undefined : baseline, result, known);
console.log(`\n${formatComparison(cmp)}`);
const failed = results.filter((r) => r.outcome === 'fail').length;
console.log(`\n${results.length} scenario(s): ${results.filter((r) => r.outcome === 'pass').length} passed, ${failed} failed, ${results.filter((r) => r.outcome === 'skip').length} skipped`);
process.exit(flag('write-baseline') ? (failed > 0 ? 1 : 0) : (isFailure(cmp) ? 1 : 0));
