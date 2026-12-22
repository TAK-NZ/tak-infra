import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadSettings } from '../../../scripts/update-content/settings';

describe('scripts/update-content/settings (the command line scripts read cdk.json, they have no defaults)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ucsettings'));
  afterAll(() => {
    fs.readdirSync(dir).forEach((f) => fs.unlinkSync(path.join(dir, f)));
    fs.rmdirSync(dir);
  });
  const write = (settings: unknown): string => {
    const file = path.join(dir, `cdk-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify({ context: { 'dev-test': { takserver: { updateServerContent: settings } } } }));
    return file;
  };
  const full = {
    enabled: true,
    secretId: 's',
    product: 'ATAK-CIV',
    atakVersions: ['5.9.0'],
    plugins: [{ packageName: 'com.example.plugin' }],
    keepDays: 7
  };
  it('reads the shipped cdk.json', () => {
    const settings = loadSettings('dev-test');
    expect(settings.atakVersions.length).toBeGreaterThan(0);
    expect(settings.secretId).toBeTruthy();
    expect(loadSettings('prod').atakVersions.length).toBeGreaterThan(0);
  });
  it('reads a file that is given', () => {
    expect(loadSettings('dev-test', write(full)).atakVersions).toEqual(['5.9.0']);
  });
  it.each(['secretId', 'product', 'atakVersions', 'plugins', 'keepDays'])('names %s when it is missing', (key) => {
    const { [key]: _left, ...rest } = full as Record<string, unknown>;
    expect(() => loadSettings('dev-test', write(rest))).toThrow(new RegExp(`updateServerContent\\.${key} is missing`));
  });
  it('says so when the profile has no settings', () => {
    expect(() => loadSettings('nowhere')).toThrow(/context\.nowhere/);
  });
});
