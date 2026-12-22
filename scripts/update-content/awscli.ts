/**
 * Secrets Manager access through the AWS CLI, for the command line scripts (the Lambda uses the SDK, see src/aws.ts).
 */
import { execFileSync } from 'child_process';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { StoredLink } from '../../lambda/update-content-sync/src/sync';

export function aws(args: string[]): string {
  return execFileSync('aws', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function readLink(secretId: string): StoredLink {
  const text = aws(['secretsmanager', 'get-secret-value', '--secret-id', secretId, '--query', 'SecretString', '--output', 'text']).trim();
  const link = JSON.parse(text) as StoredLink;
  if (!link.refresh_token) {
    throw new Error(`Secret ${secretId} holds no refresh_token. Link an account first.`);
  }
  return link;
}

/**
 * Writes the secret, creating it on first use. Throws when the write fails, so a rotated token is never lost silently.
 * The value goes through a private temp file, so the token does not appear in the process list.
 */
export function writeLink(secretId: string, link: StoredLink): void {
  const dir = mkdtempSync(join(tmpdir(), 'takgovlink'));
  const file = join(dir, 'secret.json');
  writeFileSync(file, JSON.stringify(link), { mode: 0o600 });
  const secretString = `file://${file}`;
  try {
    try {
      aws(['secretsmanager', 'put-secret-value', '--secret-id', secretId, '--secret-string', secretString]);
    } catch (error) {
      const stderr = String((error as { stderr?: Buffer | string }).stderr ?? '');
      if (!/ResourceNotFoundException/.test(stderr)) {
        throw error;
      }
      aws([
        'secretsmanager', 'create-secret', '--name', secretId,
        '--description', 'tak.gov refresh token for the ATAK Update Server sync (see docs/UPDATE_CONTENT.md)',
        '--secret-string', secretString,
      ]);
    }
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
}
