import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { StackProps, Fn, CfnOutput, Token, RemovalPolicy } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sns from 'aws-cdk-lib/aws-sns';

// Construct imports
import { TakSecretsManager } from './constructs/secrets-manager';
import { Database } from './constructs/database';
import { Efs } from './constructs/efs';
import { UpdateContentSync } from './constructs/update-content-sync';
import { SecurityGroups } from './constructs/security-groups';
import { Elb } from './constructs/elb';
import { Route53 } from './constructs/route53';
import { TakServer } from './constructs/tak-server';
import { Ignite, igniteHostName } from './constructs/ignite';
import { Nats, natsUrl } from './constructs/nats';
import { K8sApiEmulator, K8S_API_HOST, K8S_API_PORT } from './constructs/k8s-api-emulator';
import { WebTakOidcSetup } from './constructs/webtak-oidc-setup';

// Utility imports
import { createBaseImportValue, BASE_EXPORT_NAMES, createAuthImportValue, AUTH_EXPORT_NAMES } from './cloudformation-imports';
import { ContextEnvironmentConfig } from './stack-config';
import { validateEnvType, validateStackName } from './utils';
import { validateAlertTopicArn } from './utils/alerting';
import type { InfrastructureConfig, NetworkConfig, StorageConfig, SecretsConfig } from './construct-configs';

export interface TakInfraStackProps extends StackProps {
  environment: 'prod' | 'dev-test';
  envConfig: ContextEnvironmentConfig; // Environment configuration from context
}

/**
 * Main CDK stack for the TAK Server Infrastructure
 */
export class TakInfraStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: TakInfraStackProps) {
    super(scope, id, {
      ...props,
      description: 'TAK Server Infrastructure - Central TAK Communication Hub',
    });

    // Validate configuration early
    validateEnvType(props.environment);
    validateStackName(props.envConfig.stackName);

    // Use environment configuration directly (no complex transformations needed)
    const { envConfig } = props;
    
    // Extract configuration values directly from envConfig
    const stackNameComponent = envConfig.stackName; // This is the STACK_NAME part (e.g., "Dev")
    
    const isHighAvailability = props.environment === 'prod';
    const environmentLabel = props.environment === 'prod' ? 'Prod' : 'Dev-Test';
    const resolvedStackName = id;
    
    // Use computed values from configuration
    const enableHighAvailability = isHighAvailability;
    const enableDetailedLogging = envConfig.general.enableDetailedLogging;

    // Get runtime CloudFormation values for stack outputs and resource naming
    const stackName = Fn.ref('AWS::StackName');
    const region = cdk.Stack.of(this).region;

    // Configuration-based parameter resolution
    const takServerHostname = envConfig.takserver.hostname;
    const takServerBranding = envConfig.takserver.branding;
    const takServerVersion = envConfig.takserver.version;
    const useS3ConfigFile = envConfig.takserver.useS3TAKServerConfigFile;
    const enableEcsExec = envConfig.ecs.enableEcsExec ?? false;

    // =================
    // IMPORT BASE INFRASTRUCTURE RESOURCES
    // =================

    // Import KMS key from base-infra for secrets encryption
    const kmsKey = kms.Key.fromKeyArn(this, 'ImportedKmsKey', 
      Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.KMS_KEY))
    );

    // Import VPC from base-infra
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'ImportedVpc', {
      vpcId: Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.VPC_ID)),
      availabilityZones: [region + 'a', region + 'b'],
      privateSubnetIds: [
        Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.SUBNET_PRIVATE_A)),
        Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.SUBNET_PRIVATE_B))
      ],
      publicSubnetIds: [
        Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.SUBNET_PUBLIC_A)),
        Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.SUBNET_PUBLIC_B))
      ]
    });

    // Import ECS cluster from base-infra
    const ecsCluster = ecs.Cluster.fromClusterAttributes(this, 'ImportedEcsCluster', {
      clusterName: `TAK-${stackNameComponent}-BaseInfra`,
      clusterArn: Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ECS_CLUSTER)),
      vpc: vpc
    });

    // Import S3 bucket from base-infra
    const s3Bucket = s3.Bucket.fromBucketArn(this, 'ImportedS3Bucket',
      Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.S3_ENV_CONFIG))
    );
    
    // =================
    // SECRETS MANAGEMENT
    // =================

    // Create TAK Server secrets (admin certificate)
    const takSecrets = new TakSecretsManager(this, 'TakSecrets', {
      environment: props.environment,
      contextConfig: envConfig,
      kmsKey
    });
    
    // =================
    // CORE INFRASTRUCTURE
    // =================

    // =================
    // INFRASTRUCTURE RESOURCES (created first)
    // =================

    // Create security groups
    const securityGroups = new SecurityGroups(this, 'SecurityGroups', {
      vpc,
      stackNameComponent
    });

    // Infrastructure configuration
    const infrastructure: InfrastructureConfig = {
      vpc,
      ecsSecurityGroup: securityGroups.takServer,
      ecsCluster,
      kmsKey
    };

    // Create database
    const database = new Database(this, 'Database', {
      environment: props.environment,
      stackName: resolvedStackName,
      contextConfig: envConfig,
      infrastructure,
      securityGroups: [securityGroups.database]
    });

    // Create EFS
    const efs = new Efs(this, 'Efs', {
      environment: props.environment,
      contextConfig: envConfig,
      infrastructure,
      efsSecurityGroup: securityGroups.efs
    });

    // Where alarm notifications go: an SNS topic that something outside this stack owns (the landing zone, or base-infra), given as an
    // ARN (alerting.topicArn, -c alertingTopicArn=...). Unset, the alarms exist and notify nobody.
    const alertTopicArn = envConfig.alerting?.topicArn;
    let alarmTopic: sns.ITopic | undefined;
    if (alertTopicArn) {
      validateAlertTopicArn(alertTopicArn, this.region);
      alarmTopic = sns.Topic.fromTopicArn(this, 'AlarmTopic', alertTopicArn);
    } else if (props.environment === 'prod') {
      cdk.Annotations.of(this).addWarning(
        'alerting.topicArn is not set: the alarms of this stack (TAK process failures, the ATAK update content sync) exist but notify nobody. ' +
        'Set alerting.topicArn in cdk.json, or -c alertingTopicArn=<ARN of the SNS topic of the landing zone> (docs/PARAMETERS.md).'
      );
    }
    // ATAK Update Server content (docs/UPDATE_CONTENT.md): a daily Lambda that writes into the EFS directory that TAK Server
    // serves at /update. Only with takserver.updateServerContent.enabled.
    if (envConfig.takserver.updateServerContent?.enabled && efs.updateContentAccessPoint) {
      const updateContentSync = new UpdateContentSync(this, 'UpdateContentSync', {
        vpc: infrastructure.vpc,
        efsSecurityGroup: securityGroups.efs,
        accessPoint: efs.updateContentAccessPoint,
        settings: envConfig.takserver.updateServerContent,
        removalPolicy: envConfig.general.removalPolicy === 'RETAIN' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
        alertTopic: alarmTopic
      });
      new CfnOutput(this, 'UpdateContentSyncFunctionName', {
        value: updateContentSync.fn.functionName,
        description: 'ATAK update content sync Lambda (invoke it to sync now)',
        exportName: `${resolvedStackName}-UpdateContentSyncFunctionName`
      });
      new CfnOutput(this, 'UpdateContentSyncLogGroup', {
        value: updateContentSync.logGroup.logGroupName,
        description: 'Log group of the ATAK update content sync Lambda (not /aws/lambda/<function name>)',
        exportName: `${resolvedStackName}-UpdateContentSyncLogGroup`
      });
    }
    // Create load balancer
    const loadBalancer = new Elb(this, 'LoadBalancer', {
      environment: props.environment,
      contextConfig: envConfig,
      infrastructure,
      network: {
        hostedZoneId: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.HOSTED_ZONE_ID),
        hostedZoneName: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.HOSTED_ZONE_NAME),
        sslCertificateArn: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.CERTIFICATE_ARN),
        hostname: takServerHostname
      },
      nlbSecurityGroup: securityGroups.nlb
    });

    // =================
    // DNS RESOURCES (depends on Load Balancer)
    // =================

    // Create Route53 DNS records
    const route53 = new Route53(this, 'Route53', {
      environment: props.environment,
      contextConfig: envConfig,
      network: {
        hostedZoneId: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.HOSTED_ZONE_ID),
        hostedZoneName: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.HOSTED_ZONE_NAME),
        sslCertificateArn: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.CERTIFICATE_ARN),
        hostname: takServerHostname
      },
      takLoadBalancer: loadBalancer.loadBalancer
    });

    // =================
    // APPLICATION RESOURCES (depends on Infrastructure + DNS)
    // =================

    // Storage configuration
    const storage: StorageConfig = {
      s3: {
        configBucket: s3Bucket,
        envFileUri: useS3ConfigFile ? `s3://${s3Bucket.bucketName}/takserver-config.env` : undefined,
        envFileKey: useS3ConfigFile ? 'takserver-config.env' : undefined
      },
      efs: {
        fileSystemId: efs.fileSystem.fileSystemId,
        takCertsAccessPointId: efs.takCertsAccessPoint.accessPointId,
        letsEncryptAccessPointId: efs.letsEncryptAccessPoint.accessPointId,
        takConfigAccessPointId: efs.takConfigAccessPoint.accessPointId,
        updateContentAccessPointId: efs.updateContentAccessPoint?.accessPointId
      }
    };

    // Import LDAP service account secret from auth-infra
    const ldapServiceAccountSecret = secretsmanager.Secret.fromSecretCompleteArn(
      this, 'ImportedLdapSecret',
      Fn.importValue(createAuthImportValue(stackNameComponent, AUTH_EXPORT_NAMES.LDAP_SERVICE_USER_SECRET))
    );

    // Import Authentik admin secret from auth-infra
    const authentikAdminSecret = secretsmanager.Secret.fromSecretCompleteArn(
      this, 'ImportedAuthentikAdminSecret',
      Fn.importValue(createAuthImportValue(stackNameComponent, AUTH_EXPORT_NAMES.AUTHENTIK_ADMIN_SECRET))
    );

    // Import Authentik URL from auth-infra
    const authentikUrl = Fn.importValue(createAuthImportValue(stackNameComponent, AUTH_EXPORT_NAMES.AUTHENTIK_URL));

    // Set up WebTAK OIDC if enabled
    let webTakOidcSetup: WebTakOidcSetup | undefined;
    if (envConfig.webtak?.enableOidc) {
      // Use the same URL as TakServiceUrl
      const webTakUrl = route53.getServiceUrl();
      
      webTakOidcSetup = new WebTakOidcSetup(this, 'WebTakOidcSetup', {
        stackConfig: envConfig,
        authentikAdminSecret,
        authentikUrl,
        webTakUrl,
        webTakOidcClientSecret: takSecrets.webTakOidcClientSecret
      });


    }

    // CloudTAK's OIDC application: the client ID is fixed (CloudTAK creates the Authentik provider with it), the secret is generated
    // by this stack and exported for CloudTAK.
    const cloudtakOidcConfig = envConfig.takserver.cloudtakOidc;
    const cloudtakOidcClientId = cloudtakOidcConfig?.clientId ?? `cloudtak-${envConfig.stackName.toLowerCase()}`;
    // TAK Server validates an external bearer token by its signature only (no issuer, audience or client ID check), and uses ONE
    // OAuth entry for its web login: the first of a name-hashed map of all entries. So CoreConfig.xml must hold exactly one.
    // - With WebTAK OIDC, CloudTAK's tokens are trusted through the WebTAK entry: both Authentik providers sign with the same key
    //   pair, and TAK Server holds its public key (oauth-public-key.pem). No second entry. That key pair must be named, because a
    //   provider without a signing key signs with its client secret (HS256) and publishes no key.
    // - Without WebTAK OIDC there is no other entry, so CloudTAK's discovery entry is the only one and cannot take over a login.
    const cloudtakTrustEnabled = cloudtakOidcConfig?.enabled === true;
    if (envConfig.webtak?.enableOidc && !envConfig.webtak.signingKeyName) {
      throw new Error(
        'webtak.enableOidc needs webtak.signingKeyName: the WebTAK provider must sign with a named key pair, because TAK Server ' +
        'validates its tokens (and, through the same key, the tokens of CloudTAK) with the public key of that pair. The setup creates ' +
        'a dedicated key pair with that name when it is missing, so that no other application\'s tokens verify at TAK Server.'
      );
    }
    const cloudtakDiscoveryEntry = cloudtakTrustEnabled && !webTakOidcSetup;
    // Secrets configuration
    const secrets: SecretsConfig = {
      database: database.masterSecret,
      takserver: {
        adminCertificate: takSecrets.adminCertificate,
        federateCACertificate: takSecrets.federateCACertificate,
        keystorePassphrase: takSecrets.keystorePassphrase,
        ldapServiceAccount: ldapServiceAccountSecret,
        oauthConfig: undefined, // Will be set if OAuth is configured
        webTakOidc: webTakOidcSetup ? {
          clientId: webTakOidcSetup.clientId,
          clientSecret: webTakOidcSetup.clientSecret,
          issuer: webTakOidcSetup.issuer,
          authorizeUrl: webTakOidcSetup.authorizeUrl,
          tokenUrl: webTakOidcSetup.tokenUrl,
          userInfoUrl: webTakOidcSetup.userInfoUrl,
          jwksUri: webTakOidcSetup.jwksUri,
          signingKeyFingerprint: webTakOidcSetup.signingKeyFingerprint
        } : undefined,
        webTakOidcClientSecret: takSecrets.webTakOidcClientSecret,
        // Only when no WebTAK OAuth entry exists (see above): never a second entry next to WebTAK's
        cloudtakOidc: cloudtakDiscoveryEntry ? {
          clientId: cloudtakOidcClientId,
          clientSecret: takSecrets.cloudtakOidcClientSecret,
          authentikUrl,
          applicationSlug: cloudtakOidcConfig?.applicationSlug ?? 'cloudtak',
          cloudtakHostname: cloudtakOidcConfig?.hostname ?? 'map'
        } : undefined
      }
    };

    // Determine container image strategy
    const usePreBuiltImages = this.node.tryGetContext('usePreBuiltImages') ?? false;
    const takImageTag = this.node.tryGetContext('takImageTag');
    
    let containerImageUri: string | undefined;
    if (usePreBuiltImages && takImageTag) {
      // Get ECR repository ARN from BaseInfra and extract repository name
      const ecrRepoArn = Fn.importValue(createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.ECR_REPO));
      // Extract repository name from ARN (format: arn:aws:ecr:region:account:repository/name)
      const ecrRepoName = Fn.select(1, Fn.split('/', ecrRepoArn));
      containerImageUri = `${this.account}.dkr.ecr.${this.region}.amazonaws.com/${Token.asString(ecrRepoName)}:${takImageTag}`;
    }

    // Multi-node cluster (#6, #8): an Ignite server tier behind a Cloud Map name. Off unless `cluster.enabled` (the stack stays the
    // single-node stack with the Ignite server inside the messaging JVM).
    let clusterNamespace: servicediscovery.PrivateDnsNamespace | undefined;
    if (envConfig.cluster?.enabled) {
      clusterNamespace = new servicediscovery.PrivateDnsNamespace(this, 'ClusterNamespace', {
        name: `tak-${stackNameComponent.toLowerCase()}.local`,
        vpc,
        description: 'Service discovery of the TAK Server cluster (Ignite servers)'
      });
    }
    // More than one TAK task without the cluster tiers would start independent TAK Servers on one EFS and one database (#125).
    if (envConfig.ecs.desiredCount > 1 && !clusterNamespace) {
      throw new Error(`ecs.desiredCount ${envConfig.ecs.desiredCount} needs cluster.enabled (--context clusterEnabled=true): TAK tasks only work together through the Ignite and NATS servers`);
    }
    // The Kubernetes API emulator (#254): TAK leases its cluster work (outgoing federation, ...) through it. Created before the TAK service, which
    // takes its CA certificate and token. It is part of cluster mode, so it cannot be on without it.
    if (envConfig.cluster?.k8sApi?.enabled && !clusterNamespace) {
      throw new Error('cluster.k8sApi.enabled needs cluster.enabled (--context clusterEnabled=true)');
    }
    let k8sApi: K8sApiEmulator | undefined;
    if (clusterNamespace && envConfig.cluster?.k8sApi?.enabled) {
      k8sApi = new K8sApiEmulator(this, 'K8sApi', {
        contextConfig: envConfig,
        infrastructure,
        igniteHost: igniteHostName(clusterNamespace.namespaceName)
      });
    }
    // Create ECS service
    const takServerService = new TakServer(this, 'TakServer', {
      environment: props.environment,
      contextConfig: envConfig,
      infrastructure,
      storage,
      secrets,
      network: {
        hostedZoneId: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.HOSTED_ZONE_ID),
        hostedZoneName: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.HOSTED_ZONE_NAME),
        sslCertificateArn: createBaseImportValue(stackNameComponent, BASE_EXPORT_NAMES.CERTIFICATE_ARN),
        hostname: takServerHostname,
        databaseHostname: database.hostname,
        loadBalancer: loadBalancer.loadBalancer
      },
      targetGroups: loadBalancer.targetGroups,
      takFqdn: route53.takFqdn,
      database: database.cluster,
      containerImageUri,
      alarmTopic,
      igniteHost: clusterNamespace ? igniteHostName(clusterNamespace.namespaceName) : undefined,
      natsUrl: clusterNamespace ? natsUrl(clusterNamespace.namespaceName) : undefined,
      k8sApi: k8sApi ? { host: K8S_API_HOST, port: K8S_API_PORT, caCertificate: k8sApi.caCertificate, token: k8sApi.token } : undefined
    });
    // Failover and failure events of the Aurora cluster go to the alert topic of the certificate alarms (#126), so a failover is visible
    // when it happens. The topic exists with `pki.kmsCa.enabled` (prod); without it nothing is created.
    const alertTopic = takServerService.certificateAlarms?.alertTopic;
    if (alertTopic) {
      alertTopic.addToResourcePolicy(new iam.PolicyStatement({
        sid: 'AllowRdsEvents',
        actions: ['sns:Publish'],
        principals: [new iam.ServicePrincipal('events.rds.amazonaws.com')],
        resources: [alertTopic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } }
      }));
      new rds.CfnEventSubscription(this, 'DatabaseFailoverEvents', {
        snsTopicArn: alertTopic.topicArn,
        sourceType: 'db-cluster',
        sourceIds: [database.cluster.clusterIdentifier],
        eventCategories: ['failover', 'failure'],
        enabled: true
      });
    }
    // The TAK JVMs are Ignite clients: the servers are created (and their records exist) before the TAK service starts
    if (clusterNamespace) {
      // The Ignite servers run from the TAK image
      const ignite = new Ignite(this, 'Ignite', {
        environment: props.environment,
        contextConfig: envConfig,
        infrastructure,
        namespace: clusterNamespace,
        containerImage: takServerService.containerImage
      });
      // The NATS servers (#9): the TAK JVMs connect to them at start, and retry every 5 s while they are not there
      const nats = new Nats(this, 'Nats', {
        contextConfig: envConfig,
        infrastructure,
        namespace: clusterNamespace
      });
      takServerService.ecsService.node.addDependency(ignite.service);
      takServerService.ecsService.node.addDependency(nats.service);
      // The control task (#256) is an Ignite client and a NATS client too
      if (takServerService.controlService) {
        takServerService.controlService.node.addDependency(ignite.service);
        takServerService.controlService.node.addDependency(nats.service);
      }
      if (k8sApi) {
        takServerService.ecsService.node.addDependency(k8sApi.service);
        // Same TAKIgniteConfig.xml in both roles: the control task finds the Ignite servers through the emulator as well
        takServerService.controlService?.node.addDependency(k8sApi.service);
      }
      new CfnOutput(this, 'IgniteHost', {
        value: ignite.igniteHost,
        description: 'Cloud Map name of the Ignite servers (TAKIgniteConfig.xml igniteHost)',
        exportName: `${resolvedStackName}-IgniteHost`
      });
    }
    
    // =================
    // STACK OUTPUTS
    // =================

    // TAK Server URL
    new CfnOutput(this, 'TakServerUrl', {
      value: route53.getTakUrl(),
      description: 'TAK Server HTTPS URL',
      exportName: `${resolvedStackName}-TakServerUrl`
    });

    // TAK Service URL
    new CfnOutput(this, 'TakServiceUrl', {
      value: route53.getServiceUrl(),
      description: 'TAK Service URL',
      exportName: `${resolvedStackName}-TakServiceUrl`
    });

    // TAK Server certificate enrollment URL
    new CfnOutput(this, 'TakCertEnrollment', {
      value: route53.getCertEnrollmentUrl(),
      description: 'TAK Server certificate enrollment URL',
      exportName: `${resolvedStackName}-TakCertEnrollment`
    });

    // TAK Server FQDN
    new CfnOutput(this, 'TakServerFqdn', {
      value: route53.takFqdn,
      description: 'TAK Server Fully Qualified Domain Name',
      exportName: `${resolvedStackName}-TakServerFqdn`
    });

    // Load Balancer DNS Name
    new CfnOutput(this, 'LoadBalancerDnsName', {
      value: loadBalancer.dnsName,
      description: 'Network Load Balancer DNS Name',
      exportName: `${resolvedStackName}-LoadBalancerDnsName`
    });

    // Database endpoint
    new CfnOutput(this, 'DatabaseEndpoint', {
      value: database.cluster.clusterEndpoint.hostname,
      description: 'PostgreSQL Aurora cluster endpoint',
      exportName: `${resolvedStackName}-DatabaseEndpoint`
    });

    // The label the PKI was built with: part of the CA names and aliases, so every deploy must pass the same one
    // (--context pkiEnvironmentLabel=...) unless it is the stack name. pki-bootstrap.sh refuses to start otherwise.
    if (envConfig.pki?.kmsCa?.enabled) {
      new CfnOutput(this, 'PkiEnvironmentLabel', {
        value: envConfig.pki.kmsCa.environmentLabel,
        description: 'PKI environment label (part of the CA names; must not change)',
        exportName: `${resolvedStackName}-PkiEnvironmentLabel`
      });
    }
    // EFS file system ID
    new CfnOutput(this, 'EfsFileSystemId', {
      value: efs.fileSystem.fileSystemId,
      description: 'EFS File System ID',
      exportName: `${resolvedStackName}-EfsFileSystemId`
    });

    // TAK Server Admin Certificate Secret ARN
    new CfnOutput(this, 'TakAdminCertSecretArn', {
      value: takSecrets.adminCertificate.secretArn,
      description: 'TAK Server Admin Certificate (p12) Secret ARN',
      exportName: `${resolvedStackName}-TakAdminCertSecretArn`
    });
    
    // The passphrase of admin.p12 (and of the other keystores): CloudTAK and TAKTeamManager read it with the admin certificate
    if (takSecrets.keystorePassphrase) {
      new CfnOutput(this, 'TakKeystorePassSecretArn', {
        value: takSecrets.keystorePassphrase.secretArn,
        description: 'TAK Server keystore passphrase (A-12) Secret ARN; the passphrase of admin.p12',
        exportName: `${resolvedStackName}-TakKeystorePassSecretArn`
      });
    }
    // CloudTAK reads the client ID and the secret, creates its Authentik provider with them and logs users in with them
    new CfnOutput(this, 'CloudTakOidcClientId', {
      value: cloudtakOidcClientId,
      description: 'Client ID of the CloudTAK OIDC provider in Authentik',
      exportName: `${resolvedStackName}-CloudTakOidcClientId`
    });
    new CfnOutput(this, 'CloudTakOidcClientSecretArn', {
      value: takSecrets.cloudtakOidcClientSecret.secretArn,
      description: 'Secret ARN of the client secret of the CloudTAK OIDC provider in Authentik',
      exportName: `${resolvedStackName}-CloudTakOidcClientSecretArn`
    });
    // TAK Server Federate CA Certificate Secret ARN
    new CfnOutput(this, 'TakFederateCACertSecretArn', {
      value: takSecrets.federateCACertificate.secretArn,
      description: 'TAK Server Federate CA Certificate (PEM) Secret ARN',
      exportName: `${resolvedStackName}-TakFederateCACertSecretArn`
    });

    // The key pair that signs the tokens of the WebTAK provider, which TAK Server trusts. CloudTAK imports the name and signs the
    // tokens of its own provider with the same key pair (its setup fails the deploy otherwise), so the name lives in one place.
    // Without WebTAK OIDC no key is trusted through the WebTAK entry, and CloudTAK keeps the default key pair of Authentik.
    new CfnOutput(this, 'TakServerOidcSigningKeyName', {
      value: envConfig.webtak?.enableOidc ? envConfig.webtak.signingKeyName! : 'authentik Self-signed Certificate',
      description: 'Name of the Authentik key pair that signs the tokens that TAK Server trusts (WebTAK and CloudTAK providers)',
      exportName: `${resolvedStackName}-TakServerOidcSigningKeyName`
    });
    // TAK Service Name (hostname without https://)
    new CfnOutput(this, 'TakServiceName', {
      value: route53.serviceFqdn,
      description: 'TAK Service fully qualified hostname (without https://)',
      exportName: `${resolvedStackName}-TakServiceName`
    });

    // WebTAK OIDC outputs (if enabled)
    if (webTakOidcSetup) {
      new CfnOutput(this, 'WebTakOidcClientId', {
        value: webTakOidcSetup.clientId,
        description: 'WebTAK OIDC Client ID',
        exportName: `${resolvedStackName}-WebTakOidcClientId`
      });

      new CfnOutput(this, 'WebTakOidcIssuer', {
        value: webTakOidcSetup.issuer,
        description: 'WebTAK OIDC Issuer URL',
        exportName: `${resolvedStackName}-WebTakOidcIssuer`
      });

      new CfnOutput(this, 'WebTakOidcAuthorizeUrl', {
        value: webTakOidcSetup.authorizeUrl,
        description: 'WebTAK OIDC Authorization URL',
        exportName: `${resolvedStackName}-WebTakOidcAuthorizeUrl`
      });
    }
  }
}
