/**
 * Dynamic context override utilities
 * Simplified flat parameter system for command-line context overrides
 */

import * as cdk from 'aws-cdk-lib';
import { ContextEnvironmentConfig } from '../stack-config';
import { validateEnvironmentLabel } from './pki-names';

export function applyContextOverrides(
  app: cdk.App, 
  baseConfig: ContextEnvironmentConfig
): ContextEnvironmentConfig {
  const topLevelOverrides = {
    stackName: app.node.tryGetContext('stackName'),
  };

  return {
    ...baseConfig,
    ...Object.fromEntries(Object.entries(topLevelOverrides).filter(([_, v]) => v !== undefined)),
    database: {
      ...baseConfig.database,
      instanceClass: app.node.tryGetContext('instanceClass') ?? baseConfig.database.instanceClass,
      instanceCount: parseContextNumber(app.node.tryGetContext('instanceCount')) ?? baseConfig.database.instanceCount,
      engineVersion: app.node.tryGetContext('engineVersion') ?? baseConfig.database.engineVersion,
      allocatedStorage: parseContextNumber(app.node.tryGetContext('allocatedStorage')) ?? baseConfig.database.allocatedStorage,
      maxAllocatedStorage: parseContextNumber(app.node.tryGetContext('maxAllocatedStorage')) ?? baseConfig.database.maxAllocatedStorage,
      enablePerformanceInsights: parseContextBoolean(app.node.tryGetContext('enablePerformanceInsights')) ?? baseConfig.database.enablePerformanceInsights,
      monitoringInterval: parseContextNumber(app.node.tryGetContext('monitoringInterval')) ?? baseConfig.database.monitoringInterval,
      backupRetentionDays: parseContextNumber(app.node.tryGetContext('backupRetentionDays')) ?? baseConfig.database.backupRetentionDays,
      deleteProtection: parseContextBoolean(app.node.tryGetContext('deleteProtection')) ?? baseConfig.database.deleteProtection,
      enableCloudWatchLogs: parseContextBoolean(app.node.tryGetContext('enableCloudWatchLogs')) ?? baseConfig.database.enableCloudWatchLogs,
      ioOptimized: parseContextBoolean(app.node.tryGetContext('ioOptimized')) ?? baseConfig.database.ioOptimized,
    },
    ecs: {
      ...baseConfig.ecs,
      taskCpu: parseContextNumber(app.node.tryGetContext('taskCpu')) ?? baseConfig.ecs.taskCpu,
      taskMemory: parseContextNumber(app.node.tryGetContext('taskMemory')) ?? baseConfig.ecs.taskMemory,
      desiredCount: parseContextNumber(app.node.tryGetContext('desiredCount')) ?? baseConfig.ecs.desiredCount,
      enableDetailedLogging: parseContextBoolean(app.node.tryGetContext('enableDetailedLogging')) ?? baseConfig.ecs.enableDetailedLogging,
      enableEcsExec: parseContextBoolean(app.node.tryGetContext('enableEcsExec')) ?? baseConfig.ecs.enableEcsExec,
    },
    takserver: {
      ...baseConfig.takserver,
      hostname: app.node.tryGetContext('hostname') ?? baseConfig.takserver.hostname,
      servicename: app.node.tryGetContext('servicename') ?? baseConfig.takserver.servicename,
      branding: app.node.tryGetContext('branding') ?? baseConfig.takserver.branding,
      version: app.node.tryGetContext('version') ?? baseConfig.takserver.version,
      useS3TAKServerConfigFile: parseContextBoolean(app.node.tryGetContext('useS3TAKServerConfigFile')) ?? baseConfig.takserver.useS3TAKServerConfigFile,
      letsEncryptMode: app.node.tryGetContext('letsEncryptMode') ?? baseConfig.takserver.letsEncryptMode,
      letsEncryptEmail: app.node.tryGetContext('letsEncryptEmail') ?? baseConfig.takserver.letsEncryptEmail,
      enableFederation: parseContextBoolean(app.node.tryGetContext('enableFederation')) ?? baseConfig.takserver.enableFederation,
      enableCloudWatchMetrics: parseContextBoolean(app.node.tryGetContext('enableCloudWatchMetrics')) ?? baseConfig.takserver.enableCloudWatchMetrics,
      updateServerContent: {
        ...baseConfig.takserver.updateServerContent,
        enabled: parseContextBoolean(app.node.tryGetContext('updateServerContentEnabled')) ?? baseConfig.takserver.updateServerContent?.enabled,
      },
      cloudtakOidc: {
        ...baseConfig.takserver.cloudtakOidc,
        enabled: parseContextBoolean(app.node.tryGetContext('cloudtakOidcEnabled')) ?? baseConfig.takserver.cloudtakOidc?.enabled,
      },
    },
    ecr: {
      ...baseConfig.ecr,
      imageRetentionCount: parseContextNumber(app.node.tryGetContext('imageRetentionCount')) ?? baseConfig.ecr.imageRetentionCount,
      scanOnPush: parseContextBoolean(app.node.tryGetContext('scanOnPush')) ?? baseConfig.ecr.scanOnPush,
    },
    general: {
      ...baseConfig.general,
      removalPolicy: app.node.tryGetContext('removalPolicy') || baseConfig.general.removalPolicy,
      enableDetailedLogging: parseContextBoolean(app.node.tryGetContext('enableDetailedLogging')) ?? baseConfig.general.enableDetailedLogging,
      enableContainerInsights: parseContextBoolean(app.node.tryGetContext('enableContainerInsights')) ?? baseConfig.general.enableContainerInsights,
    },
    docker: {
      ...baseConfig.docker,
      takImageTag: app.node.tryGetContext('takImageTag') ?? baseConfig.docker?.takImageTag,
    },
    cluster: applyClusterOverrides(app, baseConfig.cluster),
    alerting: applyAlertingOverrides(app, baseConfig.alerting),
    pki: applyPkiOverrides(app, baseConfig.pki, app.node.tryGetContext('stackName') ?? baseConfig.stackName),
  };
}

/**
 * The stack name as the PKI environment label, when it is a valid label. Only matters when the PKI is enabled;
 * an invalid name then needs an explicit pkiEnvironmentLabel.
 */
function defaultEnvironmentLabel(stackName: string | undefined, enabled: boolean): string | undefined {
  if (!enabled || !stackName) return undefined;
  try {
    validateEnvironmentLabel(stackName);
  } catch {
    throw new Error(`The stack name "${stackName}" cannot be the PKI environment label (1-24 letters, digits, spaces or hyphens): set --context pkiEnvironmentLabel=<label> or pki.kmsCa.environmentLabel`);
  }
  return stackName;
}
/** `--context alertingTopicArn=<arn>` overrides `alerting.topicArn`. Unset everywhere leaves it unset: alarms notify nobody. */
function applyAlertingOverrides(app: cdk.App, base: ContextEnvironmentConfig['alerting']): ContextEnvironmentConfig['alerting'] {
  const topicArn = app.node.tryGetContext('alertingTopicArn') ?? base?.topicArn;
  if (topicArn === undefined || topicArn === '') {
    return base;
  }
  return { ...base, topicArn: String(topicArn) };
}
/**
 * Cluster overrides (#6, #8): `--context clusterEnabled=true|false`, `igniteDesiredCount`, `igniteCpu`, `igniteMemoryMiB`,
 * `igniteDataRegionMiB`, `igniteMetricsLogSeconds`, `igniteFailureDetectionTimeoutSeconds`, `igniteTakProfile`, `natsDesiredCount`, `natsCpu`, `natsMemoryMiB`. Unset everywhere leaves the cluster setting unset (single-node stack).
 */
function applyClusterOverrides(app: cdk.App, base: ContextEnvironmentConfig['cluster']): ContextEnvironmentConfig['cluster'] {
  const enabled = parseContextBoolean(app.node.tryGetContext('clusterEnabled'));
  const desiredCount = parseContextNumber(app.node.tryGetContext('igniteDesiredCount'));
  const cpu = parseContextNumber(app.node.tryGetContext('igniteCpu'));
  const memoryMiB = parseContextNumber(app.node.tryGetContext('igniteMemoryMiB'));
  const dataRegionMiB = parseContextNumber(app.node.tryGetContext('igniteDataRegionMiB'));
  const metricsLogSeconds = parseContextNumber(app.node.tryGetContext('igniteMetricsLogSeconds'));
  const failureDetectionTimeoutSeconds = parseContextNumber(app.node.tryGetContext('igniteFailureDetectionTimeoutSeconds'));
  const takProfile = app.node.tryGetContext('igniteTakProfile');
  const natsDesiredCount = parseContextNumber(app.node.tryGetContext('natsDesiredCount'));
  const natsCpu = parseContextNumber(app.node.tryGetContext('natsCpu'));
  const natsMemoryMiB = parseContextNumber(app.node.tryGetContext('natsMemoryMiB'));
  const k8sApi = parseContextBoolean(app.node.tryGetContext('clusterK8sApi'));
  if (!base && k8sApi === undefined && enabled === undefined && desiredCount === undefined && cpu === undefined && memoryMiB === undefined &&
      dataRegionMiB === undefined && metricsLogSeconds === undefined && failureDetectionTimeoutSeconds === undefined && takProfile === undefined && natsDesiredCount === undefined &&
      natsCpu === undefined && natsMemoryMiB === undefined) {
    return undefined;
  }
  return {
    ...base,
    enabled: enabled ?? base?.enabled ?? false,
    ignite: {
      ...base?.ignite,
      ...(desiredCount !== undefined ? { desiredCount } : {}),
      ...(cpu !== undefined ? { cpu } : {}),
      ...(memoryMiB !== undefined ? { memoryMiB } : {}),
      ...(dataRegionMiB !== undefined ? { dataRegionMiB } : {}),
      ...(metricsLogSeconds !== undefined ? { metricsLogSeconds } : {}),
      ...(failureDetectionTimeoutSeconds !== undefined ? { failureDetectionTimeoutSeconds } : {}),
      ...(takProfile !== undefined ? { takProfile: String(takProfile) } : {}),
    },
    nats: {
      ...base?.nats,
      ...(natsDesiredCount !== undefined ? { desiredCount: natsDesiredCount } : {}),
      ...(natsCpu !== undefined ? { cpu: natsCpu } : {}),
      ...(natsMemoryMiB !== undefined ? { memoryMiB: natsMemoryMiB } : {}),
    },
    ...(k8sApi !== undefined ? { k8sApi: { enabled: k8sApi } } : {}),
  };
}
/**
 * Root CA / Intermediate CA keys in KMS (#136) and the first-boot PKI. cdk.json turns it on for the dev-test and
 * prod profiles; `--context pkiKmsCaEnabled=false` keeps a stack on the old PKI. The environment label defaults to
 * the stack name. Stays undefined when neither the config nor the command line mentions it.
 */
function applyPkiOverrides(app: cdk.App, base: ContextEnvironmentConfig['pki'], stackName: string): ContextEnvironmentConfig['pki'] {
  const enabled = parseContextBoolean(app.node.tryGetContext('pkiKmsCaEnabled'));
  const environmentLabel = app.node.tryGetContext('pkiEnvironmentLabel');
  const rootCaNumbers = parseContextNumberList(app.node.tryGetContext('pkiRootCaNumbers'));
  const intermediateCaNumbers = parseContextNumberList(app.node.tryGetContext('pkiIntermediateCaNumbers'));
  const enrollmentCaKms = parseContextBoolean(app.node.tryGetContext('pkiEnrollmentCaKms'));
  const enrollmentCaNumbers = parseContextNumberList(app.node.tryGetContext('pkiEnrollmentCaNumbers'));
  const enrollmentOcsp = parseContextBoolean(app.node.tryGetContext('pkiEnrollmentOcsp'));
  const alertEmail = app.node.tryGetContext('pkiAlertEmail');
  const infoEmail = app.node.tryGetContext('pkiInfoEmail');
  const p12Profile = app.node.tryGetContext('pkiP12Profile');
  const rotationDays = {
    clientCertDays: parseContextNumber(app.node.tryGetContext('pkiClientCertDays')),
    bufferDays: parseContextNumber(app.node.tryGetContext('pkiRotationBufferDays')),
    enrollmentCaRotationDays: parseContextNumber(app.node.tryGetContext('pkiEnrollmentCaRotationDays')),
  };
  const rotationApproval = parseContextList(app.node.tryGetContext('pkiRotationRequireApproval'));
  const rotationOverridden = Object.values(rotationDays).some(v => v !== undefined) || rotationApproval !== undefined;
  const days = {
    rootDays: parseContextNumber(app.node.tryGetContext('pkiRootDays')),
    intermediateDays: parseContextNumber(app.node.tryGetContext('pkiIntermediateDays')),
    enrollmentCaDays: parseContextNumber(app.node.tryGetContext('pkiEnrollmentCaDays')),
    serverCertDays: parseContextNumber(app.node.tryGetContext('pkiServerCertDays')),
    adminCertDays: parseContextNumber(app.node.tryGetContext('pkiAdminCertDays')),
    serverCertRenewDays: parseContextNumber(app.node.tryGetContext('pkiServerCertRenewDays')),
    adminCertRenewDays: parseContextNumber(app.node.tryGetContext('pkiAdminCertRenewDays')),
    adminCertGraceDays: parseContextNumber(app.node.tryGetContext('pkiAdminCertGraceDays')),
  };
  const daysOverridden = Object.values(days).some(v => v !== undefined);
  const overridden = [enabled, environmentLabel, rootCaNumbers, intermediateCaNumbers, enrollmentCaKms, enrollmentCaNumbers, enrollmentOcsp, alertEmail, infoEmail, p12Profile].some(v => v !== undefined) || daysOverridden || rotationOverridden;
  if (!base?.kmsCa && !overridden) return base;
  const kmsCa = base?.kmsCa;
  const merged = {
    enabled: enabled ?? kmsCa?.enabled ?? false,
    environmentLabel: environmentLabel ?? kmsCa?.environmentLabel ?? defaultEnvironmentLabel(stackName, enabled ?? kmsCa?.enabled ?? false),
    rootCaNumbers: rootCaNumbers ?? kmsCa?.rootCaNumbers,
    intermediateCaNumbers: intermediateCaNumbers ?? kmsCa?.intermediateCaNumbers,
    enrollmentCaKms: enrollmentCaKms ?? kmsCa?.enrollmentCaKms,
    enrollmentCaNumbers: enrollmentCaNumbers ?? kmsCa?.enrollmentCaNumbers,
    enrollmentOcsp: enrollmentOcsp ?? kmsCa?.enrollmentOcsp,
    alertEmail: alertEmail ?? kmsCa?.alertEmail,
    infoEmail: infoEmail ?? kmsCa?.infoEmail,
    p12Profile: p12Profile ?? kmsCa?.p12Profile,
    rotation: rotationOverridden || kmsCa?.rotation
      ? {
        ...kmsCa?.rotation,
        ...Object.fromEntries(Object.entries(rotationDays).filter(([, v]) => v !== undefined)),
        ...(rotationApproval !== undefined ? { requireApproval: rotationApproval } : {}),
      }
      : undefined,
    validity: daysOverridden || kmsCa?.validity
      ? { ...kmsCa?.validity, ...Object.fromEntries(Object.entries(days).filter(([, v]) => v !== undefined)) }
      : undefined,
  };
  if (merged.enabled && !merged.environmentLabel) {
    throw new Error('pki.kmsCa is enabled but has no environmentLabel (set pki.kmsCa.environmentLabel or --context pkiEnvironmentLabel=<label>)');
  }
  return { ...base, kmsCa: merged as NonNullable<ContextEnvironmentConfig['pki']>['kmsCa'] };
}

/**
 * Parse a comma-separated list of numbers (for example `1,2`). Anything that is not a number is
 * an error rather than silently dropped.
 */
function parseContextNumberList(value: any): number[] | undefined {
  const items = parseContextList(value);
  if (items === undefined) return undefined;
  return items.map(item => {
    const n = Number(item);
    if (!Number.isInteger(n)) throw new Error(`Invalid number '${item}' in context list '${value}'`);
    return n;
  });
}

/**
 * Parse a comma-separated context value (for example `nema-cdem,nzdf`) into a list.
 * An empty string is an explicit empty list, so a deployment can switch the list off.
 */
function parseContextList(value: any): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.map(String);
  return String(value).split(',').map(v => v.trim()).filter(v => v.length > 0);
}

/**
 * Parse context value to number, handling string inputs from CLI
 */
function parseContextNumber(value: any): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = typeof value === 'string' ? parseInt(value, 10) : value;
  return isNaN(parsed) ? undefined : parsed;
}

/**
 * Parse context value to boolean, handling string inputs from CLI
 */
function parseContextBoolean(value: any): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return value.toLowerCase() === 'true';
  }
  return undefined;
}
