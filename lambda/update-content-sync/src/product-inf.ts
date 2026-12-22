/**
 * Builds the index files an ATAK Update Server serves.
 *
 * ATAK (RemoteProductProvider, GetRepoIndexOperation) asks for <base>/<ATAK ABI version>/product.infz, a ZIP that
 * holds product.inf, and falls back to <base>/product.infz when that folder does not exist. A product.inf line is:
 *
 *   Android,plugin,<package>,<name>,<version>,<revision code>,<apk>,<icon>,<description>,<sha256>,<min SDK>,<tak requirement>,<size>
 *
 * The hash column is SHA-256 (ATAK verifies a download with HashingUtils.sha256sum). The APK column can be relative to
 * the folder holding product.inf.
 */
import { ApkInfo } from './apk';
import { ZipFileEntry, writeZip } from './zip';

export interface ProductEntry {
  /** Android package id, from the APK. */
  packageName: string;
  /** Name shown in ATAK's App Management screen. */
  displayName: string;
  /** Free text shown next to the name, from the APK's versionName. */
  version: string;
  /** Integer ATAK compares with the installed versionCode to offer an update. */
  revisionCode: number;
  /** APK file name, relative to the folder holding the index. */
  apkFile: string;
  /**
   * Icon file name. ATAK shows it in the App Management list. It is read from the extracted product.infz, so the file must
   * be inside the ZIP, next to product.inf (a URL does not work). Empty: ATAK shows its default icon.
   */
  iconFile?: string;
  description: string;
  sha256: string;
  minSdkVersion: number;
  /** Plugin API the APK was built for, e.g. "com.atakmap.app@5.7.0.CIV". */
  takRequirement: string;
  size: number;
}

export function entryFromApk(
  apk: ApkInfo,
  fields: { displayName: string; description: string; apkFile: string; iconFile?: string },
): ProductEntry {
  if (!apk.pluginApi) {
    throw new Error(`${fields.apkFile} has no plugin-api meta-data, so it is not an ATAK plugin`);
  }
  return {
    packageName: apk.packageName,
    displayName: fields.displayName,
    version: apk.versionName,
    revisionCode: apk.versionCode,
    apkFile: fields.apkFile,
    iconFile: fields.iconFile,
    description: fields.description,
    sha256: apk.sha256,
    minSdkVersion: apk.minSdkVersion,
    takRequirement: apk.pluginApi,
    size: apk.size,
  };
}

/** Commas separate columns, so fields cannot contain one. Free text is escaped the way ATAK reverses it. */
function plain(field: string, value: string): string {
  if (/[,\r\n]/.test(value)) {
    throw new Error(`${field} must not contain a comma or line break: ${JSON.stringify(value)}`);
  }
  return value;
}

function escapedText(value: string): string {
  return value.replace(/,/g, '\\u002c').replace(/\r?\n/g, '\\n');
}

/** ATAK skips lines starting with "#". The header also keeps an index with no plugins from being an empty file. */
const HEADER =
  '#platform,type,package,name,version,revision code,apk,icon,description,sha256,os requirement,tak requirement,apk size\n';

export function buildProductInf(entries: ProductEntry[]): string {
  const sorted = [...entries].sort(
    (a, b) => a.packageName.localeCompare(b.packageName) || a.apkFile.localeCompare(b.apkFile),
  );
  const lines = sorted.map((e) => {
    if (!e.description) {
      throw new Error(`${e.apkFile}: description must not be empty`);
    }
    if (!/^[0-9a-f]{64}$/.test(e.sha256)) {
      throw new Error(`${e.apkFile}: sha256 must be 64 hex characters`);
    }
    return [
      'Android',
      'plugin',
      plain('packageName', e.packageName),
      plain('displayName', e.displayName),
      plain('version', e.version),
      String(e.revisionCode),
      plain('apkFile', e.apkFile),
      plain('iconFile', e.iconFile ?? ''),
      escapedText(e.description),
      e.sha256,
      String(e.minSdkVersion),
      plain('takRequirement', e.takRequirement),
      String(e.size),
    ].join(',');
  });
  return HEADER + lines.map((line) => `${line}\n`).join('');
}

/** An entry names an icon only if its bytes are at hand, so the index never points at a file that is not in the ZIP. */
export function keepAvailableIcons(entries: ProductEntry[], icons: Map<string, Buffer>): ProductEntry[] {
  return entries.map((e) => (e.iconFile && icons.has(e.iconFile) ? e : { ...e, iconFile: undefined }));
}

/**
 * product.infz: a ZIP holding product.inf and the icon files it names. An empty entry list gives an index that offers
 * nothing. `icons` maps an icon file name to its bytes; an entry whose icon is not there gets no icon.
 */
export function buildProductInfz(entries: ProductEntry[], icons: Map<string, Buffer> = new Map()): Buffer {
  const usable = keepAvailableIcons(entries, icons);
  const files: ZipFileEntry[] = [{ name: 'product.inf', data: Buffer.from(buildProductInf(usable), 'utf8') }];
  for (const name of new Set(usable.map((e) => e.iconFile).filter((n): n is string => !!n))) {
    files.push({ name, data: icons.get(name) as Buffer });
  }
  return writeZip(files);
}

/**
 * Reads a product.inf back into entries, so a sync can replace one plugin and keep the others. Lines that start
 * with "#" and lines ATAK would not accept are skipped.
 */
export function parseProductInf(text: string): ProductEntry[] {
  const entries: ProductEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) {
      continue;
    }
    const c = line.split(',');
    if (c.length < 12 || c[0] !== 'Android' || c[1] !== 'plugin') {
      continue;
    }
    entries.push({
      packageName: c[2],
      displayName: c[3],
      version: c[4],
      revisionCode: Number(c[5]),
      apkFile: c[6],
      iconFile: c[7] || undefined,
      description: c[8].replace(/\\u002c/g, ',').replace(/\\n/g, '\n'),
      sha256: c[9],
      minSdkVersion: Number(c[10]),
      takRequirement: c[11],
      size: c.length > 12 ? Number(c[12]) : 0,
    });
  }
  return entries;
}
