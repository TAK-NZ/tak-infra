/**
 * Configuration interface for TakInfra stack template
 * This makes the stack reusable across different projects and environments
 */

/**
 * Context-based configuration interface matching cdk.context.json structure
 * This is used directly by the stack without complex transformations
 */
export interface ContextEnvironmentConfig {
  stackName: string;
  database: {
    instanceClass: string;
    instanceCount: number;
    engineVersion?: string;
    allocatedStorage: number;
    maxAllocatedStorage: number;
    serverlessV2MinCapacity?: number;
    serverlessV2MaxCapacity?: number;
    enablePerformanceInsights: boolean;
    monitoringInterval: number;
    backupRetentionDays: number;
    deleteProtection: boolean;
    enableCloudWatchLogs?: boolean;
    /**
     * Aurora storage type. Unset leaves the cluster's storage type untouched; `true` selects
     * Aurora I/O-Optimized (no per-request I/O charge, higher instance and storage price);
     * `false` selects Aurora Standard. AWS allows moving from I/O-Optimized back to Standard
     * only once every 30 days.
     */
    ioOptimized?: boolean;
  };
  ecs: {
    taskCpu: number;
    taskMemory: number;
    desiredCount: number;
    enableDetailedLogging: boolean;
    enableEcsExec?: boolean;
  };
  takserver: {
    hostname: string;
    servicename: string;
    branding: string;
    version: string;
    useS3TAKServerConfigFile: boolean;
    letsEncryptMode?: string;
    letsEncryptEmail?: string;
    enableFederation?: boolean;
    enableCloudWatchMetrics?: boolean;
    ldapGroupPrefix?: string;
    /**
     * ATAK Update Server content (docs/UPDATE_CONTENT.md). ATAK trusts only the TAK Server CA, so TAK Server serves the plugin
     * APKs itself on 8443 at /update (the URL of ATAK's quick configure), from /opt/tak/webcontent/update, an EFS directory that
     * every node mounts. A daily Lambda fills it from tak.gov. Off unless `enabled` is true; on in both profiles of cdk.json.
     * With `enabled`, every setting below must be in cdk.json (the code has no defaults). An account that has no linked tak.gov
     * account (scripts/update-content/link.ts) yet is not an error: the Lambda logs a warning and does nothing.
     */
    updateServerContent?: {
      enabled?: boolean;
      /** Secrets Manager secret that holds the tak.gov refresh token, in the account and region of the stack. */
      secretId?: string;
      /** Hour of day (UTC) the sync runs, every day (0 to 23). */
      hourUtc?: number;
      /** tak.gov product, e.g. `ATAK-CIV`. */
      product?: string;
      /** ATAK releases to serve, three numbers; each becomes a folder of the same name (`5.9.0` gives `/update/5.9.0/`). */
      atakVersions?: string[];
      /** Plugins to keep current: nothing else is downloaded from tak.gov. */
      plugins?: Array<{ packageName: string; displayName?: string; description?: string }>;
      /** Days an APK that no index lists any more stays on the EFS. */
      keepDays?: number;
    };
    /**
     * Trust for CloudTAK's own Authentik OIDC application: CloudTAK enrols client certificates with a bearer token, and TAK Server
     * must accept it. TAK Server validates an external token by its signature only, and its web login uses ONE OAuth entry (the
     * first of a name-hashed map), so CoreConfig.xml must hold exactly one:
     * - With WebTAK OIDC, no entry is added. The WebTAK and CloudTAK providers in Authentik sign with the same key pair, and TAK
     *   Server holds its public key through the WebTAK entry. Needs `webtak.signingKeyName` (the synth fails without it).
     * - Without WebTAK OIDC, CloudTAK's `<openIdDiscoveryConfiguration>` is added as the only entry.
     * The secret (a generated secret of this stack that CloudTAK reads and sets on its Authentik provider) and the exports for
     * CloudTAK are always created. On in both profiles of cdk.json: deploy tak-infra before CloudTAK (it imports the exports).
     */
    cloudtakOidc?: {
      /**
       * Trust CloudTAK's bearer tokens. `true` in both profiles of cdk.json. With WebTAK OIDC this adds no CoreConfig.xml entry
       * (see above) and requires `webtak.signingKeyName`. A signing key rotation needs a TAK Server restart.
       */
      enabled?: boolean;
      /** Client ID of the Authentik provider. Default `cloudtak-<stack name in lower case>`. CloudTAK imports it. */
      clientId?: string;
      /** Slug of the CloudTAK application in Authentik. Default `cloudtak`. */
      applicationSlug?: string;
      /** Host name of CloudTAK in the hosted zone, for the redirect URI. Default `map`. */
      hostname?: string;
    };
  };
  ecr: {
    imageRetentionCount: number;
    scanOnPush: boolean;
  };
  general: {
    removalPolicy: string;
    enableDetailedLogging: boolean;
    enableContainerInsights: boolean;
  };
  docker?: {
    takImageTag?: string;
  };
  /**
   * Multi-node cluster (#6). Unset or `enabled: false` is today's single-node stack: the messaging JVM is the Ignite server inside
   * the one TAK task. With `enabled` the stack adds an Ignite server tier (an ECS service run from the TAK Server image,
   * #8) behind a Cloud Map name, and the TAK JVMs run as Ignite clients of it (`TAKIgniteConfig.xml` with `clusterEnabled`).
   * With `enabled` the stack also adds the NATS servers (#9) and turns on `<cluster>` in CoreConfig.xml. Not in cdk.json: switch it on
   * with `--context clusterEnabled=true`. More than one TAK task (#125) is a separate setting (`ecs.desiredCount`).
   */
  cluster?: {
    enabled: boolean;
    ignite?: {
      /** Number of Ignite servers. Default 2. */
      desiredCount?: number;
      /** Fargate CPU units per server. Default 2048. */
      cpu?: number;
      /** Fargate memory per server in MiB. Default 8192; the JVM heap is half of it. */
      memoryMiB?: number;
      /**
       * Maximum size of the off-heap data region of each server in MiB. Unset: three eighths of `memoryMiB` (Ignite's own default, 20%, holds only about 4,000 clients on 2 GiB). The TAK JVMs
       * keep about 60 KB per connected client in the caches of the servers (#127), and a full region stops the server (IgniteOutOfMemoryException),
       * so the region, not the CPU, sets how many clients a cluster holds. See docs/CLUSTER_CAPACITY.md.
       */
      dataRegionMiB?: number;
      /** How often the servers log their metrics, in seconds (includes the fill of the data region). Unset or 0: quiet. */
      metricsLogSeconds?: number;
      /**
       * Failure detection timeout of the servers in seconds. Default 600 (TAK's own default). A killed server is noticed at once, but a
       * frozen one blocks every join until the timeout has passed (feasibility study ignite-cloudmap-discovery: a client joined after
       * 541 s at 600 s and after 36 s at 30 s). Lower values detect a hung server sooner and tolerate long GC pauses less.
       */
      failureDetectionTimeoutSeconds?: number;
      /**
       * Value of the node attribute `tak-profile` of the Ignite servers (`messaging` or `api`). Default `messaging`. TAK Server 5.9 places
       * two replicated caches (the user inbound and outbound group caches) on the nodes whose `tak-profile` is messaging or api
       * (IgniteCacheHolder$ProfileNodeFilter). Without the attribute no server qualifies and the caches cannot start ("Failed to find
       * affinity server node with data storage configuration", checked on Dev with 5.9-RELEASE-24); the TAK JVMs that start them are
       * clients and never hold data.
       */
      takProfile?: string;
    };
    /**
     * The NATS servers (#9) that the TAK JVMs use to pass cluster messages between TAK tasks. Core NATS only, no storage. Created with
     * the Ignite tier whenever `enabled`: a cluster needs both.
     */
    nats?: {
      /** Number of NATS servers. Default 3. */
      desiredCount?: number;
      /** Fargate CPU units per server. Default 512. */
      cpu?: number;
      /** Fargate memory per server in MiB. Default 1024. */
      memoryMiB?: number;
    };
    /**
     * The Kubernetes API emulator (#254): a one-task ECS service that answers the Lease and Endpoints calls TAK Server 5.9 makes in cluster mode, and
     * `clusterKubernetes="true"` in `TAKIgniteConfig.xml`. Without it a cluster starts, but TAK's leased work (outgoing federation connections,
     * multicast inputs, static subscriptions, cleanup of departed nodes) never runs. Needs `enabled`. Unset means off; not in cdk.json:
     * `--context clusterK8sApi=true`. See docs/K8S_API_EMULATOR.md.
     */
    k8sApi?: { enabled: boolean };
  };
  /**
   * PKI settings for new stacks (#136, #171, #189).
   */
  /**
   * Where alarm notifications are delivered. The destination is owned outside this stack (the landing zone, or base-infra): this is
   * only its ARN. Unset, the alarms still exist and notify nobody; a prod synth prints a warning. Override: `-c alertingTopicArn=...`.
   * The topic needs a resource policy that lets `cloudwatch.amazonaws.com` publish from this account (docs/PARAMETERS.md).
   */
  alerting?: {
    topicArn?: string;
  };
  pki?: {
    /**
     * Root CA and Intermediate CA signing keys in AWS KMS, and the first-boot PKI. `enabled` is true in the
     * `dev-test` and `prod` profiles of cdk.json. Unset or `enabled: false` keeps the old behaviour (CA keys as
     * files on EFS, no rotation) and creates nothing: set it with `--context pkiKmsCaEnabled=false` for a stack
     * that must stay on the old PKI.
     */
    kmsCa?: {
      enabled: boolean;
      /**
       * Environment label in CA names and aliases, e.g. `Try` -> `TAK.NZ Try Root CA 01`. Defaults to the stack
       * name (which is unique per account and region, like the aliases). Set it for a stack whose label is
       * not its stack name, and keep it on every deploy: it is part of the CA names.
       */
      environmentLabel: string;
      /**
       * Root CA key generations to create. Default `[1, 2]`: the next generation exists from the start as the spare
       * for the next rotation. After a rotation uses the spare, add the next number (the orchestrator raises
       * `RotationSpareKeyMissing` years before it is needed).
       */
      rootCaNumbers?: number[];
      /** Intermediate CA key generations to create. Default `[1, 2]` (see `rootCaNumbers`). */
      intermediateCaNumbers?: number[];
      /**
       * Keep the Enrollment CA key in KMS like the Root CA and Intermediate CA keys (default: on whenever `enabled` is
       * on; set `false` to keep a software key in Secrets Manager). The first boot of a new PKI makes Enrollment CA 01
       * with its key in KMS, the Enrollment CA rotation makes the next ones the same way, and TAK Server asks the
       * enrollment signer (a service in the TAK Server container) to sign client certificates instead of signing in
       * its own process. Needs the generations in `enrollmentCaNumbers`. A stack whose Enrollment CA 01 is a software
       * key keeps it until the Enrollment CA rotation replaces it (or the PKI is built again).
       */
      enrollmentCaKms?: boolean;
      /**
       * OCSP for the client certificates of an Enrollment CA with its key in KMS (default: on whenever
       * `enrollmentCaKms` is on; set `false` to switch it off). The enrollment signer puts the address of its OCSP
       * responder (127.0.0.1:2560 in the TAK Server container) into every client certificate it issues and answers
       * requests from the revocation index of `revoke-cert.sh`, signing with the KMS key. TAK Server asks it for each
       * new connection (`enableOCSP`, also for the API port), so a revoked certificate is refused within a second and
       * without a restart. Only certificates issued after it is on carry the address; the others, and every
       * certificate while the responder is down, are checked against the CRL, which `revoke-cert.sh` keeps writing
       * (docs/KMS_CA_KEYS.md, "OCSP").
       */
      enrollmentOcsp?: boolean;
      /**
       * Enrollment CA generations that get a KMS key (unless `enrollmentCaKms` is false). Default `[1, 2, 3]`: the first boot
       * of a new PKI makes Enrollment CA 01 with its key in KMS, 02 is the next one and 03 a spare. A stack that has
       * its Enrollment CA 01 already keeps it (a software key) until the Enrollment CA rotation replaces it.
       */
      enrollmentCaNumbers?: number[];
      /** Email address that receives the alert and critical certificate messages (including every Root CA signature). */
      alertEmail?: string;
      /** Email address that receives the informational certificate messages (a rotation step happened). */
      infoEmail?: string;
      /** Validity of the first-boot PKI, in days (#189). Defaults: 7300 / 3650 / 1095 / 365 / 365. */
      validity?: {
        rootDays?: number;
        intermediateDays?: number;
        enrollmentCaDays?: number;
        serverCertDays?: number;
        adminCertDays?: number;
        /** Rotate the server certificate when this many days or fewer are left (#131). Default 60. */
        serverCertRenewDays?: number;
        /** Rotate the admin certificate when this many days or fewer are left (#132). Default 60. */
        adminCertRenewDays?: number;
        /** Days until the copies of the previous admin key are deleted after a rotation (#132). Default 7. */
        adminCertGraceDays?: number;
      };
      /** Rotation orchestrator settings (#171). */
      rotation?: {
        /** Validity of client certificates in days: the `validityDays` of TAK Server's CA config. Default 365. */
        clientCertDays?: number;
        /** Safety buffer B in days; the overlap window W is `clientCertDays + bufferDays`. Default 90. */
        bufferDays?: number;
        /** The Enrollment CA is replaced when it is this many days old. Default 365. */
        enrollmentCaRotationDays?: number;
        /** Steps that wait for `pki-rotate.sh approve <scenario> <step>` before they run. Default: the steps that cannot be undone, `cut` and `retire`. */
        requireApproval?: string[];
      };
      /** PKCS#12 profile of the user-facing p12 files: `compat3des` (default) or `aes256` (#133). */
      p12Profile?: 'compat3des' | 'aes256';
    };
  };
  webtak?: {
    enabled?: boolean;
    enableOidc?: boolean;
    providerName?: string;
    applicationName?: string;
    applicationSlug?: string;
    openInNewTab?: boolean;
    authenticationFlowName?: string;
    authorizationFlowName?: string;
    invalidationFlowName?: string;
    groupName?: string;
    description?: string;
    iconPath?: string;
    signingKeyName?: string;
    useTakServerLoginPage?: boolean;
    hideAuthentikApp?: boolean;
  };
}