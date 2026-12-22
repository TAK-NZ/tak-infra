/**
 * Scheduled sync of plugin updates from tak.gov into the directory that TAK Server serves at /update (#117).
 *
 * Environment:
 *   CONTENT_DIR   the EFS mount, e.g. /mnt/update-content (TAK Server mounts the same access point at /opt/tak/webcontent/update)
 *   SECRET_ID     Secrets Manager secret with the tak.gov refresh token (created by scripts/update-content/link.ts)
 *   SYNC_CONFIG   JSON: { product, atakVersions, plugins: [{ packageName, displayName?, description? }], keepDays } (all from cdk.json)
 *
 * The function fails (so CloudWatch counts an error) when any plugin could not be synced, after it has synced the ones it
 * could. A run that finds another run active, or no linked tak.gov account, does nothing and succeeds: the feature is on in
 * every stack, and an account that has not been linked yet is not an error.
 */
import { secretsManagerLink } from './src/aws';
import { fileStore, withLock } from './src/fs-store';
import { NotLinkedError, SyncConfig, SyncResult, runSync } from './src/sync';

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

  let outcome;
  try {
    outcome = await withLock(dir, LOCK_TTL_MS, () =>
      runSync(config, { store, link, log: (message) => console.log(message) }),
    );
  } catch (error) {
    if (error instanceof NotLinkedError) {
      console.warn(`WARNING: ${error.message} Nothing is synced until an account is linked.`);
      return { skipped: 'no tak.gov account linked' };
    }
    throw error;
  }
  if (!outcome.ran) {
    console.log('Another run holds the lock: nothing done');
    return { skipped: 'another run is active' };
  }
  const result = outcome.value;
  console.log(JSON.stringify(result));
  if (result.errors.length) {
    throw new Error(`${result.errors.length} plugin(s) failed to sync:\n${result.errors.join('\n')}`);
  }
  return { updated: result.updated, iconsFetched: result.iconsFetched, upToDate: result.upToDate, missing: result.missing, pruned: result.pruned };
}
