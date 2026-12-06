/**
 * Constants for TAK infrastructure
 */

export const DEFAULT_AWS_REGION = 'ap-southeast-2';
/**
 * Regions where Amazon Bedrock Knowledge Bases (AWS::Bedrock::KnowledgeBase, AWS::Bedrock::DataSource) are not
 * available, so the stack creates no knowledge bases there. Bedrock model inference may still work in them
 * (ap-southeast-6, Auckland, has it through cross-Region inference profiles). Remove a region from this list once
 * AWS adds the service there. Checked 2026-11-18: the Bedrock Agents and Knowledge Bases region tables do not
 * list ap-southeast-6, and its Knowledge Bases API returns an internal server error.
 */
export const BEDROCK_KB_UNSUPPORTED_REGIONS: readonly string[] = ['ap-southeast-6'];

export const DATABASE_CONSTANTS = {
  PORT: 5432,
  PASSWORD_LENGTH: 64,
  DEFAULT_DATABASE_NAME: 'takserver',
  USERNAME: 'tak'
} as const;

export const TAK_SERVER_PORTS = {
  HTTPS: 443,
  COT_TCP: 8089,
  API_ADMIN: 8443,
  WEBTAK_ADMIN: 8446,
  FEDERATION: 9001,
} as const;

/**
 * Apache Ignite ports of the TAK Server cluster (#8). TAK probes `igniteNonMulticastDiscoveryPortCount` (100) discovery ports per
 * address, and every TAK JVM in a task is its own Ignite node that takes the next communication port from 47100, so the security
 * groups allow the whole ranges: a probe to a port a group drops (instead of refusing) hangs a join for minutes.
 */
export const IGNITE_PORTS = {
  DISCOVERY: 47500,
  COMMUNICATION: 47100,
  /** Number of ports above each base port that TAK probes and binds */
  RANGE: 100,
  /** Thin client connector, used by the ECS health check of the Ignite task only */
  CLIENT_CONNECTOR: 10800,
} as const;
export const IGNITE_DEFAULTS = {
  DESIRED_COUNT: 2,
  CPU: 1024,
  MEMORY_MIB: 2048,
  /** TAK's own default (`igniteFailureDetectionTimeoutSeconds` in TAKIgniteConfig.xsd) */
  FAILURE_DETECTION_TIMEOUT_SECONDS: 600,
  /** `tak-profile` attribute of the servers; TAK 5.9 places two replicated caches on nodes with profile messaging or api */
  TAK_PROFILE: 'messaging',
} as const;
export const EFS_CONSTANTS = {
  PORT: 2049
} as const;