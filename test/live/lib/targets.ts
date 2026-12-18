import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertAllowed } from './allowlist.ts';

export interface Target {
    name: string;
    description: string;
    awsProfile: string;
    awsRegion: string;
    awsAccountId: string;
    host: string;
    ports: { cot: number; api: number; enroll: number };
    /** The dev-test stacks use a Let's Encrypt staging certificate that no client trusts. */
    serverCertificate: 'skip-verify';
    secrets: { adminCert: string; keystorePass: string };
    authentik: { url: string; tokenSecret: string };
    /** Where the configured inputs of the TAK tasks are read from, for the config capture. */
    ecs: { cluster: string; services: string[]; container: string };
    configBucket: string;
    configEnvKey: string;
}

function str(o: Record<string, unknown>, k: string): string {
    const v = o[k];
    if (typeof v !== 'string' || v === '') throw new Error(`target file: "${k}" must be a non-empty string`);
    return v;
}

function num(o: Record<string, unknown>, k: string): number {
    const v = o[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 65535) throw new Error(`target file: "${k}" must be a port number`);
    return v;
}

function obj(o: Record<string, unknown>, k: string): Record<string, unknown> {
    const v = o[k];
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`target file: "${k}" must be an object`);
    return v as Record<string, unknown>;
}

/** Validate the shape of a parsed target file and check it against the allow-list. */
export function parseTarget(raw: unknown): Target {
    if (typeof raw !== 'object' || raw === null) throw new Error('target file must be a JSON object');
    const o = raw as Record<string, unknown>;
    const ports = obj(o, 'ports');
    const secrets = obj(o, 'secrets');
    const authentik = obj(o, 'authentik');
    const ecs = obj(o, 'ecs');
    if (!Array.isArray(ecs.services) || ecs.services.length === 0 || ecs.services.some((x) => typeof x !== 'string')) {
        throw new Error('target file: ecs.services must be a list of service names');
    }
    if (o.serverCertificate !== 'skip-verify') throw new Error('target file: serverCertificate must be "skip-verify"');
    const target: Target = {
        name: str(o, 'name'),
        description: str(o, 'description'),
        awsProfile: str(o, 'awsProfile'),
        awsRegion: str(o, 'awsRegion'),
        awsAccountId: str(o, 'awsAccountId'),
        host: str(o, 'host'),
        ports: { cot: num(ports, 'cot'), api: num(ports, 'api'), enroll: num(ports, 'enroll') },
        serverCertificate: 'skip-verify',
        secrets: { adminCert: str(secrets, 'adminCert'), keystorePass: str(secrets, 'keystorePass') },
        authentik: { url: str(authentik, 'url'), tokenSecret: str(authentik, 'tokenSecret') },
        ecs: { cluster: str(ecs, 'cluster'), services: ecs.services as string[], container: str(ecs, 'container') },
        configBucket: str(o, 'configBucket'),
        configEnvKey: str(o, 'configEnvKey'),
    };
    assertAllowed(target);
    return target;
}

/** Target names are plain words so the name cannot walk out of the targets directory. */
export function loadTarget(name: string): Target {
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`invalid target name "${name}"`);
    const file = fileURLToPath(new URL(`../targets/${name}.json`, import.meta.url));
    return parseTarget(JSON.parse(readFileSync(file, 'utf8')));
}
