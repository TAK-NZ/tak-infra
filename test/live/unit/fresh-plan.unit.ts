import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { parseTarget } from '../lib/targets.ts';
import { deployEnv, residueScript, TAKSERVER_ENV, targetFor, takInfraContext, validateStack, zoneName, type Plan } from '../fresh/plan.ts';

const single: Plan = { stack: 'Fresh1', mode: 'single', takInfraRef: 'main', adminEmail: 'admin@tak.nz' };
const cluster: Plan = { ...single, mode: 'cluster', takInfraRef: 'pull/123/head' };

describe('fresh plan', () => {
    it('accepts one-off stack names and refuses the names of existing environments', () => {
        validateStack('Fresh1');
        for (const bad of ['Demo', 'Akl', 'Test', 'Prod', 'fresh', 'Fresh-1', 'F', 'Toolongstack1']) assert.throws(() => validateStack(bad), bad);
    });
    it('puts the stack in its own sub-zone of the Dev zone', () => {
        assert.equal(zoneName(single), 'fresh1.dev.tak.nz');
    });
    it('makes a target file that the allow-list accepts', () => {
        const t = parseTarget(JSON.parse(JSON.stringify(targetFor(single))));
        assert.equal(t.name, 'fresh-fresh1');
        assert.equal(t.host, 'tak.fresh1.dev.tak.nz');
        assert.equal(t.configBucket, 'tak-fresh1-baseinfra-ap-southeast-2-814704514736-config');
        assert.equal(t.awsRegion, 'ap-southeast-2');
        assert.deepEqual(t.ecs.services, ['TAK-Fresh1-TakInfra-TakServer']);
    });
    it('adds the control service of a cluster to the target', () => {
        assert.deepEqual(targetFor(cluster).ecs.services, ['TAK-Fresh1-TakInfra-TakServer', 'TAK-Fresh1-TakInfra-TakControl']);
    });
    it('keeps the PKI label apart from Dev and adds the cluster flags only for a cluster', () => {
        assert.match(takInfraContext(single), /pkiEnvironmentLabel=Fresh1/);
        assert.doesNotMatch(takInfraContext(single), /clusterEnabled/);
        assert.match(takInfraContext(cluster), /clusterEnabled=true.*clusterK8sApi=true.*desiredCount=2/);
    });
    it('builds the tak-deploy environment: no CloudTAK, staging certificates, the requested tak-infra ref', () => {
        const env = deployEnv(cluster);
        assert.equal(env.TAK_DEPLOY_STACK_NAME, 'Fresh1');
        assert.equal(env.TAK_DEPLOY_DEPLOY_CLOUDTAK, 'false');
        assert.equal(env.TAK_DEPLOY_LETS_ENCRYPT_MODE, 'staging');
        assert.equal(env.TAK_DEPLOY_TAK_INFRA_REF, 'pull/123/head');
        assert.equal(env.TAK_DEPLOY_R53_ZONE_NAME, 'fresh1.dev.tak.nz');
        assert.equal(deployEnv(single).TAK_DEPLOY_BASE_INFRA_REF, undefined);
    });
    it('refuses a target in the region of the Dev stack, and honours another region in the plan', () => {
        assert.throws(() => parseTarget(JSON.parse(JSON.stringify(targetFor({ ...single, region: 'ap-southeast-6' })))), /region/);
        assert.equal(deployEnv({ ...single, region: 'us-west-2' }).TAK_DEPLOY_REGION, 'us-west-2');
        assert.equal(deployEnv(single).TAK_DEPLOY_REGION, 'ap-southeast-2');
    });
    it('makes a clean-up script that names only this stack and is valid bash', () => {
        const text = residueScript(single);
        assert.match(text, /TAK-Fresh1-/);
        assert.match(text, /Fresh1 Enrollment CA keystore/);
        assert.match(text, /\(TAK-Fresh1-TakInfra\)/);
        assert.match(text, /tak-fresh1-baseinfra-cloudtraillogsbucket/);
        assert.doesNotMatch(text, /TAK-Demo|Fresh2/);
        assert.match(text, /AWS_REGION=ap-southeast-2/);
        assert.match(text, /814704514736/);
        const syntax = spawnSync('bash', ['-n'], { input: text, encoding: 'utf8' });
        assert.equal(syntax.status, 0, syntax.stderr);
    });
    it('keeps the zone unless asked, and deletes it with the parent NS record when asked', () => {
        assert.doesNotMatch(residueScript(single), /delete-hosted-zone/);
        const withZone = residueScript(single, { deleteZone: true });
        assert.match(withZone, /delete-hosted-zone/);
        assert.match(withZone, /fresh1\.dev\.tak\.nz/);
        assert.equal(spawnSync('bash', ['-n'], { input: withZone, encoding: 'utf8' }).status, 0);
    });
    it('has the three TAK settings of Test and Dev as env file content', () => {
        const lines = TAKSERVER_ENV.split('\n').filter((l) => l && !l.startsWith('#'));
        assert.deepEqual(lines, [
            'TAKSERVER_CoreConfig_Auth_X509useGroupCache=true',
            'TAKSERVER_CoreConfig_Auth_X509useGroupCacheDefaultActive=true',
            'TAKSERVER_CoreConfig_Auth_LDAP_AdminGroup=ServerAdmin',
        ]);
    });
    it('refuses to make a clean-up script for the name of an existing environment', () => {
        assert.throws(() => residueScript({ ...single, stack: 'Demo' }), /existing environment/);
    });
});
