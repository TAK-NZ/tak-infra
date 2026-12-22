/**
 * Runs the tak.gov plugin sync from the command line, against a folder instead of the EFS.
 *
 * This is for trying the sync before it is deployed: it uses the real tak.gov link in Secrets Manager (and rotates the
 * token, as the Lambda does), and reads and writes the update content tree in a local folder.
 *
 *   npx ts-node scripts/update-content/sync.ts --dir /tmp/tree [--versions 5.9.0] [--package <id>]
 *
 * The secret, the product, the ATAK versions, the plugins and keepDays come from takserver.updateServerContent in cdk.json
 * (the profile dev-test, or the one that --cdk-profile names); the options below override them.
 *
 * Options:
 *   --dir <dir>          the folder to read and update
 *   --secret-id <name>   Secrets Manager secret holding the refresh token (see link.ts)
 *   --versions <list>    ATAK versions to sync, e.g. 5.9.0,5.10.0
 *   --package <id>       sync only this plugin package
 *   --product <name>     tak.gov product
 *   --cdk-profile <name> profile of cdk.json to read the settings from (default dev-test)
 */
import { readLink, writeLink } from './awscli';
import { DEFAULT_CDK_PROFILE, loadSettings } from './settings';
import { fileStore } from '../../lambda/update-content-sync/src/fs-store';
import { SyncPlugin, runSync } from '../../lambda/update-content-sync/src/sync';

interface Options {
  secretId: string;
  dir: string;
  versions: string[];
  plugins: SyncPlugin[];
  product: string;
  keepDays: number;
}
function parseArgs(argv: string[]): Options {
  const given: { secretId?: string; dir?: string; versions?: string[]; packageName?: string; product?: string; cdkProfile: string } = {
    cdkProfile: DEFAULT_CDK_PROFILE,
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
      case '--secret-id': given.secretId = value(); break;
      case '--dir': given.dir = value(); break;
      case '--versions': given.versions = value().split(',').map((v) => v.trim()).filter(Boolean); break;
      case '--package': given.packageName = value(); break;
      case '--product': given.product = value(); break;
      case '--cdk-profile': given.cdkProfile = value(); break;
      default: throw new Error(`Unknown option ${flag}`);
    }
  }
  if (!given.dir) {
    throw new Error('Give --dir <folder>');
  }
  const settings = loadSettings(given.cdkProfile);
  return {
    secretId: given.secretId ?? settings.secretId,
    dir: given.dir,
    versions: given.versions ?? settings.atakVersions,
    plugins: given.packageName ? [{ packageName: given.packageName }] : settings.plugins,
    product: given.product ?? settings.product,
    keepDays: settings.keepDays,
  };
}
async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const result = await runSync(
    { product: options.product, atakVersions: options.versions, plugins: options.plugins, keepDays: options.keepDays },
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
