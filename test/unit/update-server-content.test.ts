/**
 * ATAK Update Server content (docs/UPDATE_CONTENT.md): an EFS access point mounted at /opt/tak/webcontent/update in the tasks
 * that serve a web port, and a daily Lambda that writes into it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { App } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { TakInfraStack } from '../../lib/tak-infra-stack';
import { compileSyncFunction, requireSettings } from '../../lib/constructs/update-content-sync';
import { applyContextOverrides } from '../../lib/utils/context-overrides';
import { validateAlertTopicArn } from '../../lib/utils/alerting';
import { MOCK_CONFIGS } from '../__fixtures__/mock-configs';

// Prevent CDK from bundling real Lambda asset directories during unit tests
jest.spyOn(lambda.Code, 'fromAsset').mockReturnValue(lambda.Code.fromInline('exports.handler = async () => ({})') as any);
// Prevent CDK from hashing the Docker build context (slow filesystem walk) during unit tests
jest.mock('aws-cdk-lib/aws-ecr-assets', () => {
  const actual = jest.requireActual('aws-cdk-lib/aws-ecr-assets');
  return {
    ...actual,
    DockerImageAsset: jest.fn().mockImplementation((_scope: any, _id: any) => ({
      imageUri: 'mock-account.dkr.ecr.mock-region.amazonaws.com/mock-repo:mock-tag',
      repository: { repositoryUri: 'mock-repo', grantPull: jest.fn() },
      assetHash: 'mockhash',
      node: { id: _id, addDependency: jest.fn() }
    }))
  };
});

const ENV = { account: '123456789012', region: 'ap-southeast-2' };
// What the profiles of cdk.json carry. The code has no defaults, so every test that turns the feature on gives all of them.
const SETTINGS = {
  enabled: true,
  secretId: 'atak-update-server/tak-gov-link',
  hourUtc: 15,
  product: 'ATAK-CIV',
  atakVersions: ['5.7.0', '5.8.0', '5.9.0'],
  plugins: [{ packageName: 'com.atakmap.android.datasync.plugin', displayName: 'Data Sync' }],
  keepDays: 7
};

function buildStack(updateServerContent?: any, cluster?: any, extra: { environment?: 'dev-test' | 'prod'; alerting?: any } = {}): TakInfraStack {
  return new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
    environment: extra.environment ?? 'dev-test',
    envConfig: {
      ...MOCK_CONFIGS.DEV_TEST,
      takserver: { ...MOCK_CONFIGS.DEV_TEST.takserver, updateServerContent },
      cluster,
      alerting: extra.alerting
    },
    env: ENV
  });
}
function build(updateServerContent?: any, cluster?: any, extra: { environment?: 'dev-test' | 'prod'; alerting?: any } = {}): Template {
  return Template.fromStack(buildStack(updateServerContent, cluster, extra));
}

const takDefs = (t: Template) =>
  (Object.values(t.findResources('AWS::ECS::TaskDefinition')) as any[]).filter((d) => d.Properties.ContainerDefinitions[0].Name === 'TakServer');
const roleOf = (d: any) => (d.Properties.ContainerDefinitions[0].Environment as any[]).find((e) => e.Name === 'TAK_ROLE')?.Value;
const mounts = (d: any) => (d.Properties.ContainerDefinitions[0].MountPoints as any[]).map((m) => m.ContainerPath);
const volumes = (d: any) => (d.Properties.Volumes as any[]).map((v) => v.Name);
const syncFunctions = (t: Template) =>
  (Object.values(t.findResources('AWS::Lambda::Function')) as any[]).filter((f) => f.Properties.Handler === 'handler.handler');
const allStatements = (t: Template) =>
  (Object.values(t.findResources('AWS::IAM::Policy')) as any[]).flatMap((p) => p.Properties.PolicyDocument.Statement);

describe('ATAK Update Server content', () => {
  describe('off (the default)', () => {
    const t = build();

    test('adds no access point, volume, mount, function or schedule', () => {
      t.resourceCountIs('AWS::EFS::AccessPoint', 3);
      const [def] = takDefs(t);
      expect(volumes(def)).not.toContain('update-content');
      expect(mounts(def)).not.toContain('/opt/tak/webcontent/update');
      expect(syncFunctions(t)).toHaveLength(0);
      expect(t.toJSON().Outputs ?? {}).not.toHaveProperty('UpdateContentSyncFunctionName');
    });

    test('enabled: false is the same as unset', () => {
      const off = build({ ...SETTINGS, enabled: false });
      off.resourceCountIs('AWS::EFS::AccessPoint', 3);
      expect(syncFunctions(off)).toHaveLength(0);
    });
  });

  describe('on', () => {
    const t = build(SETTINGS);
    const [def] = takDefs(t);

    test('adds an access point for the update folder only', () => {
      t.resourceCountIs('AWS::EFS::AccessPoint', 4);
      t.hasResourceProperties('AWS::EFS::AccessPoint', { RootDirectory: { Path: '/opt/tak/webcontent/update' } });
    });

    test('TAK Server mounts it at /opt/tak/webcontent/update and leaves the rest of the web content in the image', () => {
      expect(volumes(def)).toContain('update-content');
      expect(mounts(def)).toContain('/opt/tak/webcontent/update');
      expect(mounts(def)).not.toContain('/opt/tak/webcontent');
    });

    test('the task role may mount the new access point, and has no S3 permission for it', () => {
      const efsStatement = allStatements(t).find((s) => Array.isArray(s.Action) && s.Action.includes('elasticfilesystem:ClientMount') && Array.isArray(s.Resource) && s.Resource.length >= 4);
      expect(efsStatement.Resource).toHaveLength(5);
      expect(JSON.stringify(allStatements(t))).not.toContain('atak-updates');
    });

    test('one sync function on Node 24 and Graviton, mounting the same access point', () => {
      const [fn] = syncFunctions(t);
      expect(syncFunctions(t)).toHaveLength(1);
      expect(fn.Properties.Runtime).toBe('nodejs24.x');
      expect(fn.Properties.Architectures).toEqual(['arm64']);
      expect(fn.Properties.Timeout).toBe(300);
      expect(fn.Properties.FileSystemConfigs).toHaveLength(1);
      expect(fn.Properties.FileSystemConfigs[0].LocalMountPath).toBe('/mnt/update-content');
      expect(JSON.stringify(fn.Properties.FileSystemConfigs[0].Arn)).toContain('EFSAccessPointUpdateContent');
      expect(fn.Properties.Environment.Variables).toMatchObject({
        CONTENT_DIR: '/mnt/update-content',
        SECRET_ID: 'atak-update-server/tak-gov-link',
      });
    });

    test('the function runs in the VPC so it can reach the EFS, with an NFS rule from its own security group', () => {
      const [fn] = syncFunctions(t);
      expect(fn.Properties.VpcConfig.SecurityGroupIds).toHaveLength(1);
      const lambdaSg = fn.Properties.VpcConfig.SecurityGroupIds[0]['Fn::GetAtt'][0];
      t.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
        IpProtocol: 'tcp',
        FromPort: 2049,
        ToPort: 2049,
        SourceSecurityGroupId: { 'Fn::GetAtt': [lambdaSg, 'GroupId'] }
      });
    });

    test('the settings reach the function: DataSync for ATAK 5.7, 5.8 and 5.9', () => {
      const config = JSON.parse(syncFunctions(t)[0].Properties.Environment.Variables.SYNC_CONFIG);
      expect(config).toEqual({
        product: 'ATAK-CIV',
        atakVersions: ['5.7.0', '5.8.0', '5.9.0'],
        plugins: [{ packageName: 'com.atakmap.android.datasync.plugin', displayName: 'Data Sync' }],
        keepDays: 7
      });
    });

    test('runs once a day at 15:00 UTC', () => {
      t.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'cron(0 15 * * ? *)' });
    });

    test('may read and write the token secret and nothing else outside the VPC plumbing', () => {
      const text = JSON.stringify(allStatements(t));
      expect(text).toContain('secretsmanager:GetSecretValue');
      expect(text).toContain('secretsmanager:PutSecretValue');
      expect(text).not.toContain('cloudfront:');
    });

    test('has outputs with the function name and its log group', () => {
      expect(t.toJSON().Outputs).toHaveProperty('UpdateContentSyncFunctionName');
      expect(t.toJSON().Outputs).toHaveProperty('UpdateContentSyncLogGroup');
    });
  });

  test('other settings change what the function gets', () => {
    const t = build({
      enabled: true,
      secretId: 'my/secret',
      hourUtc: 3,
      product: 'ATAK-GOV',
      atakVersions: ['5.9.0'],
      plugins: [{ packageName: 'com.example.plugin', description: 'Example' }],
      keepDays: 3
    });
    const variables = syncFunctions(t)[0].Properties.Environment.Variables;
    expect(variables.SECRET_ID).toBe('my/secret');
    expect(JSON.parse(variables.SYNC_CONFIG)).toEqual({
      product: 'ATAK-GOV',
      atakVersions: ['5.9.0'],
      plugins: [{ packageName: 'com.example.plugin', description: 'Example' }],
      keepDays: 3
    });
    t.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'cron(0 3 * * ? *)' });
  });

  test.each([[24], [-1], [1.5]])('refuses hourUtc %p', (hourUtc) => {
    expect(() => build({ ...SETTINGS, hourUtc })).toThrow(/hourUtc/);
  });

  test('refuses a sync with nothing to sync', () => {
    expect(() => build({ ...SETTINGS, plugins: [] })).toThrow(/at least one/);
    expect(() => build({ ...SETTINGS, atakVersions: [] })).toThrow(/at least one/);
  });

  test.each(['secretId', 'hourUtc', 'product', 'atakVersions', 'plugins', 'keepDays'])('there is no default for %s: leaving it out of cdk.json stops the synth and names the key', (key) => {
    const { [key]: _left, ...rest } = SETTINGS as Record<string, unknown>;
    expect(() => build(rest)).toThrow(new RegExp(`takserver\\.updateServerContent\\.${key}`));
  });
  test.each(['5.9', '5.10', 'v5.9.0', '5.9.0.1', ''])('refuses the ATAK version %p: ATAK only asks for three numbers', (version) => {
    expect(() => build({ ...SETTINGS, atakVersions: ['5.9.0', version] })).toThrow(/three numbers/);
  });
  test('refuses a plugin without a package name', () => {
    expect(() => build({ ...SETTINGS, plugins: [{ displayName: 'x' }] })).toThrow(/packageName/);
  });
  test('cluster mode: the node task mounts it and the control task, which serves no web port, does not', () => {
    const t = build(SETTINGS, { enabled: true });
    const defs = takDefs(t);
    const node = defs.find((d) => roleOf(d) === 'node');
    const control = defs.find((d) => roleOf(d) === 'control');
    expect(mounts(node)).toContain('/opt/tak/webcontent/update');
    expect(mounts(control)).not.toContain('/opt/tak/webcontent/update');
    expect(volumes(control)).not.toContain('update-content');
    expect(syncFunctions(t)).toHaveLength(1);
  });

  describe('the shipped settings', () => {
    const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'cdk.json'), 'utf8')).context;

    test.each(['dev-test', 'prod'])('%s: on, with every setting in cdk.json', (profile) => {
      const settings = cdkJson[profile].takserver.updateServerContent;
      expect(settings.enabled).toBe(true);
      expect(Object.keys(settings).sort()).toEqual(['atakVersions', 'enabled', 'hourUtc', 'keepDays', 'plugins', 'product', 'secretId']);
      expect(() => requireSettings(settings)).not.toThrow();
    });
    test('the shipped dev-test and prod profiles get the access point and the sync function', () => {
      for (const profile of ['dev-test', 'prod'] as const) {
        const stack = new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
          environment: profile,
          envConfig: applyContextOverrides(new App(), cdkJson[profile]),
          env: ENV
        });
        const t = Template.fromStack(stack);
        expect(syncFunctions(t)).toHaveLength(1);
        t.hasResourceProperties('AWS::EFS::AccessPoint', { RootDirectory: { Path: '/opt/tak/webcontent/update' } });
      }
    });

    test('--context updateServerContentEnabled=false switches it off again', () => {
      const app = new App({ context: { updateServerContentEnabled: 'false' } });
      expect(applyContextOverrides(app, cdkJson['dev-test']).takserver.updateServerContent?.enabled).toBe(false);
    });
  });

  describe('context overrides', () => {
    const base = MOCK_CONFIGS.DEV_TEST as any;

    test('--context updateServerContentEnabled=true switches it on', () => {
      const app = new App({ context: { updateServerContentEnabled: 'true' } });
      expect(applyContextOverrides(app, base).takserver.updateServerContent?.enabled).toBe(true);
    });

    test('without context the setting stays off', () => {
      expect(applyContextOverrides(new App(), base).takserver.updateServerContent?.enabled).toBeFalsy();
    });
  });
});

describe('alarms of the sync function', () => {
  const TOPIC = 'arn:aws:sns:ap-southeast-2:111122223333:landing-zone-alerts';
  const alarmsOf = (t: Template) =>
    Object.values(t.findResources('AWS::CloudWatch::Alarm')).filter((a: any) => String(a.Properties.AlarmName).includes('UpdateContentSync')) as any[];
  const named = (t: Template, suffix: string) => alarmsOf(t).find((a) => String(a.Properties.AlarmName).endsWith(suffix));
  describe('no topic (alerting.topicArn unset): the alarms exist and notify nobody', () => {
    const t = build(SETTINGS);
    test('two alarms', () => {
      expect(alarmsOf(t).map((a) => String(a.Properties.AlarmName).replace(/^.*UpdateContentSync-/, '')).sort()).toEqual(['Errors', 'NoRun']);
    });
    test('neither has an action', () => {
      for (const a of alarmsOf(t)) {
        expect(a.Properties.AlarmActions).toBeUndefined();
        expect(a.Properties.OKActions).toBeUndefined();
        expect(a.Properties.InsufficientDataActions).toBeUndefined();
      }
    });
    test('the stack creates no SNS topic for them', () => {
      expect(JSON.stringify(t.toJSON())).not.toContain('landing-zone-alerts');
    });
  });
  describe('the Errors alarm', () => {
    const a = named(build(SETTINGS), 'Errors').Properties;
    test('one error in an hour, and nothing is not a breach', () => {
      expect(a).toMatchObject({
        Namespace: 'AWS/Lambda', MetricName: 'Errors', Statistic: 'Sum', Period: 3600, Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold', EvaluationPeriods: 1, TreatMissingData: 'notBreaching'
      });
    });
    test('it watches the sync function', () => {
      expect(JSON.stringify(a.Dimensions)).toContain('UpdateContentSync');
    });
    test('it says where to look', () => {
      expect(a.AlarmDescription).toContain('UpdateContentSyncLogGroup');
      expect(a.AlarmDescription).toContain('Linking again');
    });
  });
  describe('the NoRun alarm: no invocation two days in a row', () => {
    const a = named(build(SETTINGS), 'NoRun').Properties;
    test('missing data is a breach', () => {
      expect(a).toMatchObject({
        Namespace: 'AWS/Lambda', MetricName: 'Invocations', Statistic: 'Sum', Period: 86400, Threshold: 1,
        ComparisonOperator: 'LessThanThreshold', EvaluationPeriods: 2, DatapointsToAlarm: 2, TreatMissingData: 'breaching'
      });
    });
    test('it points a new stack to the first run', () => {
      expect(a.AlarmDescription).toContain('step 3');
    });
  });
  describe('with a topic', () => {
    const t = build(SETTINGS, undefined, { alerting: { topicArn: TOPIC } });
    test('both alarms notify the topic, and only on ALARM', () => {
      for (const a of alarmsOf(t)) {
        expect(a.Properties.AlarmActions).toEqual([TOPIC]);
        expect(a.Properties.OKActions).toBeUndefined();
      }
    });
    test('the stack does not create the topic or change its policy', () => {
      expect(t.findResources('AWS::SNS::Topic')).toEqual({});
      expect(t.findResources('AWS::SNS::TopicPolicy')).toEqual({});
    });
    test('a topic in another account is accepted', () => {
      expect(() => build(SETTINGS, undefined, { alerting: { topicArn: 'arn:aws:sns:ap-southeast-2:999999999999:central' } })).not.toThrow();
    });
  });
  test('the feature off: no alarms', () => {
    expect(alarmsOf(build({ ...SETTINGS, enabled: false }, undefined, { alerting: { topicArn: TOPIC } }))).toHaveLength(0);
  });
  describe('the warning when prod has no destination', () => {
    const warns = (stack: TakInfraStack) => Annotations.fromStack(stack).findWarning('*', Match.stringLikeRegexp('alerting\\.topicArn is not set'));
    test('prod without a topic warns, and does not fail', () => {
      expect(warns(buildStack(SETTINGS, undefined, { environment: 'prod' }))).toHaveLength(1);
    });
    test('prod with a topic does not warn', () => {
      expect(warns(buildStack(SETTINGS, undefined, { environment: 'prod', alerting: { topicArn: TOPIC } }))).toHaveLength(0);
    });
    test('dev-test without a topic does not warn: Demo and Test are free to run without one', () => {
      expect(warns(buildStack(SETTINGS))).toHaveLength(0);
    });
  });
  describe('a topic that cannot work stops the synth', () => {
    test.each([
      ['not an ARN', 'landing-zone-alerts'],
      ['not an SNS ARN', 'arn:aws:sqs:ap-southeast-2:111122223333:queue'],
      ['a missing account', 'arn:aws:sns:ap-southeast-2::alerts'],
      ['a topic in another region: a CloudWatch alarm can only notify a topic in its own region', 'arn:aws:sns:us-east-1:111122223333:alerts'],
    ])('%s', (_name, arn) => {
      expect(() => build(SETTINGS, undefined, { alerting: { topicArn: arn } })).toThrow(/alerting\.topicArn/);
    });
    test('validateAlertTopicArn skips the region check when the stack region is not known yet', () => {
      expect(() => validateAlertTopicArn('arn:aws:sns:us-east-1:111122223333:alerts', '${Token[AWS.Region.4]}')).not.toThrow();
      expect(() => validateAlertTopicArn('arn:aws:sns:us-east-1:111122223333:alerts', undefined)).not.toThrow();
    });
  });
  describe('the setting', () => {
    const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'cdk.json'), 'utf8')).context;
    test.each(['dev-test', 'prod'])('%s: cdk.json carries no topic (it belongs to one account)', (profile) => {
      expect(cdkJson[profile].alerting?.topicArn).toBeUndefined();
    });
    test('-c alertingTopicArn sets it, and unset leaves it unset', () => {
      const base = MOCK_CONFIGS.DEV_TEST as any;
      expect(applyContextOverrides(new App({ context: { alertingTopicArn: TOPIC } }), base).alerting?.topicArn).toBe(TOPIC);
      expect(applyContextOverrides(new App(), base).alerting?.topicArn).toBeUndefined();
    });
    test('-c alertingTopicArn beats the cdk.json value', () => {
      const base = { ...MOCK_CONFIGS.DEV_TEST, alerting: { topicArn: 'arn:aws:sns:ap-southeast-2:111122223333:from-file' } } as any;
      expect(applyContextOverrides(new App({ context: { alertingTopicArn: TOPIC } }), base).alerting?.topicArn).toBe(TOPIC);
      expect(applyContextOverrides(new App(), base).alerting?.topicArn).toBe('arn:aws:sns:ap-southeast-2:111122223333:from-file');
    });
  });
});
describe('compileSyncFunction', () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'updatecontentsync'));

  afterAll(() => {
    fs.rmSync(outputDir, { recursive: true, force: true });
  });

  test('compiles the handler and its modules to plain JavaScript', () => {
    compileSyncFunction(outputDir);
    for (const file of ['handler.js', 'src/sync.js', 'src/takgov.js', 'src/aws.js', 'src/fs-store.js', 'src/apk.js', 'src/index-files.js']) {
      expect(fs.existsSync(path.join(outputDir, file))).toBe(true);
    }
    expect(fs.readdirSync(path.join(outputDir, 'src')).filter((f) => f.endsWith('.d.ts') || f.endsWith('.map'))).toEqual([]);
  }, 90000);

  test('the compiled handler loads without the AWS SDK installed and fails clearly without its environment', async () => {
    const compiled = require(path.join(outputDir, 'handler.js'));
    expect(typeof compiled.handler).toBe('function');
    delete process.env.SYNC_CONFIG;
    await expect(compiled.handler()).rejects.toThrow(/SYNC_CONFIG/);
  });
});
