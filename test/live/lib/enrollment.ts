import { rewrapPem, type Identity } from './identity.ts';
import { createCsr } from './csr.ts';
import { httpsRequest } from './http.ts';
import type { Target } from './targets.ts';

export class EnrollmentRefused extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
        this.name = 'EnrollmentRefused';
    }
}

/** The O and OU that TAK Server wants in a request, from the XML of /Marti/api/tls/config. */
export function nameEntries(xml: string): { organization?: string; organizationUnit?: string } {
    const entry = (name: string): string | undefined => {
        const m = new RegExp(`<nameEntry[^>]*\\bname="${name}"[^>]*\\bvalue="([^"]*)"|<nameEntry[^>]*\\bvalue="([^"]*)"[^>]*\\bname="${name}"`).exec(xml);
        return m ? (m[1] ?? m[2]) : undefined;
    };
    return { organization: entry('O'), organizationUnit: entry('OU') };
}

const basic = (user: string, password: string): string => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;

/** The signed certificate and the chain of the JSON that signClient/v2 returns, as one PEM string, leaf first. */
export function certificateChain(json: Record<string, unknown>): string {
    const signed = json.signedCert;
    if (typeof signed !== 'string') throw new Error('signClient/v2 response has no signedCert');
    const armor = (b64: string): string => rewrapPem(`-----BEGIN CERTIFICATE-----${b64.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')}-----END CERTIFICATE-----`);
    const chain = Object.keys(json).filter((k) => /^ca\d+$/.test(k)).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))).map((k) => armor(String(json[k])));
    return armor(signed) + chain.join('');
}

/**
 * Enrol a user the way an ATAK client and CloudTAK do: read the name entries from /Marti/api/tls/config on
 * the enrolment port with LDAP basic auth, send a request (CN = user name) to /Marti/api/tls/signClient/v2,
 * and keep the certificate. The key never leaves memory.
 */
export async function enrollUser(target: Target, username: string, password: string, clientUid = `${username} (Web)`): Promise<Identity> {
    return enrollWith(target, basic(username, password), username, clientUid);
}
/** The same enrolment with an OIDC bearer token, the way CloudTAK tries it first after a web login. */
export async function enrollBearer(target: Target, token: string, username: string, clientUid = `${username} (Web)`): Promise<Identity> {
    return enrollWith(target, `Bearer ${token}`, username, clientUid);
}
async function enrollWith(target: Target, authorization: string, username: string, clientUid: string): Promise<Identity> {
    const base = `https://${target.host}:${target.ports.enroll}`;
    const auth = { Authorization: authorization };
    const config = await httpsRequest(new URL('/Marti/api/tls/config', base), { headers: auth });
    if (config.status !== 200) throw new EnrollmentRefused(config.status, `tls/config answered ${config.status} for ${username}`);
    const { organization, organizationUnit } = nameEntries(config.text);
    const { csr, privateKey } = createCsr({ commonName: username, organization, organizationUnit });
    const url = new URL('/Marti/api/tls/signClient/v2', base);
    url.searchParams.set('clientUid', clientUid);
    url.searchParams.set('version', '3');
    const res = await httpsRequest(url, { method: 'POST', headers: { ...auth, Accept: 'application/json' }, body: csr });
    if (res.status !== 200) throw new EnrollmentRefused(res.status, `signClient/v2 answered ${res.status} for ${username}: ${res.text.slice(0, 160)}`);
    return { name: username, cert: certificateChain(res.json<Record<string, unknown>>()), key: privateKey };
}
