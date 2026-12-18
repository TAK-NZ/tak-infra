import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertAllowed, TargetRefused, type AllowedTarget } from '../lib/allowlist.ts';
import { parseTarget } from '../lib/targets.ts';

const allowed: AllowedTarget[] = [{ name: 'dev-akl', awsAccountId: '111111111111', awsRegion: 'ap-southeast-6', hostSuffixes: ['.dev.tak.nz'] }];
const ok = { name: 'dev-akl', awsAccountId: '111111111111', awsRegion: 'ap-southeast-6', host: 'tak.dev.tak.nz' };

describe('allow-list: one-off stacks', () => {
    const fresh: AllowedTarget[] = [{ name: 'fresh', namePattern: /^fresh-[a-z0-9]{1,10}$/, awsAccountId: '111111111111', awsRegion: 'ap-southeast-6', hostSuffixes: ['.dev.tak.nz'] }];
    const target = { name: 'fresh-fz1', awsAccountId: '111111111111', awsRegion: 'ap-southeast-6', host: 'tak.fz1.dev.tak.nz' };
    it('accepts a name that matches the pattern', () => {
        assert.equal(assertAllowed(target, fresh).name, 'fresh');
    });
    it('refuses a name that does not match, and the plain pattern word', () => {
        assert.throws(() => assertAllowed({ ...target, name: 'fresh' }, fresh), TargetRefused);
        assert.throws(() => assertAllowed({ ...target, name: 'fresh-' + 'a'.repeat(11) }, fresh), TargetRefused);
        assert.throws(() => assertAllowed({ ...target, name: 'test-pdx' }, fresh), TargetRefused);
    });
    it('still checks account, region and host', () => {
        assert.throws(() => assertAllowed({ ...target, awsAccountId: '222222222222' }, fresh), /account/);
        assert.throws(() => assertAllowed({ ...target, host: 'tak.tak.nz' }, fresh), TargetRefused);
    });
});
describe('allow-list', () => {
    it('accepts the listed target', () => {
        assert.equal(assertAllowed(ok, allowed).name, 'dev-akl');
    });
    it('refuses an unlisted name', () => {
        assert.throws(() => assertAllowed({ ...ok, name: 'test-pdx' }, allowed), TargetRefused);
    });
    it('refuses another AWS account', () => {
        assert.throws(() => assertAllowed({ ...ok, awsAccountId: '222222222222' }, allowed), /account/);
    });
    it('refuses another region', () => {
        assert.throws(() => assertAllowed({ ...ok, awsRegion: 'us-west-2' }, allowed), /region/);
    });
    it('refuses a host outside the suffix', () => {
        assert.throws(() => assertAllowed({ ...ok, host: 'tak.example.org' }, allowed), /does not end with/);
    });
    it('refuses demo and production names even when the list would match', () => {
        const wide: AllowedTarget[] = [{ ...allowed[0], hostSuffixes: ['.tak.nz'] }];
        for (const host of ['tak.demo.tak.nz', 'ops.tak.nz', 'tak.tak.nz', 'x.prod.tak.nz']) {
            assert.throws(() => assertAllowed({ ...ok, host }, wide), /demo or production/, host);
        }
    });
});

describe('target file', () => {
    const file = {
        name: 'dev-akl', description: 'd', awsProfile: 'syd', awsRegion: 'ap-southeast-6', awsAccountId: '814704514736', host: 'tak.dev.tak.nz',
        ports: { cot: 8089, api: 8443, enroll: 8446 }, serverCertificate: 'skip-verify',
        secrets: { adminCert: 'a', keystorePass: 'b' }, authentik: { url: 'https://account.dev.tak.nz', tokenSecret: 't' },
        ecs: { cluster: 'c', services: ['s'], container: 'TakServer' }, configBucket: 'bkt', configEnvKey: 'k',
    };
    it('parses a valid file that is on the real allow-list', () => {
        assert.equal(parseTarget(file).host, 'tak.dev.tak.nz');
    });
    it('rejects a missing field', () => {
        const { host: _h, ...rest } = file;
        assert.throws(() => parseTarget(rest), /"host"/);
    });
    it('rejects a bad port', () => {
        assert.throws(() => parseTarget({ ...file, ports: { ...file.ports, cot: 99999 } }), /port/);
    });
    it('rejects a file for a name that is not allowed', () => {
        assert.throws(() => parseTarget({ ...file, name: 'demo-syd', host: 'tak.demo.tak.nz' }), TargetRefused);
    });
});
