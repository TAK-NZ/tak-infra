/**
 * Daily sync of ATAK plugin updates from tak.gov into the directory that TAK Server serves at /update
 * (docs/UPDATE_CONTENT.md).
 *
 * The function mounts the EFS access point that the TAK Server tasks mount at /opt/tak/webcontent/update, so what it writes
 * is served at once, by every node, with no copy step. It runs in the private subnets (tak.gov and Secrets Manager are
 * reached through the NAT gateway). The code is TypeScript in lambda/update-content-sync, compiled with tsc while the stack
 * synthesizes: no bundler and no Docker. The Lambda runtime provides the AWS SDK v3.
 */
import { execFileSync } from 'child_process';
import * as path from 'path';
import { Construct } from 'constructs';
import {
  aws_ec2 as ec2,
  aws_efs as efs,
  aws_events as events,
  aws_events_targets as eventsTargets,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_secretsmanager as secretsmanager,
  AssetHashType,
  BundlingOutput,
  DockerImage,
  Duration,
  RemovalPolicy,
} from 'aws-cdk-lib';
import { ContextEnvironmentConfig } from '../stack-config';

/** Where the function sees the EFS access point. TAK Server mounts the same access point at /opt/tak/webcontent/update. */
export const CONTENT_MOUNT_PATH = '/mnt/update-content';

export interface UpdateContentSyncProps {
  vpc: ec2.IVpc;
  /** Security group of the EFS: it gets an NFS rule for the function. */
  efsSecurityGroup: ec2.SecurityGroup;
  accessPoint: efs.IAccessPoint;
  settings: NonNullable<ContextEnvironmentConfig['takserver']['updateServerContent']>;
  removalPolicy: RemovalPolicy;
}

export type UpdateContentSettings = Required<NonNullable<ContextEnvironmentConfig['takserver']['updateServerContent']>>;
/**
 * The settings are configuration, so they live in cdk.json and the code has no defaults for them. A missing or wrong value
 * stops the synth with the name of the key.
 */
export function requireSettings(settings: NonNullable<ContextEnvironmentConfig['takserver']['updateServerContent']>): UpdateContentSettings {
  const where = 'takserver.updateServerContent';
  const text = (key: 'secretId' | 'product'): string => {
    const value = settings[key];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`${where}.${key} is missing in cdk.json (a non-empty text)`);
    }
    return value;
  };
  const secretId = text('secretId');
  const product = text('product');
  const { hourUtc, keepDays, atakVersions, plugins } = settings;
  if (typeof hourUtc !== 'number' || !Number.isInteger(hourUtc) || hourUtc < 0 || hourUtc > 23) {
    throw new Error(`${where}.hourUtc must be a whole hour from 0 to 23 in cdk.json, got ${hourUtc}`);
  }
  if (typeof keepDays !== 'number' || !Number.isInteger(keepDays) || keepDays < 0) {
    throw new Error(`${where}.keepDays must be a whole number of days (0 or more) in cdk.json, got ${keepDays}`);
  }
  if (!Array.isArray(atakVersions) || !atakVersions.length) {
    throw new Error(`${where}.atakVersions needs at least one ATAK version in cdk.json, e.g. ["5.9.0"]`);
  }
  for (const version of atakVersions) {
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new Error(`${where}.atakVersions: '${version}' is not three numbers like 5.9.0 (ATAK asks for /update/<three numbers>/)`);
    }
  }
  if (!Array.isArray(plugins) || !plugins.length) {
    throw new Error(`${where}.plugins needs at least one plugin in cdk.json, e.g. [{ "packageName": "com.atakmap.android.datasync.plugin" }]`);
  }
  for (const plugin of plugins) {
    if (!plugin || typeof plugin.packageName !== 'string' || !plugin.packageName.trim()) {
      throw new Error(`${where}.plugins: every plugin needs a packageName`);
    }
  }
  return { enabled: true, secretId, hourUtc, product, atakVersions, plugins, keepDays };
}
const SOURCE_DIR = path.resolve(__dirname, '..', '..', 'lambda', 'update-content-sync');

/** Compiles the function code into outputDir. Layout: handler.js and src/*.js. */
export function compileSyncFunction(outputDir: string): void {
  const tsc = require.resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-p', path.join(SOURCE_DIR, 'tsconfig.json'), '--outDir', outputDir], { stdio: 'inherit' });
}

export class UpdateContentSync extends Construct {
  public readonly fn: lambda.Function;
  public readonly logGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: UpdateContentSyncProps) {
    super(scope, id);

    const settings = requireSettings(props.settings);
    const securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc: props.vpc,
      description: 'Update content sync Lambda: NFS to the EFS, HTTPS to tak.gov and Secrets Manager',
      allowAllOutbound: true,
    });
    props.efsSecurityGroup.addIngressRule(
      ec2.Peer.securityGroupId(securityGroup.securityGroupId),
      ec2.Port.tcp(2049),
      'Allow NFS access from the update content sync Lambda',
    );

    const logGroup = (this.logGroup = new logs.LogGroup(this, 'LogGroup', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: props.removalPolicy,
    }));

    this.fn = new lambda.Function(this, 'Function', {
      description: 'Pulls ATAK plugin updates from tak.gov into the web content that TAK Server serves at /update',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'handler.handler',
      // Only the files that make up the function count towards the asset hash. Compiled files beside the sources (npm run
      // build) are left out, so the hash does not depend on whether the repository was built.
      code: lambda.Code.fromAsset(SOURCE_DIR, {
        assetHashType: AssetHashType.SOURCE,
        exclude: ['**/*.js', '**/*.d.ts'],
        bundling: {
          // Unused: the local step below does the work. CDK requires an image.
          image: DockerImage.fromRegistry('public.ecr.aws/docker/library/node:24'),
          outputType: BundlingOutput.NOT_ARCHIVED,
          local: {
            tryBundle(outputDir: string): boolean {
              compileSyncFunction(outputDir);
              return true;
            },
          },
        },
      }),
      timeout: Duration.minutes(5),
      memorySize: 512,
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [securityGroup],
      filesystem: lambda.FileSystem.fromEfsAccessPoint(props.accessPoint, CONTENT_MOUNT_PATH),
      logGroup,
      environment: {
        CONTENT_DIR: CONTENT_MOUNT_PATH,
        SECRET_ID: settings.secretId,
        SYNC_CONFIG: JSON.stringify({
          product: settings.product,
          atakVersions: settings.atakVersions,
          plugins: settings.plugins,
          keepDays: settings.keepDays,
        }),
      },
    });

    // The secret is made by scripts/update-content/link.ts, not by this stack. The function reads it and writes the rotated
    // refresh token back (tak.gov issues a new one on every exchange).
    const secret = secretsmanager.Secret.fromSecretNameV2(this, 'LinkSecret', settings.secretId);
    secret.grantRead(this.fn);
    secret.grantWrite(this.fn);

    new events.Rule(this, 'Schedule', {
      description: `Daily tak.gov plugin sync for the ATAK update content (${settings.hourUtc}:00 UTC)`,
      schedule: events.Schedule.cron({ minute: '0', hour: String(settings.hourUtc) }),
      targets: [new eventsTargets.LambdaFunction(this.fn)],
    });
  }
}
