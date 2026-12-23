/**
 * Pulls plugin updates from tak.gov into TAK Server's web content (docs/UPDATE_CONTENT.md).
 *
 * For each configured ATAK version and each allow-listed plugin it compares tak.gov's revision code with the one in
 * that version folder's product.inf, downloads the APK when tak.gov has a higher one, checks it, and rewrites the
 * folder's index. Nothing is written when nothing changed. Storage and the stored login are passed in, so the Lambda
 * (files on the EFS, Secrets Manager) and the tests share this code.
 */
import { abiFolderFor, compareAbiFolders, readApk } from './apk';
import { indexFiles } from './index-files';
import { ProductEntry, entryFromApk, parseProductInf } from './product-inf';
import {
  CatalogPlugin,
  Transport,
  downloadApk,
  downloadIcon,
  http2Transport,
  listPlugins,
  needsRelink,
  refreshAccessToken,
} from './takgov';

export interface SyncPlugin {
  /** Android package id as tak.gov lists it, e.g. com.atakmap.android.datasync.plugin. */
  packageName: string;
  /** Used when tak.gov sends no display name. */
  displayName?: string;
  /** ATAK shows this in App Management. Falls back to tak.gov's description, then the display name. */
  description?: string;
}

export interface SyncConfig {
  /** tak.gov product, e.g. ATAK-CIV. */
  product: string;
  /** ATAK releases to serve, e.g. ["5.7.0", "5.8.0", "5.9.0"]. Each becomes a version folder of the same name. */
  atakVersions: string[];
  plugins: SyncPlugin[];
  /** Days an APK that no index lists any more stays, so a client that read the old index a moment ago can still get it. */
  keepDays: number;
}

/** No tak.gov account is linked in this account and region yet (no secret, or no token in it). A state, not a failure. */
export class NotLinkedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotLinkedError';
  }
}

export interface StoredLink {
  refresh_token: string;
  linked_at?: string;
  linked_as?: string;
  refreshed_at?: string;
}

/** The served directory: keys are paths below it, like "5.9.0/product.infz". */
export interface ContentStore {
  get(key: string): Promise<Buffer | undefined>;
  /** Writes a whole file or nothing: a reader never sees half of it. */
  put(key: string, data: Buffer): Promise<void>;
  delete(key: string): Promise<void>;
  /** The files below a prefix, with their age in milliseconds. */
  list(prefix: string): Promise<Array<{ key: string; ageMs: number }>>;
}

export interface LinkStore {
  read(): Promise<StoredLink>;
  write(link: StoredLink): Promise<void>;
}

export interface SyncDeps {
  store: ContentStore;
  link: LinkStore;
  transport?: Transport;
  log?: (message: string) => void;
  now?: () => Date;
}

export interface SyncResult {
  updated: string[];
  /** Plugins whose icon was fetched from tak.gov (new build, or an index that had none). */
  iconsFetched: string[];
  upToDate: string[];
  missing: string[];
  pruned: string[];
  errors: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A file name safe to use in a path and a URL. */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.endsWith('.apk') ? cleaned : `${cleaned}.apk`;
}

/**
 * Picks the APK's file name. A name must never be reused for different content (ATAK and proxies may keep a
 * file by name): when the preferred name is the one the index already uses, the version code goes in the name.
 */
export function chooseApkFileName(entry: { packageName: string; versionCode: number }, preferred: string | undefined, current: string | undefined): string {
  const fallback = `${entry.packageName}-${entry.versionCode}.apk`;
  if (!preferred) {
    return safeFileName(fallback);
  }
  const name = safeFileName(preferred);
  return name === current ? safeFileName(fallback) : name;
}

/** Stores the rotated refresh token. The old one is dead, so a failed write is retried before giving up. */
async function saveRotatedToken(link: LinkStore, stored: StoredLink, refreshToken: string, now: Date, log: (m: string) => void): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await link.write({ ...stored, refresh_token: refreshToken, refreshed_at: now.toISOString() });
      return;
    } catch (error) {
      lastError = error;
      log(`Saving the rotated tak.gov token failed (attempt ${attempt}): ${(error as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 500));
    }
  }
  throw new Error(`Could not save the rotated tak.gov refresh token, so the link is probably lost and needs linking again: ${(lastError as Error).message}`);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_ICON_BYTES = 2 * 1024 * 1024;

/**
 * The file name of a plugin's icon in the folder: <package>.png (or .jpg), or undefined when the bytes are not a PNG or
 * JPEG of a sane size. ATAK shows the icon in its App Management list, read from the ZIP next to product.inf.
 */
export function iconFileFor(packageName: string, data: Buffer): string | undefined {
  if (data.length < 8 || data.length > MAX_ICON_BYTES) {
    return undefined;
  }
  const isPng = data.subarray(0, 8).equals(PNG_SIGNATURE);
  const isJpeg = data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (!isPng && !isJpeg) {
    return undefined;
  }
  return `${packageName.replace(/[^a-zA-Z0-9._-]/g, '_')}.${isPng ? 'png' : 'jpg'}`;
}

/** The icon of a catalog entry, or undefined. A missing icon is not an error: ATAK shows its default one. */
async function fetchIcon(
  item: CatalogPlugin,
  packageName: string,
  accessToken: string,
  transport: Transport,
  log: (message: string) => void,
): Promise<{ file: string; data: Buffer } | undefined> {
  if (!item.iconUrl) {
    return undefined;
  }
  try {
    const data = await downloadIcon(item.iconUrl, accessToken, transport);
    const file = iconFileFor(packageName, data);
    if (!file) {
      log(`${packageName}: the icon from tak.gov is not a PNG or JPEG, leaving it out`);
      return undefined;
    }
    return { file, data };
  } catch (error) {
    log(`${packageName}: no icon (${(error as Error).message}), leaving it out`);
    return undefined;
  }
}

export async function runSync(config: SyncConfig, deps: SyncDeps): Promise<SyncResult> {
  const log = deps.log ?? (() => undefined);
  const now = deps.now ?? (() => new Date());
  const transport = deps.transport ?? http2Transport;
  const keepMs = config.keepDays * DAY_MS;
  const result: SyncResult = { updated: [], iconsFetched: [], upToDate: [], missing: [], pruned: [], errors: [] };

  const stored = await deps.link.read();
  let accessToken: string;
  try {
    const tokens = await refreshAccessToken(stored.refresh_token, transport);
    accessToken = tokens.accessToken;
    // tak.gov rotates the refresh token on every exchange: store the new one before doing anything else.
    if (tokens.refreshToken) {
      await saveRotatedToken(deps.link, stored, tokens.refreshToken, now(), log);
    }
  } catch (error) {
    if (needsRelink(error)) {
      throw new Error(`${(error as Error).message}. The tak.gov link is no longer valid: run scripts/update-content/link.ts again.`);
    }
    throw error;
  }

  for (const atakVersion of config.atakVersions) {
    const abi = abiFolderFor(atakVersion);
    let catalog: CatalogPlugin[];
    try {
      catalog = await listPlugins(accessToken, config.product, atakVersion, transport);
    } catch (error) {
      result.errors.push(`${config.product} ${atakVersion}: ${(error as Error).message}`);
      continue;
    }

    const existingText = await deps.store.get(`${abi}/product.inf`);
    const entries: ProductEntry[] = existingText ? parseProductInf(existingText.toString('utf8')) : [];
    let changed = false;

    for (const plugin of config.plugins) {
      const label = `${plugin.packageName} for ATAK ${abi}`;
      try {
        const item = catalog.find((c) => c.packageName === plugin.packageName);
        if (!item) {
          log(`${label}: not in the tak.gov catalog, leaving it as it is`);
          result.missing.push(label);
          continue;
        }
        if (!item.apkUrl || item.revisionCode === undefined) {
          throw new Error('the catalog entry has no apk_url or revision_code');
        }
        const current = entries.find((e) => e.packageName === plugin.packageName);
        if (current && item.revisionCode <= current.revisionCode) {
          // An index written before icons existed (or whose icon file is gone) gets its icon without a new build
          if (item.iconUrl && !(current.iconFile && (await deps.store.get(`${abi}/${current.iconFile}`)))) {
            const icon = await fetchIcon(item, plugin.packageName, accessToken, transport, log);
            if (icon) {
              await deps.store.put(`${abi}/${icon.file}`, icon.data);
              current.iconFile = icon.file;
              changed = true;
              result.iconsFetched.push(label);
            }
          }
          log(`${label}: up to date (revision ${current.revisionCode})`);
          result.upToDate.push(label);
          continue;
        }

        log(`${label}: revision ${current?.revisionCode ?? 'none'} -> ${item.revisionCode}, downloading`);
        const download = await downloadApk(item.apkUrl, accessToken, transport);
        const info = readApk(download.data);
        if (info.packageName !== plugin.packageName) {
          throw new Error(`the download is package ${info.packageName}`);
        }
        if (!info.pluginApi || abiFolderFor(info.pluginApi) !== abi) {
          throw new Error(`the APK targets ${info.pluginApi ?? 'no plugin API'}, not ATAK ${abi}`);
        }
        if (info.versionCode !== item.revisionCode) {
          throw new Error(`the APK has versionCode ${info.versionCode}, the catalog says ${item.revisionCode}`);
        }
        if (item.apkSizeBytes !== undefined && item.apkSizeBytes !== info.size) {
          throw new Error(`the APK is ${info.size} bytes, the catalog says ${item.apkSizeBytes}`);
        }
        if (item.apkHash !== undefined && item.apkHash !== info.sha256) {
          throw new Error(`the APK's SHA-256 is ${info.sha256}, the catalog says ${item.apkHash}`);
        }

        const apkFile = chooseApkFileName(
          { packageName: info.packageName, versionCode: info.versionCode },
          download.filename,
          current?.apkFile,
        );
        const displayName = item.displayName || plugin.displayName || plugin.packageName;
        const icon = await fetchIcon(item, plugin.packageName, accessToken, transport, log);
        const entry = entryFromApk(info, {
          displayName: displayName.replace(/,/g, ' '),
          description: (plugin.description || item.description || displayName).trim(),
          apkFile,
          iconFile: icon?.file ?? current?.iconFile,
        });

        // The APK and the icon go first, so an index never names a file that is not there yet.
        await deps.store.put(`${abi}/${apkFile}`, download.data);
        if (icon) {
          await deps.store.put(`${abi}/${icon.file}`, icon.data);
          result.iconsFetched.push(label);
        }
        if (current) {
          entries.splice(entries.indexOf(current), 1);
        }
        entries.push(entry);
        changed = true;
        result.updated.push(`${label}: ${info.versionName} (revision ${info.versionCode})`);
      } catch (error) {
        result.errors.push(`${label}: ${(error as Error).message}`);
      }
    }

    if (changed) {
      // The icons go into product.infz, next to product.inf: ATAK reads them from the extracted ZIP
      const icons = new Map<string, Buffer>();
      for (const entry of entries) {
        const data = entry.iconFile ? await deps.store.get(`${abi}/${entry.iconFile}`) : undefined;
        if (entry.iconFile && data) {
          icons.set(entry.iconFile, data);
        }
      }
      for (const [key, data] of indexFiles(`${abi}/`, entries, icons)) {
        await deps.store.put(key, data);
      }
    }

    // An APK that no index lists any more goes after the grace period. Only when the folder has an index: without one,
    // nothing says which files are in use.
    if (entries.length) {
      const listed = new Set(entries.map((e) => `${abi}/${e.apkFile}`));
      for (const file of await deps.store.list(`${abi}/`)) {
        if (file.key.endsWith('.apk') && !listed.has(file.key) && file.ageMs > keepMs) {
          await deps.store.delete(file.key);
          result.pruned.push(file.key);
          log(`${file.key}: no longer listed and older than ${config.keepDays} days, removed`);
        }
      }
    }
  }

  // repositories.inf: the list of version folders that ATAK's "Check Versions" button reads (one version per line, oldest first by number: 5.9.0 before 5.10.0). Without it
  // that button says "Version 2.0 update server format not found".
  const served: string[] = [];
  for (const atakVersion of config.atakVersions) {
    const abi = abiFolderFor(atakVersion);
    if (await deps.store.get(`${abi}/product.infz`)) {
      served.push(abi);
    }
  }
  if (served.length) {
    const listing = Buffer.from(`${[...new Set(served)].sort(compareAbiFolders).join('\n')}\n`, 'utf8');
    const existing = await deps.store.get('repositories.inf');
    if (!existing || !existing.equals(listing)) {
      await deps.store.put('repositories.inf', listing);
    }
  }

  // The index ATAK reads when no folder matches its version: empty, so that client sees no updates, not a build made for
  // another ATAK release (and not an error).
  if (!(await deps.store.get('product.infz'))) {
    for (const [key, data] of indexFiles('', [])) {
      await deps.store.put(key, data);
    }
  }
  return result;
}
