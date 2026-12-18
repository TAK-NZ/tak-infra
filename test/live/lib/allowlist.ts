/**
 * Which TAK Servers the live suite may talk to. The suite broadcasts CoT, creates and deletes
 * missions, users and certificates, so it must never reach a production or demo server by
 * accident. A target file is accepted only when its name, AWS account, region and host all
 * match one entry here. To add Test (PDX), add an entry in a pull request.
 */
export interface AllowedTarget {
    name: string;
    /** When set, any target name that matches also uses this entry (the one-off stacks of `fresh/`). */
    namePattern?: RegExp;
    awsAccountId: string;
    awsRegion: string;
    /** The host name of the TAK Server must end with one of these (leading dot included). */
    hostSuffixes: string[];
}

export const ALLOWED_TARGETS: readonly AllowedTarget[] = [
    {
        name: 'dev-akl',
        awsAccountId: '814704514736',
        awsRegion: 'ap-southeast-6',
        hostSuffixes: ['.dev.tak.nz'],
    },
    {
        // a one-off stack that `fresh/` builds in the Dev account under its own sub-domain, e.g. tak.fresh1.dev.tak.nz.
        // Sydney, not Auckland: the log group names of tak-infra and auth-infra are not stack specific, so a second
        // stack cannot share the region of the Dev stack.
        name: 'fresh',
        namePattern: /^fresh-[a-z0-9]{1,10}$/,
        awsAccountId: '814704514736',
        awsRegion: 'ap-southeast-2',
        hostSuffixes: ['.dev.tak.nz'],
    },
];

/** Host names that are refused even if an allow-list entry were to match them by mistake. */
const NEVER_HOST = /(^|\.)(demo|prod|production)\.tak\.nz$|^(tak|ops|map|account)\.tak\.nz$/i;

export class TargetRefused extends Error {
    constructor(message: string) {
        super(`target refused: ${message}`);
        this.name = 'TargetRefused';
    }
}

export function assertAllowed(
    target: { name: string; awsAccountId: string; awsRegion: string; host: string },
    allowed: readonly AllowedTarget[] = ALLOWED_TARGETS,
): AllowedTarget {
    if (NEVER_HOST.test(target.host)) {
        throw new TargetRefused(`host ${target.host} is a demo or production name`);
    }
    const entry = allowed.find((a) => (a.namePattern ? a.namePattern.test(target.name) : a.name === target.name));
    if (!entry) throw new TargetRefused(`${target.name} is not on the allow-list (test/live/lib/allowlist.ts)`);
    if (entry.awsAccountId !== target.awsAccountId) {
        throw new TargetRefused(`${target.name}: AWS account ${target.awsAccountId} differs from the allow-list`);
    }
    if (entry.awsRegion !== target.awsRegion) {
        throw new TargetRefused(`${target.name}: region ${target.awsRegion} differs from the allow-list`);
    }
    if (!entry.hostSuffixes.some((s) => target.host.toLowerCase().endsWith(s))) {
        throw new TargetRefused(`${target.name}: host ${target.host} does not end with ${entry.hostSuffixes.join(' or ')}`);
    }
    return entry;
}
