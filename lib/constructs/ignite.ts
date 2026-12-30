/**
 * Ignite Construct - the Apache Ignite server tier of the TAK Server cluster (#8)
 *
 * With `clusterEnabled="true"` every TAK JVM is an Ignite client (IgniteConfigurationHolder.getIgniteConfiguration), so a cluster
 * needs Ignite server nodes of its own. They run as an ECS service from the TAK Server image (scripts/ignite-server.sh starts the
 * Ignite command line starter from takserver.war): the TAK classes that the clients put into the cache configuration are then on the
 * servers, and the Ignite version cannot differ from the clients'. They register in AWS Cloud Map as an A record; the TAK JVMs find
 * them with `TcpDiscoveryVmIpFinder` at `<igniteHost>:47500..47600`.
 * The three conditions from the feasibility study ignite-cloudmap-discovery (TAK-NZ/feasibility-studies, tak-infra#124) are met here:
 * - the server waits for the task's own address in DNS before Ignite starts (ignite-server.sh)
 * - the security groups allow the whole discovery and communication port ranges
 * - the failure detection timeout of the servers is a setting (`cluster.ignite.failureDetectionTimeoutSeconds`)
 */
import { Construct } from 'constructs';
import {
  aws_ec2 as ec2,
  aws_ecs as ecs,
  aws_logs as logs,
  aws_servicediscovery as servicediscovery,
  Duration,
  RemovalPolicy,
  Stack
} from 'aws-cdk-lib';
import type { ContextEnvironmentConfig } from '../stack-config';
import type { InfrastructureConfig } from '../construct-configs';
import { IGNITE_DEFAULTS, IGNITE_PORTS } from '../utils/constants';
import { RUNTIME_PLATFORM } from '../utils/platform';

export interface IgniteProps {
  /** Environment type ('prod' | 'dev-test') */
  environment: string;
  /** Environment configuration from context; `cluster.ignite` holds the settings */
  contextConfig: ContextEnvironmentConfig;
  /** VPC, ECS cluster and the TAK task security group */
  infrastructure: InfrastructureConfig;
  /** Private DNS namespace of the cluster; the Ignite service registers in it as `ignite` */
  namespace: servicediscovery.IPrivateDnsNamespace;
  /** The TAK Server container image: the Ignite servers run from it (scripts/ignite-server.sh) */
  containerImage: ecs.ContainerImage;
}

/** Name of the Cloud Map service of the Ignite servers; the DNS name is `<this>.<namespace name>` */
export const IGNITE_SERVICE_NAME = 'ignite';

/** The DNS name of the Ignite servers in a namespace: TAK's `igniteHost` */
export function igniteHostName(namespaceName: string): string {
  return `${IGNITE_SERVICE_NAME}.${namespaceName}`;
}

export class Ignite extends Construct {
  /** The Ignite servers */
  public readonly service: ecs.FargateService;
  /** Security group of the Ignite tasks */
  public readonly securityGroup: ec2.SecurityGroup;
  /** DNS name of the servers (an A record with an address per task); TAK's `igniteHost` */
  public readonly igniteHost: string;

  constructor(scope: Construct, id: string, props: IgniteProps) {
    super(scope, id);

    const settings = props.contextConfig.cluster?.ignite ?? {};
    const desiredCount = settings.desiredCount ?? IGNITE_DEFAULTS.DESIRED_COUNT;
    const cpu = settings.cpu ?? IGNITE_DEFAULTS.CPU;
    const memoryMiB = settings.memoryMiB ?? IGNITE_DEFAULTS.MEMORY_MIB;
    const failureDetectionSeconds = settings.failureDetectionTimeoutSeconds ?? IGNITE_DEFAULTS.FAILURE_DETECTION_TIMEOUT_SECONDS;
    if (!Number.isInteger(desiredCount) || desiredCount < 1) {
      throw new Error(`cluster.ignite.desiredCount must be a whole number of at least 1 (got ${desiredCount})`);
    }
    for (const [name, value] of [['dataRegionMiB', settings.dataRegionMiB], ['metricsLogSeconds', settings.metricsLogSeconds]] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < (name === 'dataRegionMiB' ? 64 : 0))) {
        throw new Error(`cluster.ignite.${name} must be a whole number${name === 'dataRegionMiB' ? ' of at least 64' : ' of at least 0'} (got ${value})`);
      }
    }
    // Ignite's own default (20% of the task memory) holds about 4,000 clients on 2 GiB; when it is full Ignite stops the servers and new
    // connections get no groups (#125). Unless set, the region takes three eighths of the memory: heap 4/8, region 3/8, 1/8 for the JVM.
    const dataRegionMiB = settings.dataRegionMiB ?? Math.floor(memoryMiB * 3 / 8);
    if (settings.dataRegionMiB !== undefined && settings.dataRegionMiB + Math.floor(memoryMiB / 2) + 512 > memoryMiB) {
      throw new Error(`cluster.ignite.dataRegionMiB (${settings.dataRegionMiB}) plus the heap (${Math.floor(memoryMiB / 2)}) and 512 MiB for the JVM must fit in cluster.ignite.memoryMiB (${memoryMiB})`);
    }
    if (!Number.isInteger(failureDetectionSeconds) || failureDetectionSeconds < 1) {
      throw new Error(`cluster.ignite.failureDetectionTimeoutSeconds must be a whole number of at least 1 (got ${failureDetectionSeconds})`);
    }

    const vpc = props.infrastructure.vpc;
    const takSecurityGroup = props.infrastructure.ecsSecurityGroup;
    this.igniteHost = igniteHostName(props.namespace.namespaceName);

    // Security groups. Both ranges, in both directions, between the Ignite tasks and the TAK tasks (every TAK JVM is a node that takes
    // the next communication port), and between the Ignite tasks. TAK tasks need the communication range between themselves (the
    // service lookups of the TAK JVMs go node to node); they do not accept discovery connections (clients do not listen).
    this.securityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc,
      description: 'Security group for the Ignite servers of the TAK Server cluster',
      allowAllOutbound: false
    });
    const discovery = ec2.Port.tcpRange(IGNITE_PORTS.DISCOVERY, IGNITE_PORTS.DISCOVERY + IGNITE_PORTS.RANGE);
    const communication = ec2.Port.tcpRange(IGNITE_PORTS.COMMUNICATION, IGNITE_PORTS.COMMUNICATION + IGNITE_PORTS.RANGE);
    for (const [port, label] of [[discovery, 'discovery'], [communication, 'communication']] as const) {
      this.securityGroup.addIngressRule(this.securityGroup, port, `Ignite ${label} between the Ignite servers`);
      this.securityGroup.addEgressRule(this.securityGroup, port, `Ignite ${label} between the Ignite servers`);
      this.securityGroup.addIngressRule(takSecurityGroup, port, `Ignite ${label} from the TAK tasks`);
      takSecurityGroup.addEgressRule(this.securityGroup, port, `Ignite ${label} to the Ignite servers`);
      takSecurityGroup.addIngressRule(this.securityGroup, port, `Ignite ${label} from the Ignite servers`);
      this.securityGroup.addEgressRule(takSecurityGroup, port, `Ignite ${label} to the TAK tasks`);
    }
    takSecurityGroup.addIngressRule(takSecurityGroup, communication, 'Ignite communication between the TAK tasks');
    takSecurityGroup.addEgressRule(takSecurityGroup, communication, 'Ignite communication between the TAK tasks');
    // Image pull from ECR and logs to CloudWatch go through the task's network interface
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'Allow HTTPS access (ECR, CloudWatch Logs)');
    this.securityGroup.addEgressRule(ec2.Peer.anyIpv6(), ec2.Port.tcp(443), 'Allow HTTPS access (ECR, CloudWatch Logs) IPv6');

    const logGroup = new logs.LogGroup(this, 'IgniteLogs', {
      logGroupName: `${id}-ignite`,
      retention: props.contextConfig.general.enableDetailedLogging ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', { cpu, memoryLimitMiB: memoryMiB, runtimePlatform: RUNTIME_PLATFORM });
    taskDefinition.addContainer('Ignite', {
      image: props.containerImage,
      // The image's entrypoint is tini; the command replaces start-tak.sh
      command: ['/opt/tak/scripts/ignite-server.sh'],
      environment: {
        DISCOVERY_HOST: this.igniteHost,
        FAILURE_DETECTION_MS: String(failureDetectionSeconds * 1000),
        // The rest of the memory is for the off-heap data region (20% of the RAM by default), the JVM and the thread stacks
        HEAP_MB: String(Math.floor(memoryMiB / 2)),
        IGNITE_TAK_PROFILE: settings.takProfile ?? IGNITE_DEFAULTS.TAK_PROFILE,
        DATA_REGION_MB: String(dataRegionMiB),
        ...(settings.metricsLogSeconds ? { METRICS_LOG_SECONDS: String(settings.metricsLogSeconds) } : {}),
      },
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: 'ignite' }),
      stopTimeout: Duration.seconds(30),
      // The thin client handshake: a frozen JVM accepts the TCP connection (the kernel does) but never answers (ignite-healthcheck.sh).
      // A frozen server blocks every join until the failure detection timeout, so ECS must replace it. The start period covers the wait for
      // the Cloud Map record (15 to 30 s, up to DNS_WAIT_SECONDS) and the start of the JVM.
      healthCheck: {
        command: ['CMD-SHELL', '/opt/tak/scripts/ignite-healthcheck.sh'],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(10),
        retries: 3,
        startPeriod: Duration.seconds(240)
      },
      portMappings: [
        { containerPort: IGNITE_PORTS.DISCOVERY, protocol: ecs.Protocol.TCP },
        { containerPort: IGNITE_PORTS.COMMUNICATION, protocol: ecs.Protocol.TCP }
      ]
    });

    this.service = new ecs.FargateService(this, 'Service', {
      serviceName: `${Stack.of(this).stackName}-Ignite`,
      cluster: props.infrastructure.ecsCluster,
      taskDefinition,
      desiredCount,
      securityGroups: [this.securityGroup],
      assignPublicIp: false,
      enableExecuteCommand: props.contextConfig.ecs.enableEcsExec,
      // Replace one server at a time without going below the desired count: the new one is up (and in the ring) before the old one leaves
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      cloudMapOptions: {
        name: IGNITE_SERVICE_NAME,
        cloudMapNamespace: props.namespace,
        dnsRecordType: servicediscovery.DnsRecordType.A,
        dnsTtl: Duration.seconds(10)
      }
    });
  }
}
