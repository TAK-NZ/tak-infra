/**
 * Test users: enrolment through the LDAP route of port 8446, the groups a certificate sees, a change of
 * membership, what a non-admin may not do, and CoT routing by group. The users are Authentik service
 * accounts made for the run (names `zz-scenario-<run>-...`) and deleted afterwards. tak-infra#146.
 */
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { Authentik, type AkGroup } from '../lib/authentik.ts';
import { getContext, GROUP_PROPAGATION_MS, type Context, type TestUser } from '../lib/context.ts';
import { enrollUser, EnrollmentRefused } from '../lib/enrollment.ts';
import { staysFalse } from '../lib/wait.ts';

const pemBlocks = (pem: string): string[] => pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];

describe('users', () => {
    let ctx: Context;
    let g1: AkGroup;
    let g2: AkGroup;
    let g3: AkGroup;
    let userA: TestUser; // groups g1, g2
    let userB: TestUser; // group g1
    let userC: TestUser; // group g3
    let userD: TestUser; // group g3 at first, moved to g2 by the membership scenario

    before(async () => {
        ctx = await getContext();
        [g1, g2, g3] = [await ctx.group('one'), await ctx.group('two'), await ctx.group('three')];
        userA = await ctx.createUser('a', ['one', 'two']);
        userB = await ctx.createUser('b', ['one']);
        userC = await ctx.createUser('c', ['three']);
        userD = await ctx.createUser('d', ['three']);
        // TAK Server learns of the groups when the LDAP outpost refreshes (every 5 minutes), so wait once for all users
        await Promise.all([
            ctx.waitForGroups(userA, [ctx.takGroup(g1), ctx.takGroup(g2)]),
            ctx.waitForGroups(userB, [ctx.takGroup(g1)]),
            ctx.waitForGroups(userC, [ctx.takGroup(g3)]),
            ctx.waitForGroups(userD, [ctx.takGroup(g3)]),
        ]);
    }, { timeout: GROUP_PROPAGATION_MS + 120_000 });
    after(async () => {
        await ctx.close();
    });

    it('enrolment: the certificate has the user name, a chain and a validity that has started', () => {
        const blocks = pemBlocks(userA.identity.cert);
        assert.ok(blocks.length >= 3, `expected the certificate and at least two CA certificates, got ${blocks.length}`);
        const leaf = new X509Certificate(blocks[0]);
        assert.match(leaf.subject, new RegExp(`CN=${userA.name}\\b`));
        assert.ok(new Date(leaf.validFrom) <= new Date(), `not valid yet: ${leaf.validFrom}`);
        assert.ok(new Date(leaf.validTo) > new Date(Date.now() + 30 * 86_400_000), `valid for less than 30 days: ${leaf.validTo}`);
    });

    it('enrolment: the certificate is signed by the first CA of the chain, and the chain links up', () => {
        const [leaf, ...cas] = pemBlocks(userA.identity.cert).map((b) => new X509Certificate(b));
        assert.match(cas[0].subject, /Enrollment CA/, `first CA is ${cas[0].subject}`);
        assert.ok(leaf.checkIssued(cas[0]) && leaf.verify(cas[0].publicKey), 'the user certificate is not signed by the first CA');
        for (let i = 0; i < cas.length - 1; i++) {
            assert.ok(cas[i].verify(cas[i + 1].publicKey), `CA ${i} is not signed by CA ${i + 1}`);
        }
    });

    it('enrolment: a wrong password is refused and no certificate is issued', async () => {
        await assert.rejects(
            enrollUser(ctx.target, userA.name, `${userA.password}-wrong`),
            (e: unknown) => e instanceof EnrollmentRefused && e.status !== 200,
        );
    });

    it('enrolment: a user that does not exist is refused', async () => {
        await assert.rejects(
            enrollUser(ctx.target, `${userA.name}-nobody`, Authentik.newPassword()),
            (e: unknown) => e instanceof EnrollmentRefused,
        );
    });

    it('groups: each user sees exactly the groups it is in', async () => {
        assert.deepEqual(await ctx.groupsSeenBy(userA), [ctx.takGroup(g1), ctx.takGroup(g2)].sort());
        assert.deepEqual(await ctx.groupsSeenBy(userB), [ctx.takGroup(g1)]);
        assert.deepEqual(await ctx.groupsSeenBy(userC), [ctx.takGroup(g3)]);
    });

    it('groups: moving a user from one group to another changes what its certificate sees', { timeout: GROUP_PROPAGATION_MS + 60_000 }, async () => {
        // add and remove in one step, then wait once for the LDAP outpost to refresh
        await ctx.addToGroup(userD, g2);
        await ctx.removeFromGroup(userD, g3);
        await ctx.waitForGroups(userD, [ctx.takGroup(g2)]);
    });

    it('authorisation: a user without the admin role is refused the admin calls', async () => {
        const r = await ctx.restAs(userA);
        const isAdmin = await r.raw('GET', '/Marti/api/util/isAdmin');
        assert.equal(isAdmin.status, 403, `isAdmin answered ${isAdmin.status}: ${isAdmin.text.slice(0, 80)}`);
        const certs = await r.raw('GET', '/Marti/api/certadmin/cert');
        assert.equal(certs.status, 403, `certadmin answered ${certs.status}`);
        const config = await r.raw('GET', '/Marti/api/security/config');
        assert.notEqual(config.status, 200, 'a non-admin read the security config');
    });

    it('CoT routing: a position report reaches a user in the same group and not a user in another group', async () => {
        const [a, b, c] = [await ctx.connectCot('route-a', userA.identity), await ctx.connectCot('route-b', userB.identity), await ctx.connectCot('route-c', userC.identity)];
        const uid = ctx.uid('route');
        a.sendEvent(uid, { callsign: 'ROUTE' });
        await b.waitFor((m) => m.uid === uid, `the position report ${uid} of a user in the same group`);
        await staysFalse(() => c.has((m) => m.uid === uid), {
            describe: 'a user in another group receives the position report',
            reason: 'CoT reaches a connected client within about a second (updateinterval 1000 ms); B has received it, so waiting 8 s for C is many times that',
            windowMs: 8_000,
        });
    });

    it('cleanup: users and groups made by the suite are deleted from Authentik', async () => {
        const second = await getContext();
        const user = await second.createUser('gone', ['gone']);
        const ak = await second.authentik();
        assert.ok((await ak.listScenarioUsers()).some((u) => u.username === user.name), 'the new user is not listed');
        await second.close();
        assert.ok(!(await ak.listScenarioUsers()).some((u) => u.username === user.name), 'the user is still in Authentik after the cleanup');
        assert.ok(!(await ak.listScenarioGroups()).some((g) => g.name === user.groups[0]?.name), 'the group is still in Authentik after the cleanup');
    });
});
