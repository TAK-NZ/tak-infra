import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Target } from './targets.ts';

const run = promisify(execFile);

/** Call the aws CLI with the profile and region of the target. Arguments never go through a shell. */
async function aws(target: Target, args: string[]): Promise<string> {
    const { stdout } = await run('aws', ['--profile', target.awsProfile, '--region', target.awsRegion, ...args], {
        maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
}

/** The AWS account the credentials belong to. Compared with the target before anything else happens. */
export async function callerAccount(target: Target): Promise<string> {
    return (await aws(target, ['sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'])).trim();
}

export async function secretString(target: Target, secretId: string): Promise<string> {
    return (await aws(target, ['secretsmanager', 'get-secret-value', '--secret-id', secretId, '--query', 'SecretString', '--output', 'text']))
        .replace(/\n$/, '');
}

export async function secretBinary(target: Target, secretId: string): Promise<Uint8Array> {
    const b64 = await aws(target, ['secretsmanager', 'get-secret-value', '--secret-id', secretId, '--query', 'SecretBinary', '--output', 'text']);
    return new Uint8Array(Buffer.from(b64.trim(), 'base64'));
}

export interface ServiceInfo {
    name: string;
    desiredCount: number;
    runningCount: number;
    taskDefinition: string;
}

export async function describeServices(target: Target): Promise<ServiceInfo[]> {
    const out = await aws(target, ['ecs', 'describe-services', '--cluster', target.ecs.cluster, '--services', ...target.ecs.services, '--output', 'json']);
    const j = JSON.parse(out) as { services: { serviceName: string; desiredCount: number; runningCount: number; taskDefinition: string }[] };
    return j.services.map((s) => ({ name: s.serviceName, desiredCount: s.desiredCount, runningCount: s.runningCount, taskDefinition: s.taskDefinition }));
}

/** Plain (non-secret) environment of a container in a task definition: name to value. */
export async function taskDefinitionEnvironment(target: Target, taskDefinition: string): Promise<{ env: Record<string, string>; image: string }> {
    const out = await aws(target, ['ecs', 'describe-task-definition', '--task-definition', taskDefinition, '--output', 'json']);
    const j = JSON.parse(out) as { taskDefinition: { containerDefinitions: { name: string; image: string; environment?: { name: string; value: string }[] }[] } };
    const c = j.taskDefinition.containerDefinitions.find((x) => x.name === target.ecs.container);
    if (!c) throw new Error(`container ${target.ecs.container} not found in ${taskDefinition}`);
    return { env: Object.fromEntries((c.environment ?? []).map((e) => [e.name, e.value])), image: c.image };
}

/** The text of an S3 object, or undefined when it does not exist. */
export async function s3Text(target: Target, bucket: string, key: string): Promise<string | undefined> {
    try {
        return await aws(target, ['s3', 'cp', `s3://${bucket}/${key}`, '-']);
    } catch (e) {
        if (/NoSuchKey|Not Found|404/.test(String((e as { stderr?: string }).stderr ?? e))) return undefined;
        throw e;
    }
}
