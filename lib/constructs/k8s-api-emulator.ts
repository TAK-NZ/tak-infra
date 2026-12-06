/**
 * K8sApiEmulator Construct - SPIKE (feasibility study tak-k8s-lease-emulation, tak-infra#254)
 *
 * TAK Server 5.9 decides which cluster node runs leased work (outgoing federation, multicast inputs, static subscriptions, departed-node
 * cleanup) through the Kubernetes Lease API, and with `clusterKubernetes=true` also finds its Ignite servers through the Kubernetes
 * Endpoints API (`https://kubernetes.default.svc.cluster.local:443`, fixed in the 5.9 code). ECS has neither. This service answers just
 * those calls (docker/k8s-api-emulator). It keeps its state in memory, so it must be exactly ONE task: two tasks would each hand out their own
 * leases. Losing the state is harmless (the pods claim their work again, study criterion C4).
 *
 * The name `kubernetes.default.svc.cluster.local` is an A record in a private DNS namespace of that name (`default.svc.cluster.local`,
 * service `kubernetes`).
 */
import { Construct } from 'constructs';
import {
  aws_ec2 as ec2,
  aws_ecr_assets as ecrAssets,
  aws_ecs as ecs,
  aws_logs as logs,
  aws_secretsmanager as secretsmanager,
  aws_servicediscovery as servicediscovery,
  Duration,
  RemovalPolicy,
  Stack
} from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';
import type { ContextEnvironmentConfig } from '../stack-config';
import type { InfrastructureConfig } from '../construct-configs';

export interface K8sApiEmulatorProps {
  contextConfig: ContextEnvironmentConfig;
  infrastructure: InfrastructureConfig;
  /** Cloud Map name of the Ignite servers; the emulator answers the Endpoints request for `takserver-ignite` with its addresses */
  igniteHost: string;
}

/** The name TAK uses for the Kubernetes API; the Ignite finder has it fixed in the 5.9 code */
export const K8S_API_HOST = 'kubernetes.default.svc.cluster.local';
export const K8S_API_PORT = 443;

export class K8sApiEmulator extends Construct {
  public readonly service: ecs.FargateService;
  public readonly securityGroup: ec2.SecurityGroup;
  /** Bearer token that the TAK tasks present; also what the emulator accepts */
  public readonly token: secretsmanager.Secret;
  /** CA certificate (PEM) that the TAK tasks trust for the emulator; the public half of docker/k8s-api-emulator/certs */
  public readonly caCert: string;

  constructor(scope: Construct, id: string, props: K8sApiEmulatorProps) {
    super(scope, id);
    const dir = path.join(__dirname, '..', '..', 'docker', 'k8s-api-emulator');
    const caFile = path.join(dir, 'certs', 'ca.crt');
    if (!fs.existsSync(caFile) || !fs.existsSync(path.join(dir, 'certs', 'server.crt'))) {
      throw new Error('cluster.k8sApi: run scripts/k8s-api-make-certs.sh first (docker/k8s-api-emulator/certs is missing)');
    }
    this.caCert = fs.readFileSync(caFile, 'utf8').trim();
    const vpc = props.infrastructure.vpc;
    const takSecurityGroup = props.infrastructure.ecsSecurityGroup;

    const namespace = new servicediscovery.PrivateDnsNamespace(this, 'Namespace', {
      name: 'default.svc.cluster.local',
      vpc,
      description: 'Kubernetes API name for TAK Server cluster work (emulator)'
    });

    this.token = new secretsmanager.Secret(this, 'Token', {
      description: 'Bearer token between the TAK tasks and the Kubernetes API emulator',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: RemovalPolicy.DESTROY
    });

    this.securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc,
      description: 'Security group for the Kubernetes API emulator of the TAK Server cluster',
      allowAllOutbound: false
    });
    this.securityGroup.addIngressRule(takSecurityGroup, ec2.Port.tcp(K8S_API_PORT), 'Kubernetes API calls from the TAK tasks');
    takSecurityGroup.addEgressRule(this.securityGroup, ec2.Port.tcp(K8S_API_PORT), 'Kubernetes API emulator');
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'Allow HTTPS access (ECR, CloudWatch Logs, Secrets Manager)');
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv6(), ec2.Port.tcp(443), 'Allow HTTPS access (ECR, CloudWatch Logs, Secrets Manager) IPv6');

    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `${id}-k8s-api`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY
    });
    const image = new ecrAssets.DockerImageAsset(this, 'Image', {
      directory: dir,
      platform: ecrAssets.Platform.LINUX_AMD64
    });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', { cpu: 256, memoryLimitMiB: 512 });
    taskDefinition.addContainer('K8sApi', {
      image: ecs.ContainerImage.fromDockerImageAsset(image),
      environment: {
        EMU_PORT: String(K8S_API_PORT),
        EMU_CERT: '/app/certs/server.crt',
        EMU_KEY: '/app/certs/server.key',
        EMU_ENDPOINTS: `takserver-ignite=${props.igniteHost}`
      },
      secrets: { EMU_TOKEN: ecs.Secret.fromSecretsManager(this.token) },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'k8s-api' }),
      healthCheck: {
        command: ['CMD-SHELL', `python3 -c "import socket; socket.create_connection(('127.0.0.1', ${K8S_API_PORT}), 2)"`],
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(20)
      },
      portMappings: [{ containerPort: K8S_API_PORT, protocol: ecs.Protocol.TCP }]
    });

    this.service = new ecs.FargateService(this, 'Service', {
      serviceName: `${Stack.of(this).stackName}-K8sApi`,
      cluster: props.infrastructure.ecsCluster,
      taskDefinition,
      desiredCount: 1,
      securityGroups: [this.securityGroup],
      assignPublicIp: false,
      enableExecuteCommand: props.contextConfig.ecs.enableEcsExec,
      // Never two tasks at once: each would keep its own leases. A replacement starts after the old task has stopped.
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      circuitBreaker: { rollback: true },
      cloudMapOptions: {
        name: 'kubernetes',
        cloudMapNamespace: namespace,
        dnsRecordType: servicediscovery.DnsRecordType.A,
        dnsTtl: Duration.seconds(10)
      }
    });
  }
}
