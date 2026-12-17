import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeMartiPath } from '../coverage/extract.ts';
import { computeCoverage, matchDirect, patternToRegex, staleExclusions, summarize, type Manifest } from '../lib/coverage.ts';
import { instrumentApi } from '../lib/instrument.ts';
import { merge, recordPath, recordSdk, snapshot } from '../lib/recorder.ts';

const manifest: Manifest = {
    source: { cloudtakCommit: 'abc', nodeTakVersion: '1' },
    sdk: [{ id: 'Mission.create', sites: ['a.ts:1'] }, { id: 'Mission.delete', sites: ['a.ts:2'] }, { id: 'Files.upload', sites: ['b.ts:3'] }],
    direct: [
        { id: '/Marti/api/missions/{}', sites: ['x.ts:1'] },
        { id: '/Marti/api/missions/{}/subscription', sites: ['x.ts:2'] },
        { id: '/Marti/api/missions/exchecktemplates', sites: ['x.ts:3'] },
        { id: '/Marti/sync/upload', sites: ['x.ts:4'] },
    ],
    stream: [{ id: 'TAK.connect', sites: ['c.ts:1'] }],
    sdkUnused: ['Certificate.list'],
};

describe('extract helpers', () => {
    it('normalizes a path from CloudTAK code', () => {
        assert.equal(normalizeMartiPath('/Marti/api/missions/{}/contents?creatorUid='), '/Marti/api/missions/{}/contents');
        assert.equal(normalizeMartiPath('https://x/Marti/sync/content/'), '/Marti/sync/content');
        assert.equal(normalizeMartiPath('/api/other'), undefined);
        assert.equal(normalizeMartiPath('/Marti/'), undefined);
    });
});

describe('direct path matching', () => {
    const patterns = manifest.direct.map((d) => d.id);
    it('turns {} into one segment', () => {
        assert.equal(patternToRegex('/Marti/api/missions/{}').test('/Marti/api/missions/foo'), true);
        assert.equal(patternToRegex('/Marti/api/missions/{}').test('/Marti/api/missions/foo/bar'), false);
        assert.equal(patternToRegex('/Marti/a.b').test('/Marti/aXb'), false);
    });
    it('lets a base path take the paths below it when nothing matches them more closely', () => {
        const withBase = [...patterns, '/Marti/api/excheck'];
        assert.equal(matchDirect(withBase, '/Marti/api/excheck/template'), '/Marti/api/excheck');
        assert.equal(matchDirect(withBase, '/Marti/api/excheck/checklist/abc/task/def'), '/Marti/api/excheck');
        assert.equal(matchDirect(withBase, '/Marti/api/excheckX'), undefined, 'a name that only starts with the base is not below it');
        assert.equal(matchDirect(withBase, '/Marti/api/missions/exchecktemplates'), '/Marti/api/missions/exchecktemplates', 'a closer pattern still wins');
    });
    it('prefers the pattern with more fixed segments', () => {
        assert.equal(matchDirect(patterns, '/Marti/api/missions/exchecktemplates'), '/Marti/api/missions/exchecktemplates');
        assert.equal(matchDirect(patterns, '/Marti/api/missions/my-mission'), '/Marti/api/missions/{}');
        assert.equal(matchDirect(patterns, '/Marti/api/missions/my-mission/subscription'), '/Marti/api/missions/{}/subscription');
        assert.equal(matchDirect(patterns, '/Marti/api/unknown'), undefined);
    });
});

describe('coverage', () => {
    it('marks calls covered, excluded and missing', () => {
        const rows = computeCoverage(manifest, {
            sdk: { 'Mission.create': ['smoke'] }, paths: { '/Marti/api/missions/abc': ['smoke'], '/Marti/sync/upload': ['files'] }, stream: ['smoke'],
        }, [{ id: 'Files.upload', reason: 'destructive' }]);
        const by = Object.fromEntries(rows.map((r) => [r.id, r.status]));
        assert.equal(by['Mission.create'], 'covered');
        assert.equal(by['Mission.delete'], 'missing');
        assert.equal(by['Files.upload'], 'excluded');
        assert.equal(by['/Marti/api/missions/{}'], 'covered');
        assert.equal(by['/Marti/api/missions/{}/subscription'], 'missing');
        assert.equal(by['/Marti/sync/upload'], 'covered');
        assert.equal(by['TAK.connect'], 'covered');
        assert.deepEqual(summarize(rows).sdk, { covered: 1, excluded: 1, missing: 1, total: 3 });
    });
    it('a call made by a scenario wins over an exclusion', () => {
        const rows = computeCoverage(manifest, { sdk: { 'Files.upload': ['files'] }, paths: {}, stream: [] }, [{ id: 'Files.upload', reason: 'r' }]);
        assert.equal(rows.find((r) => r.id === 'Files.upload')?.status, 'covered');
    });
    it('lists exclusions that the manifest no longer has', () => {
        assert.deepEqual(staleExclusions(manifest, [{ id: 'Mission.create', reason: 'r' }, { id: 'Gone.method', reason: 'r' }]), ['Gone.method']);
    });
    it('only counts unused SDK methods when asked', () => {
        const none = computeCoverage(manifest, { sdk: {}, paths: {}, stream: [] }, []);
        assert.equal(none.some((r) => r.kind === 'unused'), false);
        const withUnused = computeCoverage(manifest, { sdk: { 'Certificate.list': ['x'] }, paths: {}, stream: [] }, [], true);
        assert.equal(withUnused.find((r) => r.id === 'Certificate.list')?.status, 'covered');
    });
});

describe('recorder and instrumentation', () => {
    it('records SDK calls and paths of the wrapped API, and still calls through', async () => {
        const calls: string[] = [];
        const fake = {
            url: new URL('https://tak.example:8443'),
            Mission: { create: async (x: string) => { calls.push(`create ${x}`); return 'made'; }, name: 'not a function' },
            Files: { list: () => 'files' },
            fetch: async (u: URL | string) => { calls.push(`fetch ${String(u)}`); return 'ok'; },
        };
        const api = instrumentApi(fake as never) as unknown as typeof fake;
        assert.equal(await api.Mission.create('m1'), 'made');
        assert.equal(api.Files.list(), 'files');
        assert.equal(api.Mission.name, 'not a function');
        assert.equal(await api.fetch('/Marti/api/x?y=1'), 'ok');
        assert.deepEqual(calls, ['create m1', 'fetch /Marti/api/x?y=1']);
        const snap = snapshot();
        assert.ok(snap.sdk['Mission.create']);
        assert.ok(snap.sdk['Files.list']);
        assert.equal(snap.sdk['Mission.name'], undefined);
        assert.ok(snap.paths['/Marti/api/x']);
    });
    it('strips the query string and a trailing slash from a recorded path', () => {
        recordPath('/Marti/api/q/?a=b');
        recordSdk('Zed.one');
        assert.ok(snapshot().paths['/Marti/api/q']);
    });
    it('merges the records of several processes', () => {
        const m = merge([
            { sdk: { 'A.b': ['f1'] }, paths: { '/p': ['f1'] }, stream: ['f1'] },
            { sdk: { 'A.b': ['f2'], 'C.d': ['f2'] }, paths: {}, stream: ['f1', 'f2'] },
        ]);
        assert.deepEqual(m.sdk, { 'A.b': ['f1', 'f2'], 'C.d': ['f2'] });
        assert.deepEqual(m.paths, { '/p': ['f1'] });
        assert.deepEqual(m.stream, ['f1', 'f2']);
    });
});
