/**
 * Secrets Manager Construct - TAK Server secrets configuration
 */
import { Construct } from 'constructs';
import {
  aws_secretsmanager as secretsmanager,
  aws_kms as kms,
  Stack,
  RemovalPolicy
} from 'aws-cdk-lib';
import type { ContextEnvironmentConfig } from '../stack-config';

/**
 * Properties for the Secrets Manager construct
 */
export interface SecretsManagerProps {
  /**
   * Environment type ('prod' | 'dev-test')
   */
  environment: 'prod' | 'dev-test';

  /**
   * Context-based environment configuration (direct from cdk.json)
   */
  contextConfig: ContextEnvironmentConfig;

  /**
   * KMS key for secrets encryption
   */
  kmsKey: kms.IKey;
}

/**
 * CDK construct for TAK Server secrets management
 */
export class TakSecretsManager extends Construct {
  /**
   * TAK admin certificate (p12) secret
   */
  public readonly adminCertificate: secretsmanager.Secret;

  /**
   * Federate Certificate Authority (PEM) secret
   */
  public readonly federateCACertificate: secretsmanager.Secret;
  /**
   * Passphrase of the TAK Server keystores (A-12): per stack, random, letters and digits. Only with the first-boot PKI
   * (`pki.kmsCa.enabled`); a stack without it keeps the PKI of the TAK Server scripts and its default passphrase.
   */
  public readonly keystorePassphrase?: secretsmanager.Secret;

  /**
   * WebTAK OIDC client secret (optional)
   */
  public readonly webTakOidcClientSecret?: secretsmanager.Secret;
  /**
   * Client secret of CloudTAK's Authentik OIDC provider. Generated here (TAK Server is deployed before CloudTAK); CloudTAK
   * sets it on its provider and uses it for its own login. Always created and exported for CloudTAK. TAK Server reads it only
   * for a discovery entry, which exists only on a stack without WebTAK OIDC (`takserver.cloudtakOidc.enabled`).
   */
  public readonly cloudtakOidcClientSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: SecretsManagerProps) {
    super(scope, id);

    const stackName = Stack.of(this).stackName;
    const removalPolicy = props.contextConfig.general.removalPolicy === 'RETAIN' ? 
      RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    // Create TAK admin certificate secret (following migration guide pattern)
    this.adminCertificate = new secretsmanager.Secret(this, 'AdminCertificate', {
      secretName: `${stackName}/TAK-Server/Admin-Cert`,
      description: `TAK Server Admin key (p12)`,
      encryptionKey: props.kmsKey,
      removalPolicy: removalPolicy
    });
    
    // Create Federate CA certificate secret (PEM format)
    this.federateCACertificate = new secretsmanager.Secret(this, 'FederateCACertificate', {
      secretName: `${stackName}/TAK-Server/FederateCA`,
      description: `Federate Certificate Authority (pem)`,
      encryptionKey: props.kmsKey,
      removalPolicy: removalPolicy
    });

    // The passphrase of the JKS and PKCS#12 files of the first-boot PKI. RETAIN, and no rotation: the files on the EFS are
    // protected with this value, so a new value (a replaced secret, or Secrets Manager rotation) makes the next start fail
    // closed (restore of the keystores) until the PKI is rebuilt. CloudTAK and TAKTeamManager read it for admin.p12.
    if (props.contextConfig.pki?.kmsCa?.enabled) {
      this.keystorePassphrase = new secretsmanager.Secret(this, 'KeystorePassphrase', {
        secretName: `${stackName}/TAK-Server/Keystore-Pass`,
        description: 'Passphrase of the TAK Server keystores and of admin.p12 (letters and digits)',
        encryptionKey: props.kmsKey,
        generateSecretString: {
          passwordLength: 32,
          excludePunctuation: true,
          includeSpace: false
        },
        removalPolicy: RemovalPolicy.RETAIN
      });
    }
    // CloudTAK OIDC client secret (letters and digits only: it goes into an XML attribute). Rotation: change the value here and
    // deploy CloudTAK, which sets it on the Authentik provider; then restart TAK Server.
    this.cloudtakOidcClientSecret = new secretsmanager.Secret(this, 'CloudTakOidcClientSecret', {
      secretName: `${stackName}/TAK-Server/CloudTAK-OIDC-Client-Secret`,
      description: 'Client secret of the CloudTAK OIDC provider in Authentik (set by CloudTAK, trusted by TAK Server)',
      encryptionKey: props.kmsKey,
      generateSecretString: {
        passwordLength: 64,
        excludePunctuation: true,
        includeSpace: false
      },
      removalPolicy: removalPolicy
    });
    // Create WebTAK OIDC client secret if OIDC is enabled
    if (props.contextConfig.webtak?.enableOidc) {
      this.webTakOidcClientSecret = new secretsmanager.Secret(this, 'WebTakOidcClientSecret', {
        secretName: `${stackName}/TAK-Server/WebTAK-OIDC-Client-Secret`,
        description: `WebTAK OIDC Client Secret`,
        encryptionKey: props.kmsKey,
        removalPolicy: removalPolicy
      });
    }
  }
}