/**
 * The served directory as files, and a lock so two runs do not work on it at once.
 *
 * The directory is an EFS mount that the TAK Server tasks serve at /update. Every write goes to a temporary file in the
 * same folder and is renamed into place, which is atomic on EFS (NFSv4), so TAK Server never serves half a file.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ContentStore } from './sync';

function resolveKey(root: string, key: string): string {
  const full = path.resolve(root, key);
  if (key.startsWith('/') || key.split('/').includes('..') || (full !== path.resolve(root) && !full.startsWith(path.resolve(root) + path.sep))) {
    throw new Error(`Refusing a path outside the content directory: ${key}`);
  }
  return full;
}

export function fileStore(root: string, now: () => number = Date.now): ContentStore {
  return {
    async get(key: string): Promise<Buffer | undefined> {
      try {
        return await fs.promises.readFile(resolveKey(root, key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return undefined;
        }
        throw error;
      }
    },

    async put(key: string, data: Buffer): Promise<void> {
      const file = resolveKey(root, key);
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o755 });
      const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
      try {
        await fs.promises.writeFile(temp, data, { mode: 0o644 });
        await fs.promises.rename(temp, file);
      } catch (error) {
        await fs.promises.unlink(temp).catch(() => undefined);
        throw error;
      }
    },

    async delete(key: string): Promise<void> {
      try {
        await fs.promises.unlink(resolveKey(root, key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
    },

    async list(prefix: string): Promise<Array<{ key: string; ageMs: number }>> {
      const dir = resolveKey(root, prefix.replace(/\/$/, '') || '.');
      let names: string[];
      try {
        names = await fs.promises.readdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return [];
        }
        throw error;
      }
      const files: Array<{ key: string; ageMs: number }> = [];
      for (const name of names) {
        if (name.startsWith('.')) {
          continue; // temporary files and the lock
        }
        const stat = await fs.promises.stat(path.join(dir, name));
        if (stat.isFile()) {
          files.push({ key: `${prefix}${name}`, ageMs: now() - stat.mtimeMs });
        }
      }
      return files;
    },
  };
}

export const LOCK_FILE = '.sync.lock';

/**
 * Runs fn while holding a lock file in the directory, or returns ran: false when another run holds it. A lock older than
 * ttlMs is taken over: the Lambda that held it must have died, because a run takes minutes at most. The lock file is
 * served at /update/.sync.lock like any other file there; it holds only a time.
 */
export async function withLock<T>(
  dir: string,
  ttlMs: number,
  fn: () => Promise<T>,
  now: () => number = Date.now,
): Promise<{ ran: true; value: T } | { ran: false }> {
  const lock = path.join(dir, LOCK_FILE);
  let handle: fs.promises.FileHandle | undefined;
  for (let attempt = 0; attempt < 2 && !handle; attempt++) {
    try {
      handle = await fs.promises.open(lock, 'wx', 0o644);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const stat = await fs.promises.stat(lock).catch(() => undefined);
      if (stat && now() - stat.mtimeMs <= ttlMs) {
        return { ran: false };
      }
      await fs.promises.unlink(lock).catch(() => undefined); // expired (or just released): try again
    }
  }
  if (!handle) {
    return { ran: false };
  }
  try {
    await handle.writeFile(`${new Date(now()).toISOString()}\n`);
    await handle.close();
    return { ran: true, value: await fn() };
  } finally {
    await fs.promises.unlink(lock).catch(() => undefined);
  }
}
