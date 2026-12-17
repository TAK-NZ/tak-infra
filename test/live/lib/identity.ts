import { convertToPem } from '@tak-ps/node-p12';
import { secretBinary, secretString } from './aws.ts';
import type { Target } from './targets.ts';

/**
 * node-p12 returns each PEM block on one line, which OpenSSL (and so Node's TLS) refuses.
 * Put the base64 body into 64 character lines. Several blocks in one string stay separate blocks.
 */
export function rewrapPem(pem: string): string {
    const blocks = [...pem.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g)];
    if (blocks.length === 0) throw new Error('no PEM block found');
    return blocks.map((m) => {
        const body = m[2].replace(/\s+/g, '');
        return `-----BEGIN ${m[1]}-----\n${body.match(/.{1,64}/g)!.join('\n')}\n-----END ${m[1]}-----\n`;
    }).join('');
}

export interface Identity {
    /** Common name of the certificate. */
    name: string;
    /** PEM encoded certificate (and chain, if the bundle has one). */
    cert: string;
    /** PEM encoded private key, not encrypted. Kept in memory only. */
    key: string;
}

/**
 * The admin certificate of the stack, read from Secrets Manager with the AWS credentials of the
 * person running the suite. It opens the REST API and Data Sync. Nothing is written to disk.
 */
export async function loadAdminIdentity(target: Target): Promise<Identity> {
    const [p12, pass] = await Promise.all([
        secretBinary(target, target.secrets.adminCert),
        secretString(target, target.secrets.keystorePass),
    ]);
    const { pemCertificate, pemKey, commonName } = convertToPem(p12, pass);
    return { name: commonName, cert: rewrapPem(pemCertificate), key: rewrapPem(pemKey) };
}
