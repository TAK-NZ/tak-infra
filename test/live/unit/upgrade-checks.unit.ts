import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sha256, summarize, type Check } from '../fresh/upgrade-checks.ts';

describe('upgrade checks', () => {
    it('sha256 is the hex digest of the bytes', () => {
        assert.equal(sha256(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });
    it('a summary lists every check and is ok only when all passed', () => {
        const checks: Check[] = [{ name: 'a', ok: true, detail: '' }, { name: 'b', ok: false, detail: 'gone' }];
        const s = summarize(checks);
        assert.equal(s.ok, false);
        assert.match(s.text, /PASS {2}a/);
        assert.match(s.text, /FAIL {2}b: gone/);
        assert.equal(summarize([{ name: 'a', ok: true, detail: '' }]).ok, true);
        assert.equal(summarize([]).ok, true);
    });
});
