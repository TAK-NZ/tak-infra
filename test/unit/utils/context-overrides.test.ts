/**
 * Test suite for context overrides utility
 */
import { applyContextOverrides } from '../../../lib/utils/context-overrides';
import { MOCK_CONFIGS } from '../../__fixtures__/mock-configs';

describe('Context Overrides', () => {
  test('should handle CLI context overrides with string values', () => {
    // Simulate CLI context where all values are strings
    const mockApp = {
      node: {
        tryGetContext: (key: string) => {
          const cliValues: Record<string, string> = {
            'backupRetentionDays': '7',
            'instanceCount': '2',
            'enablePerformanceInsights': 'false',
            'deleteProtection': 'true',
            'monitoringInterval': '60'
          };
          return cliValues[key];
        }
      }
    } as any;

    const result = applyContextOverrides(mockApp, MOCK_CONFIGS.DEV_TEST);
    
    expect(typeof result.database.backupRetentionDays).toBe('number');
    expect(result.database.backupRetentionDays).toBe(7);
    expect(typeof result.database.instanceCount).toBe('number');
    expect(result.database.instanceCount).toBe(2);
    expect(typeof result.database.enablePerformanceInsights).toBe('boolean');
    expect(result.database.enablePerformanceInsights).toBe(false);
    expect(typeof result.database.deleteProtection).toBe('boolean');
    expect(result.database.deleteProtection).toBe(true);
    expect(typeof result.database.monitoringInterval).toBe('number');
    expect(result.database.monitoringInterval).toBe(60);
  });

  describe('database.ioOptimized', () => {
    const appWith = (values: Record<string, unknown>) => ({
      node: { tryGetContext: (key: string) => values[key] }
    } as any);

    test('"true" from the CLI turns it on', () => {
      const result = applyContextOverrides(appWith({ ioOptimized: 'true' }), MOCK_CONFIGS.DEV_TEST);
      expect(result.database.ioOptimized).toBe(true);
    });

    test('"false" from the CLI turns it off explicitly (not the same as unset)', () => {
      const result = applyContextOverrides(appWith({ ioOptimized: 'false' }), MOCK_CONFIGS.DEV_TEST);
      expect(result.database.ioOptimized).toBe(false);
    });

    test('no override keeps the base config value', () => {
      const base = { ...MOCK_CONFIGS.DEV_TEST, database: { ...MOCK_CONFIGS.DEV_TEST.database, ioOptimized: true } };
      expect(applyContextOverrides(appWith({}), base).database.ioOptimized).toBe(true);
    });

    test('stays unset when neither the base config nor the CLI sets it (the prod profile case)', () => {
      expect(applyContextOverrides(appWith({}), MOCK_CONFIGS.PROD).database.ioOptimized).toBeUndefined();
    });
  });

  describe('bedrock.knowledgeBases', () => {
    const appWith = (values: Record<string, unknown>) => ({
      node: { tryGetContext: (key: string) => values[key] }
    } as any);
    const withKbs = (knowledgeBases?: string[]) => ({ ...MOCK_CONFIGS.DEV_TEST, bedrock: { knowledgeBases } });

    test('keeps the configured list when there is no override', () => {
      const result = applyContextOverrides(appWith({}), withKbs(['nema-cdem']));
      expect(result.bedrock?.knowledgeBases).toEqual(['nema-cdem']);
    });

    test('a comma-separated override replaces the list (spaces and empty items dropped)', () => {
      const result = applyContextOverrides(appWith({ bedrockKnowledgeBases: 'nema-cdem, nzdf,' }), withKbs(['nema-cdem']));
      expect(result.bedrock?.knowledgeBases).toEqual(['nema-cdem', 'nzdf']);
    });

    test('an empty override switches knowledge bases off', () => {
      const result = applyContextOverrides(appWith({ bedrockKnowledgeBases: '' }), withKbs(['nema-cdem']));
      expect(result.bedrock?.knowledgeBases).toEqual([]);
    });

    test('is unset when neither config nor override sets it', () => {
      const result = applyContextOverrides(appWith({}), MOCK_CONFIGS.DEV_TEST);
      expect(result.bedrock?.knowledgeBases).toBeUndefined();
    });
  });
  describe('the CloudTAK OIDC trust default in cdk.json', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const cdkJson = require('../../../cdk.json');
    test('is on in both profiles: the Demo pipeline deploys the prod profile and then reverts to dev-test, so both must agree', () => {
      for (const profile of ['dev-test', 'prod']) {
        expect(cdkJson.context[profile].takserver.cloudtakOidc.enabled).toBe(true);
      }
    });
  });
  describe('takserver.cloudtakOidc.enabled', () => {
    const appWith = (values: Record<string, unknown>) => ({
      node: { tryGetContext: (key: string) => values[key] }
    } as any);
    const withOidc = (cloudtakOidc?: any) => ({ ...MOCK_CONFIGS.DEV_TEST, takserver: { ...MOCK_CONFIGS.DEV_TEST.takserver, cloudtakOidc } });
    test('keeps the configured value without an override, and the other settings', () => {
      const result = applyContextOverrides(appWith({}), withOidc({ enabled: false, hostname: 'cloud' }));
      expect(result.takserver.cloudtakOidc).toMatchObject({ enabled: false, hostname: 'cloud' });
    });
    test('the context cloudtakOidcEnabled switches it on, as a string from the command line', () => {
      const result = applyContextOverrides(appWith({ cloudtakOidcEnabled: 'true' }), withOidc({ enabled: false, applicationSlug: 'cloudtak' }));
      expect(result.takserver.cloudtakOidc).toMatchObject({ enabled: true, applicationSlug: 'cloudtak' });
    });
    test('unset when neither the config nor the context sets it', () => {
      expect(applyContextOverrides(appWith({}), withOidc()).takserver.cloudtakOidc?.enabled).toBeUndefined();
    });
  });
  describe('pki.kmsCa (#136)', () => {
    const appWith = (ctx: Record<string, string>) => ({ node: { tryGetContext: (k: string) => ctx[k] } }) as any;
    const withKmsCa = (kmsCa?: any) => ({ ...MOCK_CONFIGS.DEV_TEST, pki: kmsCa ? { kmsCa } : undefined });

    test('stays undefined when neither the config nor the command line mention it', () => {
      expect(applyContextOverrides(appWith({}), withKmsCa()).pki).toBeUndefined();
    });

    test('the command line can switch it on', () => {
      const result = applyContextOverrides(appWith({ pkiKmsCaEnabled: 'true', pkiEnvironmentLabel: 'Try' }), withKmsCa());
      expect(result.pki?.kmsCa).toMatchObject({ enabled: true, environmentLabel: 'Try' });
    });

    test('keeps the config values when there are no overrides', () => {
      const base = { enabled: true, environmentLabel: 'Try', rootCaNumbers: [1], intermediateCaNumbers: [1, 2] };
      expect(applyContextOverrides(appWith({}), withKmsCa(base)).pki?.kmsCa).toMatchObject(base);
    });

    test('the command line can add the next generation', () => {
      const base = { enabled: true, environmentLabel: 'Try', intermediateCaNumbers: [1] };
      const result = applyContextOverrides(appWith({ pkiIntermediateCaNumbers: '1, 2' }), withKmsCa(base));
      expect(result.pki?.kmsCa?.intermediateCaNumbers).toEqual([1, 2]);
    });

    test('the Enrollment CA key in KMS follows the PKI (unset) and can be switched off or limited on the command line', () => {
      const base = { enabled: true, environmentLabel: 'Try' };
      expect(applyContextOverrides(appWith({}), withKmsCa(base)).pki?.kmsCa?.enrollmentCaKms).toBeUndefined();
      const numbers = applyContextOverrides(appWith({ pkiEnrollmentCaNumbers: '2, 3' }), withKmsCa(base));
      expect(numbers.pki?.kmsCa).toMatchObject({ enrollmentCaNumbers: [2, 3] });
      expect(applyContextOverrides(appWith({ pkiEnrollmentCaKms: 'false' }), withKmsCa(base)).pki?.kmsCa?.enrollmentCaKms).toBe(false);
      expect(applyContextOverrides(appWith({ pkiEnrollmentCaKms: 'true' }), withKmsCa({ ...base, enrollmentCaKms: false })).pki?.kmsCa?.enrollmentCaKms).toBe(true);
    });
    test('OCSP for the Enrollment CA follows the key in KMS (unset) and can be switched off or on on the command line', () => {
      const base = { enabled: true, environmentLabel: 'Try' };
      expect(applyContextOverrides(appWith({}), withKmsCa(base)).pki?.kmsCa?.enrollmentOcsp).toBeUndefined();
      expect(applyContextOverrides(appWith({ pkiEnrollmentOcsp: 'false' }), withKmsCa(base)).pki?.kmsCa?.enrollmentOcsp).toBe(false);
      expect(applyContextOverrides(appWith({ pkiEnrollmentOcsp: 'true' }), withKmsCa({ ...base, enrollmentOcsp: false })).pki?.kmsCa?.enrollmentOcsp).toBe(true);
    });
    test('the command line can switch it off', () => {
      const base = { enabled: true, environmentLabel: 'Try' };
      expect(applyContextOverrides(appWith({ pkiKmsCaEnabled: 'false' }), withKmsCa(base)).pki?.kmsCa?.enabled).toBe(false);
    });

    test('the command line can set the p12 profile and the validities', () => {
      const base = { enabled: true, environmentLabel: 'Try', validity: { serverCertDays: 300 } };
      const result = applyContextOverrides(appWith({ pkiP12Profile: 'aes256', pkiRootDays: '5000', pkiAdminCertDays: '100' }), withKmsCa(base));
      expect(result.pki?.kmsCa?.p12Profile).toBe('aes256');
      expect(result.pki?.kmsCa?.validity).toEqual({ serverCertDays: 300, rootDays: 5000, adminCertDays: 100 });
    });

    test('the command line can set the server certificate renewal threshold', () => {
      const base = { enabled: true, environmentLabel: 'Try' };
      const result = applyContextOverrides(appWith({ pkiServerCertRenewDays: '45' }), withKmsCa(base));
      expect(result.pki?.kmsCa?.validity).toEqual({ serverCertRenewDays: 45 });
    });
    test('the command line can set the admin certificate renewal threshold and grace period', () => {
      const result = applyContextOverrides(appWith({ pkiAdminCertRenewDays: '45', pkiAdminCertGraceDays: '3' }), withKmsCa({ enabled: true, environmentLabel: 'Try' }));
      expect(result.pki?.kmsCa?.validity).toEqual({ adminCertRenewDays: 45, adminCertGraceDays: 3 });
    });
    test('the command line can set the rotation settings', () => {
      const result = applyContextOverrides(appWith({ pkiRotationBufferDays: '30', pkiEnrollmentCaRotationDays: '300', pkiRotationRequireApproval: 'cut, retire' }), withKmsCa({ enabled: true, environmentLabel: 'Try' }));
      expect(result.pki?.kmsCa?.rotation).toEqual({ bufferDays: 30, enrollmentCaRotationDays: 300, requireApproval: ['cut', 'retire'] });
    });
    test('an empty approval list switches the approval off', () => {
      const result = applyContextOverrides(appWith({ pkiRotationRequireApproval: '' }), withKmsCa({ enabled: true, environmentLabel: 'Try' }));
      expect(result.pki?.kmsCa?.rotation?.requireApproval).toEqual([]);
    });
    test('the command line can set the info email', () => {
      const result = applyContextOverrides(appWith({ pkiInfoEmail: 'info@example.org' }), withKmsCa({ enabled: true, environmentLabel: 'Try' }));
      expect(result.pki?.kmsCa?.infoEmail).toBe('info@example.org');
    });

    test('no validity is created when nothing sets one', () => {
      const result = applyContextOverrides(appWith({}), withKmsCa({ enabled: true, environmentLabel: 'Try' }));
      expect(result.pki?.kmsCa?.validity).toBeUndefined();
    });

    test('enabled without an environment label uses the stack name', () => {
      expect(applyContextOverrides(appWith({ pkiKmsCaEnabled: 'true' }), withKmsCa()).pki?.kmsCa?.environmentLabel).toBe('DevTest');
      expect(applyContextOverrides(appWith({ pkiKmsCaEnabled: 'true', stackName: 'Demo' }), withKmsCa()).pki?.kmsCa?.environmentLabel).toBe('Demo');
    });
    test('an explicit label wins over the stack name', () => {
      const result = applyContextOverrides(appWith({ stackName: 'Demo', pkiEnvironmentLabel: 'Test' }), withKmsCa({ enabled: true }));
      expect(result.pki?.kmsCa?.environmentLabel).toBe('Test');
    });
    test('a stack name that is not a valid label needs an explicit one', () => {
      expect(() => applyContextOverrides(appWith({ pkiKmsCaEnabled: 'true', stackName: 'Demo_Stack' }), withKmsCa()))
        .toThrow(/cannot be the PKI environment label/);
      expect(applyContextOverrides(appWith({ pkiKmsCaEnabled: 'true', stackName: 'Demo_Stack', pkiEnvironmentLabel: 'Demo' }), withKmsCa())
        .pki?.kmsCa?.environmentLabel).toBe('Demo');
    });
    test('an invalid stack name does not matter while the PKI is off', () => {
      const result = applyContextOverrides(appWith({ pkiKmsCaEnabled: 'false', stackName: 'Demo_Stack' }), withKmsCa({ enabled: true }));
      expect(result.pki?.kmsCa?.enabled).toBe(false);
    });

    test('a number list with a non-number is an error', () => {
      expect(() => applyContextOverrides(appWith({ pkiRootCaNumbers: '1,x', pkiEnvironmentLabel: 'Try' }), withKmsCa()))
        .toThrow(/Invalid number 'x'/);
    });
  });
  describe('the PKI default in cdk.json', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cdkContext = require('../../../cdk.json').context;
    const appWith = (ctx: Record<string, string>) => ({ node: { tryGetContext: (k: string) => ctx[k] } }) as any;
    test.each(['dev-test', 'prod'])('%s is on, labelled with its stack name', (profile) => {
      const base = cdkContext[profile];
      const result = applyContextOverrides(appWith({}), base);
      expect(result.pki?.kmsCa).toMatchObject({ enabled: true, environmentLabel: base.stackName });
    });
    test.each(['dev-test', 'prod'])('%s: the label follows --context stackName', (profile) => {
      const result = applyContextOverrides(appWith({ stackName: 'Demo' }), cdkContext[profile]);
      expect(result.pki?.kmsCa).toMatchObject({ enabled: true, environmentLabel: 'Demo' });
    });
    test.each(['dev-test', 'prod'])('%s: Demo CI stays on the old PKI with pkiKmsCaEnabled=false', (profile) => {
      const result = applyContextOverrides(appWith({ stackName: 'Demo', pkiKmsCaEnabled: 'false' }), cdkContext[profile]);
      expect(result.pki?.kmsCa?.enabled).toBe(false);
    });
    test('rotation approvals: none on dev-test, only the Intermediate CA cut on prod (QR code enrolment only)', () => {
      expect(applyContextOverrides(appWith({}), cdkContext['dev-test']).pki?.kmsCa?.rotation?.requireApproval).toEqual([]);
      expect(applyContextOverrides(appWith({}), cdkContext.prod).pki?.kmsCa?.rotation?.requireApproval).toEqual(['cut']);
      // the command line still wins
      expect(applyContextOverrides(appWith({ pkiRotationRequireApproval: 'cut,retire' }), cdkContext.prod).pki?.kmsCa?.rotation?.requireApproval)
        .toEqual(['cut', 'retire']);
    });
    test('the production workflow passes the PKI email variables to the deploy', () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const workflow: string = require('fs').readFileSync(require('path').join(__dirname, '../../../.github/workflows/production-deploy.yml'), 'utf8');
      expect(workflow).toContain('vars.PROD_PKI_ALERT_EMAIL');
      expect(workflow).toContain('vars.PROD_PKI_INFO_EMAIL');
      const deploy = workflow.split('\n').filter(l => /npm run cdk deploy/.test(l));
      expect(deploy).toHaveLength(1);
      expect(deploy[0]).toContain('steps.pki-config.outputs.context');
    });
    test('the Demo workflow switches it off in every CDK command', () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const workflow: string = require('fs').readFileSync(require('path').join(__dirname, '../../../.github/workflows/demo-deploy.yml'), 'utf8');
      const commands = workflow.split('\n').filter(l => /npm run cdk (synth|deploy)/.test(l));
      expect(commands.length).toBeGreaterThanOrEqual(4);
      for (const c of commands) expect(c).toContain('--context pkiKmsCaEnabled=false');
      // the change set check synthesizes the template too
      const validations = workflow.split('\n').filter(l => /validate-changeset\.sh/.test(l));
      expect(validations.length).toBeGreaterThanOrEqual(1);
      for (const c of validations) expect(c).toContain('--context pkiKmsCaEnabled=false');
    });

  });
});

describe('Context Overrides: cluster (#8)', () => {
  const appWith = (values: Record<string, unknown>) => ({ node: { tryGetContext: (key: string) => values[key] } }) as any;
  test('unset everywhere leaves the cluster setting unset (single-node stack)', () => {
    expect(applyContextOverrides(appWith({}), MOCK_CONFIGS.DEV_TEST).cluster).toBeUndefined();
  });
  test('--context clusterEnabled=true switches it on with the default settings', () => {
    const result = applyContextOverrides(appWith({ clusterEnabled: 'true' }), MOCK_CONFIGS.DEV_TEST);
    expect(result.cluster).toEqual({ enabled: true, ignite: {} });
  });
  test('the Ignite settings are numbers', () => {
    const result = applyContextOverrides(appWith({
      clusterEnabled: 'true', igniteDesiredCount: '3', igniteCpu: '2048', igniteMemoryMiB: '4096', igniteFailureDetectionTimeoutSeconds: '30', igniteTakProfile: 'messaging'
    }), MOCK_CONFIGS.DEV_TEST);
    expect(result.cluster).toEqual({ enabled: true, ignite: { desiredCount: 3, cpu: 2048, memoryMiB: 4096, failureDetectionTimeoutSeconds: 30, takProfile: 'messaging' } });
  });
  test('false switches off a setting of the configuration', () => {
    const base = { ...MOCK_CONFIGS.DEV_TEST, cluster: { enabled: true, ignite: { desiredCount: 3 } } };
    expect(applyContextOverrides(appWith({ clusterEnabled: 'false' }), base).cluster).toEqual({ enabled: false, ignite: { desiredCount: 3 } });
    expect(applyContextOverrides(appWith({}), base).cluster).toEqual({ enabled: true, ignite: { desiredCount: 3 } });
  });
  test('a setting without clusterEnabled does not switch the cluster on', () => {
    expect(applyContextOverrides(appWith({ igniteDesiredCount: '3' }), MOCK_CONFIGS.DEV_TEST).cluster?.enabled).toBe(false);
  });
});
