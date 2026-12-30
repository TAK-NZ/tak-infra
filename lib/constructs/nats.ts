/**
 * Nats Construct - the NATS servers of the TAK Server cluster (#9)
 *
 * TAK Server 5.9 passes cluster messages between its nodes over NATS (`tak.server.cluster.NatsConnector`: `Nats.connect` with the URL of
 * `<cluster natsURL>`; the TAK JVMs and the plugin manager use plain publish and subscribe, nothing of JetStream). The servers run as an ECS
 * service of the official NATS image (docker/nats) and register in AWS Cloud Map as an A record with the address of every task, in the
 * namespace of the Ignite tier. Each server solicits a route to that name, so the three form a full mesh; a client that connects to one
 * learns the others from the server (`connect_urls`) and reconnects to another when its server goes away.
 * Nothing is stored: a restarted server is empty and that is all it needs to be.
 */
import { Construct } from 'constructs';
import {
  aws_ec2 as ec2,
  aws_ecr_assets as ecrAssets,
  aws_ecs as ecs,
  aws_logs as logs,
  aws_servicediscovery as servicediscovery,
  Duration,
  RemovalPolicy,
  Stack
} from 'aws-cdk-lib';
import * as path from 'path';
import type { ContextEnvironmentConfig } from '../stack-config';
import type { InfrastructureConfig } from '../construct-configs';
import { NATS_DEFAULTS, NATS_PORTS } from '../utils/constants';
import { IMAGE_PLATFORM, RUNTIME_PLATFORM } from '../utils/platform';

export interface NatsProps {
  /** Environment configuration from context; `cluster.nats` holds the settings */
  contextConfig: ContextEnvironmentConfig;
  /** VPC, ECS cluster and the TAK task security group */
  infrastructure: InfrastructureConfig;
  /** Private DNS namespace of the cluster; the NATS service registers in it as `nats` */
  namespace: servicediscovery.IPrivateDnsNamespace;
}

/** Name of the Cloud Map service of the NATS servers; the DNS name is `<this>.<namespace name>` */
export const NATS_SERVICE_NAME = 'nats';

/** The `natsURL` of CoreConfig.xml for a namespace: the DNS name of the NATS servers */
export function natsUrl(namespaceName: string): string {
  return `nats://${NATS_SERVICE_NAME}.${namespaceName}:${NATS_PORTS.CLIENT}`;
}

export class Nats extends Construct {
  /** The NATS servers */
  public readonly service: ecs.FargateService;
  /** Security group of the NATS tasks */
  public readonly securityGroup: ec2.SecurityGroup;
  /** `natsURL` for CoreConfig.xml */
  public readonly url: string;

  constructor(scope: Construct, id: string, props: NatsProps) {
    super(scope, id);

    const settings = props.contextConfig.cluster?.nats ?? {};
    const desiredCount = settings.desiredCount ?? NATS_DEFAULTS.DESIRED_COUNT;
    const cpu = settings.cpu ?? NATS_DEFAULTS.CPU;
    const memoryMiB = settings.memoryMiB ?? NATS_DEFAULTS.MEMORY_MIB;
    if (!Number.isInteger(desiredCount) || desiredCount < 1) {
      throw new Error(`cluster.nats.desiredCount must be a whole number of at least 1 (got ${desiredCount})`);
    }

    const vpc = props.infrastructure.vpc;
    const takSecurityGroup = props.infrastructure.ecsSecurityGroup;
    this.url = natsUrl(props.namespace.namespaceName);
    const host = `${NATS_SERVICE_NAME}.${props.namespace.namespaceName}`;

    // The TAK tasks connect to port 4222; the servers route to each other on 6222. TAK does not use TLS or credentials with NATS
    // (NatsConnector sets only the server URL and a connection name), so the security group is what limits who can publish.
    this.securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc,
      description: 'Security group for the NATS servers of the TAK Server cluster',
      allowAllOutbound: false
    });
    const client = ec2.Port.tcp(NATS_PORTS.CLIENT);
    const cluster = ec2.Port.tcp(NATS_PORTS.CLUSTER);
    this.securityGroup.addIngressRule(takSecurityGroup, client, 'NATS clients from the TAK tasks');
    takSecurityGroup.addEgressRule(this.securityGroup, client, 'NATS to the NATS servers');
    this.securityGroup.addIngressRule(this.securityGroup, cluster, 'NATS routes between the NATS servers');
    this.securityGroup.addEgressRule(this.securityGroup, cluster, 'NATS routes between the NATS servers');
    // Image pull from ECR and logs to CloudWatch go through the task's network interface
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'Allow HTTPS access (ECR, CloudWatch Logs)');
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv6(), ec2.Port.tcp(443), 'Allow HTTPS access (ECR, CloudWatch Logs) IPv6');

    const logGroup = new logs.LogGroup(this, 'NatsLogs', {
      logGroupName: `${id}-nats`,
      retention: props.contextConfig.general.enableDetailedLogging ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY
    });

    const image = new ecrAssets.DockerImageAsset(this, 'NatsImage', {
      directory: path.join(__dirname, '..', '..', 'docker', 'nats'),
      platform: IMAGE_PLATFORM
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', { cpu, memoryLimitMiB: memoryMiB, runtimePlatform: RUNTIME_PLATFORM });
    taskDefinition.addContainer('Nats', {
      image: ecs.ContainerImage.fromDockerImageAsset(image),
      environment: { NATS_ROUTE_HOST: host },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'nats' }),
      stopTimeout: Duration.seconds(30),
      // The monitoring port answers 200 on /healthz when the server is up (it listens on the loopback address only). ECS adds the Cloud Map
      // record of a task with a container health check once the container is healthy, so the check also gates the DNS record.
      healthCheck: {
        command: ['CMD-SHELL', 'wget -q -O /dev/null http://127.0.0.1:8222/healthz'],
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(30)
      },
      portMappings: [
        { containerPort: NATS_PORTS.CLIENT, protocol: ecs.Protocol.TCP },
        { containerPort: NATS_PORTS.CLUSTER, protocol: ecs.Protocol.TCP }
      ]
    });

    this.service = new ecs.FargateService(this, 'Service', {
      serviceName: `${Stack.of(this).stackName}-Nats`,
      cluster: props.infrastructure.ecsCluster,
      taskDefinition,
      desiredCount,
      securityGroups: [this.securityGroup],
      assignPublicIp: false,
      enableExecuteCommand: props.contextConfig.ecs.enableEcsExec,
      // One server at a time without going below the desired count: the new servers are in the mesh before the old ones leave
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      cloudMapOptions: {
        name: NATS_SERVICE_NAME,
        cloudMapNamespace: props.namespace,
        dnsRecordType: servicediscovery.DnsRecordType.A,
        dnsTtl: Duration.seconds(10)
      }
    });
  }
}
