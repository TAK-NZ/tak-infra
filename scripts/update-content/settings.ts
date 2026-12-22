/**
 * The update server settings of a profile in cdk.json (`context.<profile>.takserver.updateServerContent`), for the command line
 * scripts. cdk.json is the one place for them: the scripts have no defaults of their own.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { SyncPlugin } from '../../lambda/update-content-sync/src/sync';
export interface FileSettings {
  secretId: string;
  product: string;
  atakVersions: string[];
  plugins: SyncPlugin[];
  keepDays: number;
}
export const DEFAULT_CDK_PROFILE = 'dev-test';
export function loadSettings(profile: string = DEFAULT_CDK_PROFILE, cdkJsonPath: string = join(__dirname, '..', '..', 'cdk.json')): FileSettings {
  const context = JSON.parse(readFileSync(cdkJsonPath, 'utf8')).context ?? {};
  const settings = context[profile]?.takserver?.updateServerContent;
  if (!settings) {
    throw new Error(`cdk.json has no context.${profile}.takserver.updateServerContent (--cdk-profile picks the profile)`);
  }
  for (const key of ['secretId', 'product', 'atakVersions', 'plugins', 'keepDays'] as const) {
    if (settings[key] === undefined) {
      throw new Error(`cdk.json context.${profile}.takserver.updateServerContent.${key} is missing`);
    }
  }
  return settings as FileSettings;
}
