/**
 * The stored tak.gov login in Secrets Manager. The Lambda Node.js runtime ships the AWS SDK v3, so it is loaded at run time and
 * is not an npm dependency of this repository (which is why the client is typed loosely).
 */
import { LinkStore, NotLinkedError, StoredLink } from './sync';

export function secretsManagerLink(secretId: string): LinkStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { SecretsManagerClient, GetSecretValueCommand, PutSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
  const client = new SecretsManagerClient({});
  return {
    async read(): Promise<StoredLink> {
      let response;
      try {
        response = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      } catch (error) {
        if ((error as { name?: string }).name === 'ResourceNotFoundException') {
          throw new NotLinkedError(`Secret ${secretId} does not exist: no tak.gov account is linked. Run scripts/update-content/link.ts (docs/UPDATE_CONTENT.md).`);
        }
        throw error;
      }
      const link = JSON.parse(response.SecretString ?? '{}') as StoredLink;
      if (!link.refresh_token) {
        throw new NotLinkedError(`Secret ${secretId} holds no refresh_token: no tak.gov account is linked. Run scripts/update-content/link.ts (docs/UPDATE_CONTENT.md).`);
      }
      return link;
    },
    async write(link: StoredLink): Promise<void> {
      await client.send(new PutSecretValueCommand({ SecretId: secretId, SecretString: JSON.stringify(link) }));
    },
  };
}
