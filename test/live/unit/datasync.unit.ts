import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isGone, zip } from '../lib/datasync.ts';

const hasUnzip = spawnSync('unzip', ['-v']).status === 0;

describe('zip builder', () => {
    it('starts with a local file header and ends with the end-of-directory record', () => {
        const z = zip([{ name: 'a.txt', data: 'hello' }]);
        assert.equal(z.readUInt32LE(0), 0x04034b50);
        assert.equal(z.readUInt32LE(z.length - 22), 0x06054b50);
        assert.equal(z.readUInt16LE(z.length - 22 + 10), 1, 'one entry in the directory');
    });
    it('is read by unzip, with the names and the content that went in', { skip: !hasUnzip && 'unzip is not installed' }, () => {
        const dir = mkdtempSync(join(tmpdir(), 'zip-test-'));
        const file = join(dir, 't.zip');
        writeFileSync(file, zip([{ name: 'changes.json', data: '{"missionChanges":[]}' }, { name: '0/uid-1.cot', data: '<event uid="x"/>' }, { name: 'bin.dat', data: Buffer.from([0, 1, 2, 255, 254]) }]));
        const test = spawnSync('unzip', ['-t', file]);
        assert.equal(test.status, 0, test.stdout.toString() + test.stderr.toString());
        assert.equal(spawnSync('unzip', ['-p', file, 'changes.json']).stdout.toString(), '{"missionChanges":[]}');
        assert.equal(spawnSync('unzip', ['-p', file, '0/uid-1.cot']).stdout.toString(), '<event uid="x"/>');
        assert.deepEqual([...spawnSync('unzip', ['-p', file, 'bin.dat']).stdout], [0, 1, 2, 255, 254]);
    });
});

describe('isGone', () => {
    it('is true for a mission that is not found or was deleted, and false for other errors', () => {
        assert.equal(isGone({ status: 404 }), true);
        assert.equal(isGone({ status: 410 }), true);
        assert.equal(isGone({ status: 500 }), false);
        assert.equal(isGone(new Error('x')), false);
        assert.equal(isGone(undefined), false);
    });
});
