/**
 * The stored tak.gov login in Secrets Manager, and what the Lambda does when there is none: an account that has not been
 * linked yet is skipped with a warning, not failed (the feature is on in every stack).
 */
import { NotLinkedError } from '../../../lambda/update-content-sync/src/sync';

const send = jest.fn();
jest.mock(
  '@aws-sdk/client-secrets-manager',
  () => ({
    SecretsManagerClient: jest.fn().mockImplementation(() => ({ send })),
    GetSecretValueCommand: jest.fn().mockImplementation((input) => ({ type: 'get', input })),
    PutSecretValueCommand: jest.fn().mockImplementation((input) => ({ type: 'put', input })),
  }),
  { virtual: true },
);

// eslint-disable-next-line import/first
import { secretsManagerLink } from '../../../lambda/update-content-sync/src/aws';
// eslint-disable-next-line import/first
import { handler } from '../../../lambda/update-content-sync/handler';

beforeEach(() => send.mockReset());

describe('secretsManagerLink', () => {
  it('reads the stored link', async () => {
    send.mockResolvedValue({ SecretString: JSON.stringify({ refresh_token: 'r', linked_as: 'someone' }) });
    expect(await secretsManagerLink('my/secret').read()).toEqual({ refresh_token: 'r', linked_as: 'someone' });
    expect(send.mock.calls[0][0]).toEqual({ type: 'get', input: { SecretId: 'my/secret' } });
  });

  it('says not linked when the secret does not exist', async () => {
    send.mockRejectedValue(Object.assign(new Error('nope'), { name: 'ResourceNotFoundException' }));
    const error = await secretsManagerLink('my/secret').read().catch((e) => e);
    expect(error).toBeInstanceOf(NotLinkedError);
    expect(error.message).toContain('my/secret');
    expect(error.message).toContain('link.ts');
  });

  it('says not linked when the secret holds no token', async () => {
    send.mockResolvedValue({ SecretString: '{}' });
    await expect(secretsManagerLink('my/secret').read()).rejects.toBeInstanceOf(NotLinkedError);
  });

  it('does not call another failure "not linked"', async () => {
    send.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    const error = await secretsManagerLink('my/secret').read().catch((e) => e);
    expect(error).not.toBeInstanceOf(NotLinkedError);
    expect(error.message).toBe('denied');
  });

  it('writes the link as JSON', async () => {
    send.mockResolvedValue({});
    await secretsManagerLink('my/secret').write({ refresh_token: 'r2' });
    expect(send.mock.calls[0][0]).toEqual({ type: 'put', input: { SecretId: 'my/secret', SecretString: '{"refresh_token":"r2"}' } });
  });
});

describe('handler without a linked account', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; jest.restoreAllMocks(); });

  it('warns and succeeds instead of failing every day', async () => {
    process.env.SYNC_CONFIG = JSON.stringify({ product: 'ATAK-CIV', atakVersions: ['5.9.0'], plugins: [{ packageName: 'p' }] });
    process.env.SECRET_ID = 'my/secret';
    process.env.CONTENT_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'updatecontenthandler'));
    send.mockRejectedValue(Object.assign(new Error('nope'), { name: 'ResourceNotFoundException' }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await handler()).toEqual({ skipped: 'no tak.gov account linked' });
    expect(warn.mock.calls[0][0]).toContain('no tak.gov account is linked');
    require('fs').rmSync(process.env.CONTENT_DIR, { recursive: true, force: true });
  });
});
