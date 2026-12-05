export {};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ensureSigningKey, unexpectedUsers, assertExclusiveKey, DEFAULT_KEY_NAME } = require('../../../src/webtak-oidc-setup/signing-key');

const NAME = 'TAK Server OIDC signing key';
const KEY = { pk: 'pk-1', name: NAME, private_key_available: true, fingerprint_sha256: 'fp-sha256' };

/** A minimal stand-in for the axios instance of the Lambda: `store` is the list of key pairs, generate adds one. */
function fakeApi(store: any[], usedBy: any[] = []) {
  const calls: { method: string; url: string; body?: any }[] = [];
  return {
    calls,
    get: async (url: string, opts?: any) => {
      calls.push({ method: 'GET', url });
      if (url === '/api/v3/crypto/certificatekeypairs/') {
        // Authentik's `name` filter is a substring match
        return { data: { results: store.filter(k => k.name.includes(opts.params.name)) } };
      }
      if (url.endsWith('/used_by/')) return { data: usedBy };
      throw new Error(`unexpected GET ${url}`);
    },
    post: async (url: string, body: any) => {
      calls.push({ method: 'POST', url, body });
      if (url === '/api/v3/crypto/certificatekeypairs/generate/') {
        store.push({ pk: 'pk-new', name: body.common_name, private_key_available: true, fingerprint_sha256: 'fp-new' });
        return { data: {} };
      }
      throw new Error(`unexpected POST ${url}`);
    },
  };
}

describe('the signing key pair of the WebTAK and CloudTAK providers', () => {
  test('uses the key pair with the exact name and creates nothing', async () => {
    const api = fakeApi([KEY]);
    expect(await ensureSigningKey(api, NAME)).toEqual({ pk: 'pk-1', name: NAME, fingerprint: 'fp-sha256' });
    expect(api.calls.filter(c => c.method === 'POST')).toEqual([]);
  });
  test('compares the name exactly: a key pair whose name only contains it is not the one', async () => {
    const api = fakeApi([{ ...KEY, pk: 'other', name: `${NAME} (old)` }]);
    const key = await ensureSigningKey(api, NAME);
    expect(key.pk).toBe('pk-new');
    expect(api.calls.filter(c => c.method === 'POST')).toHaveLength(1);
  });
  test('creates an RSA key pair with a long validity when it is missing, and returns its fingerprint', async () => {
    const api = fakeApi([]);
    const key = await ensureSigningKey(api, NAME);
    expect(key).toEqual({ pk: 'pk-new', name: NAME, fingerprint: 'fp-new' });
    const post = api.calls.find(c => c.method === 'POST')!;
    expect(post.body).toMatchObject({ common_name: NAME, alg: 'rsa', validity_days: 3650 });
  });
  test('a second run finds the key pair it created and creates no other', async () => {
    const store: any[] = [];
    await ensureSigningKey(fakeApi(store), NAME);
    const api = fakeApi(store);
    await ensureSigningKey(api, NAME);
    expect(api.calls.filter(c => c.method === 'POST')).toEqual([]);
    expect(store).toHaveLength(1);
  });
  test('fails closed when the name is empty or missing: no provider that signs with its client secret', async () => {
    for (const bad of [undefined, '', '   ']) {
      await expect(ensureSigningKey(fakeApi([KEY]), bad)).rejects.toThrow(/SIGNING_KEY_NAME/);
    }
  });
  test('fails closed when the key pair has no private key', async () => {
    await expect(ensureSigningKey(fakeApi([{ ...KEY, private_key_available: false }]), NAME)).rejects.toThrow(/no private key/);
  });
  test('never creates the default key pair of Authentik: when it is missing the Authentik is not what we expect', async () => {
    const api = fakeApi([]);
    await expect(ensureSigningKey(api, DEFAULT_KEY_NAME)).rejects.toThrow(/was not found/);
    expect(api.calls.filter(c => c.method === 'POST')).toEqual([]);
  });
  test('fails when the key pair cannot be created', async () => {
    const api = { get: async () => ({ data: { results: [] } }), post: async () => ({ data: {} }) };
    await expect(ensureSigningKey(api, NAME)).rejects.toThrow(/could not be created/);
  });

  describe('only the WebTAK and CloudTAK providers may use it', () => {
    const used = (...names: string[]) => names.map(n => ({ model_name: 'oauth2provider', name: `OAuth2 Provider ${n}`, action: 'set_null' }));
    test('the WebTAK provider alone, or with the CloudTAK provider, is accepted', async () => {
      for (const u of [used('TAK-WebTAK'), used('TAK-WebTAK', 'TAK-CloudTAK'), []]) {
        await expect(assertExclusiveKey(fakeApi([KEY], u), KEY, ['TAK-WebTAK', 'TAK-CloudTAK'])).resolves.toBeUndefined();
      }
    });
    test('another provider on the key pair fails the deploy and is named: TAK Server would accept its tokens', async () => {
      await expect(assertExclusiveKey(fakeApi([KEY], used('TAK-WebTAK', 'TAK-TeamManager')), KEY, ['TAK-WebTAK', 'TAK-CloudTAK']))
        .rejects.toThrow(/TAK-TeamManager.*signature only/s);
    });
    test('an object that is not a provider (a source, an outpost) counts as another user of the key pair', () => {
      expect(unexpectedUsers([{ model_name: 'samlprovider', name: 'SAML Provider X' }], ['TAK-WebTAK'])).toEqual(['samlprovider "SAML Provider X"']);
    });
    test('the check is on the exact provider name: TAK-WebTAK-2 is not TAK-WebTAK', () => {
      expect(unexpectedUsers(used('TAK-WebTAK-2'), ['TAK-WebTAK'])).toHaveLength(1);
    });
    test('handles an empty or missing list', () => {
      expect(unexpectedUsers(undefined, ['TAK-WebTAK'])).toEqual([]);
      expect(unexpectedUsers([], undefined)).toEqual([]);
    });
  });
});
