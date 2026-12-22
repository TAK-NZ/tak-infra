/**
 * tak.gov sync: decides what to download, checks it, rewrites the version folder index, and removes old APKs.
 *
 * Uses the manifest-only APK fixtures (DataSync for ATAK 5.4 and 5.7), a fake tak.gov and an in-memory directory.
 */
import * as fs from 'fs';
import * as path from 'path';
import { compareAbiFolders, readApk } from '../../../lambda/update-content-sync/src/apk';
import { readZipEntry } from '../../../lambda/update-content-sync/src/zip';
import { indexFiles } from '../../../lambda/update-content-sync/src/index-files';
import { ProductEntry, buildProductInf, entryFromApk, parseProductInf } from '../../../lambda/update-content-sync/src/product-inf';
import { StoredLink, SyncConfig, SyncDeps, chooseApkFileName, iconFileFor, runSync, safeFileName } from '../../../lambda/update-content-sync/src/sync';
import { HttpResult, Transport, downloadApk, filenameFromContentDisposition } from '../../../lambda/update-content-sync/src/takgov';

const FIXTURES = path.join(__dirname, '..', '..', '__fixtures__', 'update-content');
const apk57 = fs.readFileSync(path.join(FIXTURES, 'datasync-5.7.apk'));
const apk54 = fs.readFileSync(path.join(FIXTURES, 'datasync-5.4.apk'));
const info57 = readApk(apk57);
const PACKAGE = info57.packageName;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The first bytes of a PNG are all the sync looks at; the rest is padding. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('icon pixels')]);
const ICON_FILE = 'com.atakmap.android.datasync.plugin.png';

const json = (status: number, body: unknown): HttpResult => ({ status, body: Buffer.from(JSON.stringify(body)) });

function catalogItem(overrides: Record<string, unknown> = {}) {
  return {
    package_name: PACKAGE,
    display_name: 'Data Sync',
    description: 'Synchronization of data within a feed',
    version: info57.versionName,
    revision_code: info57.versionCode,
    apk_url: 'https://tak.gov/eud_api/software/v1/plugins/datasync-5-7-0-civ/apk',
    apk_hash: info57.sha256,
    apk_size_bytes: info57.size,
    icon_url: 'https://tak.gov/eud_api/software/v1/plugins/datasync-5-7-0-civ/icon',
    ...overrides,
  };
}

interface World {
  deps: SyncDeps;
  files: Map<string, { data: Buffer; ageMs: number }>;
  puts: string[];
  deletes: string[];
  link: { current: StoredLink; writes: StoredLink[]; failWrites: boolean };
}

/** Builds a fake tak.gov and an in-memory directory. `apkBody` is what the download returns. */
function world(options: { item?: Record<string, unknown> | null; apkBody?: Buffer; disposition?: string; refreshResponse?: HttpResult; iconResponse?: HttpResult } = {}): World {
  const files = new Map<string, { data: Buffer; ageMs: number }>();
  const puts: string[] = [];
  const deletes: string[] = [];
  const link = { current: { refresh_token: 'old-token', linked_as: 'someone' } as StoredLink, writes: [] as StoredLink[], failWrites: false };

  const transport: Transport = {
    post: async () => options.refreshResponse ?? json(200, { access_token: 'access', refresh_token: 'new-token' }),
    get: async (url) => {
      if (url.includes('product_version')) {
        return json(200, options.item === null ? [] : [options.item ?? catalogItem()]);
      }
      if (url.endsWith('/icon')) {
        return options.iconResponse ?? { status: 200, body: PNG, headers: { 'content-type': 'image/png' } };
      }
      return {
        status: 200,
        body: options.apkBody ?? apk57,
        headers: options.disposition ? { 'content-disposition': options.disposition } : {},
        visited: [url, 'https://tak.gov/rails/active_storage/blobs/redirect/abc/ATAK-Plugin-datasync-4.0.8-55fd2ab4-5.7.0-civ-release.apk', 'https://s3.example/opaque-id'],
      };
    },
  };

  const deps: SyncDeps = {
    transport,
    store: {
      get: async (key) => files.get(key)?.data,
      put: async (key, data) => { files.set(key, { data, ageMs: 0 }); puts.push(key); },
      delete: async (key) => { files.delete(key); deletes.push(key); },
      list: async (prefix) =>
        [...files.entries()]
          .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
          .map(([key, file]) => ({ key, ageMs: file.ageMs })),
    },
    link: {
      read: async () => link.current,
      write: async (value) => {
        if (link.failWrites) throw new Error('secret write refused');
        link.writes.push(value);
        link.current = value;
      },
    },
    now: () => new Date('2026-01-02T03:04:05Z'),
  };
  return { deps, files, puts, deletes, link };
}

/** Puts a 5.7.0 folder with an older DataSync build (and its icon) into the directory, with the root index and repositories.inf (so only the folder is under test). */
function seedOldFolder(w: World, revision = info57.versionCode - 100, apkFile = 'old-datasync.apk', withIcon = true): void {
  const entry: ProductEntry = {
    ...entryFromApk(info57, { displayName: 'DataSync', description: 'old', apkFile, iconFile: withIcon ? ICON_FILE : undefined }),
    revisionCode: revision,
    version: 'old',
  };
  for (const [key, data] of indexFiles('5.7.0/', [entry], new Map([[ICON_FILE, PNG]]))) {
    w.files.set(key, { data, ageMs: 0 });
  }
  w.files.set(`5.7.0/${apkFile}`, { data: Buffer.from('old apk'), ageMs: 0 });
  if (withIcon) {
    w.files.set(`5.7.0/${ICON_FILE}`, { data: PNG, ageMs: 0 });
  }
  for (const [key, data] of indexFiles('', [])) {
    w.files.set(key, { data, ageMs: 0 });
  }
  w.files.set('repositories.inf', { data: Buffer.from('5.7.0\n'), ageMs: 0 });
}

const config: SyncConfig = { product: 'ATAK-CIV', atakVersions: ['5.7.0'], plugins: [{ packageName: PACKAGE }], keepDays: 7 };

describe('runSync', () => {
  it('downloads a newer build, writes the APK before the index, and keeps the old APK for now', async () => {
    const w = world({ disposition: 'attachment; filename="datasync-new.apk"' });
    seedOldFolder(w);
    const result = await runSync(config, w.deps);

    expect(result.errors).toEqual([]);
    expect(result.updated).toHaveLength(1);
    expect(w.puts[0]).toBe('5.7.0/datasync-new.apk');
    expect(w.puts.slice(1).sort()).toEqual([`5.7.0/${ICON_FILE}`, '5.7.0/product.inf', '5.7.0/product.infz']);
    expect(w.deletes).toEqual([]);
    expect(w.files.has('5.7.0/old-datasync.apk')).toBe(true);
    expect(w.files.get('5.7.0/datasync-new.apk')?.data.equals(apk57)).toBe(true);

    const [entry] = parseProductInf(w.files.get('5.7.0/product.inf')!.data.toString());
    expect(entry).toMatchObject({ packageName: PACKAGE, displayName: 'Data Sync', apkFile: 'datasync-new.apk', revisionCode: info57.versionCode, sha256: info57.sha256 });
  });

  it('does nothing when tak.gov has the revision the index already lists', async () => {
    const w = world();
    seedOldFolder(w, info57.versionCode);
    const result = await runSync(config, w.deps);
    expect(result.upToDate).toHaveLength(1);
    expect(result.updated).toEqual([]);
    expect(w.puts).toEqual([]);
    expect(w.deletes).toEqual([]);
  });

  it('never goes back to a lower revision', async () => {
    const w = world();
    seedOldFolder(w, info57.versionCode + 50);
    const result = await runSync(config, w.deps);
    expect(result.upToDate).toHaveLength(1);
    expect(w.puts).toEqual([]);
  });

  it('creates the folder when it does not exist yet, and an empty root index', async () => {
    const w = world({ disposition: 'attachment; filename="x.apk"' });
    const result = await runSync(config, w.deps);
    expect(result.updated).toHaveLength(1);
    expect(w.files.has('5.7.0/product.infz')).toBe(true);
    expect(parseProductInf(w.files.get('product.inf')!.data.toString())).toEqual([]);
    expect(w.files.has('product.infz')).toBe(true);
  });

  it('leaves an existing root index alone', async () => {
    const w = world();
    seedOldFolder(w, info57.versionCode);
    const before = w.files.get('product.infz')!.data;
    await runSync(config, w.deps);
    expect(w.files.get('product.infz')!.data).toBe(before);
    expect(w.puts).not.toContain('product.infz');
  });

  it('keeps the other plugins listed in the same folder', async () => {
    const w = world({ disposition: 'attachment; filename="datasync-new.apk"' });
    seedOldFolder(w);
    const other: ProductEntry = { ...entryFromApk(info57, { displayName: 'Other', description: 'other', apkFile: 'other.apk' }), packageName: 'com.example.other', revisionCode: 7 };
    const current = parseProductInf(w.files.get('5.7.0/product.inf')!.data.toString());
    for (const [key, data] of indexFiles('5.7.0/', [...current, other])) w.files.set(key, { data, ageMs: 0 });

    await runSync(config, w.deps);
    const packages = parseProductInf(w.files.get('5.7.0/product.inf')!.data.toString()).map((e) => e.packageName).sort();
    expect(packages).toEqual(['com.atakmap.android.datasync.plugin', 'com.example.other']);
  });

  it('names the file from the redirect chain when there is no Content-Disposition', async () => {
    const w = world();
    await runSync(config, w.deps);
    expect(w.puts[0]).toBe('5.7.0/ATAK-Plugin-datasync-4.0.8-55fd2ab4-5.7.0-civ-release.apk');
  });

  it('reports a plugin missing from the catalog and leaves the folder alone', async () => {
    const w = world({ item: null });
    seedOldFolder(w);
    const result = await runSync(config, w.deps);
    expect(result.missing).toHaveLength(1);
    expect(w.puts).toEqual([]);
  });

  it.each([
    ['a hash that does not match', { apkBody: apk57, item: catalogItem({ apk_hash: 'a'.repeat(64) }) }, /SHA-256/],
    ['a size that does not match', { item: catalogItem({ apk_size_bytes: 1 }) }, /bytes/],
    ['a version code that does not match', { item: catalogItem({ revision_code: info57.versionCode + 1, apk_hash: undefined }) }, /versionCode/],
    ['an APK built for another ATAK version', { apkBody: apk54, item: catalogItem({ apk_hash: undefined, apk_size_bytes: undefined, revision_code: readApk(apk54).versionCode }) }, /targets com.atakmap.app@5.4.0.CIV, not ATAK 5.7.0/],
    ['a download that is not an APK', { apkBody: Buffer.from('not an apk') }, /ZIP/],
  ])('refuses %s and writes nothing', async (_name, options, message) => {
    const w = world(options as any);
    seedOldFolder(w, 1);
    const result = await runSync(config, w.deps);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(message as RegExp);
    expect(w.puts).toEqual([]);
    expect(w.deletes).toEqual([]);
  });

  it('syncs the plugins it can when another fails', async () => {
    const w = world();
    const two: SyncConfig = { ...config, plugins: [{ packageName: 'com.example.absent' }, { packageName: PACKAGE }] };
    const result = await runSync(two, w.deps);
    expect(result.missing).toHaveLength(1);
    expect(result.updated).toHaveLength(1);
  });
});

describe('runSync and the icon in the App Management list', () => {
  const infz = (w: World) => w.files.get('5.7.0/product.infz')!.data;
  const rows = (w: World) => parseProductInf(w.files.get('5.7.0/product.inf')!.data.toString());

  it('fetches the icon with a new build, writes it before the index, and puts it in product.infz', async () => {
    const w = world({ disposition: 'attachment; filename="datasync-new.apk"' });
    seedOldFolder(w, info57.versionCode - 100, 'old-datasync.apk', false);
    const result = await runSync(config, w.deps);
    expect(result.iconsFetched).toHaveLength(1);
    expect(w.puts.indexOf(`5.7.0/${ICON_FILE}`)).toBeGreaterThan(w.puts.indexOf('5.7.0/datasync-new.apk'));
    expect(w.puts.indexOf(`5.7.0/${ICON_FILE}`)).toBeLessThan(w.puts.indexOf('5.7.0/product.infz'));
    expect(rows(w)[0].iconFile).toBe(ICON_FILE);
    // ATAK reads the icon from the extracted ZIP, next to product.inf
    expect(readZipEntry(infz(w), ICON_FILE)?.equals(PNG)).toBe(true);
    expect(readZipEntry(infz(w), 'product.inf')?.toString()).toContain(`,${ICON_FILE},`);
  });

  it('adds the icon to an index that has none, without a new build', async () => {
    const w = world();
    seedOldFolder(w, info57.versionCode, 'current.apk', false);
    const result = await runSync(config, w.deps);
    expect(result.updated).toEqual([]);
    expect(result.iconsFetched).toHaveLength(1);
    expect(w.puts).not.toContain('5.7.0/current.apk');
    expect(rows(w)[0].iconFile).toBe(ICON_FILE);
    expect(readZipEntry(infz(w), ICON_FILE)?.equals(PNG)).toBe(true);
    expect(rows(w)[0].apkFile).toBe('current.apk');
  });

  it('fetches it again when the index names an icon whose file is gone', async () => {
    const w = world();
    seedOldFolder(w, info57.versionCode, 'current.apk');
    w.files.delete(`5.7.0/${ICON_FILE}`);
    const result = await runSync(config, w.deps);
    expect(result.iconsFetched).toHaveLength(1);
    expect(w.files.has(`5.7.0/${ICON_FILE}`)).toBe(true);
  });

  it('does nothing when the icon is already there', async () => {
    const w = world();
    seedOldFolder(w, info57.versionCode, 'current.apk');
    const result = await runSync(config, w.deps);
    expect(result.iconsFetched).toEqual([]);
    expect(w.puts).toEqual([]);
  });

  it('leaves the icon out, and still syncs, when tak.gov has none or sends something that is not an image', async () => {
    const noUrl = world({ item: catalogItem({ icon_url: undefined }) });
    seedOldFolder(noUrl, 1, 'old.apk', false);
    expect((await runSync(config, noUrl.deps)).errors).toEqual([]);
    expect(rows(noUrl)[0].iconFile).toBeUndefined();
    expect(readZipEntry(infz(noUrl), 'product.inf')).toBeDefined();

    const html = world({ iconResponse: { status: 200, body: Buffer.from('<html>login</html>') } });
    seedOldFolder(html, 1, 'old.apk', false);
    const result = await runSync(config, html.deps);
    expect(result.errors).toEqual([]);
    expect(result.updated).toHaveLength(1);
    expect(rows(html)[0].iconFile).toBeUndefined();
  });

  it('leaves the icon out, and still syncs, when the icon download fails', async () => {
    const w = world({ iconResponse: { status: 500, body: Buffer.alloc(0) } });
    seedOldFolder(w, 1, 'old.apk', false);
    const result = await runSync(config, w.deps);
    expect(result.errors).toEqual([]);
    expect(result.updated).toHaveLength(1);
    expect(rows(w)[0].iconFile).toBeUndefined();
  });

  it('keeps the old icon when a new build comes and the icon cannot be fetched', async () => {
    const w = world({ iconResponse: { status: 500, body: Buffer.alloc(0) }, disposition: 'attachment; filename="datasync-new.apk"' });
    seedOldFolder(w);
    await runSync(config, w.deps);
    expect(rows(w)[0].iconFile).toBe(ICON_FILE);
    expect(readZipEntry(infz(w), ICON_FILE)?.equals(PNG)).toBe(true);
  });

  it('keeps the icons of the other plugins in the folder', async () => {
    const w = world({ disposition: 'attachment; filename="datasync-new.apk"' });
    seedOldFolder(w);
    const otherIcon = Buffer.concat([PNG, Buffer.from('other')]);
    const other: ProductEntry = { ...entryFromApk(info57, { displayName: 'Other', description: 'other', apkFile: 'other.apk', iconFile: 'com.example.other.png' }), packageName: 'com.example.other', revisionCode: 7 };
    w.files.set('5.7.0/com.example.other.png', { data: otherIcon, ageMs: 0 });
    const current = parseProductInf(w.files.get('5.7.0/product.inf')!.data.toString());
    for (const [key, data] of indexFiles('5.7.0/', [...current, other], new Map([[ICON_FILE, PNG], ['com.example.other.png', otherIcon]]))) w.files.set(key, { data, ageMs: 0 });
    await runSync(config, w.deps);
    expect(readZipEntry(infz(w), 'com.example.other.png')?.equals(otherIcon)).toBe(true);
    expect(rows(w).find((r) => r.packageName === 'com.example.other')?.iconFile).toBe('com.example.other.png');
  });

  it('iconFileFor accepts PNG and JPEG only, of a sane size', () => {
    expect(iconFileFor('p.q', PNG)).toBe('p.q.png');
    expect(iconFileFor('p.q', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]))).toBe('p.q.jpg');
    expect(iconFileFor('p.q', Buffer.from('GIF89a......'))).toBeUndefined();
    expect(iconFileFor('p.q', Buffer.alloc(3))).toBeUndefined();
    expect(iconFileFor('p.q', Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]))).toBeUndefined();
    expect(iconFileFor('a b/c', PNG)).toBe('a_b_c.png');
  });
});

describe('runSync lists the version folders in repositories.inf', () => {
  it('writes it once there is a folder with an index, and not again when nothing changed', async () => {
    const w = world({ disposition: 'attachment; filename="x.apk"' });
    await runSync(config, w.deps);
    expect(w.files.get('repositories.inf')?.data.toString()).toBe('5.7.0\n');
    w.puts.length = 0;
    await runSync(config, w.deps);
    expect(w.puts).not.toContain('repositories.inf');
  });

  it('lists every configured folder that has an index, sorted, and no folder without one', async () => {
    const w = world({ item: null });
    seedOldFolder(w);
    for (const [key, data] of indexFiles('5.8.0/', [])) w.files.set(key, { data, ageMs: 0 });
    const result = await runSync({ ...config, atakVersions: ['5.9.0', '5.8.0', '5.7.0'] }, w.deps);
    expect(result.errors).toEqual([]);
    expect(w.files.get('repositories.inf')?.data.toString()).toBe('5.7.0\n5.8.0\n');
  });

  it('sorts by version number: 5.10.0 comes after 5.9.0, not before 5.7.0', async () => {
    const w = world({ item: null });
    seedOldFolder(w);
    for (const folder of ['5.8.0', '5.9.0', '5.10.0']) {
      for (const [key, data] of indexFiles(`${folder}/`, [])) w.files.set(key, { data, ageMs: 0 });
    }
    const result = await runSync({ ...config, atakVersions: ['5.10.0', '5.9.0', '5.7.0', '5.8.0'] }, w.deps);
    expect(result.errors).toEqual([]);
    expect(w.files.get('repositories.inf')?.data.toString()).toBe('5.7.0\n5.8.0\n5.9.0\n5.10.0\n');
  });
  it('compareAbiFolders orders by number', () => {
    expect(['5.10.0', '6.0.0', '5.9.0', '5.7.0', '5.9.1', '5.100.0'].sort(compareAbiFolders)).toEqual(['5.7.0', '5.9.0', '5.9.1', '5.10.0', '5.100.0', '6.0.0']);
    expect(compareAbiFolders('5.9.0', '5.9.0')).toBe(0);
  });
  it('is not written when no folder has an index', async () => {
    const w = world({ item: null });
    await runSync(config, w.deps);
    expect(w.files.has('repositories.inf')).toBe(false);
  });

  it('is rewritten when a folder is added', async () => {
    const w = world({ item: null });
    seedOldFolder(w);
    await runSync(config, w.deps);
    expect(w.files.get('repositories.inf')?.data.toString()).toBe('5.7.0\n');
    for (const [key, data] of indexFiles('5.8.0/', [])) w.files.set(key, { data, ageMs: 0 });
    await runSync({ ...config, atakVersions: ['5.7.0', '5.8.0'] }, w.deps);
    expect(w.files.get('repositories.inf')?.data.toString()).toBe('5.7.0\n5.8.0\n');
  });
});

describe('runSync removes old APKs', () => {
  const upToDate = (w: World) => {
    seedOldFolder(w, info57.versionCode, 'current.apk');
  };

  it('removes an APK that no index lists once it is older than the grace period', async () => {
    const w = world();
    upToDate(w);
    w.files.set('5.7.0/leftover.apk', { data: Buffer.from('x'), ageMs: 8 * DAY_MS });
    const result = await runSync(config, w.deps);
    expect(result.pruned).toEqual(['5.7.0/leftover.apk']);
    expect(w.files.has('5.7.0/leftover.apk')).toBe(false);
  });

  it('keeps a recent unlisted APK, because a client may have read the old index a moment ago', async () => {
    const w = world();
    upToDate(w);
    w.files.set('5.7.0/recent.apk', { data: Buffer.from('x'), ageMs: 2 * DAY_MS });
    await runSync(config, w.deps);
    expect(w.files.has('5.7.0/recent.apk')).toBe(true);
  });

  it('keeps an old APK that the index lists, and files that are not APKs', async () => {
    const w = world();
    upToDate(w);
    w.files.get('5.7.0/current.apk')!.ageMs = 400 * DAY_MS;
    w.files.set('5.7.0/notes.txt', { data: Buffer.from('x'), ageMs: 400 * DAY_MS });
    const result = await runSync(config, w.deps);
    expect(result.pruned).toEqual([]);
    expect(w.files.has('5.7.0/current.apk')).toBe(true);
    expect(w.files.has('5.7.0/notes.txt')).toBe(true);
  });

  it('honours keepDays', async () => {
    const w = world();
    upToDate(w);
    w.files.set('5.7.0/leftover.apk', { data: Buffer.from('x'), ageMs: 2 * DAY_MS });
    await runSync({ ...config, keepDays: 1 }, w.deps);
    expect(w.files.has('5.7.0/leftover.apk')).toBe(false);
  });

  it('removes nothing from a folder without an index', async () => {
    const w = world({ item: null });
    w.files.set('5.7.0/orphan.apk', { data: Buffer.from('x'), ageMs: 400 * DAY_MS });
    await runSync(config, w.deps);
    expect(w.files.has('5.7.0/orphan.apk')).toBe(true);
  });

  it('retires the APK it just replaced only after the grace period', async () => {
    const w = world({ disposition: 'attachment; filename="datasync-new.apk"' });
    seedOldFolder(w);
    await runSync(config, w.deps);
    expect(w.files.has('5.7.0/old-datasync.apk')).toBe(true);
    w.files.get('5.7.0/old-datasync.apk')!.ageMs = 8 * DAY_MS;
    await runSync(config, w.deps);
    expect(w.files.has('5.7.0/old-datasync.apk')).toBe(false);
  });
});

describe('runSync token handling', () => {
  it('stores the rotated refresh token and keeps the rest of the stored link', async () => {
    const w = world();
    await runSync(config, w.deps);
    expect(w.link.writes[0]).toEqual({ refresh_token: 'new-token', linked_as: 'someone', refreshed_at: '2026-01-02T03:04:05.000Z' });
  });

  it('stores the rotated token even when the sync then fails', async () => {
    const w = world({ item: catalogItem({ apk_size_bytes: 1 }) });
    await runSync(config, w.deps);
    expect(w.link.writes).toHaveLength(1);
  });

  it('fails loudly when the rotated token cannot be saved', async () => {
    const w = world();
    w.link.failWrites = true;
    await expect(runSync(config, w.deps)).rejects.toThrow(/Could not save the rotated tak.gov refresh token/);
    expect(w.puts).toEqual([]);
  }, 15000);

  it('tells the operator to link again when tak.gov rejects the stored token', async () => {
    const w = world({ refreshResponse: json(400, { error: 'invalid_grant', error_description: 'Token is not active' }) });
    await expect(runSync(config, w.deps)).rejects.toThrow(/link.ts again/);
  });
});

describe('helpers', () => {
  it('chooseApkFileName never reuses the current file name for a new build', () => {
    const entry = { packageName: 'p.q', versionCode: 9 };
    expect(chooseApkFileName(entry, 'new.apk', 'old.apk')).toBe('new.apk');
    expect(chooseApkFileName(entry, 'same.apk', 'same.apk')).toBe('p.q-9.apk');
    expect(chooseApkFileName(entry, undefined, 'old.apk')).toBe('p.q-9.apk');
  });

  it('safeFileName keeps names to letters, digits and . _ -', () => {
    expect(safeFileName('a b/c.apk')).toBe('a_b_c.apk');
    expect(safeFileName('plugin')).toBe('plugin.apk');
  });

  it('reads a file name from Content-Disposition', () => {
    expect(filenameFromContentDisposition('attachment; filename="a-b.apk"')).toBe('a-b.apk');
    expect(filenameFromContentDisposition("attachment; filename*=UTF-8''c%20d.apk")).toBe('c d.apk');
    expect(filenameFromContentDisposition(undefined)).toBeUndefined();
  });

  it('downloadApk refuses a non-200 answer', async () => {
    const transport: Transport = { post: async () => json(200, {}), get: async () => ({ status: 404, body: Buffer.alloc(0) }) };
    await expect(downloadApk('https://tak.gov/x', 't', transport)).rejects.toThrow(/HTTP 404/);
  });

  it('parseProductInf reads back what buildProductInf wrote', () => {
    const entry = entryFromApk(info57, { displayName: 'DataSync', description: 'one, two\nthree', apkFile: 'a.apk' });
    expect(parseProductInf(buildProductInf([entry]))).toEqual([entry]);
  });
});
