/**
 * Runs the data side of an upgrade-path run against a target. Started by `fresh.ts`; can be started by hand:
 *
 *   LIVE_TARGET=fresh-upg1 tsx fresh/upgrade-run.ts seed   --stack Upg1 --manifest results/upgrade-upg1-manifest.json
 *   LIVE_TARGET=fresh-upg1 tsx fresh/upgrade-run.ts verify --expect 5.9-RELEASE-39 --manifest results/upgrade-upg1-manifest.json
 *
 * `seed` leaves what it made in place on purpose (see upgrade-checks.ts). `verify` exits with 1 when something did not survive.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getContext } from '../lib/context.ts';
import { seed, summarize, verify, type Manifest } from './upgrade-checks.ts';

function arg(name: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
}
const mode = process.argv[2];
const manifestFile = arg('manifest');
if ((mode !== 'seed' && mode !== 'verify') || !manifestFile) {
    console.error('usage: tsx fresh/upgrade-run.ts <seed --stack <Name> | verify --expect <version>> --manifest <file>   (LIVE_TARGET must be set)');
    process.exit(2);
}
const ctx = await getContext();
if (mode === 'seed') {
    const stack = arg('stack');
    if (!stack) { console.error('seed needs --stack'); process.exit(2); }
    const manifest = await seed(ctx, stack);
    mkdirSync(dirname(manifestFile), { recursive: true });
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    console.log(`seeded ${manifest.missions.length} missions, ${manifest.files.length} files, 1 user, 1 revoked certificate on ${manifest.seededOn}; manifest ${manifestFile}`);
    process.exit(0); // no ctx.close(): the seeded objects stay
} else {
    const expect = arg('expect');
    if (!expect) { console.error('verify needs --expect <version, e.g. 5.9-RELEASE-39>'); process.exit(2); }
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as Manifest;
    const checks = await verify(ctx, manifest, expect);
    const { text, ok } = summarize(checks);
    console.log(text);
    console.log(ok ? `\nall ${checks.length} checks passed: what was seeded on ${manifest.seededOn} survived the upgrade to ${expect}` : `\n${checks.filter((c) => !c.ok).length} of ${checks.length} checks failed`);
    process.exit(ok ? 0 : 1);
}
