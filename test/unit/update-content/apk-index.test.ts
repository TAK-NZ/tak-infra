/**
 * Update content sync: APK manifest reader and index builder.
 *
 * The fixtures under test/__fixtures__/update-content are the real AndroidManifest.xml of the DataSync plugin builds
 * for ATAK 5.4 and 5.7, repacked into a ZIP that holds nothing else (about 1 KB each).
 */
import * as fs from 'fs';
import * as path from 'path';
import { abiFolderFor, readApk } from '../../../lambda/update-content-sync/src/apk';
import { buildProductInf, buildProductInfz, entryFromApk, parseProductInf, ProductEntry } from '../../../lambda/update-content-sync/src/product-inf';
import { indexFiles } from '../../../lambda/update-content-sync/src/index-files';
import { readZipEntry, writeZip } from '../../../lambda/update-content-sync/src/zip';

const FIXTURES = path.join(__dirname, '..', '..', '__fixtures__', 'update-content');
const apk57 = fs.readFileSync(path.join(FIXTURES, 'datasync-5.7.apk'));
const apk54 = fs.readFileSync(path.join(FIXTURES, 'datasync-5.4.apk'));

describe('zip', () => {
  it('reads back what it writes', () => {
    const zip = writeZip([{ name: 'a.txt', data: Buffer.from('hello hello hello') }, { name: 'b.txt', data: Buffer.alloc(0) }]);
    expect(readZipEntry(zip, 'a.txt')?.toString()).toBe('hello hello hello');
    expect(readZipEntry(zip, 'b.txt')?.length).toBe(0);
    expect(readZipEntry(zip, 'missing')).toBeUndefined();
  });

  it('is deterministic', () => {
    const entries = [{ name: 'product.inf', data: Buffer.from('x') }];
    expect(writeZip(entries).equals(writeZip(entries))).toBe(true);
  });

  it('rejects data that is not a ZIP', () => {
    expect(() => readZipEntry(Buffer.from('not a zip file at all, just text'), 'a')).toThrow(/Not a ZIP/);
  });
});

describe('readApk', () => {
  it('reads the plugin manifest values ATAK needs', () => {
    const info = readApk(apk57);
    expect(info.packageName).toBe('com.atakmap.android.datasync.plugin');
    expect(info.versionName).toBe('4.0.4 (a858109b) - [5.7.0]');
    expect(info.versionCode).toBe(1778946509);
    expect(info.minSdkVersion).toBe(21);
    expect(info.pluginApi).toBe('com.atakmap.app@5.7.0.CIV');
    expect(info.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(info.size).toBe(apk57.length);
  });

  it('rejects an archive without a manifest', () => {
    const zip = writeZip([{ name: 'classes.dex', data: Buffer.from('x') }]);
    expect(() => readApk(zip)).toThrow(/no AndroidManifest/);
  });

  it('rejects a manifest that is not binary XML', () => {
    const zip = writeZip([{ name: 'AndroidManifest.xml', data: Buffer.from('<manifest/>') }]);
    expect(() => readApk(zip)).toThrow(/binary XML/);
  });
});

describe('abiFolderFor', () => {
  // ATAK asks for the folder named by its plugin API without the package prefix and the flavor: com.atakmap.app@5.9.0.CIV -> 5.9.0
  it.each([
    ['com.atakmap.app@5.7.0.CIV', '5.7.0'],
    ['com.atakmap.app@5.4.0.CIV', '5.4.0'],
    ['com.atakmap.app@6.0.1.CIV', '6.0.1'],
    ['5.9.0', '5.9.0'],
  ])('%s -> %s', (pluginApi, folder) => {
    expect(abiFolderFor(pluginApi)).toBe(folder);
  });

  it('is the folder of the fixture APKs', () => {
    expect(abiFolderFor(readApk(apk57).pluginApi as string)).toBe('5.7.0');
    expect(abiFolderFor(readApk(apk54).pluginApi as string)).toBe('5.4.0');
  });

  it.each(['latest', '5.9', 'com.atakmap.app@5.9.CIV', '5.9.0.1.2'])('rejects %s', (value) => {
    expect(() => abiFolderFor(value)).toThrow(/Cannot derive/);
  });
});

describe('product.inf', () => {
  const entry = (overrides: Partial<ProductEntry> = {}): ProductEntry => ({
    ...entryFromApk(readApk(apk57), { displayName: 'DataSync', description: 'Sync plugin', apkFile: 'datasync.apk' }),
    ...overrides,
  });
  const lines = (text: string) => text.split('\n').filter((l) => l && !l.startsWith('#'));

  it('writes the 13 columns ATAK parses, with a SHA-256 hash', () => {
    const [line] = lines(buildProductInf([entry()]));
    const columns = line.split(',');
    expect(columns).toHaveLength(13);
    expect(columns.slice(0, 3)).toEqual(['Android', 'plugin', 'com.atakmap.android.datasync.plugin']);
    expect(columns[3]).toBe('DataSync');
    expect(columns[5]).toBe('1778946509');
    expect(columns[6]).toBe('datasync.apk');
    expect(columns[7]).toBe('');
    expect(columns[9]).toBe(readApk(apk57).sha256);
    expect(columns[10]).toBe('21');
    expect(columns[11]).toBe('com.atakmap.app@5.7.0.CIV');
    expect(columns[12]).toBe(String(apk57.length));
  });

  it('escapes commas and line breaks in the description the way ATAK reverses', () => {
    const [line] = lines(buildProductInf([entry({ description: 'one, two\nthree' })]));
    expect(line.split(',')).toHaveLength(13);
    expect(line).toContain('one\\u002c two\\nthree');
  });

  it('refuses a comma in a column that cannot be escaped', () => {
    expect(() => buildProductInf([entry({ displayName: 'Data, Sync' })])).toThrow(/displayName/);
  });

  it('refuses an empty description and a malformed hash', () => {
    expect(() => buildProductInf([entry({ description: '' })])).toThrow(/description/);
    expect(() => buildProductInf([entry({ sha256: 'abc' })])).toThrow(/sha256/);
  });

  it('writes the icon file in the icon column, and reads it back', () => {
    const [line] = lines(buildProductInf([entry({ iconFile: 'com.example.png' })]));
    expect(line.split(',')[7]).toBe('com.example.png');
    expect(parseProductInf(buildProductInf([entry({ iconFile: 'com.example.png' })]))[0].iconFile).toBe('com.example.png');
    expect(parseProductInf(buildProductInf([entry()]))[0].iconFile).toBeUndefined();
  });

  it('product.infz holds the icon next to product.inf', () => {
    const icon = Buffer.from('png bytes');
    const infz = buildProductInfz([entry({ iconFile: 'com.example.png' })], new Map([['com.example.png', icon]]));
    expect(readZipEntry(infz, 'com.example.png')?.equals(icon)).toBe(true);
    expect(readZipEntry(infz, 'product.inf')?.toString()).toContain(',com.example.png,');
  });

  it('names no icon whose bytes are not at hand, in the text index and in the ZIP', () => {
    const e = entry({ iconFile: 'missing.png' });
    expect(readZipEntry(buildProductInfz([e]), 'product.inf')?.toString()).not.toContain('missing.png');
    expect(indexFiles('', [e]).get('product.inf')!.toString()).not.toContain('missing.png');
    expect(readZipEntry(buildProductInfz([e]), 'missing.png')).toBeUndefined();
  });

  it('refuses a comma in an icon file name', () => {
    expect(() => buildProductInf([entry({ iconFile: 'a,b.png' })])).toThrow(/iconFile/);
  });

  it('is not an empty file when it lists no plugin', () => {
    const text = buildProductInf([]);
    expect(text.startsWith('#')).toBe(true);
    expect(lines(text)).toHaveLength(0);
  });

  it('product.infz is a ZIP holding product.inf', () => {
    const infz = buildProductInfz([entry()]);
    expect(readZipEntry(infz, 'product.inf')?.toString()).toBe(buildProductInf([entry()]));
  });

  it('refuses an APK that is not a plugin', () => {
    const info = { ...readApk(apk57), pluginApi: undefined };
    expect(() => entryFromApk(info, { displayName: 'x', description: 'x', apkFile: 'x.apk' })).toThrow(/not an ATAK plugin/);
  });
});

describe('indexFiles', () => {
  it('gives product.inf and product.infz for one folder, and an empty pair for the root', () => {
    const entry = entryFromApk(readApk(apk57), { displayName: 'DataSync', description: 'Sync plugin', apkFile: 'ds.apk' });
    const folder = indexFiles('5.7.0/', [entry]);
    expect([...folder.keys()].sort()).toEqual(['5.7.0/product.inf', '5.7.0/product.infz']);
    expect(readZipEntry(folder.get('5.7.0/product.infz')!, 'product.inf')?.toString()).toBe(folder.get('5.7.0/product.inf')!.toString());
    expect(parseProductInf(folder.get('5.7.0/product.inf')!.toString())).toEqual([entry]);
    expect(parseProductInf(indexFiles('', []).get('product.inf')!.toString())).toEqual([]);
  });
});
