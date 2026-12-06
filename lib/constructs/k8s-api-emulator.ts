/**
 * K8sApiEmulator Construct - the Kubernetes API for TAK Server cluster work (tak-infra#254)
 *
 * TAK Server 5.9 decides which cluster node runs leased work (outgoing federation, multicast inputs, static subscriptions, departed-node cleanup)
 * through the Kubernetes Lease API, and with `clusterKubernetes=true` also finds its Ignite servers through the Kubernetes Endpoints API
 * (`https://kubernetes.default.svc.cluster.local:443`, fixed in the 5.9 code). ECS has neither. This service answers just those calls
 * (docker/k8s-api-emulator). Without it a cluster starts and looks healthy, but that work never runs (feasibility study tak-k8s-lease-emulation).
 *
 * It keeps its state in memory, so it must be exactly ONE task: two tasks would each hand out their own leases. Losing the state is harmless, the TAK
 * nodes claim their work again. A replacement task starts after the old one has stopped (never two at once).
 *
 * The name `kubernetes.default.svc.cluster.local` is an A record in a private DNS namespace `default.svc.cluster.local`, service `kubernetes`.
 *
 * Certificates: TAK verifies the certificate and the host name against the CA certificate in /var/run/secrets/kubernetes.io/serviceaccount/ca.crt.
 * The emulator makes a CA and a server certificate on its first start and keeps them in the PKI secret (readable by the emulator only). The CA
 * certificate alone goes to the second secret, which the TAK tasks read when they start. Both secrets are created empty here.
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
import * as path from 'path';
import type { ContextEnvironmentConfig } from '../stack-config';
import type { InfrastructureConfig } from '../construct-configs';

export interface K8sApiEmulatorProps {
  contextConfig: ContextEnvironmentConfig;
  infrastructure: InfrastructureConfig;
  /** Cloud Map name of the Ignite servers; the emulator answers the Endpoints request for `takserver-ignite` with their addresses */
  igniteHost: string;
}

/** The name TAK uses for the Kubernetes API; the Ignite finder has it fixed in the 5.9 code */
export const K8S_API_HOST = 'kubernetes.default.svc.cluster.local';
export const K8S_API_PORT = 443;

export class K8sApiEmulator extends Construct {
  public readonly service: ecs.FargateService;
  public readonly securityGroup: ec2.SecurityGroup;
  /** Bearer token that the TAK tasks present and the emulator requires */
  public readonly token: secretsmanager.Secret;
  /** The CA certificate (PEM) that the TAK tasks trust for the emulator. Written by the emulator before the TAK tasks start. */
  public readonly caCertificate: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: K8sApiEmulatorProps) {
    super(scope, id);
    const vpc = props.infrastructure.vpc;
    const takSecurityGroup = props.infrastructure.ecsSecurityGroup;
    const kmsKey = props.infrastructure.kmsKey;

    const namespace = new servicediscovery.PrivateDnsNamespace(this, 'Namespace', {
      name: 'default.svc.cluster.local',
      vpc,
      description: 'Kubernetes API name for TAK Server cluster work (emulator)'
    });

    this.token = new secretsmanager.Secret(this, 'Token', {
      description: 'Bearer token between the TAK tasks and the Kubernetes API emulator',
      encryptionKey: kmsKey,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: RemovalPolicy.DESTROY
    });
    // Created without a value: the emulator writes both on its first start
    const pkiSecret = new secretsmanager.Secret(this, 'Pki', {
      description: 'CA and server key pair of the Kubernetes API emulator (written by the emulator, JSON)',
      encryptionKey: kmsKey,
      removalPolicy: RemovalPolicy.DESTROY
    });
    this.caCertificate = new secretsmanager.Secret(this, 'CaCertificate', {
      description: 'CA certificate of the Kubernetes API emulator, for the TAK tasks (written by the emulator)',
      encryptionKey: kmsKey,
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
      retention: props.contextConfig.general.enableDetailedLogging ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY
    });
    const image = new ecrAssets.DockerImageAsset(this, 'Image', {
      directory: path.join(__dirname, '..', '..', 'docker', 'k8s-api-emulator'),
      platform: ecrAssets.Platform.LINUX_AMD64
    });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', { cpu: 256, memoryLimitMiB: 512 });
    // The only thing the task may do with Secrets Manager: read and write its own two secrets (the token comes in as an ECS secret)
    pkiSecret.grantRead(taskDefinition.taskRole);
    pkiSecret.grantWrite(taskDefinition.taskRole);
    this.caCertificate.grantRead(taskDefinition.taskRole);
    this.caCertificate.grantWrite(taskDefinition.taskRole);
    // The secrets are encrypted with the stack key, which is imported: its grants have to be given by hand (as for the TAK task)
    kmsKey.grantEncryptDecrypt(taskDefinition.taskRole);
    kmsKey.grantDecrypt(taskDefinition.obtainExecutionRole());
    // The root file system is read-only; the emulator writes its certificate files to /tmp
    taskDefinition.addVolume({ name: 'tmp' });
    const container = taskDefinition.addContainer('K8sApi', {
      image: ecs.ContainerImage.fromDockerImageAsset(image),
      environment: {
        EMU_PORT: String(K8S_API_PORT),
        EMU_PKI_SECRET_ID: pkiSecret.secretArn,
        EMU_CA_SECRET_ID: this.caCertificate.secretArn,
        EMU_ENDPOINTS: `takserver-ignite=${props.igniteHost}`
      },
      secrets: { EMU_TOKEN: ecs.Secret.fromSecretsManager(this.token) },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'k8s-api' }),
      readonlyRootFilesystem: true,
      // Healthy once the server answers: the certificates exist by then, and ECS registers the DNS record for a healthy container only
      healthCheck: {
        command: ['CMD-SHELL', `python3 -c "import socket; socket.create_connection(('127.0.0.1', ${K8S_API_PORT}), 2)"`],
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(30)
      },
      stopTimeout: Duration.seconds(10),
      portMappings: [{ containerPort: K8S_API_PORT, protocol: ecs.Protocol.TCP }]
    });
    container.addMountPoints({ containerPath: '/tmp', sourceVolume: 'tmp', readOnly: false });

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
