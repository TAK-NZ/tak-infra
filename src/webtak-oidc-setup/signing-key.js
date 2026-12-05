/**
 * The key pair that signs the tokens of the WebTAK and CloudTAK providers in Authentik, and that TAK Server trusts.
 *
 * TAK Server validates an external bearer token by its signature only (no issuer, audience or client ID check), against the
 * public keys it holds (`oauth-public-key.pem`, written from the WebTAK provider's JWKS at container start). So whatever
 * Authentik provider signs with a key that TAK Server holds can present tokens to it. A key pair that is used only by the WebTAK
 * and CloudTAK providers keeps the tokens of other applications (Team Manager, for one) out. The default key pair of Authentik,
 * `authentik Self-signed Certificate`, is shared with those.
 *
 * This module creates the dedicated key pair when it is missing, fails closed when it is unusable, and refuses to continue when a
 * provider that is not on the list signs with it.
 */
const DEFAULT_VALIDITY_DAYS = 3650;
const DEFAULT_KEY_NAME = 'authentik Self-signed Certificate';

/**
 * The key pair with this exact name (Authentik's `name` filter is a substring match, so compare the name), created with an RSA key
 * when it does not exist. Returns `{ pk, name, fingerprint }`. Throws when the key pair has no private key: a provider that
 * is given such a key cannot sign, and one without a key signs with its client secret (HS256) and publishes no key.
 */
async function ensureSigningKey(api, name, options = {}) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('SIGNING_KEY_NAME is empty: the WebTAK provider needs a named signing key pair, otherwise it signs with its client secret and TAK Server cannot validate its tokens');
  }
  const find = async () => {
    const response = await api.get('/api/v3/crypto/certificatekeypairs/', { params: { name } });
    return (response.data.results || []).find(k => k.name === name);
  };
  let key = await find();
  if (!key) {
    // The default key pair of Authentik is not ours to create: if it is missing the Authentik installation is not what we expect
    if (name === DEFAULT_KEY_NAME) {
      throw new Error(`The signing key pair "${name}" was not found in Authentik`);
    }
    console.log(`Signing key pair "${name}" does not exist: creating it (RSA, ${options.validityDays || DEFAULT_VALIDITY_DAYS} days)`);
    await api.post('/api/v3/crypto/certificatekeypairs/generate/', {
      common_name: name,
      subject_alt_name: '',
      validity_days: options.validityDays || DEFAULT_VALIDITY_DAYS,
      alg: 'rsa',
    });
    key = await find();
  }
  if (!key || !key.pk) {
    throw new Error(`The signing key pair "${name}" does not exist and could not be created`);
  }
  if (key.private_key_available === false) {
    throw new Error(`The signing key pair "${name}" has no private key: refusing to leave the provider signing with its client secret`);
  }
  return { pk: key.pk, name: key.name, fingerprint: key.fingerprint_sha256 || key.fingerprint_sha1 || '' };
}

/**
 * Names of the objects that use the key pair, as Authentik reports them ("OAuth2 Provider <name>"), that are not one of the
 * allowed providers. `usedBy` is the response of `GET /crypto/certificatekeypairs/<pk>/used_by/`.
 */
function unexpectedUsers(usedBy, allowedProviderNames) {
  const allowed = new Set((allowedProviderNames || []).filter(Boolean).map(n => `OAuth2 Provider ${n}`));
  return (Array.isArray(usedBy) ? usedBy : [])
    .filter(u => !allowed.has(u && u.name))
    .map(u => `${(u && u.model_name) || 'object'} "${(u && u.name) || '?'}"`);
}

/** Fails when anything but the allowed providers uses the key pair (it would then be trusted by TAK Server as well). */
async function assertExclusiveKey(api, key, allowedProviderNames) {
  const response = await api.get(`/api/v3/crypto/certificatekeypairs/${key.pk}/used_by/`);
  const others = unexpectedUsers(response.data, allowedProviderNames);
  if (others.length) {
    throw new Error(`The signing key pair "${key.name}" is also used by ${others.join(', ')}: TAK Server validates tokens by their signature only, so it would accept their tokens too. Give them another key pair, or use another key pair for the WebTAK and CloudTAK providers`);
  }
}

module.exports = { ensureSigningKey, unexpectedUsers, assertExclusiveKey, DEFAULT_KEY_NAME, DEFAULT_VALIDITY_DAYS };
