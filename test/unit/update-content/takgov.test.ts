/**
 * tak.gov client: device-code login, token refresh and plugin catalog, against a fake transport.
 */
import {
  DeviceCode,
  HttpResult,
  TakGovError,
  Transport,
  emailFromIdToken,
  listPlugins,
  needsRelink,
  pollForTokens,
  refreshAccessToken,
  requestDeviceCode,
} from '../../../lambda/update-content-sync/src/takgov';

const json = (status: number, body: unknown): HttpResult => ({ status, body: Buffer.from(JSON.stringify(body)) });

/** A transport that answers each POST from a queue and records what was sent. */
function fakeTransport(posts: HttpResult[], get?: HttpResult): Transport & { sent: Array<Record<string, string>>; urls: string[] } {
  const sent: Array<Record<string, string>> = [];
  const urls: string[] = [];
  return {
    sent,
    urls,
    post: async (url, form) => {
      urls.push(url);
      sent.push(form);
      const next = posts.shift();
      if (!next) throw new Error('unexpected POST');
      return next;
    },
    get: async (url) => {
      urls.push(url);
      if (!get) throw new Error('unexpected GET');
      return get;
    },
  };
}

const device: DeviceCode = {
  deviceCode: 'dev-code',
  userCode: 'ABCD-1234',
  verificationUri: 'https://tak.gov/register-device',
  expiresInSeconds: 180,
  intervalSeconds: 5,
};

/** A clock that moves only when sleep is called. */
function clock() {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => now,
    sleep: async (ms: number) => { waits.push(ms); now += ms; },
  };
}

describe('requestDeviceCode', () => {
  it('asks for offline access and returns the codes', async () => {
    const transport = fakeTransport([
      json(200, { device_code: 'd', user_code: 'U', verification_uri: 'https://tak.gov/register-device', expires_in: 120, interval: 7 }),
    ]);
    const result = await requestDeviceCode(transport);
    expect(transport.sent[0]).toMatchObject({ client_id: 'tak-gov-eud', scope: expect.stringContaining('offline_access') });
    expect(result).toMatchObject({ deviceCode: 'd', userCode: 'U', expiresInSeconds: 120, intervalSeconds: 7 });
  });

  it('reports a refusal with tak.gov\'s reason', async () => {
    const transport = fakeTransport([json(400, { error: 'invalid_client', error_description: 'Invalid client' })]);
    await expect(requestDeviceCode(transport)).rejects.toThrow(/Invalid client/);
  });
});

describe('pollForTokens', () => {
  const tokens = json(200, { access_token: 'a', refresh_token: 'r', id_token: 'i' });

  it('waits through authorization_pending and returns the tokens', async () => {
    const c = clock();
    const transport = fakeTransport([json(400, { error: 'authorization_pending' }), json(400, { error: 'authorization_pending' }), tokens]);
    const result = await pollForTokens(device, { transport, ...c });
    expect(result).toEqual({ accessToken: 'a', refreshToken: 'r', idToken: 'i' });
    expect(c.waits).toEqual([5000, 5000, 5000]);
    expect(transport.sent[0]).toMatchObject({ device_code: 'dev-code', grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
  });

  it('slows down when asked to', async () => {
    const c = clock();
    const transport = fakeTransport([json(400, { error: 'slow_down' }), tokens]);
    await pollForTokens(device, { transport, ...c });
    expect(c.waits).toEqual([5000, 10000]);
  });

  it('stops when the code expires or is denied', async () => {
    await expect(pollForTokens(device, { transport: fakeTransport([json(400, { error: 'expired_token' })]), ...clock() })).rejects.toThrow(/expired/);
    await expect(pollForTokens(device, { transport: fakeTransport([json(400, { error: 'access_denied' })]), ...clock() })).rejects.toThrow(/denied/);
  });

  it('gives up when the time runs out', async () => {
    const transport = fakeTransport(Array.from({ length: 50 }, () => json(400, { error: 'authorization_pending' })));
    await expect(pollForTokens({ ...device, expiresInSeconds: 12 }, { transport, ...clock() })).rejects.toThrow(/expired/);
  });

  it('refuses a login that came without a refresh token', async () => {
    const transport = fakeTransport([json(200, { access_token: 'a' })]);
    await expect(pollForTokens(device, { transport, ...clock() })).rejects.toThrow(/no refresh token/);
  });
});

describe('refreshAccessToken', () => {
  it('returns the rotated refresh token', async () => {
    const transport = fakeTransport([json(200, { access_token: 'a2', refresh_token: 'r2' })]);
    expect(await refreshAccessToken('r1', transport)).toMatchObject({ accessToken: 'a2', refreshToken: 'r2' });
    expect(transport.sent[0]).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'r1', client_id: 'tak-gov-eud' });
  });

  it('flags a dead link as needing a new login', async () => {
    const transport = fakeTransport([json(400, { error: 'invalid_grant', error_description: 'Token is not active' })]);
    const error = await refreshAccessToken('r1', transport).catch((e) => e);
    expect(error).toBeInstanceOf(TakGovError);
    expect(needsRelink(error)).toBe(true);
  });

  it('does not call a network failure a dead link', () => {
    expect(needsRelink(new Error('socket hang up'))).toBe(false);
    expect(needsRelink(new TakGovError('server error', 500))).toBe(false);
  });
});

describe('listPlugins', () => {
  it('asks for one product and version and maps the fields', async () => {
    const transport = fakeTransport([], json(200, [
      { package_name: 'com.atakmap.android.datasync.plugin', display_name: 'DataSync', version: '6.2.3', revision_code: 1795127826, apk_url: 'https://tak.gov/x.apk', apk_size_bytes: 4120510 },
    ]));
    const plugins = await listPlugins('token', 'ATAK-CIV', '5.9.0', transport);
    expect(transport.urls[0]).toBe('https://tak.gov/eud_api/software/v1/plugins?product=ATAK-CIV&product_version=5.9.0');
    expect(plugins[0]).toMatchObject({ packageName: 'com.atakmap.android.datasync.plugin', displayName: 'DataSync', revisionCode: 1795127826 });
  });

  it('accepts a wrapped list and reports an error status', async () => {
    const wrapped = fakeTransport([], json(200, { plugins: [{ package_name: 'p' }] }));
    expect(await listPlugins('t', 'ATAK-CIV', '5.9.0', wrapped)).toHaveLength(1);
    const failing = fakeTransport([], json(403, { error: 'forbidden' }));
    await expect(listPlugins('t', 'ATAK-CIV', '5.9.0', failing)).rejects.toThrow(/403|forbidden/);
  });
});

describe('emailFromIdToken', () => {
  it('reads the email claim', () => {
    const payload = Buffer.from(JSON.stringify({ email: 'person@example.com' })).toString('base64url');
    expect(emailFromIdToken(`x.${payload}.y`)).toBe('person@example.com');
  });

  it('returns undefined for anything else', () => {
    expect(emailFromIdToken(undefined)).toBeUndefined();
    expect(emailFromIdToken('not-a-jwt')).toBeUndefined();
  });
});
