import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CapturedConfig } from '../lib/capture.ts';
import { CONFIG_SLOW_MS, checkConfigService, parseEnvFile, redactEnv, stripSecrets } from '../lib/capture.ts';
import { Cleanup } from '../lib/cleanup.ts';
import { rewrapPem } from '../lib/identity.ts';
import { isScenarioMission, isScenarioUid, missionName, newRunId, runIdOf, runIdToDate, uid } from '../lib/names.ts';
import { compare, diffConfig, isFailure, type RunResult } from '../lib/report.ts';

describe('names', () => {
    it('makes sortable run ids and recognises its own names', () => {
        const id = newRunId(new Date('2026-12-17T03:15:00Z'));
        assert.match(id, /^20261217t031500-[0-9a-f]{6}$/);
        assert.equal(isScenarioMission(missionName(id, 'Data Sync / add')), true);
        assert.equal(isScenarioUid(uid(id, 'a')), true);
        assert.equal(runIdOf(missionName(id, 'x')), id);
        assert.equal(runIdToDate(id)?.toISOString(), '2026-12-17T03:15:00.000Z');
    });
    it('does not claim names that are not its own', () => {
        assert.equal(isScenarioMission('Operation Kiwi'), false);
        assert.equal(runIdOf('Operation Kiwi'), undefined);
    });
    it('keeps a label to safe characters', () => {
        assert.equal(missionName('r', 'A b/c"d'), 'test-scenario-r-a-b-c-d');
    });
});

describe('cleanup', () => {
    it('runs steps in reverse order and runs all of them despite a failure', async () => {
        const order: string[] = [];
        const c = new Cleanup();
        c.add('first', () => { order.push('first'); });
        c.add('second', () => { order.push('second'); throw new Error('boom'); });
        c.add('third', () => { order.push('third'); });
        const failures = await c.run();
        assert.deepEqual(order, ['third', 'second', 'first']);
        assert.equal(failures.length, 1);
        assert.match(failures[0], /second: boom/);
        assert.equal(c.pending, 0);
    });
    it('throws one error listing the failures', async () => {
        const c = new Cleanup();
        c.add('a', () => { throw new Error('x'); });
        c.add('b', () => { throw new Error('y'); });
        await assert.rejects(c.runOrThrow(), /2 step\(s\)[\s\S]*a: x[\s\S]*b: y|2 step\(s\)[\s\S]*b: y[\s\S]*a: x/);
    });
});

const cfg = (over: Partial<CapturedConfig> = {}): CapturedConfig => ({
    capturedAt: 'x', target: 't', takServer: { version: '5.9.39-RELEASE', versionConfig: {} }, nodeIdsSeen: ['a', 'b'], clusterMode: true,
    services: [], image: 'abc', security: {}, authentication: {}, taskEnvironment: { TAK_ROLE: 'node' }, s3EnvFile: 'absent-or-empty', ...over,
});
const run = (results: [string, 'pass' | 'fail' | 'skip'][], config = cfg()): RunResult => ({
    runId: 'r', startedAt: 's', finishedAt: 'f', config, results: results.map(([name, outcome]) => ({ name, outcome, durationMs: 1 })),
});

describe('report comparison', () => {
    it('finds regressions, fixes, additions and removals', () => {
        const base = run([['a', 'pass'], ['b', 'fail'], ['c', 'pass'], ['gone', 'pass']]);
        const cur = run([['a', 'fail'], ['b', 'pass'], ['c', 'pass'], ['new-ok', 'pass'], ['new-bad', 'fail']]);
        const c = compare(base, cur);
        assert.deepEqual(c.regressions, ['a']);
        assert.deepEqual(c.fixes, ['b']);
        assert.deepEqual(c.unchanged, ['c']);
        assert.deepEqual(c.removed, ['gone']);
        assert.deepEqual(c.added.sort(), ['new-bad', 'new-ok']);
        assert.deepEqual(c.newFailures, ['new-bad']);
        assert.equal(isFailure(c), true);
    });
    it('a known failure is not a regression, and a known mark that passes is flagged', () => {
        const base = run([['a', 'pass'], ['k', 'pass']]);
        const cur = run([['a', 'fail'], ['k', 'pass']]);
        const c = compare(base, cur, [{ name: 'a', reason: 'r', link: 'l' }, { name: 'k', reason: 'r', link: 'l' }]);
        assert.deepEqual(c.regressions, []);
        assert.deepEqual(c.knownNowPassing, ['k']);
        assert.equal(isFailure(c), false);
    });
    it('with no baseline every failing scenario is a new failure', () => {
        const c = compare(undefined, run([['a', 'pass'], ['b', 'fail']]));
        assert.deepEqual(c.newFailures, ['b']);
        assert.equal(isFailure(c), true);
    });
    it('lists the config values that differ', () => {
        const d = diffConfig(cfg({ taskEnvironment: { X: '1' } }), cfg({ taskEnvironment: { X: '2' }, clusterMode: false }));
        assert.ok(d.some((l) => l.startsWith('cluster mode')));
        assert.ok(d.some((l) => l.startsWith('task env X')));
    });
});

describe('config capture helpers', () => {
    it('redacts secrets by name and keeps behaviour settings', () => {
        const r = redactEnv({ TAKSERVER_CoreConfig_Auth_X509useGroupCache: 'true', TAK_KEYSTORE_PASS: 'zzz', TAKSERVER_CoreConfig_OAuthServer_ClientId: 'abc', PostgresURL: 'jdbc:x' });
        assert.equal(r.TAKSERVER_CoreConfig_Auth_X509useGroupCache, 'true');
        assert.equal(r.TAK_KEYSTORE_PASS, '(redacted)');
        assert.equal(r.TAKSERVER_CoreConfig_OAuthServer_ClientId, '(redacted)');
        assert.equal(r.PostgresURL, '(redacted)');
    });
    it('parses an env file', () => {
        assert.deepEqual(parseEnvFile('# c\nA=1\n\nB="two"\n bad line\n'), { A: '1', B: 'two' });
    });
    it('strips the LDAP service account credential and other secret-like fields', () => {
        const r = stripSecrets({ serviceAccountDN: 'cn=x', serviceAccountCredential: 'hunter2', ldapsTruststorePass: 'p', privateKey: 'k', apiKey: 'a' }) as Record<string, string>;
        assert.equal(r.serviceAccountDN, 'cn=x');
        for (const k of ['serviceAccountCredential', 'ldapsTruststorePass', 'privateKey', 'apiKey']) assert.equal(r[k], '(redacted)', k);
    });
    it('strips secret fields at any depth', () => {
        assert.deepEqual(stripSecrets({ a: { keystorePass: 'x', n: 1 }, l: [{ token: 't' }] }), { a: { keystorePass: '(redacted)', n: 1 }, l: [{ token: '(redacted)' }] });
    });
});

describe('PEM', () => {
    it('puts a one-line PEM block into 64 character lines', () => {
        const body = 'A'.repeat(150);
        const out = rewrapPem(`-----BEGIN CERTIFICATE-----${body}-----END CERTIFICATE-----`);
        const lines = out.trim().split('\n');
        assert.equal(lines[0], '-----BEGIN CERTIFICATE-----');
        assert.equal(lines.at(-1), '-----END CERTIFICATE-----');
        assert.deepEqual(lines.slice(1, -1).map((l) => l.length), [64, 64, 22]);
    });
    it('keeps several blocks as several blocks', () => {
        const one = '-----BEGIN CERTIFICATE-----QUJD-----END CERTIFICATE-----';
        assert.equal((rewrapPem(one + one).match(/BEGIN CERTIFICATE/g) ?? []).length, 2);
    });
    it('refuses text with no PEM block', () => {
        assert.throws(() => rewrapPem('nothing'), /no PEM block/);
    });
});

describe('config service check', () => {
    const fake = (create: () => Promise<unknown>, del: () => Promise<unknown>): never => ({ api: { Injectors: { create, delete: del } } }) as never;
    it('is healthy when the write is quick', async () => {
        const c = await checkConfigService(fake(async () => ({}), async () => ({})));
        assert.equal(c.ok, true);
        assert.ok((c.roundTripMs ?? Infinity) < CONFIG_SLOW_MS);
    });
    it('names the Control task when the write fails', async () => {
        const c = await checkConfigService(fake(async () => ({}), async () => { throw new Error('500 INTERNAL_SERVER_ERROR'); }));
        assert.equal(c.ok, false);
        assert.match(c.message, /Replace the Control task/);
    });
});
