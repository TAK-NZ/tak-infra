/**
 * Runs the tak.gov plugin sync from the command line, against a folder instead of the EFS.
 *
 * This is for trying the sync before it is deployed: it uses the real tak.gov link in Secrets Manager (and rotates the
 * token, as the Lambda does), and reads and writes the update content tree in a local folder.
 *
 *   npx ts-node scripts/update-content/sync.ts --secret-id <name> --dir /tmp/tree [--versions 5.7.0,5.8.0,5.9.0] [--package <id>]
 *
 * Options:
 *   --secret-id <name>   Secrets Manager secret holding the refresh token (see link.ts)
 *   --dir <dir>          the folder to read and update
 *   --versions <list>    ATAK versions to sync (default 5.7.0,5.8.0,5.9.0)
 *   --package <id>       plugin package to sync (default com.atakmap.android.datasync.plugin)
 *   --product <name>     tak.gov product (default ATAK-CIV)
 */
import { readLink, writeLink } from './awscli';
import { fileStore } from '../../lambda/update-content-sync/src/fs-store';
import { runSync } from '../../lambda/update-content-sync/src/sync';

function parseArgs(argv: string[]): { secretId: string; dir: string; versions: string[]; packageName: string; product: string } {
  const options = {
    secretId: '',
    dir: '',
    versions: ['5.7.0', '5.8.0', '5.9.0'],
    packageName: 'com.atakmap.android.datasync.plugin',
    product: 'ATAK-CIV',
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = (): string => {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw new Error(`${flag} needs a value`);
      }
      return next;
    };
    switch (flag) {
      case '--secret-id': options.secretId = value(); break;
      case '--dir': options.dir = value(); break;
      case '--versions': options.versions = value().split(',').map((v) => v.trim()).filter(Boolean); break;
      case '--package': options.packageName = value(); break;
      case '--product': options.product = value(); break;
      default: throw new Error(`Unknown option ${flag}`);
    }
  }
  if (!options.secretId || !options.dir) {
    throw new Error('Give --secret-id <name> and --dir <folder>');
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const result = await runSync(
    { product: options.product, atakVersions: options.versions, plugins: [{ packageName: options.packageName }] },
    {
      store: fileStore(options.dir),
      link: { read: async () => readLink(options.secretId), write: async (value) => writeLink(options.secretId, value) },
      log: (message) => console.log(message),
    },
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.errors.length) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
