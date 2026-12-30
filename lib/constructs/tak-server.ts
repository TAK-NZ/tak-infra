/**
 * TAK Server Construct - TAK Server container and ECS service configuration
 */
import { Construct } from 'constructs';
import {
  aws_ec2 as ec2,
  aws_ecs as ecs,
  aws_ecr_assets as ecrAssets,
  aws_elasticloadbalancingv2 as elbv2,
  aws_logs as logs,
  aws_secretsmanager as secretsmanager,
  aws_s3 as s3,
  aws_iam as iam,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cwActions,
  aws_sns as sns,
  Duration,
  Stack,
  RemovalPolicy
} from 'aws-cdk-lib';
import type { ContextEnvironmentConfig } from '../stack-config';
import type { 
  InfrastructureConfig,
  SecretsConfig, 
  StorageConfig
} from '../construct-configs';
import { TAK_SERVER_PORTS } from '../utils/constants';
import { CaKmsKeys } from './ca-kms-keys';
import { CertificateAlarms } from './certificate-alarms';
import { resolvePkiRotation, resolvePkiValidity, validateP12Profile } from '../utils/pki-settings';
import { createAuthImportValue, AUTH_EXPORT_NAMES } from '../cloudformation-imports';
import { Fn } from 'aws-cdk-lib';
import { IMAGE_PLATFORM, RUNTIME_PLATFORM } from '../utils/platform';

/**
 * Properties for the TAK Server construct
 */
export interface TakServerProps {
  /**
   * Environment type ('prod' | 'dev-test')
   */
  environment: 'prod' | 'dev-test';

  /**
   * Context-based environment configuration (direct from cdk.json)
   */
  contextConfig: ContextEnvironmentConfig;

  /**
   * Infrastructure configuration
   */
  infrastructure: InfrastructureConfig;

  /**
   * Secrets configuration
   */
  secrets: SecretsConfig;

  /**
   * Storage configuration
   */
  storage: StorageConfig;

  /**
   * Network configuration
   */
  network: {
    hostedZoneId: string;
    hostedZoneName: string;
    sslCertificateArn: string;
    hostname: string;
    databaseHostname: string;
    loadBalancer?: elbv2.ILoadBalancerV2;
  };

  /**
   * Target groups from load balancer
   */
  targetGroups: {
    cotTcp: elbv2.NetworkTargetGroup;
    apiAdmin: elbv2.NetworkTargetGroup;
    webtakAdmin: elbv2.NetworkTargetGroup;
    federation: elbv2.NetworkTargetGroup;
  };

  /**
   * TAK Server FQDN
   */
  takFqdn: string;

  /**
   * Database cluster for dependency management
   */
  database: any; // Using any to avoid circular import issues

  /**
   * Optional container image URI for pre-built images
   */
  containerImageUri?: string;

  /** Where alarms notify (`alerting.topicArn`). Unset: the alarms exist and notify nobody. */
  alarmTopic?: sns.ITopic;

  /**
   * Cloud Map name of the Ignite servers (#8). Set in cluster mode: the TAK JVMs then run as Ignite clients of them
   * (`TAKIgniteConfig.xml` with `clusterEnabled`, written by start-tak.sh). Unset: the single-node stack, the messaging JVM is
   * the Ignite server.
   */
  igniteHost?: string;

  /**
   * `natsURL` of the NATS servers (#9). Set in cluster mode: createCoreConfig.sh then writes `<cluster enabled="true" natsURL=...>` into
   * CoreConfig.xml. Unset: no cluster element, the single-node stack.
   */
  natsUrl?: string;
  /**
   * The Kubernetes API emulator (#254). The task gets the service account files TAK reads (write-ignite-config.sh) from the token and the
   * CA certificate secrets, and `clusterKubernetes="true"`; KUBERNETES_SERVICE_HOST/PORT point at the emulator.
   */
  k8sApi?: { host: string; port: number; caCertificate: secretsmanager.ISecret; token: secretsmanager.ISecret };
}

/**
 * CDK construct for the TAK Server container and ECS service
 */
export class TakServer extends Construct {
  /**
   * Root CA and Intermediate CA signing keys in KMS. Only set when `pki.kmsCa.enabled` (#136).
   */
  public caKmsKeys?: CaKmsKeys;
  /**
   * CloudWatch alarms and SNS topics for the certificate rotation work. Only set when `pki.kmsCa.enabled` (#129).
   */
  public certificateAlarms?: CertificateAlarms;
  /**
   * The ECS task definition for the TAK Server
   */
  public readonly taskDefinition: ecs.TaskDefinition;

  /**
   * The ECS service for TAK Server
   */
  public readonly ecsService: ecs.FargateService;
  /**
   * Cluster mode only (#256): the one task that runs the config JVM, retention and the plugin manager. TAK Server 5.9 keeps the CoreConfig in
   * a config service per config JVM, and every JVM keeps its own copy, so a cluster must have exactly one.
   */
  public controlService?: ecs.FargateService;
  /** The container image of the TAK task (the Ignite servers of cluster mode run from it too) */
  public readonly containerImage: ecs.ContainerImage;

  constructor(scope: Construct, id: string, props: TakServerProps) {
    super(scope, id);

    // Derive environment-specific values from context (matches reference pattern)
    const isHighAvailability = props.environment === 'prod';
    const removalPolicy = props.contextConfig.general.removalPolicy === 'RETAIN' ? 
      RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const logRetentionDays = props.contextConfig.general.enableDetailedLogging ? 30 : 7;

    // Create the log group
    const logGroup = new logs.LogGroup(this, 'ServerLogs', {
      logGroupName: `${id}-takserver`,
      retention: logRetentionDays,
      removalPolicy: RemovalPolicy.DESTROY
    });

    // start-jvms.sh writes TAK-PROCESS-FAILED when a critical TAK JVM ends (the task is then replaced) or when the retention or
    // plugin manager JVM stays down after its restarts. The node and control tasks of a cluster share this log group.
    const processFailures = new logs.MetricFilter(this, 'ProcessFailedFilter', {
      logGroup,
      filterPattern: logs.FilterPattern.literal('"TAK-PROCESS-FAILED"'),
      metricNamespace: 'TAK/Server',
      metricName: `${Stack.of(this).stackName}-ProcessFailed`,
      metricValue: '1'
    });
    const processAlarm = new cloudwatch.Alarm(this, 'ProcessFailedAlarm', {
      alarmName: `${Stack.of(this).stackName}-TakProcessFailed`,
      alarmDescription: `A TAK Server process ended on its own: the task was replaced, or retention or the plugin manager stays down until the task is restarted. Search the log group ${id}-takserver for TAK-PROCESS-FAILED.`,
      metric: processFailures.metric({ period: Duration.minutes(5), statistic: 'Sum' }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING
    });
    if (props.alarmTopic) {
      // No OK action: the alarm clears by itself after five quiet minutes, with a process that may still be down
      processAlarm.addAlarmAction(new cwActions.SnsAction(props.alarmTopic));
    }

    // Create task execution role
    const executionRole = new iam.Role(this, 'TaskExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy')
      ]
    });

    // Add permissions to access secrets (following auth-infra pattern)
    props.secrets.database.grantRead(executionRole);
    if (props.secrets.takserver.ldapServiceAccount) {
      props.secrets.takserver.ldapServiceAccount.grantRead(executionRole);
    }
    if (props.secrets.takserver.oauthConfig) {
      props.secrets.takserver.oauthConfig.grantRead(executionRole);
    }
    if (props.secrets.takserver.adminCertificate) {
      props.secrets.takserver.adminCertificate.grantRead(executionRole);
    }
    if (props.secrets.takserver.federateCACertificate) {
      props.secrets.takserver.federateCACertificate.grantRead(executionRole);
    }
    if (props.secrets.takserver.keystorePassphrase) {
      props.secrets.takserver.keystorePassphrase.grantRead(executionRole);
    }
    if (props.secrets.takserver.cloudtakOidc) {
      props.secrets.takserver.cloudtakOidc.clientSecret.grantRead(executionRole);
    }

    // Add cross-stack secret access (corrected naming)
    const stackNameComponent = props.contextConfig.stackName;
    // ATAK Update Server content (docs/UPDATE_CONTENT.md): an EFS directory that every node serves at /update, written by the
    // sync Lambda. It exists only with takserver.updateServerContent.enabled.
    const updateContentAccessPointId = props.contextConfig.takserver.updateServerContent?.enabled
      ? props.storage.efs.updateContentAccessPointId
      : undefined;
    executionRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'secretsmanager:DescribeSecret',
        'secretsmanager:GetSecretValue'
      ],
      resources: [
        `arn:aws:secretsmanager:${Stack.of(this).region}:${Stack.of(this).account}:secret:TAK-${stackNameComponent}-TakInfra/*`,
        `arn:aws:secretsmanager:${Stack.of(this).region}:${Stack.of(this).account}:secret:TAK-${stackNameComponent}-AuthInfra/*`,
        `arn:aws:secretsmanager:${Stack.of(this).region}:${Stack.of(this).account}:secret:TAK-${stackNameComponent}-BaseInfra/*`
      ]
    }));

    // Grant explicit KMS permissions for secrets decryption
    props.infrastructure.kmsKey.grantDecrypt(executionRole);

    // Grant S3 access to execution role for environment files (needed during task initialization)
    if (props.storage.s3.envFileKey) {
      props.storage.s3.configBucket.grantRead(executionRole);
    }

    // Create task role
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    // Add ECS Exec and logging permissions to task role
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'ssmmessages:CreateControlChannel',
        'ssmmessages:CreateDataChannel',
        'ssmmessages:OpenControlChannel',
        'ssmmessages:OpenDataChannel'
      ],
      resources: ['*']
    }));

    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'logs:CreateLogStream',
        'logs:DescribeLogStreams',
        'logs:PutLogEvents',
        'logs:DescribeLogGroups'
      ],
      resources: ['*']
    }));

    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'cloudwatch:PutMetricData'
      ],
      resources: ['*']
    }));

    // Add EFS permissions for task role
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'elasticfilesystem:ClientMount',
        'elasticfilesystem:ClientWrite',
        'elasticfilesystem:ClientRootAccess',
        'elasticfilesystem:DescribeMountTargets',
        'elasticfilesystem:DescribeFileSystems'
      ],
      resources: [
        `arn:aws:elasticfilesystem:${Stack.of(this).region}:${Stack.of(this).account}:file-system/${props.storage.efs.fileSystemId}`,
        `arn:aws:elasticfilesystem:${Stack.of(this).region}:${Stack.of(this).account}:access-point/${props.storage.efs.takCertsAccessPointId}`,
        `arn:aws:elasticfilesystem:${Stack.of(this).region}:${Stack.of(this).account}:access-point/${props.storage.efs.letsEncryptAccessPointId}`,
        `arn:aws:elasticfilesystem:${Stack.of(this).region}:${Stack.of(this).account}:access-point/${props.storage.efs.takConfigAccessPointId}`,
        ...(updateContentAccessPointId
          ? [`arn:aws:elasticfilesystem:${Stack.of(this).region}:${Stack.of(this).account}:access-point/${updateContentAccessPointId}`]
          : [])
      ]
    }));
    // Add TAK-specific permissions for admin certificate management (from CloudFormation)
    if (props.secrets.takserver.adminCertificate) {
      taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'secretsmanager:PutSecretValue'
        ],
        resources: [
          `arn:aws:secretsmanager:${Stack.of(this).region}:${Stack.of(this).account}:secret:${Stack.of(this).stackName}/TAK-Server/Admin-Cert*`
        ]
      }));
    }
    
    // Add permissions for federate CA certificate management
    if (props.secrets.takserver.federateCACertificate) {
      taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'secretsmanager:PutSecretValue'
        ],
        resources: [
          `arn:aws:secretsmanager:${Stack.of(this).region}:${Stack.of(this).account}:secret:${Stack.of(this).stackName}/TAK-Server/FederateCA*`
        ]
      }));
    }

    // Grant KMS permissions for secrets encryption and decryption
    props.infrastructure.kmsKey.grantEncryptDecrypt(taskRole);

    // Add ECS service update permissions (for self-service restarts)
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'ecs:UpdateService',
        'ecs:DescribeServices',
        'ecs:DescribeTasks'
      ],
      resources: [
        `arn:aws:ecs:${Stack.of(this).region}:${Stack.of(this).account}:service/${props.infrastructure.ecsCluster.clusterName}/${Stack.of(this).stackName}-TakServer`,
        ...(props.igniteHost ? [`arn:aws:ecs:${Stack.of(this).region}:${Stack.of(this).account}:service/${props.infrastructure.ecsCluster.clusterName}/${Stack.of(this).stackName}-TakControl`] : []),
        `arn:aws:ecs:${Stack.of(this).region}:${Stack.of(this).account}:task/${props.infrastructure.ecsCluster.clusterName}/*`
      ]
    }));

    // Add ECS ListTasks permission (requires cluster and container instance access)
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['ecs:ListTasks'],
      resources: [
        `arn:aws:ecs:${Stack.of(this).region}:${Stack.of(this).account}:cluster/${props.infrastructure.ecsCluster.clusterName}`,
        `arn:aws:ecs:${Stack.of(this).region}:${Stack.of(this).account}:container-instance/${props.infrastructure.ecsCluster.clusterName}/*`
      ]
    }));


    // Let's Encrypt DNS-01 validation through Route 53 (#247): certbot (dns-route53 plugin) writes and removes
    // the TXT record _acme-challenge.<public name> in the hosted zone of the stack. The record name, type and
    // action are fixed by condition keys, so the task role can change no other record. It finds the zone with
    // ListHostedZones and polls the change with GetChange; neither supports resource-level restriction beyond
    // the change ARN.
    // Route 53 normalizes record names to lower case
    const acmeChallengeName = `_acme-challenge.${props.contextConfig.takserver.servicename.toLowerCase()}.${Fn.importValue(props.network.hostedZoneName)}`;
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['route53:ChangeResourceRecordSets'],
      resources: [`arn:${Stack.of(this).partition}:route53:::hostedzone/${Fn.importValue(props.network.hostedZoneId)}`],
      conditions: {
        'ForAllValues:StringEquals': {
          'route53:ChangeResourceRecordSetsNormalizedRecordNames': [acmeChallengeName],
          'route53:ChangeResourceRecordSetsRecordTypes': ['TXT'],
          'route53:ChangeResourceRecordSetsActions': ['UPSERT', 'DELETE']
        }
      }
    }));
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['route53:ListHostedZones'],
      resources: ['*']
    }));
    taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['route53:GetChange'],
      resources: [`arn:${Stack.of(this).partition}:route53:::change/*`]
    }));
    // Grant read access to S3 configuration bucket for environment files
    if (props.storage.s3.envFileKey) {
      props.storage.s3.configBucket.grantRead(taskRole);
    }


    // Root CA and Intermediate CA signing keys in KMS (#136). Created after the task role because
    // the key policy names the role as the only principal allowed to sign.
    const kmsCa = props.contextConfig.pki?.kmsCa;
    if (kmsCa?.enabled) {
      // Metrics and alarms for the certificate work (#129); the Root CA signing alert uses its alert topic
      this.certificateAlarms = new CertificateAlarms(this, 'CertificateAlarms', {
        environmentLabel: kmsCa.environmentLabel,
        stackName: Stack.of(this).stackName,
        alertEmail: kmsCa.alertEmail,
        infoEmail: kmsCa.infoEmail,
      });
      this.caKmsKeys = new CaKmsKeys(this, 'CaKmsKeys', {
        environmentLabel: kmsCa.environmentLabel,
        signerRole: taskRole,
        rootCaNumbers: kmsCa.rootCaNumbers,
        intermediateCaNumbers: kmsCa.intermediateCaNumbers,
        // The Enrollment CA key is in KMS like the other two, unless pki.kmsCa.enrollmentCaKms is false
        enrollmentCaNumbers: kmsCa.enrollmentCaKms !== false ? (kmsCa.enrollmentCaNumbers ?? [1, 2, 3]) : undefined,
        alertTopic: this.certificateAlarms.alertTopic,
        secretEncryptionKey: props.infrastructure.kmsKey,
      });
      // The coverage check of the rotation orchestrator sends the list of users who have not enrolled again to the
      // alert topic (#171)
      this.certificateAlarms.alertTopic.grantPublish(taskRole);
    }

    // Create task definition
    this.taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      cpu: props.contextConfig.ecs.taskCpu,
      memoryLimitMiB: props.contextConfig.ecs.taskMemory,
      runtimePlatform: RUNTIME_PLATFORM,
      executionRole,
      taskRole
    });

    // Add volumes for EFS (the control task of a cluster, #256, has the same ones)
    const efsVolumes: ecs.Volume[] = [
      { name: 'tak-certs', accessPointId: props.storage.efs.takCertsAccessPointId },
      { name: 'letsencrypt', accessPointId: props.storage.efs.letsEncryptAccessPointId },
      { name: 'tak-config', accessPointId: props.storage.efs.takConfigAccessPointId }
    ].map(({ name, accessPointId }) => ({
      name,
      efsVolumeConfiguration: {
        fileSystemId: props.storage.efs.fileSystemId,
        transitEncryption: 'ENABLED',
        authorizationConfig: { accessPointId, iam: 'ENABLED' }
      }
    }));
    for (const volume of efsVolumes) {
      this.taskDefinition.addVolume(volume);
    }
    // The update content directory is for the tasks that serve a web port: not in the control task of a cluster
    if (updateContentAccessPointId) {
      this.taskDefinition.addVolume({
        name: 'update-content',
        efsVolumeConfiguration: {
          fileSystemId: props.storage.efs.fileSystemId,
          transitEncryption: 'ENABLED',
          authorizationConfig: { accessPointId: updateContentAccessPointId, iam: 'ENABLED' }
        }
      });
    }
    // Use container image with fallback strategy
    let containerImage: ecs.ContainerImage;
    
    if (props.containerImageUri) {
      // Use pre-built image from registry
      containerImage = ecs.ContainerImage.fromRegistry(props.containerImageUri);
    } else {
      // Fall back to building Docker image asset
      const dockerfileName = `Dockerfile.${props.contextConfig.takserver.branding}`;
      const dockerImageAsset = new ecrAssets.DockerImageAsset(this, 'ServerDockerAsset', {
        directory: '.',
        file: `docker/tak-server/${dockerfileName}`,
        buildArgs: {
          TAK_VERSION: `takserver-docker-${props.contextConfig.takserver.version}`,
          ENVIRONMENT: props.contextConfig.stackName
        },
        platform: IMAGE_PLATFORM,
        // Exclude files that change frequently but don't affect the Docker build
        exclude: [
          'node_modules/**',
          'cdk.out/**',
          '.cdk.staging/**',
          '**/*.log',
          '**/*.tmp',
          '.git/**',
          '.vscode/**',
          '.idea/**',
          'test/**',
          'docs/**',
          'lib/**/*.js',
          'lib/**/*.d.ts',
          'lib/**/*.js.map',
          'bin/**/*.js',
          'bin/**/*.d.ts',
          '**/.DS_Store',
          '**/Thumbs.db',
          'backup/**',
          'reference/**',
          'cloudformation/**',
          'MIGRATION_PLAN.md',
          'CHANGELOG.md',
          'README.md'
        ]
      });
      containerImage = ecs.ContainerImage.fromDockerImageAsset(dockerImageAsset);
    }

    // Prepare container definition options
    let containerDefinitionOptions: ecs.ContainerDefinitionOptions = {
      image: containerImage,
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'takserver',
        logGroup
      }),
      environment: {
        LDAP_DN: Fn.importValue(createAuthImportValue(props.contextConfig.stackName, AUTH_EXPORT_NAMES.LDAP_BASE_DN)),
        // The LDAP URL must NOT carry the base DN. When it does (e.g.
        // "ldaps://host:636/dc=ldap,dc=tak"), TAK Server's JNDI InitialDirContext gets that
        // base DN baked in as its namespace root, so ctx.lookup(fullyQualifiedDn) -- used by
        // LdapAuthenticator.getGroupInfoByDN() for every X.509-cert-authenticated
        // connection's group lookup -- resolves the name *relative* to that root and
        // double-appends the base DN, silently matching nothing and returning zero groups
        // (no exception is thrown; confirmed via a live JNDI reproduction outside of TAK
        // Server's own code during an outage where every client type authenticated fine but
        // received no CoT routing). ctx.search() (used elsewhere, e.g. searchGroups()) is
        // NOT affected by this, which is why isolated testing of individual settings didn't
        // catch it and why this bug survived multiple LDAP config changes. Fix: URL carries
        // no base DN (empty JNDI namespace root), and every DN-shaped LDAP field --
        // User String, Service Account DN, User Base RDN, Group Base RDN -- is fully
        // qualified with the base DN instead. See LDAP_USER_BASE/LDAP_GROUP_BASE below and
        // userstring/serviceAccountDN in createCoreConfig.sh.
        LDAP_SECURE_URL: Fn.importValue(createAuthImportValue(props.contextConfig.stackName, AUTH_EXPORT_NAMES.LDAPS_ENDPOINT)),
        StackName: Stack.of(this).stackName,
        Environment: props.environment,
        ...(this.caKmsKeys ? {
          PKI_ENV_LABEL: props.contextConfig.pki!.kmsCa!.environmentLabel,
          PKI_KMS_CA_KEYS: this.caKmsKeys.pkcs11SlotsValue,
          PKI_KMS_REGION: Stack.of(this).region,
          PKI_ALERT_TOPIC_ARN: this.certificateAlarms!.alertTopic.topicArn,
          // First-boot PKI (pki-bootstrap.sh, #189). The server cert CN is the first name: the public
          // service name, then the TAK host name; both come from the config and the hosted zone.
          PKI_ENROLLMENT_CA_SECRET: this.caKmsKeys.enrollmentCaSecret.secretArn,
          // The Enrollment CA has its key in KMS (docker/enrollment-signer signs client certificates); pkiEnrollmentCaKms=false: software key
          ...(props.contextConfig.pki!.kmsCa!.enrollmentCaKms !== false ? { PKI_ENROLLMENT_KMS: '1' } : {}),
          // OCSP for the client certificates of that Enrollment CA: on with it; pkiEnrollmentOcsp=false (enrollmentOcsp: false) switches it off
          ...(props.contextConfig.pki!.kmsCa!.enrollmentCaKms !== false && props.contextConfig.pki!.kmsCa!.enrollmentOcsp !== false ? { PKI_ENROLLMENT_OCSP: '1' } : {}),
          PKI_SERVER_NAMES: [
            props.contextConfig.takserver.servicename,
            props.contextConfig.takserver.hostname,
          ].map(n => `${n}.${Fn.importValue(props.network.hostedZoneName)}`).join(','),
          P12_PROFILE: validateP12Profile(props.contextConfig.pki!.kmsCa!.p12Profile),
          ...(() => {
            const v = resolvePkiValidity(props.contextConfig.pki!.kmsCa!.validity);
            const r = resolvePkiRotation(props.contextConfig.pki!.kmsCa!.rotation, v);
            return {
              PKI_CLIENT_CERT_DAYS: String(r.clientCertDays),
              PKI_ROTATION_BUFFER_DAYS: String(r.bufferDays),
              PKI_ENROLLMENT_CA_ROTATION_DAYS: String(r.enrollmentCaRotationDays),
              PKI_ROTATION_REQUIRE_APPROVAL: r.requireApproval.join(','),
              PKI_ROOT_DAYS: String(v.rootDays),
              PKI_INTERMEDIATE_DAYS: String(v.intermediateDays),
              PKI_ENROLLMENT_CA_DAYS: String(v.enrollmentCaDays),
              PKI_SERVER_CERT_DAYS: String(v.serverCertDays),
              PKI_ADMIN_CERT_DAYS: String(v.adminCertDays),
              PKI_SERVER_CERT_RENEW_DAYS: String(v.serverCertRenewDays),
              PKI_ADMIN_CERT_RENEW_DAYS: String(v.adminCertRenewDays),
              PKI_ADMIN_CERT_GRACE_DAYS: String(v.adminCertGraceDays),
            };
          })(),
        } : {}),
        // Cluster mode (#256): this service runs the node role (messaging and api); the control service runs the config JVM
        ...(props.igniteHost ? { TAK_IGNITE_HOST: props.igniteHost, TAK_ROLE: 'node' } : {}),
        ...(props.natsUrl ? { TAK_NATS_URL: props.natsUrl } : {}),
        ...(props.k8sApi ? {
          KUBERNETES_SERVICE_HOST: props.k8sApi.host,
          KUBERNETES_SERVICE_PORT: String(props.k8sApi.port)
        } : {}),
        ECS_Cluster_Name: props.infrastructure.ecsCluster.clusterName,
        ECS_Service_Name: `${Stack.of(this).stackName}-TakServer`,
        // Cluster mode: the scripts that restart TAK Server replace the control task too, which holds the configuration
        ...(props.igniteHost ? { ECS_Control_Service_Name: `${Stack.of(this).stackName}-TakControl` } : {}),
        PostgresURL: `jdbc:postgresql://${props.network.databaseHostname}:5432/takserver`,
        TAKSERVER_QuickConnect_LetsEncrypt_Domain: `${props.contextConfig.takserver.servicename}.${Fn.importValue(props.network.hostedZoneName)}`,
        TAKSERVER_QuickConnect_LetsEncrypt_CertType: props.contextConfig.takserver.letsEncryptMode || 'staging',
        TAKSERVER_QuickConnect_LetsEncrypt_Email: props.contextConfig.takserver.letsEncryptEmail || 'admin@tak.nz',
        TAKSERVER_CoreConfig_Network_CloudwatchEnable: props.contextConfig.takserver.enableCloudWatchMetrics?.toString() || 'false',
        // Pass actual Fargate task memory so start-tak.sh can calculate correct JVM heap sizes
        // (setenv.sh reads /proc/meminfo which reflects host RAM, not the container limit)
        ECS_TASK_MEMORY_MB: props.contextConfig.ecs.taskMemory.toString(),
        // LDAP Group Prefix Configuration
        // TAK Server's searchGroups() only re-prepends the configured group prefix before
        // its exact-match LDAP lookup (used to resolve a group's description for ATAK/
        // CloudTAK) when groupNameExtractorRegex literally starts with groupprefix's text
        // (a plain String.startsWith() check, evaluated case-sensitively on the raw config
        // strings -- not on what the regex actually matches). The regex must therefore
        // start with exactly "cn=" + the prefix for that fix to activate; the match itself
        // is still case-insensitive at runtime (TAK Server compiles the pattern with
        // Pattern.CASE_INSENSITIVE), so this also matches "CN=" in real DN values.
        ...(props.contextConfig.takserver.ldapGroupPrefix && {
          TAKSERVER_CoreConfig_Auth_LDAP_Groupprefix: `cn=${props.contextConfig.takserver.ldapGroupPrefix}`,
          TAKSERVER_CoreConfig_Auth_LDAP_GroupNameExtractorRegex: `cn=${props.contextConfig.takserver.ldapGroupPrefix}(.*?)(?:,|$)`
        }),
        // WebTAK Configuration
        TAKSERVER_CoreConfig_Network_Connector_8443_EnableWebtak: (props.contextConfig.webtak?.enabled ?? false).toString(),
        TAKSERVER_CoreConfig_Network_Connector_8446_EnableWebtak: (props.contextConfig.webtak?.enabled ?? false).toString(),
        // WebTAK OIDC Configuration
        ...(props.contextConfig.webtak?.enableOidc && props.secrets.takserver.webTakOidc && {
          TAKSERVER_CoreConfig_OAuth_UseTakServerLoginPage: (props.contextConfig.webtak?.useTakServerLoginPage ?? true).toString(),
          TAKSERVER_CoreConfig_OAuth_UsernameClaim: 'preferred_username',
          //TAKSERVER_CoreConfig_OAuth_OauthUseGroupCache: 'true',
          //TAKSERVER_CoreConfig_OAuthServer_TrustAllCerts: 'false',
          TAKSERVER_CoreConfig_OAuthServer_Name: props.contextConfig.takserver.branding === 'tak-nz' ? 'TAK.NZ Account' : 'SSO Account',
          TAKSERVER_CoreConfig_OAuthServer_Scope: 'openid profile',
          TAKSERVER_CoreConfig_OAuthServer_Issuer: '/opt/tak/certs/files/oauth-public-key.pem',
          TAKSERVER_CoreConfig_OAuthServer_JWKS: props.secrets.takserver.webTakOidc.jwksUri,
          // Not read by TAK Server. TAK Server reads the public key of the WebTAK provider once, at start, so a new key pair has to
          // replace the task: this value changes with the key pair and so changes the task definition. Not a CoreConfig variable.
          WEBTAK_OIDC_SIGNING_KEY_FINGERPRINT: props.secrets.takserver.webTakOidc.signingKeyFingerprint,
          TAKSERVER_CoreConfig_OAuthServer_ClientId: props.secrets.takserver.webTakOidc.clientId,
          TAKSERVER_CoreConfig_OAuthServer_RedirectUri: `https://${props.contextConfig.takserver.servicename}.${Fn.importValue(props.network.hostedZoneName)}/login/redirect`,
          TAKSERVER_CoreConfig_OAuthServer_AuthEndpoint: props.secrets.takserver.webTakOidc.authorizeUrl,
          TAKSERVER_CoreConfig_OAuthServer_TokenEndpoint: props.secrets.takserver.webTakOidc.tokenUrl
        }),
        // Trust for CloudTAK's own OIDC application as an <openIdDiscoveryConfiguration> entry, resolved through its discovery
        // document. Set ONLY when the stack has no WebTAK OAuth entry (takserver.cloudtakOidc.enabled without WebTAK OIDC): TAK
        // Server uses one entry for its web login, picked by the hash of the entry names, so a second entry next to WebTAK's can
        // send ops.<domain> logins to CloudTAK. With WebTAK OIDC, CloudTAK's tokens are trusted through WebTAK's key (see
        // tak-infra-stack.ts). The client ID is fixed and CloudTAK creates the provider with it; the secret is below.
        ...(props.secrets.takserver.cloudtakOidc && {
          TAKSERVER_CoreConfig_OIDCDiscovery_Name: 'CloudTAK',
          TAKSERVER_CoreConfig_OIDCDiscovery_ClientId: props.secrets.takserver.cloudtakOidc.clientId,
          TAKSERVER_CoreConfig_OIDCDiscovery_RedirectUri: `https://${props.secrets.takserver.cloudtakOidc.cloudtakHostname}.${Fn.importValue(props.network.hostedZoneName)}/api/login/oidc/callback`,
          TAKSERVER_CoreConfig_OIDCDiscovery_ConfigurationUri: `${props.secrets.takserver.cloudtakOidc.authentikUrl}/application/o/${props.secrets.takserver.cloudtakOidc.applicationSlug}/.well-known/openid-configuration`
        })
      },
      secrets: {
        // Not named TAKSERVER_CoreConfig_*: createCoreConfig.sh prints those when DEBUG is on
        ...(props.k8sApi ? {
          TAK_K8S_API_TOKEN: ecs.Secret.fromSecretsManager(props.k8sApi.token),
          TAK_K8S_API_CA_CERT: ecs.Secret.fromSecretsManager(props.k8sApi.caCertificate)
        } : {}),
        PostgresUsername: ecs.Secret.fromSecretsManager(props.secrets.database, 'username'),
        PostgresPassword: ecs.Secret.fromSecretsManager(props.secrets.database, 'password'),
        ...(props.secrets.takserver.ldapServiceAccount && {
          LDAP_Username: ecs.Secret.fromSecretsManager(props.secrets.takserver.ldapServiceAccount, 'username'),
          LDAP_Password: ecs.Secret.fromSecretsManager(props.secrets.takserver.ldapServiceAccount, 'password')
        }),
        // The passphrase of the keystores (A-12). Not named TAKSERVER_CoreConfig_*: createCoreConfig.sh prints those when
        // DEBUG is on. Read by keystore-pass.sh; empty or missing makes a first-boot-PKI stack fail to start (fail closed).
        ...(props.secrets.takserver.keystorePassphrase && {
          TAK_KEYSTORE_PASS: ecs.Secret.fromSecretsManager(props.secrets.takserver.keystorePassphrase)
        }),
        // WebTAK OIDC Client Secret
        ...(props.contextConfig.webtak?.enableOidc && props.secrets.takserver.webTakOidcClientSecret && {
          TAKSERVER_CoreConfig_OAuthServer_Secret: ecs.Secret.fromSecretsManager(props.secrets.takserver.webTakOidcClientSecret)
        }),
        // CloudTAK OIDC client secret. Not named TAKSERVER_CoreConfig_*: createCoreConfig.sh prints those when DEBUG is on.
        // createCoreConfig.sh reads this variable for the OIDCDiscovery entry.
        ...(props.secrets.takserver.cloudtakOidc && {
          CLOUDTAK_OIDC_CLIENT_SECRET: ecs.Secret.fromSecretsManager(props.secrets.takserver.cloudtakOidc.clientSecret)
        })
      },
      healthCheck: {
        // A script, so that the passphrase of admin.key is neither in the task definition nor on a command line
        command: ['CMD-SHELL', '/opt/tak/scripts/health-check.sh'],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(30),
        retries: 3,
        startPeriod: Duration.seconds(240)  // Extended for TAK startup
      },
      // No core dumps: a core file of a TAK Server JVM holds keys and passphrases in memory, and it would land on the
      // task's storage. Heap dumps on OutOfMemoryError (JVM flag) and the GC log are not affected.
      ulimits: [{ name: ecs.UlimitName.CORE, softLimit: 0, hardLimit: 0 }],
      // start-jvms.sh stops the JVMs one at a time on SIGTERM (up to TAK_STOP_WAIT each: 10 s for the five JVMs of the single-node stack, 15 s in
      // cluster mode), so the container needs more than the 30 s that ECS gives by default.
      stopTimeout: Duration.seconds(60),
      essential: true
    };

    // Add environment files if S3 key is provided and useConfigFile is enabled
    if (props.storage.s3.envFileKey && props.contextConfig.takserver.useS3TAKServerConfigFile) {
      containerDefinitionOptions = {
        ...containerDefinitionOptions,
        environmentFiles: [
          ecs.EnvironmentFile.fromBucket(props.storage.s3.configBucket, props.storage.s3.envFileKey)
        ]
      };
    }

    this.containerImage = containerImage;
    const container = this.taskDefinition.addContainer('TakServer', containerDefinitionOptions);

    // Add port mappings for all TAK Server ports
    container.addPortMappings(
      { containerPort: TAK_SERVER_PORTS.HTTPS, protocol: ecs.Protocol.TCP },
      { containerPort: TAK_SERVER_PORTS.COT_TCP, protocol: ecs.Protocol.TCP },
      { containerPort: TAK_SERVER_PORTS.API_ADMIN, protocol: ecs.Protocol.TCP },
      { containerPort: TAK_SERVER_PORTS.WEBTAK_ADMIN, protocol: ecs.Protocol.TCP },
      { containerPort: TAK_SERVER_PORTS.FEDERATION, protocol: ecs.Protocol.TCP }
    );

    // Add mount points for EFS volumes
    container.addMountPoints({
      containerPath: '/opt/tak/certs/files',
      sourceVolume: 'tak-certs',
      readOnly: false
    });

    container.addMountPoints({
      containerPath: '/etc/letsencrypt',
      sourceVolume: 'letsencrypt',
      readOnly: false
    });
    
    container.addMountPoints({
      containerPath: '/opt/tak/persistent-config',
      sourceVolume: 'tak-config',
      readOnly: false
    });
    if (updateContentAccessPointId) {
      // Only /opt/tak/webcontent/update: the WebTAK plugin manifest under /opt/tak/webcontent stays in the image
      container.addMountPoints({
        containerPath: '/opt/tak/webcontent/update',
        sourceVolume: 'update-content',
        readOnly: false
      });
    }

    // Create ECS service with predictable name
    this.ecsService = new ecs.FargateService(this, 'Service', {
      serviceName: `${Stack.of(this).stackName}-TakServer`,
      cluster: props.infrastructure.ecsCluster,
      taskDefinition: this.taskDefinition,
      healthCheckGracePeriod: Duration.seconds(360),  // 6 minutes with readiness endpoint
      desiredCount: props.contextConfig.ecs.desiredCount,
      securityGroups: [props.infrastructure.ecsSecurityGroup],
      enableExecuteCommand: props.contextConfig.ecs.enableEcsExec,
      assignPublicIp: false,
      // Configure deployment to maintain availability
      minHealthyPercent: 100,  // Always use zero-downtime deployments
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true }
    });

    // Register service with all target groups

    props.targetGroups.cotTcp.addTarget(this.ecsService.loadBalancerTarget({
      containerName: 'TakServer',
      containerPort: TAK_SERVER_PORTS.COT_TCP
    }));

    props.targetGroups.apiAdmin.addTarget(this.ecsService.loadBalancerTarget({
      containerName: 'TakServer',
      containerPort: TAK_SERVER_PORTS.API_ADMIN
    }));

    props.targetGroups.webtakAdmin.addTarget(this.ecsService.loadBalancerTarget({
      containerName: 'TakServer',
      containerPort: TAK_SERVER_PORTS.WEBTAK_ADMIN
    }));

    props.targetGroups.federation.addTarget(this.ecsService.loadBalancerTarget({
      containerName: 'TakServer',
      containerPort: TAK_SERVER_PORTS.FEDERATION
    }));

    // Cluster mode (#256): one control task with the config JVM, retention and the plugin manager. It has no ports and is not behind a load
    // balancer. A replacement starts after the old task has stopped (never two config JVMs at once); the node tasks keep running with the
    // config they have meanwhile, only admin changes fail.
    if (props.igniteHost) {
      const controlTaskDefinition = new ecs.FargateTaskDefinition(this, 'ControlTaskDef', {
        cpu: props.contextConfig.ecs.taskCpu,
        memoryLimitMiB: props.contextConfig.ecs.taskMemory,
        runtimePlatform: RUNTIME_PLATFORM,
        executionRole,
        taskRole
      });
      for (const volume of efsVolumes) {
        controlTaskDefinition.addVolume(volume);
      }
      const controlContainer = controlTaskDefinition.addContainer('TakServer', {
        ...containerDefinitionOptions,
        environment: { ...containerDefinitionOptions.environment, TAK_ROLE: 'control' }
      });
      controlContainer.addMountPoints(
        { containerPath: '/opt/tak/certs/files', sourceVolume: 'tak-certs', readOnly: false },
        { containerPath: '/etc/letsencrypt', sourceVolume: 'letsencrypt', readOnly: false },
        { containerPath: '/opt/tak/persistent-config', sourceVolume: 'tak-config', readOnly: false }
      );
      this.controlService = new ecs.FargateService(this, 'ControlService', {
        serviceName: `${Stack.of(this).stackName}-TakControl`,
        cluster: props.infrastructure.ecsCluster,
        taskDefinition: controlTaskDefinition,
        desiredCount: 1,
        securityGroups: [props.infrastructure.ecsSecurityGroup],
        enableExecuteCommand: props.contextConfig.ecs.enableEcsExec,
        assignPublicIp: false,
        minHealthyPercent: 0,
        maxHealthyPercent: 100,
        circuitBreaker: { rollback: true }
      });
      this.controlService.node.addDependency(props.database);
      // The node tasks reach the config service through Ignite: it is up before they start
      this.ecsService.node.addDependency(this.controlService);
    }
    // Add explicit dependency on database cluster
    this.ecsService.node.addDependency(props.database);

    // No autoscaling - use fixed desired count from configuration
  }
}