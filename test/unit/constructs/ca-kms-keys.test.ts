/**
 * Test suite for the CaKmsKeys construct (Root CA and Intermediate CA keys in KMS, issue #136)
 */
import { Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CaKmsKeys, CaKmsKeysProps } from '../../../lib/constructs/ca-kms-keys';
import { CDKTestHelper } from '../../__helpers__/cdk-test-utils';

describe('CaKmsKeys construct', () => {
  let stack: Stack;
  let role: iam.Role;

  const create = (props: Partial<CaKmsKeysProps> = {}) =>
    new CaKmsKeys(stack, 'CaKeys', { environmentLabel: 'Try', signerRole: role, ...props });

  beforeEach(() => {
    ({ stack } = CDKTestHelper.createTestStack());
    role = new iam.Role(stack, 'TaskRole', { assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com') });
  });

  test('creates two RSA-4096 sign/verify keys for the root and two for the intermediate by default (generation 2 is the spare, #171)', () => {
    create();
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::KMS::Key', 4);
    for (const alias of ['root-ca-01', 'root-ca-02', 'intermediate-ca-01', 'intermediate-ca-02']) {
      template.hasResourceProperties('AWS::KMS::Alias', { AliasName: `alias/tak-nz-try-${alias}` });
    }
    template.allResourcesProperties('AWS::KMS::Key', {
      KeySpec: 'RSA_4096',
      KeyUsage: 'SIGN_VERIFY',
    });
  });

  test('the signer role may create and use Enrollment CA generation secrets with the stack prefix and nothing else (#171)', () => {
    create();
    const policies = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Policy')) as any[];
    const statements = policies.flatMap(p => p.Properties.PolicyDocument.Statement as any[]);
    const generations = statements.filter(s => JSON.stringify(s.Resource).includes('Enrollment-CA-*'));
    expect(generations).toHaveLength(1);
    expect(generations[0].Effect).toBe('Allow');
    expect([...generations[0].Action].sort()).toEqual(['secretsmanager:CreateSecret', 'secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue']);
    expect(JSON.stringify(generations[0].Resource)).toContain('/TAK-Server/Enrollment-CA-*');
    expect(JSON.stringify(generations[0].Action)).not.toContain('DeleteSecret');
  });
  test('the signer role may delete a generation secret only with a recovery window of 30 days or more (#135)', () => {
    create();
    const policies = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Policy')) as any[];
    const statements = policies.flatMap(p => p.Properties.PolicyDocument.Statement as any[]);
    const deletes = statements.filter(s => JSON.stringify(s.Action).includes('DeleteSecret'));
    const allow = deletes.filter(s => s.Effect === 'Allow');
    expect(allow).toHaveLength(1);
    expect(allow[0].Action).toBe('secretsmanager:DeleteSecret');
    expect(allow[0].Condition).toEqual({ NumericGreaterThanEquals: { 'secretsmanager:RecoveryWindowInDays': '30' } });
    // generation 2 and later, with the random suffix of the ARN: not the secret of generation 1 (a stack resource)
    expect(JSON.stringify(allow[0].Resource)).toContain('/TAK-Server/Enrollment-CA-??-??????');
    expect(JSON.stringify(allow[0].Resource)).not.toContain('Enrollment-CA-*');
    const deny = deletes.filter(s => s.Effect === 'Deny');
    expect(deny).toHaveLength(1);
    expect(deny[0].Condition).toEqual({ Bool: { 'secretsmanager:ForceDeleteWithoutRecovery': 'true' } });
    // no other statement of the role deletes secrets
    expect(deletes).toHaveLength(2);
  });
  test('aliases follow the naming rules', () => {
    create();
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/tak-nz-try-root-ca-01' });
    template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/tak-nz-try-intermediate-ca-01' });
  });

  test('descriptions carry the CA common name', () => {
    create();
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::KMS::Key', { Description: Match.stringLikeRegexp('TAK\\.NZ Try Root CA 01') });
    template.hasResourceProperties('AWS::KMS::Key', { Description: Match.stringLikeRegexp('TAK\\.NZ Try Intermediate CA 01') });
  });

  test('keys are never deleted by CloudFormation', () => {
    create();
    Template.fromStack(stack).allResources('AWS::KMS::Key', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
  });

  test('more generations create more keys with the next numbers', () => {
    const keys = create({ rootCaNumbers: [1, 2], intermediateCaNumbers: [1, 2, 3] });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::KMS::Key', 5);
    template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/tak-nz-try-root-ca-02' });
    template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/tak-nz-try-intermediate-ca-03' });
    expect(keys.keys.map(k => k.commonName)).toContain('TAK.NZ Try Intermediate CA 03');
  });

  test('Enrollment CA generations get no key unless asked for', () => {
    const none = create();
    expect(none.keys.some(k => k.tier === 'enrollment')).toBe(false);
    expect(none.pkcs11SlotsValue).not.toContain('enrollment-ca');
  });
  test('Enrollment CA keys: label, alias, CN, key policy', () => {
    const keys = create({ enrollmentCaNumbers: [2, 3] });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::KMS::Key', 6);
    template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/tak-nz-try-enrollment-ca-02' });
    template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/tak-nz-try-enrollment-ca-03' });
    expect(keys.keys.filter(k => k.tier === 'enrollment').map(k => k.label)).toEqual(['enrollment-ca-02', 'enrollment-ca-03']);
    expect(keys.keys.find(k => k.label === 'enrollment-ca-02')!.commonName).toBe('TAK.NZ Try Enrollment CA 02');
    expect(keys.pkcs11SlotsValue).toContain('enrollment-ca-02=');
    const policy = Object.values(template.findResources('AWS::KMS::Key')).find((r: any) => /Enrollment CA 02/.test(r.Properties.Description)) as any;
    const byId = Object.fromEntries((policy.Properties.KeyPolicy.Statement as any[]).map(s => [s.Sid, s]));
    expect(byId.SignerRoleCanSign.Action).toEqual(['kms:Sign', 'kms:GetPublicKey', 'kms:DescribeKey']);
    expect(byId.DenySigningForEveryoneElse.Effect).toBe('Deny');
    expect(policy.DeletionPolicy).toBe('Retain');
  });
  test('Enrollment CA keys do not raise the Root CA signing alert', () => {
    create({ rootCaNumbers: [1], enrollmentCaNumbers: [2] });
    const rule = Object.values(Template.fromStack(stack).findResources('AWS::Events::Rule'))[0] as any;
    expect(JSON.stringify(rule.Properties.EventPattern.detail.resources.ARN)).toContain('RootCa01');
    expect(JSON.stringify(rule.Properties.EventPattern.detail.resources.ARN)).not.toContain('EnrollmentCa');
  });
  test('Enrollment CA 1 can be a KMS key: the first boot then makes it in KMS', () => {
    const keys = create({ enrollmentCaNumbers: [1, 2] });
    expect(keys.pkcs11SlotsValue).toContain('enrollment-ca-01=');
  });
  test('the keys of the other tiers keep their logical ids', () => {
    create({ enrollmentCaNumbers: [2] });
    const ids = Object.keys(Template.fromStack(stack).findResources('AWS::KMS::Key'));
    expect(ids.some(i => i.includes('RootCa01'))).toBe(true);
    expect(ids.some(i => i.includes('IntermediateCa01'))).toBe(true);
    expect(ids.some(i => i.includes('EnrollmentCa02'))).toBe(true);
  });
  test('key policy: account root has no signing action, only the signer role may sign, everyone else is denied', () => {
    create();
    const template = Template.fromStack(stack);
    const keys = template.findResources('AWS::KMS::Key');
    for (const resource of Object.values(keys)) {
      const statements = (resource as any).Properties.KeyPolicy.Statement as any[];
      const byId = Object.fromEntries(statements.map(s => [s.Sid, s]));

      const management = byId.KeyManagementWithoutSigning;
      expect(management.Effect).toBe('Allow');
      expect(management.Action).not.toContain('kms:Sign');
      expect(management.Action).not.toContain('kms:*');
      expect(management.Action).not.toContain('kms:Encrypt');
      expect(management.Action).toContain('kms:Put*'); // PutKeyPolicy keeps the key recoverable

      const signer = byId.SignerRoleCanSign;
      expect(signer.Effect).toBe('Allow');
      expect(signer.Action).toEqual(['kms:Sign', 'kms:GetPublicKey', 'kms:DescribeKey']);
      expect(signer.Principal.AWS).toEqual(stack.resolve(role.roleArn));

      const deny = byId.DenySigningForEveryoneElse;
      expect(deny.Effect).toBe('Deny');
      expect(deny.Principal).toEqual({ AWS: '*' });
      expect(deny.Action).toBe('kms:Sign');
      expect(deny.Condition.ArnNotEquals['aws:PrincipalArn']).toEqual(stack.resolve(role.roleArn));
    }
  });

  test('alerts on every Root CA signature, and only the Root CA keys', () => {
    create({ rootCaNumbers: [1, 2] });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::SNS::Topic', 1);
    const rules = Object.values(template.findResources('AWS::Events::Rule'));
    expect(rules).toHaveLength(1);
    const rule = rules[0] as any;
    // Sign is a read-only management event: the default rule state would never match it
    expect(rule.Properties.State).toBe('ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS');
    expect(rule.Properties.EventPattern.source).toEqual(['aws.kms']);
    expect(rule.Properties.EventPattern.detail.eventName).toEqual(['Sign']);
    const arns = rule.Properties.EventPattern.detail.resources.ARN as any[];
    expect(arns).toHaveLength(2); // the two root keys, not the intermediate
    for (const arn of arns) {
      expect(arn['Fn::GetAtt'][0]).toMatch(/RootCa/);
    }
    template.hasResourceProperties('AWS::SNS::TopicPolicy', Match.anyValue());
  });

  test('creates a retained Enrollment CA secret that only the signer role can read and write', () => {
    const keys = create();
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::SecretsManager::Secret', 1);
    template.allResources('AWS::SecretsManager::Secret', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
    const policies = Object.values(template.findResources('AWS::IAM::Policy')) as any[];
    const statements = policies.flatMap(p => p.Properties.PolicyDocument.Statement as any[]);
    const actions = statements.flatMap(s => ([] as string[]).concat(s.Action));
    expect(actions).toEqual(expect.arrayContaining(['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue']));
    expect(stack.resolve(keys.enrollmentCaSecret.secretArn)).toBeDefined();
  });

  test('publishes to the given alert topic instead of creating its own', () => {
    const topic = new sns.Topic(stack, 'SharedAlerts');
    const keys = create({ alertTopic: topic, alertEmail: 'ignored@example.org' });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.resourceCountIs('AWS::SNS::Subscription', 0);
    expect(keys.rootSignAlertTopic).toBe(topic);
    const rule = Object.values(template.findResources('AWS::Events::Rule'))[0] as any;
    expect(rule.Properties.Targets[0].Arn).toEqual(stack.resolve(topic.topicArn));
  });

  test('email subscription only when an address is given', () => {
    create();
    Template.fromStack(stack).resourceCountIs('AWS::SNS::Subscription', 0);
  });

  test('subscribes the alert email address', () => {
    create({ alertEmail: 'pki-alerts@example.org' });
    Template.fromStack(stack).hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'pki-alerts@example.org',
    });
  });

  test('pkcs11SlotsValue lists label=keyId pairs for the container', () => {
    const keys = create();
    const value = Stack.of(stack).resolve(keys.pkcs11SlotsValue);
    expect(JSON.stringify(value)).toContain('root-ca-01=');
    expect(JSON.stringify(value)).toContain('intermediate-ca-01=');
  });

  test.each([
    [{ rootCaNumbers: [] }, /at least one/],
    [{ rootCaNumbers: [1, 1] }, /duplicates/],
    [{ intermediateCaNumbers: [0] }, /CA number/],
    [{ environmentLabel: 'bad/label' }, /environment label/],
  ])('rejects invalid input %j', (props, message) => {
    expect(() => create(props as Partial<CaKmsKeysProps>)).toThrow(message);
  });
});
