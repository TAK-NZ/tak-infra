import { describeServices, s3Text, taskDefinitionEnvironment } from './aws.ts';
import type { Rest } from './rest.ts';
import type { Target } from './targets.ts';

/** Names that carry a secret or an identifier we do not want in a result file. Their values are replaced. */
const REDACT = /PASS|SECRET|TOKEN|PRIVATE|CREDENTIAL|CLIENTID|^PostgresURL$|ARN$/i;

export function redactEnv(env: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const k of Object.keys(env).sort()) out[k] = REDACT.test(k) ? '(redacted)' : env[k];
    return out;
}

/** Parse the lines `NAME=value` of an env file. Comments and empty lines are skipped. */
export function parseEnvFile(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split('\n')) {
        const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
        if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
    }
    return out;
}

/** Field names of an API config object whose values are secrets. */
export const SECRET_FIELD = /pass|secret|token|credential|private|apikey|api_key/i;

/** Remove fields that hold secrets from an API config object, at any depth. */
export function stripSecrets(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stripSecrets);
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = SECRET_FIELD.test(k) ? '(redacted)' : stripSecrets(v);
        }
        return out;
    }
    return value;
}

export interface CapturedConfig {
    capturedAt: string;
    target: string;
    takServer: { version: string; versionConfig: unknown };
    /** Distinct node ids that answered in a series of calls; a cluster shows more than one. */
    nodeIdsSeen: string[];
    clusterMode: boolean;
    services: { name: string; desiredCount: number; runningCount: number }[];
    image: string;
    /** What the API reports. */
    security: unknown;
    authentication: unknown;
    /** What the stack is configured with: the task environment and the S3 env file, secrets redacted. */
    taskEnvironment: Record<string, string>;
    s3EnvFile: Record<string, string> | 'absent-or-empty';
}

/**
 * Record what the run was made against, so that a result is only compared with a baseline from
 * the same kind of setup. The effective CoreConfig is not readable through the REST port, so the
 * values that decide behaviour (for example x509useGroupCache) show up as configured inputs.
 */
export async function captureConfig(target: Target, rest: Rest, probes = 16): Promise<CapturedConfig> {
    const versionConfig = (await rest.raw('GET', '/Marti/api/version/config')).json<{ data?: { version?: string } }>();
    const ids = new Set<string>();
    for (let i = 0; i < probes; i++) {
        const id = await rest.nodeId();
        if (id) ids.add(id);
    }
    const security = await rest.raw('GET', '/Marti/api/security/config');
    const authn = await rest.raw('GET', '/Marti/api/authentication/config');
    const services = await describeServices(target);
    const takService = services[0];
    const { env, image } = await taskDefinitionEnvironment(target, takService.taskDefinition);
    const s3 = await s3Text(target, target.configBucket, target.configEnvKey);
    const s3Env = s3 ? parseEnvFile(s3) : {};
    const taskEnv = redactEnv(Object.fromEntries(Object.entries(env).filter(([k]) => /^(TAKSERVER_|TAK_ROLE|Environment|PKI_ENV_LABEL|P12_PROFILE|ECS_TASK_MEMORY_MB)/.test(k))));
    return {
        capturedAt: new Date().toISOString(),
        target: target.name,
        takServer: { version: versionConfig.data?.version ?? 'unknown', versionConfig: stripSecrets(versionConfig) },
        nodeIdsSeen: [...ids].sort(),
        clusterMode: services.some((s) => /Control/i.test(s.name) && s.runningCount > 0) || ids.size > 1,
        services: services.map((s) => ({ name: s.name, desiredCount: s.desiredCount, runningCount: s.runningCount })),
        image: image.replace(/^.*:/, '').slice(0, 12),
        security: stripSecrets(security.status === 200 ? security.json() : { status: security.status }),
        authentication: stripSecrets(authn.status === 200 ? authn.json() : { status: authn.status }),
        taskEnvironment: taskEnv,
        s3EnvFile: s3 && Object.keys(s3Env).length > 0 ? redactEnv(s3Env) : 'absent-or-empty',
    };
}
