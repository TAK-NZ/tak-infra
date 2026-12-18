/**
 * Compare what CloudTAK calls (coverage/cloudtak-calls.json) with what the scenarios called in a run.
 *
 *   npm run coverage -- --target dev-akl [--from <result file>] [--include-unused] [--report-only]
 *
 * Reads the coverage of the baseline run unless `--from` names a result file. Exit code 1 when a call
 * of CloudTAK has neither a scenario nor an entry in coverage/excluded.json.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeCoverage, staleExclusions, summarize, type Exclusion, type Manifest } from '../lib/coverage.ts';
import type { Recorded } from '../lib/recorder.ts';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (n: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const flag = (n: string): boolean => process.argv.includes(`--${n}`);

const target = arg('target') ?? 'dev-akl';
const from = arg('from') ?? join(here, '..', 'baseline', `${target}.json`);
const manifest = JSON.parse(readFileSync(join(here, 'cloudtak-calls.json'), 'utf8')) as Manifest;
const exFile = join(here, 'excluded.json');
const exclusions: Exclusion[] = existsSync(exFile) ? (JSON.parse(readFileSync(exFile, 'utf8')) as Exclusion[]) : [];
const run = JSON.parse(readFileSync(from, 'utf8')) as { coverage?: Recorded };
const recorded: Recorded = run.coverage ?? { sdk: {}, paths: {}, stream: [] };

const includeUnused = flag('include-unused');
const rows = computeCoverage(manifest, recorded, exclusions, includeUnused);
const stale = staleExclusions(manifest, exclusions);
const sum = summarize(rows);

console.log(`CloudTAK ${manifest.source.cloudtakCommit}, node-tak ${manifest.source.nodeTakVersion}; coverage from ${from}`);
for (const k of ['sdk', 'direct', 'stream', 'unused'] as const) {
    if (k === 'unused' && !includeUnused) continue;
    const s = sum[k];
    console.log(`${k.padEnd(7)} ${String(s.covered).padStart(3)} covered, ${String(s.excluded).padStart(3)} excluded, ${String(s.missing).padStart(3)} missing  (of ${s.total})`);
}
const missing = rows.filter((r) => r.status === 'missing');
if (missing.length > 0 && !flag('quiet')) {
    console.log('\nMISSING (no scenario calls it, and no exclusion):');
    for (const k of ['sdk', 'direct', 'stream', 'unused'] as const) {
        const ids = missing.filter((r) => r.kind === k).map((r) => r.id);
        if (ids.length) console.log(`  ${k}: ${ids.join(' ')}`);
    }
}
if (stale.length > 0) console.log(`\nSTALE exclusions (not in the manifest any more): ${stale.join(' ')}`);
process.exit(flag('report-only') ? 0 : (missing.length > 0 || stale.length > 0 ? 1 : 0));
