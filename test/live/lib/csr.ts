import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

/**
 * A key pair and a PKCS#10 certificate signing request built with Node's crypto module and a small
 * DER encoder, so the suite does not need the openssl program (node-tak's own enrolment shells out
 * to it). RSA 2048 and SHA-256, as TAK Server's enrolment accepts.
 */

export function derLength(n: number): Buffer {
    if (n < 0x80) return Buffer.from([n]);
    const bytes: number[] = [];
    for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export const tlv = (tag: number, ...content: Buffer[]): Buffer => {
    const body = Buffer.concat(content);
    return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};

const seq = (...c: Buffer[]): Buffer => tlv(0x30, ...c);
const set = (...c: Buffer[]): Buffer => tlv(0x31, ...c);
const utf8 = (s: string): Buffer => tlv(0x0c, Buffer.from(s, 'utf8'));

export function oid(dotted: string): Buffer {
    const parts = dotted.split('.').map(Number);
    const out: number[] = [parts[0] * 40 + parts[1]];
    for (const p of parts.slice(2)) {
        const chunk: number[] = [p & 0x7f];
        for (let v = p >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
        out.push(...chunk);
    }
    return tlv(0x06, Buffer.from(out));
}

const OID = { CN: '2.5.4.3', O: '2.5.4.10', OU: '2.5.4.11', sha256WithRSA: '1.2.840.113549.1.1.11' };

export interface Subject { commonName: string; organization?: string; organizationUnit?: string }

const rdn = (type: string, value: string): Buffer => set(seq(oid(type), utf8(value)));

export interface KeyAndCsr {
    /** PEM, PKCS#8, not encrypted. Kept in memory only. */
    privateKey: string;
    /** PEM PKCS#10 request. */
    csr: string;
}

function pemOf(label: string, der: Buffer): string {
    return `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;
}

export function createCsr(subject: Subject): KeyAndCsr {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const name = seq(
        ...(subject.organization ? [rdn(OID.O, subject.organization)] : []),
        ...(subject.organizationUnit ? [rdn(OID.OU, subject.organizationUnit)] : []),
        rdn(OID.CN, subject.commonName),
    );
    const info = seq(
        tlv(0x02, Buffer.from([0])), // version 0
        name,
        publicKey.export({ type: 'spki', format: 'der' }),
        Buffer.from([0xa0, 0x00]), // no attributes
    );
    const signature = sign('sha256', info, createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' })));
    const request = seq(
        info,
        seq(oid(OID.sha256WithRSA), Buffer.from([0x05, 0x00])),
        tlv(0x03, Buffer.concat([Buffer.from([0]), signature])), // BIT STRING with 0 unused bits
    );
    return { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, csr: pemOf('CERTIFICATE REQUEST', request) };
}

const utcTime = (d: Date): Buffer => tlv(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`, 'ascii'));
/**
 * A self-signed X.509 v3 certificate (RSA 2048, SHA-256, valid from one hour ago) with its private key, for the scenarios that
 * present a certificate that no CA of the server issued. It is its own issuer, so it belongs to no chain that TAK Server trusts.
 */
export function createSelfSignedCertificate(commonName: string, days = 1): { cert: string; key: string } {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const key = createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const name = seq(rdn(OID.CN, commonName));
    const algorithm = seq(oid(OID.sha256WithRSA), Buffer.from([0x05, 0x00]));
    const serial = randomBytes(8);
    serial[0] &= 0x7f; // positive INTEGER
    if (serial[0] === 0) serial[0] = 1;
    const notBefore = new Date(Date.now() - 3_600_000);
    const notAfter = new Date(Date.now() + days * 86_400_000);
    const tbs = seq(
        tlv(0xa0, tlv(0x02, Buffer.from([2]))), // version 3
        tlv(0x02, serial),
        algorithm,
        name, // issuer
        seq(utcTime(notBefore), utcTime(notAfter)),
        name, // subject
        publicKey.export({ type: 'spki', format: 'der' }),
    );
    const signature = sign('sha256', tbs, key);
    const cert = seq(tbs, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
    return { cert: pemOf('CERTIFICATE', cert), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}
