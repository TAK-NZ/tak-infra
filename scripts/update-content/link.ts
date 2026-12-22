/**
 * Links a tak.gov account to the ATAK Update Server sync, or checks an existing link.
 *
 * Linking is a one-time, interactive step. The script asks tak.gov for a device code, prints a short code and a URL,
 * and waits while a person opens the URL in a browser, signs in (including the 2FA prompt) and enters the code. It then
 * stores the resulting refresh token in AWS Secrets Manager. The script never sees a password or a 2FA code.
 *
 *   npx ts-node scripts/update-content/link.ts                      link an account
 *   npx ts-node scripts/update-content/link.ts --check              show what the linked account can see
 *
 * The secret, the product and the ATAK versions come from takserver.updateServerContent in cdk.json (the profile
 * dev-test, or the one that --cdk-profile names); the options below override them.
 *
 * Options:
 *   --secret-id <name>   Secrets Manager secret holding the refresh token (created on first link)
 *   --check              refresh the token and list the plugin catalog; prints no token
 *   --product <name>     catalog product for --check
 *   --versions <list>    comma separated ATAK versions for --check, e.g. 5.9.0,5.10.0
 *   --filter <text>      with --check, only show plugins whose name or package contains this text
 *   --cdk-profile <name> profile of cdk.json to read the settings from (default dev-test)
 *
 * Uses the AWS CLI and the credentials in the environment (AWS_PROFILE, AWS_REGION). See docs/UPDATE_CONTENT.md.
 */
import {
  DeviceCode,
  TakGovError,
  emailFromIdToken,
  listPlugins,
  needsRelink,
  pollForTokens,
  refreshAccessToken,
  requestDeviceCode,
} from '../../lambda/update-content-sync/src/takgov';
import { readLink, writeLink } from './awscli';
import { DEFAULT_CDK_PROFILE, loadSettings } from './settings';

interface Options {
  secretId: string;
  check: boolean;
  product: string;
  versions: string[];
  filter?: string;
}

function parseArgs(argv: string[]): Options {
  const given: { secretId?: string; product?: string; versions?: string[]; cdkProfile: string } = { cdkProfile: DEFAULT_CDK_PROFILE };
  const options: Options = { secretId: '', check: false, product: '', versions: [] };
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
      case '--check': options.check = true; break;
      case '--product': given.product = value(); break;
      case '--versions': given.versions = value().split(',').map((v) => v.trim()).filter(Boolean); break;
      case '--filter': options.filter = value().toLowerCase(); break;
      case '--cdk-profile': given.cdkProfile = value(); break;
      default: throw new Error(`Unknown option ${flag}`);
    }
  }
  const settings = loadSettings(given.cdkProfile);
  options.secretId = given.secretId ?? settings.secretId;
  options.product = given.product ?? settings.product;
  options.versions = given.versions ?? settings.atakVersions;
  return options;
}
function showCode(device: DeviceCode): void {
  console.log('');
  console.log('Link a tak.gov account');
  console.log('  1. Open   ', device.verificationUri);
  console.log('  2. Sign in (including the 2FA prompt) and enter the code:');
  console.log('');
  console.log(`          ${device.userCode}`);
  console.log('');
  if (device.verificationUriComplete) {
    console.log('  Or open this link, which includes the code:');
    console.log(`     ${device.verificationUriComplete}`);
    console.log('');
  }
  console.log(`  The code expires in ${Math.round(device.expiresInSeconds / 60 * 10) / 10} minutes. Waiting for approval...`);
}

async function link(options: Options): Promise<void> {
  const device = await requestDeviceCode();
  showCode(device);
  const tokens = await pollForTokens(device);
  const now = new Date().toISOString();
  writeLink(options.secretId, {
    refresh_token: tokens.refreshToken as string,
    linked_at: now,
    linked_as: emailFromIdToken(tokens.idToken),
  });
  console.log(`Linked${emailFromIdToken(tokens.idToken) ? ` as ${emailFromIdToken(tokens.idToken)}` : ''}. Refresh token stored in secret ${options.secretId}.`);
}

async function check(options: Options): Promise<void> {
  const stored = readLink(options.secretId);
  console.log(`Link: ${stored.linked_as ?? 'unknown account'}, linked ${stored.linked_at}`);

  let tokens;
  try {
    tokens = await refreshAccessToken(stored.refresh_token);
  } catch (error) {
    if (needsRelink(error)) {
      throw new Error(`${(error as Error).message}\nThe link is no longer valid. Run this script without --check to link again.`);
    }
    throw error;
  }
  // tak.gov rotates the refresh token: the old one is dead now, so store the new one before anything else.
  if (tokens.refreshToken) {
    writeLink(options.secretId, { ...stored, refresh_token: tokens.refreshToken, refreshed_at: new Date().toISOString() });
    console.log('Refresh token rotated and stored.');
  }

  for (const version of options.versions) {
    try {
      const plugins = await listPlugins(tokens.accessToken, options.product, version);
      const shown = plugins.filter(
        (p) => !options.filter || `${p.displayName} ${p.packageName}`.toLowerCase().includes(options.filter),
      );
      console.log(`\n${options.product} ${version}: ${plugins.length} plugins${options.filter ? `, ${shown.length} match "${options.filter}"` : ''}`);
      for (const p of shown) {
        console.log(`  ${p.packageName ?? '?'}  |  ${p.displayName ?? '?'}  |  ${p.version ?? '?'}  |  revision ${p.revisionCode ?? '?'}  |  ${p.apkSizeBytes ?? '?'} bytes`);
      }
    } catch (error) {
      console.log(`\n${options.product} ${version}: ${(error as Error).message}`);
    }
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  await (options.check ? check(options) : link(options));
}

main().catch((error) => {
  console.error(error instanceof TakGovError || error instanceof Error ? error.message : error);
  process.exit(1);
});
