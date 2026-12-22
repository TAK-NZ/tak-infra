/**
 * Client for tak.gov's plugin catalog, with no npm dependencies.
 *
 * tak.gov signs users in with Keycloak (realm TPC, client "tak-gov-eud") and does not issue static API keys that I
 * found. A person links an account once through the OAuth 2.0 Device Authorization Grant (a code entered in a
 * browser, where the 2FA prompt happens). That gives a refresh token, which the sync job exchanges for short-lived
 * access tokens. tak.gov rotates the refresh token on every exchange, so a caller must save the new one each time.
 *
 * tak.gov answers 421 over HTTP/1.1, so calls to tak.gov use HTTP/2. An APK download is redirected to a pre-signed
 * S3 URL, and S3 does not speak HTTP/2, so any other host is called over HTTP/1.1.
 */
import * as http2 from 'http2';
import * as https from 'https';

export const DEVICE_URL = 'https://auth.tak.gov/auth/realms/TPC/protocol/openid-connect/auth/device';
export const TOKEN_URL = 'https://auth.tak.gov/auth/realms/TPC/protocol/openid-connect/token';
export const PLUGINS_URL = 'https://tak.gov/eud_api/software/v1/plugins';
export const CLIENT_ID = 'tak-gov-eud';
const SCOPE = 'openid offline_access email profile';
const USER_AGENT = 'TAK-NZ-utils-infra atak-update-server';

export interface HttpResult {
  status: number;
  body: Buffer;
  /** Response headers, lower-case names. Optional so a test transport can leave them out. */
  headers?: Record<string, string | string[] | undefined>;
  /** Every URL requested on the way, the first being the one asked for. Optional, like headers. */
  visited?: string[];
}

/** The two HTTP calls this client needs. Tests replace it. */
export interface Transport {
  post(url: string, form: Record<string, string>): Promise<HttpResult>;
  get(url: string, accessToken: string): Promise<HttpResult>;
}

function isTakGovHost(hostname: string): boolean {
  return hostname === 'tak.gov' || hostname.endsWith('.tak.gov');
}

interface Response {
  status: number;
  headers: HttpResult['headers'];
  body: Buffer;
}

function requestHttp2(target: URL, method: string, headers: Record<string, string>, body?: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const client = http2.connect(target.origin);
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`tak.gov request timed out: ${target.pathname}`));
    }, 120000);
    const done = (fn: () => void): void => {
      clearTimeout(timer);
      client.close();
      fn();
    };
    client.on('error', (error) => done(() => reject(error)));
    const req = client.request({
      ':method': method,
      ':path': target.pathname + target.search,
      'user-agent': USER_AGENT,
      ...headers,
    });
    const chunks: Buffer[] = [];
    let status = 0;
    let received: HttpResult['headers'] = {};
    req.on('response', (responseHeaders) => {
      status = Number(responseHeaders[':status']) || 0;
      received = responseHeaders as HttpResult['headers'];
    });
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', (error) => done(() => reject(error)));
    req.on('end', () => done(() => resolve({ status, headers: received, body: Buffer.concat(chunks) })));
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function requestHttp1(target: URL, method: string, headers: Record<string, string>): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = https.request(target, { method, headers: { 'user-agent': USER_AGENT, ...headers }, timeout: 120000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers as HttpResult['headers'], body: Buffer.concat(chunks) }),
      );
    });
    req.on('timeout', () => req.destroy(new Error(`request timed out: ${target.hostname}`)));
    req.on('error', reject);
    req.end();
  });
}

async function request(
  url: string,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body?: string,
  redirects = 5,
  visited: string[] = [],
): Promise<HttpResult> {
  const target = new URL(url);
  visited.push(url);
  const response = isTakGovHost(target.hostname)
    ? await requestHttp2(target, method, headers, body)
    : await requestHttp1(target, method, headers);
  const location = response.headers?.location;
  if ([301, 302, 307, 308].includes(response.status) && typeof location === 'string' && redirects > 0) {
    const next = new URL(location, target);
    // Never send the bearer token to another host: the redirect points at a storage origin.
    const nextHeaders = { ...headers };
    if (next.origin !== target.origin) {
      delete nextHeaders.authorization;
    }
    return request(next.toString(), method, nextHeaders, body, redirects - 1, visited);
  }
  return { status: response.status, body: response.body, headers: response.headers, visited };
}

export const http2Transport: Transport = {
  post: (url, form) =>
    request(url, 'POST', { 'content-type': 'application/x-www-form-urlencoded' }, new URLSearchParams(form).toString()),
  get: (url, accessToken) => request(url, 'GET', { authorization: `Bearer ${accessToken}` }),
};

function parseJson(result: HttpResult): any {
  if (!result.body.length) {
    return {};
  }
  try {
    return JSON.parse(result.body.toString('utf8'));
  } catch {
    return { raw: result.body.toString('utf8').slice(0, 200) };
  }
}

export class TakGovError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'TakGovError';
  }
}

function failure(prefix: string, status: number, json: any): TakGovError {
  const code = typeof json.error === 'string' ? json.error : undefined;
  const detail = json.error_description || json.error || json.raw || `HTTP ${status}`;
  return new TakGovError(`${prefix}: ${detail}`, status, code);
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

export async function requestDeviceCode(transport: Transport = http2Transport): Promise<DeviceCode> {
  const result = await transport.post(DEVICE_URL, { client_id: CLIENT_ID, scope: SCOPE });
  const json = parseJson(result);
  if (result.status !== 200 || !json.device_code || !json.user_code) {
    throw failure('tak.gov refused the device code request', result.status, json);
  }
  return {
    deviceCode: json.device_code,
    userCode: json.user_code,
    verificationUri: json.verification_uri || 'https://tak.gov/register-device',
    verificationUriComplete: json.verification_uri_complete,
    expiresInSeconds: typeof json.expires_in === 'number' ? json.expires_in : 180,
    intervalSeconds: typeof json.interval === 'number' ? json.interval : 5,
  };
}

export interface Tokens {
  accessToken: string;
  /** Present when tak.gov issued a new refresh token. The caller must store it, replacing the old one. */
  refreshToken?: string;
  idToken?: string;
}

function tokensFrom(json: any): Tokens {
  return { accessToken: json.access_token, refreshToken: json.refresh_token, idToken: json.id_token };
}

export interface PollOptions {
  transport?: Transport;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
}

/** Waits for the person to approve the code on tak.gov, then returns the tokens. */
export async function pollForTokens(device: DeviceCode, options: PollOptions = {}): Promise<Tokens> {
  const transport = options.transport ?? http2Transport;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + device.expiresInSeconds * 1000;
  let interval = device.intervalSeconds;

  while (now() < deadline) {
    await sleep(interval * 1000);
    const result = await transport.post(TOKEN_URL, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: device.deviceCode,
      client_id: CLIENT_ID,
    });
    const json = parseJson(result);
    if (result.status === 200 && json.access_token) {
      if (!json.refresh_token) {
        throw new TakGovError('tak.gov returned no refresh token (offline_access was not granted)', 200);
      }
      return tokensFrom(json);
    }
    if (json.error === 'authorization_pending') {
      continue;
    }
    if (json.error === 'slow_down') {
      interval += 5;
      continue;
    }
    if (json.error === 'expired_token') {
      throw new TakGovError('The code expired before it was approved', result.status, 'expired_token');
    }
    if (json.error === 'access_denied') {
      throw new TakGovError('The login was denied on tak.gov', result.status, 'access_denied');
    }
    throw failure('tak.gov refused the token request', result.status, json);
  }
  throw new TakGovError('The code expired before it was approved', 400, 'expired_token');
}

/**
 * Exchanges a refresh token for an access token. The result usually carries a new refresh token, and the old one
 * stops working, so store it before doing anything else.
 */
export async function refreshAccessToken(refreshToken: string, transport: Transport = http2Transport): Promise<Tokens> {
  const result = await transport.post(TOKEN_URL, {
    client_id: CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  const json = parseJson(result);
  if (result.status !== 200 || !json.access_token) {
    throw failure('tak.gov refused the refresh token', result.status, json);
  }
  return tokensFrom(json);
}

/** True when the failure means the stored link is dead and a person has to link again. */
export function needsRelink(error: unknown): boolean {
  if (!(error instanceof TakGovError)) {
    return false;
  }
  const text = error.message.toLowerCase();
  return error.code === 'invalid_grant' || text.includes("session doesn't have required client") || text.includes('session not active');
}

export interface CatalogPlugin {
  packageName?: string;
  displayName?: string;
  description?: string;
  version?: string;
  revisionCode?: number;
  apkUrl?: string;
  apkSizeBytes?: number;
  /** SHA-256 of the APK, as tak.gov lists it. */
  apkHash?: string;
  /** The icon ATAK shows in its App Management list (a PNG, 192 x 192 for DataSync). */
  iconUrl?: string;
  raw: Record<string, unknown>;
}

/** Lists the plugins tak.gov offers for one ATAK release, e.g. product "ATAK-CIV", productVersion "5.9.0". */
export async function listPlugins(
  accessToken: string,
  product: string,
  productVersion: string,
  transport: Transport = http2Transport,
): Promise<CatalogPlugin[]> {
  const url = new URL(PLUGINS_URL);
  url.searchParams.set('product', product);
  url.searchParams.set('product_version', productVersion);
  const result = await transport.get(url.toString(), accessToken);
  const json = parseJson(result);
  if (result.status !== 200) {
    throw failure(`tak.gov plugin catalog for ${product} ${productVersion}`, result.status, json);
  }
  const items: Array<Record<string, any>> = Array.isArray(json) ? json : json.plugins || json.items || [];
  return items.map((item) => ({
    packageName: item.package_name,
    displayName: item.display_name,
    description: item.description,
    version: item.version,
    revisionCode: typeof item.revision_code === 'number' ? item.revision_code : undefined,
    apkUrl: item.apk_url,
    apkSizeBytes: item.apk_size_bytes,
    apkHash: typeof item.apk_hash === 'string' ? item.apk_hash.toLowerCase() : undefined,
    iconUrl: typeof item.icon_url === 'string' ? item.icon_url : undefined,
    raw: item,
  }));
}

/** The file name from a Content-Disposition header, if there is one. */
export function filenameFromContentDisposition(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  const match = value?.match(/filename\*?=(?:UTF-8'')?["']?([^"';\s]+)/i);
  return match ? decodeURIComponent(match[1]) : undefined;
}

export interface DownloadedApk {
  data: Buffer;
  /** From the Content-Disposition header; the catalog gives only the URL. */
  filename?: string;
}

export async function downloadApk(
  apkUrl: string,
  accessToken: string,
  transport: Transport = http2Transport,
): Promise<DownloadedApk> {
  const result = await transport.get(apkUrl, accessToken);
  if (result.status !== 200) {
    throw new TakGovError(`tak.gov plugin download failed: HTTP ${result.status}`, result.status);
  }
  // tak.gov puts the file name in the redirect target, and the final storage URL can be an opaque id.
  const fromUrl = [...(result.visited ?? [])]
    .reverse()
    .map((visited) => decodeURIComponent(new URL(visited).pathname.split('/').pop() ?? ''))
    .find((name) => name.endsWith('.apk'));
  return { data: result.body, filename: filenameFromContentDisposition(result.headers?.['content-disposition']) ?? fromUrl };
}

/** The email claim of an ID token, for showing who linked. Not verified: display only. */
export function emailFromIdToken(idToken?: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from((idToken ?? '').split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.email === 'string' ? payload.email : undefined;
  } catch {
    return undefined;
  }
}

/** The icon of a plugin: the bytes and the file type tak.gov sent. */
export async function downloadIcon(
  iconUrl: string,
  accessToken: string,
  transport: Transport = http2Transport,
): Promise<Buffer> {
  const result = await transport.get(iconUrl, accessToken);
  if (result.status !== 200) {
    throw new TakGovError(`tak.gov icon download failed: HTTP ${result.status}`, result.status);
  }
  return result.body;
}
