import * as fs from 'fs';
import * as path from 'path';
/**
 * Unit tests for TAK Infrastructure Stack
 */
import { App } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { TakInfraStack } from '../../lib/tak-infra-stack';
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

describe('TakInfraStack', () => {
  test('should create stack with dev-test configuration', () => {
    const app = new App();
    const stack = new TakInfraStack(app, 'TestTakInfraStack', {
      environment: 'dev-test',
      envConfig: MOCK_CONFIGS.DEV_TEST,
      env: { account: '123456789012', region: 'ap-southeast-2' }
    });
    
    const template = Template.fromStack(stack);
    expect(template).toBeDefined();
    
    // Verify key resources are created
    template.resourceCountIs('AWS::RDS::DBCluster', 1);
    template.resourceCountIs('AWS::EFS::FileSystem', 1);
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
  });

  describe('TAK Server container', () => {
    const template = () => Template.fromStack(new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
      environment: 'dev-test',
      envConfig: MOCK_CONFIGS.DEV_TEST,
      env: { account: '123456789012', region: 'ap-southeast-2' }
    }));
    const taskDefinition = (t: Template) => (Object.values(t.findResources('AWS::ECS::TaskDefinition')) as any[])[0];
    test('has no core dumps (ulimit core 0)', () => {
      const container = taskDefinition(template()).Properties.ContainerDefinitions[0];
      expect(container.Ulimits).toEqual([{ Name: 'core', SoftLimit: 0, HardLimit: 0 }]);
    });
    test('has no variable for the TAK-GPT plugin configuration bucket', () => {
      const env = taskDefinition(template()).Properties.ContainerDefinitions[0].Environment as any[];
      expect(env.map(e => e.Name)).not.toContain('S3_TAK_CONFIG_BUCKET');
    });
    test('task role has no Bedrock permissions and no read access to takserver-plugins/', () => {
      const t = template();
      const roleId = taskDefinition(t).Properties.TaskRoleArn['Fn::GetAtt'][0];
      const statements = (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
        .filter(p => (p.Properties.Roles || []).some((r: any) => r.Ref === roleId))
        .flatMap(p => p.Properties.PolicyDocument.Statement);
      expect(statements.length).toBeGreaterThan(0);
      const text = JSON.stringify(statements);
      expect(text).not.toContain('bedrock:');
      expect(text).not.toContain('takserver-plugins');
    });
    describe('Let\'s Encrypt DNS-01 through Route 53 (#247)', () => {
      const route53Statements = () => {
        const t = template();
        const roleId = taskDefinition(t).Properties.TaskRoleArn['Fn::GetAtt'][0];
        return (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
          .filter(p => (p.Properties.Roles || []).some((r: any) => r.Ref === roleId))
          .flatMap(p => p.Properties.PolicyDocument.Statement)
          .filter((s: any) => ([] as string[]).concat(s.Action).some((a: string) => a.startsWith('route53:')));
      };
      const byAction = (action: string) => route53Statements().find((s: any) => ([] as string[]).concat(s.Action).includes(action));
      test('the task role may change only the _acme-challenge TXT record of the public name', () => {
        const change = byAction('route53:ChangeResourceRecordSets');
        expect(change.Action).toBe('route53:ChangeResourceRecordSets');
        const text = JSON.stringify(change);
        expect(text).toContain('route53:::hostedzone/');
        const cond = change.Condition['ForAllValues:StringEquals'];
        expect(JSON.stringify(cond['route53:ChangeResourceRecordSetsNormalizedRecordNames'])).toContain('_acme-challenge.ops.');
        expect(cond['route53:ChangeResourceRecordSetsRecordTypes']).toEqual(['TXT']);
        expect(cond['route53:ChangeResourceRecordSetsActions']).toEqual(['UPSERT', 'DELETE']);
      });
      test('the task has no load balancer permission and no container port 80 any more', () => {
        const t = template();
        const roleId = taskDefinition(t).Properties.TaskRoleArn['Fn::GetAtt'][0];
        const text = JSON.stringify((Object.values(t.findResources('AWS::IAM::Policy')) as any[])
          .filter(p => (p.Properties.Roles || []).some((r: any) => r.Ref === roleId))
          .flatMap(p => p.Properties.PolicyDocument.Statement));
        expect(text).not.toContain('elasticloadbalancing:');
        const ports = taskDefinition(t).Properties.ContainerDefinitions[0].PortMappings.map((m: any) => m.ContainerPort);
        expect(ports).not.toContain(80);
      });
      test('the task role finds the zone and follows the change, and has no other Route 53 permission', () => {
        expect(byAction('route53:ListHostedZones').Resource).toBe('*');
        expect(JSON.stringify(byAction('route53:GetChange').Resource)).toContain('route53:::change/*');
        const actions = route53Statements().flatMap((s: any) => ([] as string[]).concat(s.Action)).sort();
        expect(actions).toEqual(['route53:ChangeResourceRecordSets', 'route53:GetChange', 'route53:ListHostedZones']);
      });
    });
  });
  describe('TAK process supervision', () => {
    const build = (envConfig: any) => Template.fromStack(new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
      environment: 'dev-test', envConfig, env: { account: '123456789012', region: 'ap-southeast-2' }
    }));
    const alarm = (t: Template) => (Object.values(t.findResources('AWS::CloudWatch::Alarm')) as any[])
      .find(a => String(a.Properties.AlarmName).endsWith('-TakProcessFailed'));

    test('an alarm on the log line of start-jvms.sh, silent without a topic', () => {
      const t = build(MOCK_CONFIGS.DEV_TEST);
      t.hasResourceProperties('AWS::Logs::MetricFilter', { FilterPattern: '"TAK-PROCESS-FAILED"' });
      expect(alarm(t).Properties).toMatchObject({ Threshold: 1, TreatMissingData: 'notBreaching', Namespace: 'TAK/Server' });
      expect(alarm(t).Properties.AlarmActions).toBeUndefined();
      // the line the filter looks for is the one the script writes
      const script = fs.readFileSync(path.join(__dirname, '..', '..', 'docker-container', 'scripts', 'start-jvms.sh'), 'utf8');
      expect(script).toContain('TAK-PROCESS-FAILED');
    });

    test('notifies alerting.topicArn', () => {
      const t = build({ ...MOCK_CONFIGS.DEV_TEST, alerting: { topicArn: 'arn:aws:sns:ap-southeast-2:123456789012:alerts' } });
      expect(alarm(t).Properties.AlarmActions).toEqual(['arn:aws:sns:ap-southeast-2:123456789012:alerts']);
    });
  });

  describe('CPU architecture', () => {
    // The task definitions and the images built in CI have to agree, or the tasks do not start
    test('every task definition runs on ARM64, the cluster tiers included', () => {
      const t = Template.fromStack(new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, cluster: { enabled: true, k8sApi: { enabled: true } } },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      }));
      const definitions = Object.values(t.findResources('AWS::ECS::TaskDefinition')) as any[];
      expect(definitions.map(d => d.Properties.ContainerDefinitions[0].Name).sort())
        .toEqual(['Ignite', 'K8sApi', 'Nats', 'TakServer', 'TakServer']);
      for (const d of definitions) {
        expect(d.Properties.RuntimePlatform).toEqual({ CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' });
      }
    });

    // Without esbuild, CDK bundles a NodejsFunction in an x86 container, which fails on the ARM runners of the deploy workflows
    test('esbuild is a dependency, so that Lambda bundling needs no container', () => {
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
      expect(Object.keys(pkg.devDependencies)).toContain('esbuild');
    });

    test.each(['demo-build.yml', 'production-build.yml'])('%s builds an ARM64 image under an ARM64 tag on an ARM runner', (file) => {
      const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', file), 'utf8');
      expect(workflow).toContain('--platform linux/arm64');
      expect(workflow).toContain('runs-on: ubuntu-24.04-arm');
      // The build is skipped when the tag exists: an ARM64 image must never have the tag of an x86 one
      const tags = workflow.match(/TAK_TAG="[^"]*"/g) ?? [];
      expect(tags.length).toBeGreaterThan(0);
      for (const tag of tags) expect(tag).toContain('-arm64-');
    });
  });

  describe('Ignite server tier for cluster mode (#8)', () => {
    const build = (cluster?: any, stackId = 'TAK-Try-TakInfra') => {
      const stack = new TakInfraStack(new App(), stackId, {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, cluster },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      });
      return Template.fromStack(stack);
    };
    const services = (t: Template) => Object.values(t.findResources('AWS::ECS::Service')) as any[];
    const igniteService = (t: Template) => services(t).find(s => String(s.Properties.ServiceName).endsWith('-Ignite'));
    const takService = (t: Template) => services(t).find(s => (s.Properties.LoadBalancers ?? []).length > 0);
    const containerEnv = (t: Template, serviceName: 'ignite' | 'tak') => {
      const defs = Object.values(t.findResources('AWS::ECS::TaskDefinition')) as any[];
      const def = defs.find(d => d.Properties.ContainerDefinitions[0].Name === (serviceName === 'ignite' ? 'Ignite' : 'TakServer'));
      return Object.fromEntries((def.Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, e.Value]));
    };
    const ignitePorts = (t: Template) => {
      const rules = [
        ...Object.values(t.findResources('AWS::EC2::SecurityGroupIngress')),
        ...Object.values(t.findResources('AWS::EC2::SecurityGroupEgress'))
      ].map((r: any) => r.Properties).filter((r: any) => r.FromPort === 47500 || r.FromPort === 47100);
      return rules;
    };
    test('more than one TAK task without cluster mode fails the synth (#125)', () => {
      const buildCount = (desiredCount: number, cluster?: any) => new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, ecs: { ...MOCK_CONFIGS.DEV_TEST.ecs, desiredCount }, cluster },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      });
      expect(() => buildCount(2)).toThrow(/desiredCount 2 needs cluster.enabled/);
      expect(() => buildCount(2, { enabled: false })).toThrow(/needs cluster.enabled/);
      expect(() => buildCount(1)).not.toThrow();
      expect(() => buildCount(2, { enabled: true })).not.toThrow();
    });
    test('creates nothing and leaves the TAK task in standalone mode by default', () => {
      for (const cluster of [undefined, { enabled: false }]) {
        const t = build(cluster);
        t.resourceCountIs('AWS::ServiceDiscovery::PrivateDnsNamespace', 0);
        t.resourceCountIs('AWS::ServiceDiscovery::Service', 0);
        expect(igniteService(t)).toBeUndefined();
        expect(containerEnv(t, 'tak').TAK_IGNITE_HOST).toBeUndefined();
        expect(ignitePorts(t)).toHaveLength(0);
        expect(t.findOutputs('IgniteHost')).toEqual({});
      }
    });
    test('enabled: a Cloud Map A record of the Ignite servers, found at <ignite>.<namespace>', () => {
      const t = build({ enabled: true });
      t.hasResourceProperties('AWS::ServiceDiscovery::PrivateDnsNamespace', { Name: 'tak-devtest.local' });
      t.hasResourceProperties('AWS::ServiceDiscovery::Service', {
        Name: 'ignite',
        DnsConfig: { DnsRecords: [{ Type: 'A', TTL: 10 }] }
      });
      expect(containerEnv(t, 'tak').TAK_IGNITE_HOST).toBe('ignite.tak-devtest.local');
      expect(containerEnv(t, 'ignite').DISCOVERY_HOST).toBe('ignite.tak-devtest.local');
      expect(t.toJSON().Outputs.IgniteHost.Value).toBe('ignite.tak-devtest.local');
    });
    test('the defaults: 2 servers, 1 vCPU, 2 GB, TAK\'s failure detection timeout of 600 s, half the memory as heap', () => {
      const t = build({ enabled: true });
      const svc = igniteService(t);
      expect(svc.Properties.DesiredCount).toBe(2);
      expect(svc.Properties.DeploymentConfiguration).toMatchObject({ MinimumHealthyPercent: 100, MaximumPercent: 200 });
      const def = Object.values(t.findResources('AWS::ECS::TaskDefinition')).find((d: any) => d.Properties.ContainerDefinitions[0].Name === 'Ignite') as any;
      expect(def.Properties.Cpu).toBe('2048');
      expect(def.Properties.Memory).toBe('8192');
      expect(containerEnv(t, 'ignite')).toMatchObject({ FAILURE_DETECTION_MS: '600000', HEAP_MB: '4096', DATA_REGION_MB: '3072' });
    });
    test('the settings: server count, size and failure detection timeout', () => {
      const t = build({ enabled: true, ignite: { desiredCount: 3, cpu: 2048, memoryMiB: 4096, failureDetectionTimeoutSeconds: 30 } });
      expect(igniteService(t).Properties.DesiredCount).toBe(3);
      expect(containerEnv(t, 'ignite')).toMatchObject({ FAILURE_DETECTION_MS: '30000', HEAP_MB: '2048', DATA_REGION_MB: '1536' });
    });
    test('the data region is three eighths of the memory unless set, the metrics log only when asked for (#127, #125)', () => {
      const none = containerEnv(build({ enabled: true }), 'ignite');
      expect(none).toMatchObject({ DATA_REGION_MB: '3072' });
      expect(none).not.toHaveProperty('METRICS_LOG_SECONDS');
      const t = build({ enabled: true, ignite: { cpu: 4096, memoryMiB: 16384, dataRegionMiB: 6144, metricsLogSeconds: 30 } });
      expect(containerEnv(t, 'ignite')).toMatchObject({ HEAP_MB: '8192', DATA_REGION_MB: '6144', METRICS_LOG_SECONDS: '30' });
    });
    test('a data region that does not fit the task memory fails the synth (#127)', () => {
      expect(() => build({ enabled: true, ignite: { memoryMiB: 4096, dataRegionMiB: 4096 } })).toThrow(/dataRegionMiB/);
      expect(() => build({ enabled: true, ignite: { dataRegionMiB: 10 } })).toThrow(/dataRegionMiB/);
    });
    test('a count or timeout that cannot work fails the synth', () => {
      expect(() => build({ enabled: true, ignite: { desiredCount: 0 } })).toThrow(/desiredCount/);
      expect(() => build({ enabled: true, ignite: { failureDetectionTimeoutSeconds: 0 } })).toThrow(/failureDetectionTimeoutSeconds/);
    });
    test('the whole port ranges are open, not only 47500 and 47100 (TAK probes 100 ports; a dropped probe hangs a join)', () => {
      const rules = ignitePorts(build({ enabled: true }));
      expect(rules.length).toBeGreaterThan(0);
      for (const r of rules) {
        expect([[47500, 47600], [47100, 47200]]).toContainEqual([r.FromPort, r.ToPort]);
        expect(r.IpProtocol).toBe('tcp');
      }
      // Ignite <-> Ignite, TAK <-> Ignite in both directions, both ranges; TAK <-> TAK only the communication range
      expect(rules.filter(r => r.FromPort === 47500)).toHaveLength(6);
      expect(rules.filter(r => r.FromPort === 47100)).toHaveLength(8);
    });
    test('no rule opens the Ignite ports to an address range', () => {
      const text = JSON.stringify(ignitePorts(build({ enabled: true })));
      expect(text).not.toContain('CidrIp');
    });
    test('the ECS health check asks the JVM (a frozen server accepts TCP but does not answer) and has a start period for the DNS wait', () => {
      const t = build({ enabled: true });
      const def = Object.values(t.findResources('AWS::ECS::TaskDefinition')).find((d: any) => d.Properties.ContainerDefinitions[0].Name === 'Ignite') as any;
      const hc = def.Properties.ContainerDefinitions[0].HealthCheck;
      expect(hc.Command).toEqual(['CMD-SHELL', '/opt/tak/scripts/ignite-healthcheck.sh']);
      expect(hc.StartPeriod).toBeGreaterThanOrEqual(180);
    });
    test('the Ignite servers run from the TAK image with their own command, not start-tak.sh (the TAK classes and the Ignite version come with it)', () => {
      const t = build({ enabled: true });
      const defs = Object.values(t.findResources('AWS::ECS::TaskDefinition')) as any[];
      const ignite = defs.find(d => d.Properties.ContainerDefinitions[0].Name === 'Ignite').Properties.ContainerDefinitions[0];
      const tak = defs.find(d => d.Properties.ContainerDefinitions[0].Name === 'TakServer').Properties.ContainerDefinitions[0];
      expect(ignite.Image).toEqual(tak.Image);
      expect(ignite.Command).toEqual(['/opt/tak/scripts/ignite-server.sh']);
    });
    test('the Ignite servers carry tak-profile messaging (TAK 5.9 places two replicated caches on such nodes), or the configured value', () => {
      expect(containerEnv(build({ enabled: true }), 'ignite').IGNITE_TAK_PROFILE).toBe('messaging');
      expect(containerEnv(build({ enabled: true, ignite: { takProfile: 'api' } }), 'ignite').IGNITE_TAK_PROFILE).toBe('api');
    });
    test('the TAK service is created after the Ignite service', () => {
      const t = build({ enabled: true });
      const igniteId = Object.keys(t.findResources('AWS::ECS::Service')).find(id => igniteService(t) === t.findResources('AWS::ECS::Service')[id])!;
      const tak = takService(t);
      expect(JSON.stringify(tak.DependsOn)).toContain(igniteId);
      // ... and only the two TAK services wait (the TAK service and the control service, #256): not every other resource of the TAK construct
      const takDependsOnIgnite = Object.values(t.toJSON().Resources).filter((r: any) => JSON.stringify(r.DependsOn ?? []).includes(igniteId));
      expect(takDependsOnIgnite).toHaveLength(2);
    });
  });
  describe('Control task for cluster mode (#256)', () => {
    const build = (cluster?: any) => {
      const stack = new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, cluster },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      });
      return Template.fromStack(stack);
    };
    const services = (t: Template) => Object.entries(t.findResources('AWS::ECS::Service')) as [string, any][];
    const named = (t: Template, suffix: string) => services(t).find(([, s]) => String(s.Properties.ServiceName).endsWith(suffix));
    const takDefs = (t: Template) =>
      (Object.entries(t.findResources('AWS::ECS::TaskDefinition')) as [string, any][]).filter(([, d]) => d.Properties.ContainerDefinitions[0].Name === 'TakServer');
    const roleOf = (d: any) => (d.Properties.ContainerDefinitions[0].Environment as any[]).find(e => e.Name === 'TAK_ROLE')?.Value;
    const byRole = (t: Template, role: string) => takDefs(t).find(([, d]) => roleOf(d) === role);
    test('single-node stack: one task definition, no TAK_ROLE, no control service', () => {
      for (const cluster of [undefined, { enabled: false }]) {
        const t = build(cluster);
        expect(takDefs(t)).toHaveLength(1);
        expect(roleOf(takDefs(t)[0][1])).toBeUndefined();
        expect(named(t, '-TakControl')).toBeUndefined();
      }
    });
    test('cluster mode: the TAK service runs the node role, a control service runs the control role', () => {
      const t = build({ enabled: true });
      expect(takDefs(t)).toHaveLength(2);
      expect(byRole(t, 'node')).toBeDefined();
      expect(byRole(t, 'control')).toBeDefined();
      expect(named(t, '-TakControl')).toBeDefined();
    });
    test('the TAK containers get 60 s to stop (start-jvms.sh stops the JVMs one at a time), in the single-node stack and in cluster mode', () => {
      for (const cluster of [undefined, { enabled: false }, { enabled: true }]) {
        for (const [, d] of takDefs(build(cluster))) expect(d.Properties.ContainerDefinitions[0].StopTimeout).toBe(60);
      }
    });
    test('the containers know the control service and may redeploy it, in cluster mode only', () => {
      const envNames = (t: Template) => takDefs(t).map(([, d]) => (d.Properties.ContainerDefinitions[0].Environment as any[]).some(e => e.Name === 'ECS_Control_Service_Name'));
      const updatable = (t: Template) => Object.values(t.findResources('AWS::IAM::Policy'))
        .flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[])
        .filter(s => [s.Action].flat().includes('ecs:UpdateService'))
        .map(s => JSON.stringify(s.Resource));
      const cluster = build({ enabled: true });
      expect(envNames(cluster)).toEqual([true, true]);
      expect(updatable(cluster).some(r => r.includes('-TakControl'))).toBe(true);
      const single = build();
      expect(envNames(single)).toEqual([false]);
      expect(updatable(single).some(r => r.includes('-TakControl'))).toBe(false);
    });
    test('the control service is one task that is replaced stop-first, and is not behind a load balancer', () => {
      const t = build({ enabled: true });
      const props = named(t, '-TakControl')![1].Properties;
      expect(props.DesiredCount).toBe(1);
      expect(props.DeploymentConfiguration.MinimumHealthyPercent).toBe(0);
      expect(props.DeploymentConfiguration.MaximumPercent).toBe(100);
      expect(props.LoadBalancers ?? []).toHaveLength(0);
    });
    test('the control container has no ports, the node container keeps its ports', () => {
      const t = build({ enabled: true });
      const control = byRole(t, 'control')![1].Properties.ContainerDefinitions[0];
      const node = byRole(t, 'node')![1].Properties.ContainerDefinitions[0];
      expect(control.PortMappings ?? []).toHaveLength(0);
      expect((node.PortMappings as any[]).length).toBeGreaterThan(0);
    });
    test('both roles use the same image, health check script, volumes and mount points', () => {
      const t = build({ enabled: true });
      const control = byRole(t, 'control')![1].Properties;
      const node = byRole(t, 'node')![1].Properties;
      expect(control.ContainerDefinitions[0].Image).toEqual(node.ContainerDefinitions[0].Image);
      expect(control.ContainerDefinitions[0].HealthCheck.Command).toEqual(node.ContainerDefinitions[0].HealthCheck.Command);
      expect(control.Volumes).toEqual(node.Volumes);
      expect(control.ContainerDefinitions[0].MountPoints).toEqual(node.ContainerDefinitions[0].MountPoints);
      expect(control.TaskRoleArn).toEqual(node.TaskRoleArn);
    });
    test('the roles differ in TAK_ROLE only', () => {
      const t = build({ enabled: true });
      const envOf = (d: any) => Object.fromEntries((d.Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, JSON.stringify(e.Value)]));
      const node = envOf(byRole(t, 'node')![1]);
      const control = envOf(byRole(t, 'control')![1]);
      delete (node as any).TAK_ROLE;
      delete (control as any).TAK_ROLE;
      expect(control).toEqual(node);
    });
    test('the node service waits for the control service, which waits for the Ignite and NATS services', () => {
      const t = build({ enabled: true });
      const [controlId] = named(t, '-TakControl')!;
      const node = services(t).find(([, s]) => (s.Properties.LoadBalancers ?? []).length > 0)![1];
      expect(node.DependsOn).toContain(controlId);
      const deps: string[] = named(t, '-TakControl')![1].DependsOn;
      const igniteId = named(t, '-Ignite')![0];
      const natsId = named(t, '-Nats')![0];
      expect(deps).toContain(igniteId);
      expect(deps).toContain(natsId);
    });
  });
  describe('Kubernetes API emulator for cluster mode (#254)', () => {
    const build = (cluster?: any) => {
      const stack = new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, cluster },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      });
      return Template.fromStack(stack);
    };
    const on = { enabled: true, k8sApi: { enabled: true } };
    const services = (t: Template) => Object.entries(t.findResources('AWS::ECS::Service')) as [string, any][];
    const named = (t: Template, suffix: string) => services(t).find(([, s]) => String(s.Properties.ServiceName).endsWith(suffix));
    const defs = (t: Template) => Object.values(t.findResources('AWS::ECS::TaskDefinition')) as any[];
    const emulatorDef = (t: Template) => defs(t).find(d => d.Properties.ContainerDefinitions[0].Name === 'K8sApi');
    const takDefs = (t: Template) => defs(t).filter(d => d.Properties.ContainerDefinitions[0].Name === 'TakServer');
    const envOf = (d: any) => Object.fromEntries((d.Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, e.Value]));
    const secretsOf = (d: any) => Object.fromEntries((d.Properties.ContainerDefinitions[0].Secrets as any[]).map(e => [e.Name, JSON.stringify(e.ValueFrom)]));
    test('off unless asked for: no service, no namespace, nothing on the TAK tasks', () => {
      for (const cluster of [undefined, { enabled: false }, { enabled: true }, { enabled: true, k8sApi: { enabled: false } }]) {
        const t = build(cluster);
        expect(named(t, '-K8sApi')).toBeUndefined();
        expect(JSON.stringify(t.toJSON())).not.toContain('default.svc.cluster.local');
        for (const d of takDefs(t)) {
          expect(envOf(d).KUBERNETES_SERVICE_HOST).toBeUndefined();
          expect(secretsOf(d).TAK_K8S_API_TOKEN).toBeUndefined();
          expect(secretsOf(d).TAK_K8S_API_CA_CERT).toBeUndefined();
        }
      }
    });
    test('needs cluster mode', () => {
      expect(() => build({ enabled: false, k8sApi: { enabled: true } })).toThrow(/cluster\.k8sApi\.enabled needs cluster\.enabled/);
      expect(() => build({ enabled: undefined, k8sApi: { enabled: true } })).toThrow(/needs cluster\.enabled/);
    });
    test('one task, replaced stop-first, behind the name kubernetes.default.svc.cluster.local', () => {
      const t = build(on);
      const props = named(t, '-K8sApi')![1].Properties;
      expect(props.DesiredCount).toBe(1);
      expect(props.DeploymentConfiguration.MinimumHealthyPercent).toBe(0);
      expect(props.DeploymentConfiguration.MaximumPercent).toBe(100);
      t.hasResourceProperties('AWS::ServiceDiscovery::PrivateDnsNamespace', { Name: 'default.svc.cluster.local' });
      t.hasResourceProperties('AWS::ServiceDiscovery::Service', { Name: 'kubernetes', DnsConfig: { DnsRecords: [{ Type: 'A', TTL: 10 }] } });
    });
    test('the container: read-only root, no secret values in the image or the environment', () => {
      const t = build(on);
      const container = emulatorDef(t).Properties.ContainerDefinitions[0];
      expect(container.ReadonlyRootFilesystem).toBe(true);
      expect(container.MountPoints ?? []).toEqual([]);
      expect(Object.keys(envOf(emulatorDef(t))).sort()).toEqual(['EMU_CA_SECRET_ID', 'EMU_ENDPOINTS', 'EMU_PKI_SECRET_ID', 'EMU_PORT']);
      expect(envOf(emulatorDef(t)).EMU_ENDPOINTS).toBe('takserver-ignite=ignite.tak-devtest.local');
      expect(Object.keys(secretsOf(emulatorDef(t)))).toEqual(['EMU_TOKEN']);
    });
    test('three secrets, encrypted with the stack key; the PKI and the CA certificate are created without a generated value', () => {
      const t = build(on);
      const secrets = Object.entries(t.findResources('AWS::SecretsManager::Secret')).filter(([id]) => /K8sApi(Token|Pki|CaCertificate)/.test(id)) as [string, any][];
      expect(secrets.map(([id]) => id.replace(/[0-9A-F]{8}$/, '').replace(/^.*K8sApi/, '')).sort()).toEqual(['CaCertificate', 'Pki', 'Token']);
      for (const [id, secret] of secrets) {
        expect(secret.Properties.KmsKeyId).toBeDefined();
        const generated = secret.Properties.GenerateSecretString;
        if (id.includes('Token')) expect(generated.PasswordLength).toBe(48);
      }
    });
    test('the emulator task role writes its own two secrets and not the token', () => {
      const t = build(on);
      const policies = Object.values(t.findResources('AWS::IAM::Policy')) as any[];
      const statements = policies.flatMap(p => p.Properties.PolicyDocument.Statement as any[])
        .filter(s => ([] as string[]).concat(s.Action).includes('secretsmanager:PutSecretValue'))
        .filter(s => /K8sApi/.test(JSON.stringify(s.Resource)));
      expect(statements.length).toBeGreaterThan(0);
      const resources = JSON.stringify(statements.map(s => s.Resource));
      expect(resources).toMatch(/K8sApiPki/);
      expect(resources).toMatch(/K8sApiCaCertificate/);
      expect(resources).not.toMatch(/K8sApiToken/);
    });
    test('the task role can use the stack key to read and write its secrets, the execution role to read the token', () => {
      const t = build(on);
      const roleOf = (policy: any) => JSON.stringify(policy.Properties.Roles);
      const policies = (Object.values(t.findResources('AWS::IAM::Policy')) as any[]).filter(p => /K8sApi/.test(roleOf(p)));
      const kmsActions = (kind: RegExp) => policies.filter(p => kind.test(roleOf(p)))
        .flatMap(p => p.Properties.PolicyDocument.Statement as any[])
        .filter(s => ([] as string[]).concat(s.Action).some(a => a.startsWith('kms:'))).flatMap(s => ([] as string[]).concat(s.Action));
      expect(kmsActions(/TaskRole/)).toEqual(expect.arrayContaining(['kms:Decrypt', 'kms:GenerateDataKey*']));
      expect(kmsActions(/ExecutionRole/)).toContain('kms:Decrypt');
    });
    test('the TAK tasks (both roles) get the token and CA certificate as secrets, and KUBERNETES_SERVICE_HOST and PORT', () => {
      const t = build(on);
      expect(takDefs(t)).toHaveLength(2);
      for (const d of takDefs(t)) {
        expect(envOf(d).KUBERNETES_SERVICE_HOST).toBe('kubernetes.default.svc.cluster.local');
        expect(envOf(d).KUBERNETES_SERVICE_PORT).toBe('443');
        expect(secretsOf(d).TAK_K8S_API_TOKEN).toMatch(/K8sApiToken/);
        expect(secretsOf(d).TAK_K8S_API_CA_CERT).toMatch(/K8sApiCaCertificate/);
        expect(envOf(d).TAK_K8S_API_CA_CERT).toBeUndefined();
      }
    });
    test('the TAK tasks reach the emulator on 443 and nothing else reaches it', () => {
      const t = build(on);
      const ingress = (Object.values(t.findResources('AWS::EC2::SecurityGroupIngress')) as any[]).map(r => r.Properties)
        .filter(r => /K8sApi/.test(JSON.stringify(r.GroupId)));
      expect(ingress).toHaveLength(1);
      expect(ingress[0].FromPort).toBe(443);
      expect(ingress[0].SourceSecurityGroupId).toBeDefined();
      expect(ingress[0].CidrIp).toBeUndefined();
    });
    test('both TAK services wait for the emulator', () => {
      const t = build(on);
      const [emulatorId] = named(t, '-K8sApi')!;
      expect(named(t, '-TakServer')![1].DependsOn).toContain(emulatorId);
      expect(named(t, '-TakControl')![1].DependsOn).toContain(emulatorId);
    });
    test('no key or certificate is kept in the emulator folder', () => {
      const dir = path.join(__dirname, '..', '..', 'docker', 'k8s-api-emulator');
      const files = fs.readdirSync(dir, { recursive: true }) as string[];
      expect(files.filter(f => /(^|\/)certs(\/|$)|\.(pem|key|crt|p12)$/.test(f))).toEqual([]);
      for (const f of files.filter(f => fs.statSync(path.join(dir, f)).isFile())) {
        expect(fs.readFileSync(path.join(dir, f), 'utf8')).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
      }
    });
  });
  describe('NATS servers for cluster mode (#9)', () => {
    const build = (cluster?: any) => {
      const stack = new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, cluster },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      });
      return Template.fromStack(stack);
    };
    const services = (t: Template) => Object.values(t.findResources('AWS::ECS::Service')) as any[];
    const natsService = (t: Template) => services(t).find(s => String(s.Properties.ServiceName).endsWith('-Nats'));
    const takService = (t: Template) => services(t).find(s => (s.Properties.LoadBalancers ?? []).length > 0);
    const taskDef = (t: Template, name: string) =>
      (Object.values(t.findResources('AWS::ECS::TaskDefinition')) as any[]).find(d => d.Properties.ContainerDefinitions[0].Name === name);
    const env = (t: Template, name: string) =>
      Object.fromEntries((taskDef(t, name).Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, e.Value]));
    const natsRules = (t: Template) => [
      ...Object.values(t.findResources('AWS::EC2::SecurityGroupIngress')),
      ...Object.values(t.findResources('AWS::EC2::SecurityGroupEgress'))
    ].map((r: any) => r.Properties).filter((r: any) => r.FromPort === 4222 || r.FromPort === 6222);
    test('creates nothing and sets no NATS URL without cluster mode', () => {
      for (const cluster of [undefined, { enabled: false }]) {
        const t = build(cluster);
        expect(natsService(t)).toBeUndefined();
        expect(env(t, 'TakServer').TAK_NATS_URL).toBeUndefined();
        expect(natsRules(t)).toHaveLength(0);
      }
    });
    test('enabled: 3 NATS servers registered as nats.<namespace>, and the URL for the TAK task', () => {
      const t = build({ enabled: true });
      expect(natsService(t).Properties.DesiredCount).toBe(3);
      t.hasResourceProperties('AWS::ServiceDiscovery::Service', { Name: 'nats', DnsConfig: { DnsRecords: [{ Type: 'A', TTL: 10 }] } });
      expect(env(t, 'TakServer').TAK_NATS_URL).toBe('nats://nats.tak-devtest.local:4222');
      expect(env(t, 'Nats').NATS_ROUTE_HOST).toBe('nats.tak-devtest.local');
    });
    test('the settings: server count and size', () => {
      const t = build({ enabled: true, nats: { desiredCount: 5, cpu: 1024, memoryMiB: 2048 } });
      expect(natsService(t).Properties.DesiredCount).toBe(5);
      expect(taskDef(t, 'Nats').Properties.Cpu).toBe('1024');
      expect(taskDef(t, 'Nats').Properties.Memory).toBe('2048');
      expect(() => build({ enabled: true, nats: { desiredCount: 0 } })).toThrow(/desiredCount/);
    });
    test('the TAK tasks reach port 4222, the servers route on 6222 among themselves, and no rule opens either to an address range', () => {
      const rules = natsRules(build({ enabled: true }));
      expect(rules.filter(r => r.FromPort === 4222)).toHaveLength(2);  // TAK egress, NATS ingress
      expect(rules.filter(r => r.FromPort === 6222)).toHaveLength(2);  // NATS ingress and egress, from and to itself
      expect(JSON.stringify(rules)).not.toContain('CidrIp');
    });
    test('the health check asks the monitoring port of the server, and the rolling update never goes below the desired count', () => {
      const t = build({ enabled: true });
      expect(taskDef(t, 'Nats').Properties.ContainerDefinitions[0].HealthCheck.Command[1]).toContain('http://127.0.0.1:8222/healthz');
      expect(natsService(t).Properties.DeploymentConfiguration).toMatchObject({ MinimumHealthyPercent: 100, MaximumPercent: 200 });
    });
    test('only the TAK service waits for the NATS service', () => {
      const t = build({ enabled: true });
      const natsId = Object.keys(t.findResources('AWS::ECS::Service')).find(id => t.findResources('AWS::ECS::Service')[id] === natsService(t))!;
      expect(JSON.stringify(takService(t).DependsOn)).toContain(natsId);
      // the TAK service and the control service (#256)
      expect(Object.values(t.toJSON().Resources).filter((r: any) => JSON.stringify(r.DependsOn ?? []).includes(natsId))).toHaveLength(2);
    });
  });
  describe('Root CA and Intermediate CA keys in KMS (#136)', () => {
    const build = (pki?: any) => {
      const stack = new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, pki },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      });
      return Template.fromStack(stack);
    };
    const kmsKeysWithSigningPolicy = (template: Template) =>
      Object.values(template.findResources('AWS::KMS::Key')).filter(
        (r: any) => r.Properties.KeySpec === 'RSA_4096'
      );

    test('creates nothing and sets no container variables by default', () => {
      const template = build();
      expect(kmsKeysWithSigningPolicy(template)).toHaveLength(0);
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      const env = JSON.stringify(defs[0].Properties.ContainerDefinitions[0].Environment);
      expect(env).not.toContain('PKI_KMS_CA_KEYS');
    });

    test('outputs the environment label only when the PKI is on', () => {
      expect(build({ kmsCa: { enabled: true, environmentLabel: 'Try' } }).findOutputs('PkiEnvironmentLabel').PkiEnvironmentLabel.Value).toBe('Try');
      expect(build({ kmsCa: { enabled: false, environmentLabel: 'Try' } }).findOutputs('PkiEnvironmentLabel')).toEqual({});
      expect(build().findOutputs('PkiEnvironmentLabel')).toEqual({});
    });
    test('Aurora failover and failure events go to the alert topic, only with kmsCa (#126)', () => {
      const on = build({ kmsCa: { enabled: true, environmentLabel: 'Try' } });
      on.resourceCountIs('AWS::RDS::EventSubscription', 1);
      on.hasResourceProperties('AWS::RDS::EventSubscription', { SourceType: 'db-cluster', EventCategories: ['failover', 'failure'], Enabled: true });
      expect(JSON.stringify(Object.values(on.findResources('AWS::SNS::TopicPolicy')))).toContain('events.rds.amazonaws.com');
      build({ kmsCa: { enabled: false, environmentLabel: 'Try' } }).resourceCountIs('AWS::RDS::EventSubscription', 0);
    });
    test('creates nothing when disabled', () => {
      expect(kmsKeysWithSigningPolicy(build({ kmsCa: { enabled: false, environmentLabel: 'Try' } }))).toHaveLength(0);
    });

    test('creates the keys and passes them to the container when enabled', () => {
      const template = build({ kmsCa: { enabled: true, environmentLabel: 'Try' } });
      expect(kmsKeysWithSigningPolicy(template)).toHaveLength(7); // generation 1 and the spare generation 2 of both tiers, and Enrollment CA 01 to 03
      template.hasResourceProperties('AWS::KMS::Alias', { AliasName: 'alias/tak-nz-try-root-ca-01' });
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      const env = defs[0].Properties.ContainerDefinitions[0].Environment as any[];
      const byName = Object.fromEntries(env.map(e => [e.Name, e.Value]));
      expect(byName.PKI_ENV_LABEL).toBe('Try');
      expect(byName.PKI_KMS_REGION).toBe('ap-southeast-2');
      const slots = JSON.stringify(byName.PKI_KMS_CA_KEYS);
      expect(slots).toContain('root-ca-01=');
      expect(slots).toContain('intermediate-ca-01=');
      expect(slots).toContain('root-ca-02=');
      expect(slots).toContain('intermediate-ca-02=');
    });

    test('OCSP for the Enrollment CA is on with the key in KMS, off with enrollmentOcsp false or without the key in KMS', () => {
      const envOf = (template: Template) => {
        const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
        return Object.fromEntries((defs[0].Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, e.Value]));
      };
      expect(envOf(build({ kmsCa: { enabled: true, environmentLabel: 'Try' } })).PKI_ENROLLMENT_OCSP).toBe('1');
      expect(envOf(build({ kmsCa: { enabled: true, environmentLabel: 'Try', enrollmentOcsp: false } })).PKI_ENROLLMENT_OCSP).toBeUndefined();
      expect(envOf(build({ kmsCa: { enabled: true, environmentLabel: 'Try', enrollmentOcsp: true, enrollmentCaKms: false } })).PKI_ENROLLMENT_OCSP).toBeUndefined();
    });
    test('the Enrollment CA key in KMS follows the PKI: on by default, off with enrollmentCaKms false', () => {
      const envOf = (template: Template) => {
        const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
        return Object.fromEntries((defs[0].Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, e.Value]));
      };
      const off = build({ kmsCa: { enabled: true, environmentLabel: 'Try', enrollmentCaKms: false } });
      expect(envOf(off).PKI_ENROLLMENT_KMS).toBeUndefined();
      expect(JSON.stringify(envOf(off).PKI_KMS_CA_KEYS)).not.toContain('enrollment-ca');
      expect(kmsKeysWithSigningPolicy(off)).toHaveLength(4);
      const on = build({ kmsCa: { enabled: true, environmentLabel: 'Try' } });
      expect(envOf(on).PKI_ENROLLMENT_KMS).toBe('1');
      const slots = JSON.stringify(envOf(on).PKI_KMS_CA_KEYS);
      expect(slots).toContain('enrollment-ca-01=');
      expect(slots).toContain('enrollment-ca-02=');
      expect(slots).toContain('enrollment-ca-03=');
      expect(kmsKeysWithSigningPolicy(on)).toHaveLength(7);
    });
    test('creates the certificate alarms and sends the Root CA signing alert to their alert topic', () => {
      const template = build({ kmsCa: { enabled: true, environmentLabel: 'Try' } });
      // the 20 certificate alarms and the TAK process alarm
      template.resourceCountIs('AWS::CloudWatch::Alarm', 21);
      template.resourceCountIs('AWS::SNS::Topic', 3);
      template.hasResourceProperties('AWS::CloudWatch::Alarm', { Namespace: 'TAK/Certificates', MetricName: 'RootCAExpiryWarning',
        Dimensions: [{ Name: 'Stack', Value: 'TAK-Try-TakInfra' }] });
      const rule = Object.values(template.findResources('AWS::Events::Rule'))[0] as any;
      const target = JSON.stringify(rule.Properties.Targets[0].Arn);
      expect(target).toContain('AlertTopic');
    });

    test('creates no certificate alarms when the PKI keys are off', () => {
      const template = build();
      expect(Object.keys(template.findResources('AWS::CloudWatch::Alarm', { Properties: { Namespace: 'TAK/Certificates' } }))).toEqual([]);
      template.resourceCountIs('AWS::CloudWatch::Alarm', 1);
    });

    test('passes the first-boot PKI settings to the container', () => {
      const template = build({ kmsCa: { enabled: true, environmentLabel: 'Try' } });
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      const env = defs[0].Properties.ContainerDefinitions[0].Environment as any[];
      const byName = Object.fromEntries(env.map(e => [e.Name, e.Value]));
      expect(byName.P12_PROFILE).toBe('aes256');
      expect(byName.PKI_ROOT_DAYS).toBe('7300');
      expect(byName.PKI_INTERMEDIATE_DAYS).toBe('3650');
      expect(byName.PKI_ENROLLMENT_CA_DAYS).toBe('1095');
      expect(byName.PKI_SERVER_CERT_DAYS).toBe('365');
      expect(byName.PKI_ADMIN_CERT_DAYS).toBe('365');
      expect(byName.PKI_SERVER_CERT_RENEW_DAYS).toBe('60');
      expect(byName.PKI_ADMIN_CERT_RENEW_DAYS).toBe('60');
      expect(byName.PKI_ADMIN_CERT_GRACE_DAYS).toBe('7');
      expect(JSON.stringify(byName.PKI_ALERT_TOPIC_ARN)).toContain('AlertTopic');
      expect(byName.PKI_CLIENT_CERT_DAYS).toBe('365');
      expect(byName.PKI_ROTATION_BUFFER_DAYS).toBe('90');
      expect(byName.PKI_ENROLLMENT_CA_ROTATION_DAYS).toBe('365');
      expect(byName.PKI_ROTATION_REQUIRE_APPROVAL).toBe('cut,retire');
      // the Enrollment CA secret (Ref to the secret)
      expect(JSON.stringify(byName.PKI_ENROLLMENT_CA_SECRET)).toContain('EnrollmentCaSecret');
      // CN first: service name, then host name, both under the hosted zone from BaseInfra (never literal)
      const names = JSON.stringify(byName.PKI_SERVER_NAMES);
      expect(names).toContain(`${MOCK_CONFIGS.DEV_TEST.takserver.servicename}.`);
      expect(names).toContain(`${MOCK_CONFIGS.DEV_TEST.takserver.hostname}.`);
      expect(names.indexOf(`${MOCK_CONFIGS.DEV_TEST.takserver.servicename}.`)).toBeLessThan(names.indexOf(`${MOCK_CONFIGS.DEV_TEST.takserver.hostname}.`));
    });

    test('custom validities and the aes256 profile reach the container', () => {
      const template = build({ kmsCa: { enabled: true, environmentLabel: 'Try', p12Profile: 'aes256', validity: { serverCertDays: 200 } } });
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      const byName = Object.fromEntries((defs[0].Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, e.Value]));
      expect(byName.P12_PROFILE).toBe('aes256');
      expect(byName.PKI_SERVER_CERT_DAYS).toBe('200');
      expect(byName.PKI_SERVER_CERT_RENEW_DAYS).toBe('60');
      expect(byName.PKI_ROOT_DAYS).toBe('7300');
    });

    test('a validity that outlives its issuer fails the synth', () => {
      expect(() => build({ kmsCa: { enabled: true, environmentLabel: 'Try', validity: { serverCertDays: 5000 } } })).toThrow(/must not outlive its issuer/);
    });

    test('a renewal threshold that is not smaller than the server certificate validity fails the synth', () => {
      expect(() => build({ kmsCa: { enabled: true, environmentLabel: 'Try', validity: { serverCertDays: 60 } } })).toThrow(/must be smaller than serverCertDays/);
      const template = build({ kmsCa: { enabled: true, environmentLabel: 'Try', validity: { serverCertDays: 30, serverCertRenewDays: 10 } } });
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      const byName = Object.fromEntries((defs[0].Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, e.Value]));
      expect(byName.PKI_SERVER_CERT_RENEW_DAYS).toBe('10');
    });
    test('rotation settings reach the container and a setting that cannot work fails the synth', () => {
      const template = build({ kmsCa: { enabled: true, environmentLabel: 'Try', rotation: { bufferDays: 30, requireApproval: ['cut', 'retire'] } } });
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      const byName = Object.fromEntries((defs[0].Properties.ContainerDefinitions[0].Environment as any[]).map(e => [e.Name, e.Value]));
      expect(byName.PKI_ROTATION_BUFFER_DAYS).toBe('30');
      expect(byName.PKI_ROTATION_REQUIRE_APPROVAL).toBe('cut,retire');
      expect(() => build({ kmsCa: { enabled: true, environmentLabel: 'Try', rotation: { enrollmentCaRotationDays: 900 } } })).toThrow(/Enrollment CA validity/);
    });
    test('the task role may publish to the alert topic, for the list of users that the coverage check reports (#171)', () => {
      const template = build({ kmsCa: { enabled: true, environmentLabel: 'Try' } });
      const policies = Object.values(template.findResources('AWS::IAM::Policy')) as any[];
      const publish = policies.flatMap(p => p.Properties.PolicyDocument.Statement as any[])
        .filter(s => ([] as string[]).concat(s.Action).includes('sns:Publish') && JSON.stringify(s.Resource).includes('AlertTopic'));
      expect(publish.length).toBeGreaterThan(0);
    });
    test('the signer in the key policy is the task role of the TAK Server task', () => {
      const template = build({ kmsCa: { enabled: true, environmentLabel: 'Try' } });
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      const taskRoleRef = defs[0].Properties.TaskRoleArn['Fn::GetAtt'][0];
      for (const key of kmsKeysWithSigningPolicy(template) as any[]) {
        const signer = key.Properties.KeyPolicy.Statement.find((st: any) => st.Sid === 'SignerRoleCanSign');
        expect(signer.Principal.AWS['Fn::GetAtt'][0]).toBe(taskRoleRef);
      }
    });
  });

  describe('Keystore passphrase per stack (A-12)', () => {
    const build = (pki?: any) => {
      const stack = new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, pki },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      });
      return Template.fromStack(stack);
    };
    const on = { kmsCa: { enabled: true, environmentLabel: 'Try' } };
    const passSecrets = (template: Template) =>
      Object.entries(template.findResources('AWS::SecretsManager::Secret')).filter(([, r]: any) => JSON.stringify(r.Properties.Name ?? '').includes('/TAK-Server/Keystore-Pass'));
    const container = (template: Template) => {
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      return defs[0].Properties.ContainerDefinitions[0];
    };
    test('with the first-boot PKI: a generated 32-character secret of letters and digits that is kept when the stack goes', () => {
      const secrets = passSecrets(build(on));
      expect(secrets).toHaveLength(1);
      const [, res] = secrets[0] as [string, any];
      expect(res.Properties.GenerateSecretString).toMatchObject({ PasswordLength: 32, ExcludePunctuation: true, IncludeSpace: false });
      // a new value would not open the files on the EFS: never replaced or deleted with the stack
      expect(res.DeletionPolicy).toBe('Retain');
      expect(res.UpdateReplacePolicy).toBe('Retain');
      // no Secrets Manager rotation
      expect(Object.keys(build(on).findResources('AWS::SecretsManager::RotationSchedule'))).toHaveLength(0);
    });
    test('without the first-boot PKI: no secret, no variable, the stack keeps the PKI of the TAK Server scripts', () => {
      for (const pki of [undefined, { kmsCa: { enabled: false, environmentLabel: 'Try' } }]) {
        const template = build(pki);
        expect(passSecrets(template)).toHaveLength(0);
        expect(JSON.stringify(container(template).Secrets)).not.toContain('TAK_KEYSTORE_PASS');
        expect(template.findOutputs('TakKeystorePassSecretArn')).toEqual({});
      }
    });
    test('the container gets the secret as TAK_KEYSTORE_PASS, and nothing that prints CoreConfig variables sees it', () => {
      const secrets = container(build(on)).Secrets as any[];
      const entry = secrets.find(x => x.Name === 'TAK_KEYSTORE_PASS');
      expect(entry).toBeDefined();
      expect(JSON.stringify(entry.ValueFrom)).toContain('Keystore');
      // createCoreConfig.sh prints every TAKSERVER_CoreConfig_ variable when DEBUG is on
      expect(secrets.filter(x => /^TAKSERVER_CoreConfig_/.test(x.Name) && JSON.stringify(x.ValueFrom).includes('Keystore'))).toHaveLength(0);
      const env = JSON.stringify(container(build(on)).Environment);
      expect(env).not.toContain('TAK_KEYSTORE_PASS');
    });
    test('the export that CloudTAK and TAKTeamManager import', () => {
      const out = build(on).findOutputs('TakKeystorePassSecretArn').TakKeystorePassSecretArn;
      expect(out.Export.Name).toBe('TAK-Try-TakInfra-TakKeystorePassSecretArn');
    });
    test('the health check is a script: the passphrase is not in the task definition, and no template holds the default', () => {
      for (const pki of [undefined, on]) {
        const template = build(pki);
        expect(container(template).HealthCheck.Command).toEqual(['CMD-SHELL', '/opt/tak/scripts/health-check.sh']);
        expect(JSON.stringify(template.toJSON())).not.toContain('atakatak');
      }
    });
  });
  describe('Trust for the CloudTAK OIDC application', () => {
    const build = (cloudtakOidc?: any, extra: any = {}) => {
      const stack = new TakInfraStack(new App(), 'TAK-Try-TakInfra', {
        environment: 'dev-test',
        envConfig: { ...MOCK_CONFIGS.DEV_TEST, takserver: { ...MOCK_CONFIGS.DEV_TEST.takserver, cloudtakOidc }, ...extra },
        env: { account: '123456789012', region: 'ap-southeast-2' }
      });
      return Template.fromStack(stack);
    };
    const container = (template: Template) => {
      const defs = Object.values(template.findResources('AWS::ECS::TaskDefinition')) as any[];
      return defs[0].Properties.ContainerDefinitions[0];
    };
    const envNames = (template: Template) => (container(template).Environment as any[]).map(x => x.Name);
    const oidcSecrets = (template: Template) =>
      Object.values(template.findResources('AWS::SecretsManager::Secret')).filter((r: any) => JSON.stringify(r.Properties.Name ?? '').includes('CloudTAK-OIDC-Client-Secret'));
    test('the secret and the exports for CloudTAK exist whether or not the trust entry is on', () => {
      for (const cfg of [undefined, { enabled: false }, { enabled: true }]) {
        const template = build(cfg);
        const secrets = oidcSecrets(template) as any[];
        expect(secrets).toHaveLength(1);
        expect(secrets[0].Properties.GenerateSecretString).toMatchObject({ PasswordLength: 64, ExcludePunctuation: true, IncludeSpace: false });
        expect(template.findOutputs('CloudTakOidcClientSecretArn').CloudTakOidcClientSecretArn.Export.Name).toBe('TAK-Try-TakInfra-CloudTakOidcClientSecretArn');
        expect(template.findOutputs('CloudTakOidcClientId').CloudTakOidcClientId.Export.Name).toBe('TAK-Try-TakInfra-CloudTakOidcClientId');
      }
    });
    test('the client ID is fixed: cloudtak-<stack name in lower case>, or the configured one', () => {
      expect(build().findOutputs('CloudTakOidcClientId').CloudTakOidcClientId.Value).toBe('cloudtak-devtest');
      expect(build({ clientId: 'cloudtak-custom' }).findOutputs('CloudTakOidcClientId').CloudTakOidcClientId.Value).toBe('cloudtak-custom');
    });
    test('off when it is not set or false: no OIDCDiscovery variable and no secret in the container', () => {
      for (const cfg of [undefined, { enabled: false }]) {
        const template = build(cfg);
        expect(envNames(template).filter(n => n.startsWith('TAKSERVER_CoreConfig_OIDCDiscovery_'))).toEqual([]);
        expect((container(template).Secrets as any[]).map(x => x.Name)).not.toContain('CLOUDTAK_OIDC_CLIENT_SECRET');
      }
    });
    test('on: name, client ID, redirect URI and discovery URI in the environment, the secret as CLOUDTAK_OIDC_CLIENT_SECRET', () => {
      const template = build({ enabled: true });
      const env = Object.fromEntries((container(template).Environment as any[]).map(x => [x.Name, x.Value]));
      expect(env.TAKSERVER_CoreConfig_OIDCDiscovery_Name).toBe('CloudTAK');
      expect(env.TAKSERVER_CoreConfig_OIDCDiscovery_ClientId).toBe('cloudtak-devtest');
      expect(JSON.stringify(env.TAKSERVER_CoreConfig_OIDCDiscovery_RedirectUri)).toContain('/api/login/oidc/callback');
      expect(JSON.stringify(env.TAKSERVER_CoreConfig_OIDCDiscovery_RedirectUri)).toContain('https://map.');
      expect(JSON.stringify(env.TAKSERVER_CoreConfig_OIDCDiscovery_ConfigurationUri)).toContain('/application/o/cloudtak/.well-known/openid-configuration');
      const secrets = container(template).Secrets as any[];
      const entry = secrets.find(x => x.Name === 'CLOUDTAK_OIDC_CLIENT_SECRET');
      expect(entry).toBeDefined();
      expect(JSON.stringify(entry.ValueFrom)).toContain('CloudTakOidcClientSecret');
    });
    test('the secret is never a TAKSERVER_CoreConfig_ variable (DEBUG prints those) and never a plain value', () => {
      const template = build({ enabled: true });
      const c = container(template);
      expect((c.Secrets as any[]).filter(x => /^TAKSERVER_CoreConfig_.*(Secret|Pass)/.test(x.Name) && JSON.stringify(x.ValueFrom).includes('CloudTakOidc'))).toHaveLength(0);
      expect(envNames(template)).not.toContain('CLOUDTAK_OIDC_CLIENT_SECRET');
      expect(envNames(template)).not.toContain('TAKSERVER_CoreConfig_OIDCDiscovery_Secret');
    });
    test('the host name and the application slug can be set', () => {
      const env = (build({ enabled: true, hostname: 'cloud', applicationSlug: 'ct' }).findResources('AWS::ECS::TaskDefinition'));
      const text = JSON.stringify(env);
      expect(text).toContain('https://cloud.');
      expect(text).toContain('/application/o/ct/.well-known/openid-configuration');
    });
    test('the execution role may read the secret only when the entry is on', () => {
      const reads = (template: Template) => JSON.stringify(template.findResources('AWS::IAM::Policy')).includes('CloudTakOidcClientSecret');
      expect(reads(build({ enabled: true }))).toBe(true);
      expect(reads(build({ enabled: false }))).toBe(false);
    });
    // TAK Server uses one OAuth entry for its web login (the first of a map keyed by the entry names, so the order follows the
    // name hash). A second entry next to WebTAK's sent logins at ops.<domain> to CloudTAK's client ("jwt malformed" on Test).
    describe('one OAuth entry in CoreConfig.xml', () => {
      const webtakOidc = { enabled: true, enableOidc: true, signingKeyName: 'authentik Self-signed Certificate' };
      const envOf = (template: Template) => Object.fromEntries((container(template).Environment as any[]).map(x => [x.Name, x.Value]));
      test('with WebTAK OIDC the CloudTAK trust adds no second entry: the WebTAK entry is the only one', () => {
        const template = build({ enabled: true }, { webtak: webtakOidc });
        const env = envOf(template);
        expect(typeof env.TAKSERVER_CoreConfig_OAuthServer_Name).toBe('string');
        expect(Object.keys(env).filter(n => n.startsWith('TAKSERVER_CoreConfig_OIDCDiscovery_'))).toEqual([]);
        expect((container(template).Secrets as any[]).map(x => x.Name)).not.toContain('CLOUDTAK_OIDC_CLIENT_SECRET');
      });
      test('with WebTAK OIDC the task does not read the CloudTAK secret, but the secret and the exports for CloudTAK still exist', () => {
        const template = build({ enabled: true }, { webtak: webtakOidc });
        expect(JSON.stringify(template.findResources('AWS::IAM::Policy'))).not.toContain('CloudTakOidcClientSecret');
        expect(oidcSecrets(template)).toHaveLength(1);
        expect(template.findOutputs('CloudTakOidcClientId').CloudTakOidcClientId.Value).toBe('cloudtak-devtest');
        expect(template.findOutputs('CloudTakOidcClientSecretArn').CloudTakOidcClientSecretArn.Export.Name).toBe('TAK-Try-TakInfra-CloudTakOidcClientSecretArn');
      });
      test('without WebTAK OIDC the CloudTAK discovery entry is the only entry', () => {
        const env = envOf(build({ enabled: true }));
        expect(env.TAKSERVER_CoreConfig_OAuthServer_Name).toBeUndefined();
        expect(env.TAKSERVER_CoreConfig_OIDCDiscovery_Name).toBe('CloudTAK');
      });
      test('WebTAK OIDC needs webtak.signingKeyName, with the CloudTAK trust on or off (a provider without a signing key signs with its client secret)', () => {
        for (const cloudtakOidc of [{ enabled: true }, { enabled: false }, undefined]) {
          expect(() => build(cloudtakOidc, { webtak: { enabled: true, enableOidc: true } })).toThrow(/webtak\.signingKeyName/);
          expect(() => build(cloudtakOidc, { webtak: webtakOidc })).not.toThrow();
        }
        // Nothing to check when WebTAK OIDC is off
        expect(() => build({ enabled: true }, { webtak: { enabled: true } })).not.toThrow();
      });
      describe('the key pair that TAK Server trusts', () => {
        const dedicated = { enabled: true, enableOidc: true, signingKeyName: 'TAK Server OIDC signing key' };
        test('the TAK Server task carries the fingerprint of the key pair, so that a new key pair replaces the task', () => {
          const template = build({ enabled: true }, { webtak: dedicated });
          const fingerprint = envOf(template).WEBTAK_OIDC_SIGNING_KEY_FINGERPRINT;
          expect(JSON.stringify(fingerprint)).toContain('signingKeyFingerprint');
          // It is an attribute of the setup resource, so it changes when the Lambda returns another one
          expect(JSON.stringify(fingerprint)).toContain('Fn::GetAtt');
        });
        test('it is not a CoreConfig variable: TAK Server must not read it as one', () => {
          const names = Object.keys(envOf(build({ enabled: true }, { webtak: dedicated })));
          expect(names.filter(n => n.includes('FINGERPRINT') && n.startsWith('TAKSERVER_CoreConfig_'))).toEqual([]);
        });
        test('without WebTAK OIDC the task has no fingerprint', () => {
          expect(envOf(build({ enabled: true })).WEBTAK_OIDC_SIGNING_KEY_FINGERPRINT).toBeUndefined();
        });
        test('the key pair name is passed to the setup Lambda, which also names the CloudTAK provider that may share the key pair', () => {
          const template = build({ enabled: true }, { webtak: dedicated });
          const fns = Object.values(template.findResources('AWS::Lambda::Function')) as any[];
          const env = fns.map(f => f.Properties.Environment?.Variables).find(v => v?.SIGNING_KEY_NAME);
          expect(env.SIGNING_KEY_NAME).toBe('TAK Server OIDC signing key');
          expect(env.CLOUDTAK_PROVIDER_NAME).toBe('TAK-CloudTAK');
        });
        test('the name is exported for CloudTAK: the configured one with WebTAK OIDC, the Authentik default without', () => {
          const withOidc = build({ enabled: true }, { webtak: dedicated }).findOutputs('TakServerOidcSigningKeyName').TakServerOidcSigningKeyName;
          expect(withOidc.Value).toBe('TAK Server OIDC signing key');
          expect(withOidc.Export.Name).toBe('TAK-Try-TakInfra-TakServerOidcSigningKeyName');
          const without = build({ enabled: true }).findOutputs('TakServerOidcSigningKeyName').TakServerOidcSigningKeyName;
          expect(without.Value).toBe('authentik Self-signed Certificate');
        });
      });
      test('no configuration ever sets both OAuthServer_Name and OIDCDiscovery_Name', () => {
        for (const cloudtakOidc of [undefined, { enabled: false }, { enabled: true }]) {
          for (const webtak of [undefined, { enabled: true }, webtakOidc]) {
            const env = envOf(build(cloudtakOidc, webtak ? { webtak } : {}));
            const entries = ['TAKSERVER_CoreConfig_OAuthServer_Name', 'TAKSERVER_CoreConfig_OIDCDiscovery_Name'].filter(n => env[n] !== undefined);
            expect(entries.length).toBeLessThanOrEqual(1);
          }
        }
      });
    });
  });
  test('should create stack with prod configuration', () => {
    const app = new App();
    const stack = new TakInfraStack(app, 'TestTakInfraStack', {
      environment: 'prod',
      envConfig: MOCK_CONFIGS.PROD,
      env: { account: '123456789012', region: 'ap-southeast-2' }
    });
    
    const template = Template.fromStack(stack);
    expect(template).toBeDefined();
    
    // Verify production settings
    template.hasResourceProperties('AWS::RDS::DBCluster', {
      DeletionProtection: true
    });
  });
});