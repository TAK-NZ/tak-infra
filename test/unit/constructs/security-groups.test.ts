/**
 * Test suite for the SecurityGroups construct
 *
 * The TAK Server task reaches LDAP over LDAPS (636) only. There is no plaintext LDAP (389) rule: auth-infra has no
 * listener on 389, and a bind there would send the password in clear.
 */
import { Template } from 'aws-cdk-lib/assertions';
import { SecurityGroups } from '../../../lib/constructs/security-groups';
import { CDKTestHelper } from '../../__helpers__/cdk-test-utils';

type Rule = { FromPort?: number; ToPort?: number };

describe('SecurityGroups construct', () => {
  const { stack } = CDKTestHelper.createTestStack();
  const infrastructure = CDKTestHelper.createMockInfrastructure(stack);
  const groups = new SecurityGroups(stack, 'SecurityGroups', { vpc: infrastructure.vpc, stackNameComponent: 'Test' });
  const template = Template.fromStack(stack);
  const json = template.toJSON() as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };

  const takServerGroup = Object.values(json.Resources).find(
    (r) => r.Type === 'AWS::EC2::SecurityGroup' && r.Properties.GroupDescription === 'Security group for TAK Server ECS tasks'
  );
  const egress = ((takServerGroup?.Properties.SecurityGroupEgress as Rule[]) ?? []);
  const standaloneEgress = Object.values(json.Resources)
    .filter((r) => r.Type === 'AWS::EC2::SecurityGroupEgress')
    .map((r) => r.Properties as Rule);
  const allEgress = [...egress, ...standaloneEgress];

  test('the TAK Server task security group exists', () => {
    expect(groups.takServer).toBeDefined();
    expect(takServerGroup).toBeDefined();
  });

  test('allows LDAPS (636) over IPv4 and IPv6', () => {
    expect(allEgress.filter((rule) => rule.FromPort === 636 && rule.ToPort === 636)).toHaveLength(2);
  });

  test('has no rule for TCP/80 anywhere: Let\'s Encrypt validates with DNS-01 (#247)', () => {
    const rules = Object.values(json.Resources)
      .filter((r) => r.Type === 'AWS::EC2::SecurityGroupIngress' || r.Type === 'AWS::EC2::SecurityGroupEgress')
      .map((r) => r.Properties as Rule);
    const inline = Object.values(json.Resources)
      .filter((r) => r.Type === 'AWS::EC2::SecurityGroup')
      .flatMap((r) => [...((r.Properties.SecurityGroupIngress as Rule[]) ?? []), ...((r.Properties.SecurityGroupEgress as Rule[]) ?? [])]);
    expect([...rules, ...inline].filter((rule) => rule.FromPort === 80 || rule.ToPort === 80)).toHaveLength(0);
  });
  test('has no egress rule for plaintext LDAP (389)', () => {
    expect(allEgress.filter((rule) => rule.FromPort === 389 || rule.ToPort === 389)).toHaveLength(0);
  });
});
