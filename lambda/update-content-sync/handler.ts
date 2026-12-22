/**
 * Scheduled sync of plugin updates from tak.gov into the directory that TAK Server serves at /update (#117).
 *
 * Environment:
 *   CONTENT_DIR   the EFS mount, e.g. /mnt/update-content (TAK Server mounts the same access point at /opt/tak/webcontent/update)
 *   SECRET_ID     Secrets Manager secret with the tak.gov refresh token (created by scripts/update-content/link.ts)
 *   SYNC_CONFIG   JSON: { product, atakVersions, plugins: [{ packageName, displayName?, description? }], keepDays? }
 *
 * The function fails (so CloudWatch counts an error) when any plugin could not be synced, after it has synced the ones it
 * could. A run that finds another run active does nothing and succeeds.
 */
import { secretsManagerLink } from './src/aws';
import { fileStore, withLock } from './src/fs-store';
import { SyncConfig, SyncResult, runSync } from './src/sync';

/** A run takes minutes at most (the function times out after 5), so a lock older than this belongs to a dead run. */
const LOCK_TTL_MS = 10 * 60 * 1000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Environment variable ${name} is not set`);
  }
  return value;
}

export async function handler(): Promise<Partial<SyncResult> & { skipped?: string }> {
  const config = JSON.parse(required('SYNC_CONFIG')) as SyncConfig;
  const dir = required('CONTENT_DIR');
  const link = secretsManagerLink(required('SECRET_ID'));
  const store = fileStore(dir);

  const outcome = await withLock(dir, LOCK_TTL_MS, () =>
    runSync(config, { store, link, log: (message) => console.log(message) }),
  );
  if (!outcome.ran) {
    console.log('Another run holds the lock: nothing done');
    return { skipped: 'another run is active' };
  }
  const result = outcome.value;
  console.log(JSON.stringify(result));
  if (result.errors.length) {
    throw new Error(`${result.errors.length} plugin(s) failed to sync:\n${result.errors.join('\n')}`);
  }
  return { updated: result.updated, upToDate: result.upToDate, missing: result.missing, pruned: result.pruned };
}
