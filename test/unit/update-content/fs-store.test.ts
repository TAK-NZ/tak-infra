/**
 * The served directory as files, and the lock that keeps two runs apart. Runs against a real temporary directory.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LOCK_FILE, fileStore, withLock } from '../../../lambda/update-content-sync/src/fs-store';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updatecontent'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('fileStore', () => {
  it('writes a file, creating its folder, and reads it back', async () => {
    const store = fileStore(dir);
    await store.put('5.9/product.infz', Buffer.from('index'));
    expect(fs.readFileSync(path.join(dir, '5.9', 'product.infz'), 'utf8')).toBe('index');
    expect((await store.get('5.9/product.infz'))?.toString()).toBe('index');
  });

  it('writes files and folders that TAK Server can read', async () => {
    await fileStore(dir).put('5.9/a.apk', Buffer.from('x'));
    expect(fs.statSync(path.join(dir, '5.9', 'a.apk')).mode & 0o777).toBe(0o644);
    expect(fs.statSync(path.join(dir, '5.9')).mode & 0o777).toBe(0o755);
  });

  it('leaves no temporary file behind', async () => {
    const store = fileStore(dir);
    await store.put('5.9/a.apk', Buffer.from('one'));
    await store.put('5.9/a.apk', Buffer.from('two'));
    expect(fs.readdirSync(path.join(dir, '5.9'))).toEqual(['a.apk']);
    expect((await store.get('5.9/a.apk'))?.toString()).toBe('two');
  });

  it('returns undefined for a file that is not there', async () => {
    expect(await fileStore(dir).get('5.9/missing')).toBeUndefined();
  });

  it('deletes a file, and not finding it is fine', async () => {
    const store = fileStore(dir);
    await store.put('5.9/a.apk', Buffer.from('x'));
    await store.delete('5.9/a.apk');
    await store.delete('5.9/a.apk');
    expect(fs.existsSync(path.join(dir, '5.9', 'a.apk'))).toBe(false);
  });

  it('lists the files of a folder with their age, and skips hidden files and folders', async () => {
    const now = 10_000_000;
    const store = fileStore(dir, () => now);
    await store.put('5.9/a.apk', Buffer.from('x'));
    fs.writeFileSync(path.join(dir, '5.9', '.a.apk.1.tmp'), 'temp');
    fs.mkdirSync(path.join(dir, '5.9', 'sub'));
    fs.utimesSync(path.join(dir, '5.9', 'a.apk'), new Date(now - 5000), new Date(now - 5000));
    expect(await store.list('5.9/')).toEqual([{ key: '5.9/a.apk', ageMs: 5000 }]);
  });

  it('lists nothing for a folder that does not exist', async () => {
    expect(await fileStore(dir).list('6.0/')).toEqual([]);
  });

  it.each(['../outside', '5.9/../../outside', '/etc/passwd'])('refuses the path %s', async (key) => {
    await expect(fileStore(dir).put(key, Buffer.from('x'))).rejects.toThrow(/outside the content directory/);
    await expect(fileStore(dir).get(key)).rejects.toThrow(/outside the content directory/);
  });
});

describe('withLock', () => {
  it('runs the function and releases the lock', async () => {
    const outcome = await withLock(dir, 60_000, async () => 'done');
    expect(outcome).toEqual({ ran: true, value: 'done' });
    expect(fs.existsSync(path.join(dir, LOCK_FILE))).toBe(false);
  });

  it('releases the lock when the function throws', async () => {
    await expect(withLock(dir, 60_000, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(fs.existsSync(path.join(dir, LOCK_FILE))).toBe(false);
  });

  it('does nothing while another run holds the lock', async () => {
    let innerRan = false;
    const outcome = await withLock(dir, 60_000, async () => {
      const inner = await withLock(dir, 60_000, async () => { innerRan = true; });
      return inner.ran;
    });
    expect(outcome).toEqual({ ran: true, value: false });
    expect(innerRan).toBe(false);
  });

  it('takes over a lock older than the time limit', async () => {
    const lock = path.join(dir, LOCK_FILE);
    fs.writeFileSync(lock, 'dead run');
    const old = new Date(Date.now() - 20 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    const outcome = await withLock(dir, 10 * 60 * 1000, async () => 'took over');
    expect(outcome).toEqual({ ran: true, value: 'took over' });
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('leaves a recent lock of another run in place', async () => {
    const lock = path.join(dir, LOCK_FILE);
    fs.writeFileSync(lock, 'live run');
    const outcome = await withLock(dir, 10 * 60 * 1000, async () => 'no');
    expect(outcome).toEqual({ ran: false });
    expect(fs.readFileSync(lock, 'utf8')).toBe('live run');
  });

  it('only one of several simultaneous runs gets the lock', async () => {
    let running = 0;
    let maxRunning = 0;
    const work = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running--;
    };
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => withLock(dir, 60_000, work)));
    expect(outcomes.filter((o) => o.ran)).toHaveLength(1);
    expect(maxRunning).toBe(1);
  });
});
