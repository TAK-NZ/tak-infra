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

/**
 * The TAK Server settings of a one-off stack, written as `takserver-config.env` into the deploy directory (tak-deploy uploads it
 * to the config bucket): the same group cache and admin group settings as Test (PDX) and Dev (AKL), so that a fresh stack and
 * the existing ones differ only where the repository's own code differs (tak-infra#270). It is code, not a file, because the
 * repository ignores every file called takserver-config.env (those hold secrets).
 */
export const TAKSERVER_ENV = [
    '# set by test/live/fresh: the same settings as Test (PDX) and Dev (AKL)',
    'TAKSERVER_CoreConfig_Auth_X509useGroupCache=true',
    'TAKSERVER_CoreConfig_Auth_X509useGroupCacheDefaultActive=true',
    'TAKSERVER_CoreConfig_Auth_LDAP_AdminGroup=ServerAdmin',
    '',
].join('\n');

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
 * What a destroy leaves behind (see the Dev teardown notes): secrets that the stack retains, the retained CA signing keys,
 * the CloudTrail logs bucket of BaseInfra, Lambda log groups and, on request, the delegated zone. The script finds each by
 * the stack name (prefix `TAK-<stack>-`, or the PKI label, which is the stack name), so it cannot reach another stack.
 * `down` runs it after a successful destroy. It deletes things, so it only runs where the person has run `down` themselves.
 */
export function residueScript(p: Plan, opts: { deleteZone?: boolean } = {}): string {
    validateStack(p.stack);
    const stack = p.stack;
    const lower = stack.toLowerCase();
    const region = regionOf(p);
    const zone = zoneName(p);
    return `#!/bin/bash
# Clean-up after the destroy of the one-off stack ${stack} (${region}). Generated by test/live/fresh; touches only names of this stack.
set -u
export AWS_REGION=${region} AWS_DEFAULT_REGION=${region}
[ "$(aws sts get-caller-identity --query Account --output text)" = "${DEV_ACCOUNT}" ] || { echo "wrong AWS account"; exit 1; }
if aws cloudformation list-stacks --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE ROLLBACK_COMPLETE DELETE_FAILED DELETE_IN_PROGRESS --query "StackSummaries[?starts_with(StackName, 'TAK-${stack}-')].StackName" --output text | grep -q .; then
  echo "stacks of ${stack} still exist; destroy them first"; exit 1
fi

echo "== secrets that the stack retains (their names stay reserved otherwise)"
for id in $(aws secretsmanager list-secrets --include-planned-deletion --query "SecretList[?starts_with(Name, 'TAK-${stack}-') || (Description && starts_with(Description, '${stack} Enrollment CA keystore'))].Name" --output text); do
  aws secretsmanager delete-secret --secret-id "$id" --force-delete-without-recovery --query Name --output text
done

echo "== CA signing keys of ${stack} (retained by tak-infra): schedule deletion, 7 days is the minimum"
for k in $(aws kms list-keys --query 'Keys[].KeyId' --output text); do
  state=$(aws kms describe-key --key-id "$k" --query 'KeyMetadata.KeyState' --output text)
  desc=$(aws kms describe-key --key-id "$k" --query 'KeyMetadata.Description' --output text)
  if [ "$state" = "Enabled" ] && [[ "$desc" == *" signing key (TAK-${stack}-TakInfra)" ]]; then
    aws kms schedule-key-deletion --key-id "$k" --pending-window-in-days 7 --query '[KeyId,DeletionDate]' --output text
  fi
done

echo "== CloudTrail logs bucket of the BaseInfra stack"
for b in $(aws s3api list-buckets --query "Buckets[?starts_with(Name, 'tak-${lower}-baseinfra-cloudtraillogsbucket')].Name" --output text); do
  [ "$(aws s3api get-bucket-location --bucket "$b" --query LocationConstraint --output text)" = "${region}" ] && aws s3 rb "s3://$b" --force && echo "removed $b"
done

echo "== log groups"
for prefix in /aws/lambda/TAK-${stack}- TAK-${stack}-; do
  for g in $(aws logs describe-log-groups --log-group-name-prefix "$prefix" --query 'logGroups[].logGroupName' --output text); do
    aws logs delete-log-group --log-group-name "$g" && echo "  $g"
  done
done
${opts.deleteZone ? zoneBlock(zone) : `echo "== the zone ${zone} is kept for the next run (npm run fresh -- down ... --delete-zone removes it)"`}

echo; echo "== left"
echo "secrets: $(aws secretsmanager list-secrets --include-planned-deletion --query "SecretList[?starts_with(Name, 'TAK-${stack}-')].Name" --output text)"
echo "Elastic IPs in the region: $(aws ec2 describe-addresses --query 'length(Addresses)' --output text); NAT gateways: $(aws ec2 describe-nat-gateways --filter Name=state,Values=available,pending --query 'length(NatGateways)' --output text)"
`;
}

function zoneBlock(zone: string): string {
    return `
echo "== the delegated zone ${zone}"
PARENT_ID=$(aws route53 list-hosted-zones-by-name --dns-name ${PARENT_ZONE} --query "HostedZones[?Name=='${PARENT_ZONE}.'].Id | [0]" --output text)
ZONE_ID=$(aws route53 list-hosted-zones-by-name --dns-name ${zone} --query "HostedZones[?Name=='${zone}.'].Id | [0]" --output text)
if [ -n "$ZONE_ID" ] && [ "$ZONE_ID" != "None" ]; then
  # records other than the apex NS and SOA, then the NS record in the parent zone, then the zone
  aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" --output json | python3 -c '
import json, sys
zone = "${zone}."
batch = [{"Action": "DELETE", "ResourceRecordSet": r} for r in json.load(sys.stdin)["ResourceRecordSets"] if not (r["Name"] == zone and r["Type"] in ("NS", "SOA"))]
print(json.dumps({"Changes": batch}) if batch else "")' > /tmp/zone-records.json
  [ -s /tmp/zone-records.json ] && aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch file:///tmp/zone-records.json --query ChangeInfo.Status --output text
  aws route53 list-resource-record-sets --hosted-zone-id "$PARENT_ID" --query "ResourceRecordSets[?Name=='${zone}.' && Type=='NS'] | [0]" --output json | python3 -c '
import json, sys
r = json.load(sys.stdin)
print(json.dumps({"Changes": [{"Action": "DELETE", "ResourceRecordSet": r}]}) if r else "")' > /tmp/parent-ns.json
  [ -s /tmp/parent-ns.json ] && aws route53 change-resource-record-sets --hosted-zone-id "$PARENT_ID" --change-batch file:///tmp/parent-ns.json --query ChangeInfo.Status --output text
  aws route53 delete-hosted-zone --id "$ZONE_ID" --query ChangeInfo.Status --output text
fi
`;
}
