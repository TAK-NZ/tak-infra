/**
 * The plan of a fresh-stack run (tak-infra#270): which names a one-off stack gets, the environment that
 * tak-deploy needs to build it, the target file the suite reads, and the commands that remove what the
 * stack leaves behind. Pure functions, so the names and commands can be checked without AWS.
 */
import type { Target } from '../lib/targets.ts';

export const DEV_ACCOUNT = '814704514736';
/**
 * The region of a one-off stack. Not ap-southeast-6: the log group names of tak-infra and auth-infra are built from the
 * construct id (`TakServer-takserver`, `AuthentikServer-server`, ...), not from the stack name, so a second stack in the
 * region of the Dev stack fails with "already exists in stack TAK-Demo-AuthInfra".
 */
export const DEFAULT_REGION = 'ap-southeast-2';
/** The Dev zone. A one-off stack gets `<stack>.dev.tak.nz` inside it. */
export const PARENT_ZONE = 'dev.tak.nz';
/** Stack names that belong to existing environments. */
const RESERVED_STACKS = new Set(['Demo', 'Akl', 'Test', 'Prod']);

export type Mode = 'single' | 'cluster';

export interface Plan {
    /** Used in every stack name (`TAK-<stack>-BaseInfra`): a capital letter, then up to 9 letters or digits. */
    stack: string;
    mode: Mode;
    /** Branch, tag, commit or `pull/<n>/head` of tak-infra. The other layers deploy from main. */
    takInfraRef: string;
    /** Refs of the other layers, when a run needs something other than main. */
    refs?: { baseInfra?: string; authInfra?: string };
    adminEmail: string;
    /** Defaults to DEFAULT_REGION. */
    region?: string;
}

export const regionOf = (p: Plan): string => p.region ?? DEFAULT_REGION;

export function validateStack(stack: string): void {
    if (!/^[A-Z][A-Za-z0-9]{1,9}$/.test(stack)) {
        throw new Error(`stack name "${stack}" must be a capital letter followed by 1 to 9 letters or digits (it is part of S3 bucket and DNS names)`);
    }
    if (RESERVED_STACKS.has(stack)) throw new Error(`stack name "${stack}" belongs to an existing environment`);
}

export const zoneName = (p: Plan): string => `${p.stack.toLowerCase()}.${PARENT_ZONE}`;
export const targetName = (p: Plan): string => `fresh-${p.stack.toLowerCase()}`;
export const stackPrefix = (p: Plan): string => `TAK-${p.stack}-`;

/** The extra CDK context for the TakInfra stack. A unique PKI label keeps the KMS aliases apart from Dev's. */
export function takInfraContext(p: Plan): string {
    const parts = [`--context pkiEnvironmentLabel=${p.stack}`, '--context pkiAlertEmail=admin@tak.nz'];
    if (p.mode === 'cluster') {
        parts.push('--context clusterEnabled=true', '--context clusterK8sApi=true', '--context desiredCount=2', '--context igniteMetricsLogSeconds=30');
    }
    return parts.join(' ');
}

/** The environment of `deployAllLayers` (tak-deploy), for both the deploy and the destroy. */
export function deployEnv(p: Plan): Record<string, string> {
    validateStack(p.stack);
    const env: Record<string, string> = {
        TAK_DEPLOY_STACK_NAME: p.stack,
        TAK_DEPLOY_REGION: regionOf(p),
        TAK_DEPLOY_R53_ZONE_NAME: zoneName(p),
        TAK_DEPLOY_ADMIN_USER_EMAIL: p.adminEmail,
        TAK_DEPLOY_DEPLOY_CLOUDTAK: 'false',
        TAK_DEPLOY_DEPLOY_TAKTEAMMANAGER: 'false',
        TAK_DEPLOY_LETS_ENCRYPT_MODE: 'staging',
        TAK_DEPLOY_TAK_INFRA_REF: p.takInfraRef,
        TAK_DEPLOY_TAK_INFRA_CONTEXT: takInfraContext(p),
    };
    if (p.refs?.baseInfra) env.TAK_DEPLOY_BASE_INFRA_REF = p.refs.baseInfra;
    if (p.refs?.authInfra) env.TAK_DEPLOY_AUTH_INFRA_REF = p.refs.authInfra;
    return env;
}

/** The target file of the suite for the stack. The names follow from the stack name (see tak-infra's constructs). */
export function targetFor(p: Plan): Target {
    validateStack(p.stack);
    const s = p.stack;
    const services = [`TAK-${s}-TakInfra-TakServer`, ...(p.mode === 'cluster' ? [`TAK-${s}-TakInfra-TakControl`] : [])];
    return {
        name: targetName(p),
        description: `One-off ${p.mode} stack ${s} in the Dev account, built by test/live/fresh. Torn down after the run.`,
        awsProfile: process.env.AWS_PROFILE ?? 'syd',
        awsRegion: regionOf(p),
        awsAccountId: DEV_ACCOUNT,
        host: `tak.${zoneName(p)}`,
        ports: { cot: 8089, api: 8443, enroll: 8446 },
        serverCertificate: 'skip-verify',
        secrets: { adminCert: `TAK-${s}-TakInfra/TAK-Server/Admin-Cert`, keystorePass: `TAK-${s}-TakInfra/TAK-Server/Keystore-Pass` },
        authentik: { url: `https://account.${zoneName(p)}`, tokenSecret: `TAK-${s}-AuthInfra/Authentik/Admin-API-Token` },
        ecs: { cluster: `TAK-${s}-BaseInfra`, services, container: 'TakServer' },
        configBucket: `tak-${s.toLowerCase()}-baseinfra-${regionOf(p)}-${DEV_ACCOUNT}-config`,
        configEnvKey: 'takserver-config.env',
    };
}

/**
 * What a destroy leaves behind (see the Dev teardown notes): the delegated zone, retained CA keys, secrets in a
 * recovery window that keep their name reserved, Lambda log groups and hand-registered task definition revisions.
 * Printed for the person who runs the clean-up; none of it is run by the suite.
 */
export function residueCommands(p: Plan): string[] {
    validateStack(p.stack);
    const prefix = stackPrefix(p);
    const zone = zoneName(p);
    return [
        `export AWS_REGION=${regionOf(p)}   # and AWS_PROFILE for the Dev account`,
        `# 1. secrets: force-delete every secret of the stack (the names stay reserved during the recovery window)`,
        `for id in $(aws secretsmanager list-secrets --include-planned-deletion --query "SecretList[?starts_with(Name, '${prefix}')].Name" --output text); do aws secretsmanager delete-secret --secret-id "$id" --force-delete-without-recovery; done`,
        `# 2. CA keys that tak-infra retains: list the keys behind the stack's aliases, then schedule them for deletion`,
        `aws kms list-aliases --query "Aliases[?contains(AliasName, '${p.stack.toLowerCase()}') || contains(AliasName, '${p.stack}')].[AliasName,TargetKeyId]" --output text`,
        `# then, for each key id above that belongs to this stack: aws kms schedule-key-deletion --key-id <id> --pending-window-in-days 7`,
        `# 3. Lambda log groups`,
        `for g in $(aws logs describe-log-groups --log-group-name-prefix /aws/lambda/${prefix} --query 'logGroups[].logGroupName' --output text); do aws logs delete-log-group --log-group-name "$g"; done`,
        `# 4. the delegated zone: remove the NS record from ${PARENT_ZONE}, then the zone (delete its records first)`,
        `aws route53 list-hosted-zones-by-name --dns-name ${zone} --query 'HostedZones[0].[Id,Name]' --output text`,
        `# 5. check nothing is left: stacks, load balancers, Elastic IPs, NAT gateways`,
        `aws cloudformation list-stacks --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE ROLLBACK_COMPLETE DELETE_FAILED --query "StackSummaries[?starts_with(StackName, '${prefix}')].[StackName,StackStatus]" --output text`,
        `aws ec2 describe-addresses --query 'length(Addresses)' --output text`,
    ];
}
