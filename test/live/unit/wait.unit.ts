import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { eventually, NegativeCheckFailed, staysFalse, WaitTimeout } from '../lib/wait.ts';

describe('eventually', () => {
    it('returns the first truthy value', async () => {
        let n = 0;
        const v = await eventually(() => (++n >= 3 ? `got ${n}` : false), { describe: 'third call', intervalMs: 5 });
        assert.equal(v, 'got 3');
    });
    it('keeps polling when the function throws, and reports the last error on timeout', async () => {
        await assert.rejects(
            eventually(() => { throw new Error('not yet'); }, { describe: 'never ready', timeoutMs: 40, intervalMs: 5 }),
            (e: Error) => e instanceof WaitTimeout && /never ready/.test(e.message) && /not yet/.test(e.message),
        );
    });
    it('times out with the description', async () => {
        await assert.rejects(eventually(() => false, { describe: 'a thing', timeoutMs: 30, intervalMs: 5 }), /waiting for: a thing/);
    });
});

describe('staysFalse', () => {
    it('passes when the condition never becomes true in the window', async () => {
        await staysFalse(() => false, { describe: 'x', reason: 'r', windowMs: 30, intervalMs: 5 });
    });
    it('fails when the condition becomes true, naming the reason', async () => {
        let n = 0;
        await assert.rejects(
            staysFalse(() => ++n > 2, { describe: 'delivery', reason: 'outside the group', windowMs: 200, intervalMs: 5 }),
            (e: Error) => e instanceof NegativeCheckFailed && /outside the group/.test(e.message),
        );
    });
});
