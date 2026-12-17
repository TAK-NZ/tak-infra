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

export interface ConfigCheck {
    /** Milliseconds for a create and a delete of an injector, a small write that goes through the config JVM; undefined when it failed. */
    roundTripMs?: number;
    ok: boolean;
    message: string;
}

/** Above this, the config JVM is struggling (a healthy one answers in about 1.5 s on Dev; a JVM that is out of heap takes 60 s). */
export const CONFIG_SLOW_MS = 5_000;

/**
 * Time a small write through TAK Server's config JVM. A run against a Control task whose config JVM has run out of heap fails in
 * confusing ways (500 after 60 s), so the runner says so before it starts. See docs/LIVE_TESTS.md.
 */
export async function checkConfigService(rest: Rest): Promise<ConfigCheck> {
    const uid = `zz-scenario-preflight-${Date.now()}`;
    const injector = { uid, toInject: 'preflight' };
    const t0 = Date.now();
    try {
        await rest.api.Injectors.create(injector);
        await rest.api.Injectors.delete(injector);
    } catch (e) {
        const ms = Date.now() - t0;
        return { ok: false, roundTripMs: undefined, message: `a write through the config JVM failed after ${ms} ms: ${(e as Error).message.slice(0, 120)}. Replace the Control task (aws ecs update-service --force-new-deployment) before a run` };
    }
    const ms = Date.now() - t0;
    return ms > CONFIG_SLOW_MS
        ? { ok: false, roundTripMs: ms, message: `a write through the config JVM took ${ms} ms (healthy: about 1500 ms). Its heap may be full; replace the Control task before a run` }
        : { ok: true, roundTripMs: ms, message: `config write round trip ${ms} ms` };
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
