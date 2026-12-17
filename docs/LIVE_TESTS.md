# Live scenario tests

Scenario tests that run against a deployed TAK Server and do what CloudTAK and TAK clients do: the REST calls of the `@tak-ps/node-tak` SDK and CoT on the TLS port 8089. They are manual. They are not part of `npm test`, and `cdk-test.yml` does not run them. Run them for a new TAK Server version, after the version is deployed to Dev (AKL), and for a large change to this repository.

The other tests of this repository (`test/unit`, `test/CoreConfig`, `test/KmsCa` and the rest) check code and generated files and never talk to a server. Several incidents (the 5.8 LDAP group lookup returning no groups, the `authRequired` gap, the CoreConfig scrubber, the messaging JVM crash after the SSL change) were visible only through the real protocol. The plan is in tak-infra#145.

## Run

Needs Node.js 24 or later, the AWS CLI, and credentials for the target (profile `syd` for Dev (AKL)).

```bash
cd test/live
npm ci
npm run test:unit                          # tests of the harness itself, no server needed
npm run live -- --target dev-akl           # all scenarios, compared with baseline/dev-akl.json
npm run live -- --target dev-akl --files smoke
npm run live -- --target dev-akl --write-baseline   # record this run as the new baseline
npm run sweep -- --target dev-akl --dry-run         # list leftovers of a failed run
npm run coverage                           # which calls of CloudTAK no scenario makes yet
```

The exit code is 1 when a scenario that passed in the baseline fails now, or when a scenario that is not in the baseline fails. A result file goes to `test/live/results/` (not committed).

## What a run does

1. Loads `targets/<name>.json` and checks it against the allow-list in `lib/allowlist.ts`: name, AWS account, region and host must all match, and a demo or production host name is refused. Dev (AKL) is the only target. A second target is added by a pull request.
2. Checks that the AWS credentials belong to the account of the target.
3. Reads the admin certificate and its passphrase from Secrets Manager into memory. Nothing is written to disk.
4. Records the configuration the run is made against (`lib/capture.ts`): TAK Server version, whether it is a cluster, node ids seen, the security and authentication config from the API, and the settings of the stack: the TAK task environment and the S3 `takserver-config.env`, with secrets replaced by `(redacted)`. The effective CoreConfig is not readable through the REST port, so a value such as `x509useGroupCache` shows up as the setting that was configured, not as the value in effect.
5. Runs the `scenarios/*.scenario.ts` files with `node --test` and writes the result.
6. Compares with the baseline: regressions, new failures, fixes, added and removed scenarios, and the configuration values that differ from the baseline run.

## Coverage of CloudTAK's calls

The aim is that every call CloudTAK makes to TAK Server has a scenario. That is measured, not declared.

- `coverage/cloudtak-calls.json` lists what CloudTAK asks of TAK Server. `npm run coverage:extract -- --cloudtak <path to CloudTAK>` writes it by reading CloudTAK's TypeScript with the type checker, so calls through variables, destructuring and wrappers are found, which a text search misses (a text search found 76 SDK methods; the type checker finds 78). It has three kinds of entries: SDK calls (`Mission.create`), `/Marti/...` paths that CloudTAK's own code calls outside the SDK (ExCheck, packages, enrolment), and the CoT stream connection. It also lists the SDK methods CloudTAK never calls (`sdkUnused`). Re-run it, and review the diff, when CloudTAK or node-tak changes.
- During a run, each scenario process records the SDK methods it calls (the API object is wrapped, `lib/instrument.ts`), the request paths of `ctx.rest.raw`, and the CoT stream connections (`lib/recorder.ts`). `run.ts` merges them into the `coverage` field of the result file, and the baseline keeps the coverage of the baseline run.
- `npm run coverage` compares the two and lists what is missing. It exits 1 while a call has neither a scenario nor an entry in `coverage/excluded.json` (`{ "id": "Mission.access", "reason": "..." }`). An exclusion needs a reason, and an exclusion for something that is not in the manifest any more is reported as stale. `--include-unused` also lists the SDK methods CloudTAK never calls, for the contract checks planned for them.
- "Covered" means a scenario made the call. Whether the scenario asserts the right thing is for review, as with any test.

```
test/live/
  targets/<name>.json       host, ports, AWS profile and region, secret ids (no secrets)
  lib/                      allow-list, target loading, AWS, identity, REST driver, CoT client,
                            waits, names, cleanup, config capture, report and comparison
  scenarios/*.scenario.ts   the scenarios
  unit/*.unit.ts            tests of lib/ (no server)
  coverage/                 what CloudTAK calls (extracted), the exclusions, and the check
  baseline/<name>.json      the recorded run per target; known-failing.json lists expected failures
  run.ts  sweep.ts          entry points
```

The directory has its own `package.json` and lock file, so `npm audit`, `npm ci` and the root `npm test` do not mix with it. The root `tsconfig.json` and Jest configuration exclude `test/live`. `@tak-ps/node-tak` and `@tak-ps/node-cot` are pinned to exact versions; move them when CloudTAK moves, so the suite exercises the client code that CloudTAK runs.

## Test users

A scenario that needs a user other than the admin certificate gets it from the context (`lib/context.ts`):

```ts
const one = await ctx.group('one');                      // Authentik group tak_zz-scenario-<run>-one; TAK shows zz-scenario-<run>-one
const alice = await ctx.createUser('alice', ['one']);    // Authentik service account zz-scenario-<run>-alice, enrolled
const bobRest = await ctx.restAs(bob);                   // REST with the certificate of a user
const cot = await ctx.connectCot('alice', alice.identity);
await ctx.waitForGroups(alice, [ctx.takGroup(one)]);     // wait until TAK Server sees the groups
```

- Users are Authentik service accounts. The LDAP bind flow of auth-infra lets them bind with a standing password, where an ordinary user needs an app password. They are made through the Authentik API with the token from Secrets Manager (`TAK-Demo-AuthInfra/Authentik/Admin-API-Token`), and the code refuses to touch any name that does not start with `zz-scenario-` (users) or `tak_zz-scenario-` (groups).
- Enrolment follows ATAK and CloudTAK: the name entries from `/Marti/api/tls/config` on 8446 with LDAP basic auth, then a request with CN = the user name to `/Marti/api/tls/signClient/v2`. The request is built with Node's crypto module, so the suite does not need the openssl program. The key stays in memory.
- **A group change in Authentik reaches TAK Server only when the LDAP outpost refreshes its cache, every 5 minutes** (it logs `Update providers`; until then TAK Server sees only `__ANON__` for a new user, and a user can even appear to be in the wrong group). This was measured on Dev: seven users made 35 seconds apart all saw their group within 7 seconds of the same refresh. `waitForGroups` therefore waits up to 7 minutes. Make all membership changes first and wait once. Create the users and groups of a file in `before`, so a file pays for one refresh.
- Without that wait a CoT routing check proves nothing: all users are in `__ANON__` and see each other's CoT.
- The cleanup deletes the users and groups from Authentik. The certificates issued to the users are not revoked and expire with their validity. `npm run sweep` removes leftovers of a failed run.
- Enrolment, a wrong password and an unknown user are covered; the OIDC bearer-token enrolment that CloudTAK uses after a web login is not.

## What TAK Server does that a scenario has to know (Data Sync and CoT)

Found while writing the Data Sync scenarios on Dev with TAK Server 5.9-RELEASE-39. Most of these look like failures of the server until they are known.

- **`<marti><dest mission>` needs an announced, subscribed client.** A CoT with a destination mission is added to the mission only when the connection has announced its client uid with a position report (ATAK and CloudTAK do this at once) and that uid is subscribed to the mission or is its creator. Otherwise the CoT is stored and delivered and silently not added. `connectWriter` in `lib/datasync.ts` does the announcement and the subscription.
- **REST add by uid needs `creatorUid`.** `PUT /missions/:name/contents` with `uids` adds the CoT only when the call has `creatorUid`. Without it the call answers 200 and adds nothing. The node-tak SDK call `Mission.attachContents` sends none, so it never adds a uid; CloudTAK uses it only for files by hash. The add by uid is also not immediate (under a second to a few seconds), so check with a wait.
- **Check what a mission holds in `uids[].data`.** The creator's uid is in the mission document anyway. Use a CoT uid that is not the creator's.
- **Roles.** A role can be set only on a mission that was created with a `defaultRole`. The call needs the mission token of the owner (the token of the creator's own subscription), and TAK Server refuses a role below the default role of a mission without a password.
- **Unsubscribe.** `DELETE .../subscription` defaults to `disconnectOnly=true` and keeps the subscription. Pass `disconnectOnly: false` to remove it.
- **The mission list.** `GET /Marti/api/missions` lists only missions with no password and with the default role `MISSION_SUBSCRIBER` unless `passwordProtected=true` or `defaultRole=true` is given. A list that was read while a mission was hidden by its password stayed stale for 366 to 377 seconds after the password was removed, on both nodes. The mission itself is readable at once.
- **The changes feed is squashed by default.** An add that was removed again is folded into the remove. Use `squashed: false` for the full history.
- **A delete task is delivered, the stored CoT stays.** After a `t-x-d-d` the other clients receive the delete, and `/Marti/api/cot/xml/<uid>` and the situational awareness query still return the CoT. Not compared with 5.9-RELEASE-24.
- **A user who is not an admin cannot pass `group=`** when creating a mission; the mission gets the user's groups. The SDK declares a wrong type for `Mission.subscriptions` (the server returns a list of client uids; use `subscribers()` in `lib/datasync.ts`).
- A large CoT (150 KB of remarks) and an unknown element with attributes, nesting and escaped text inside `<detail>` are stored and delivered unchanged.

## Writing a scenario

- File name `<area>.scenario.ts`. The result name is `<area>::<test name>`, so test names must be unique in a file.
- Get what you need from `getContext()` (`lib/context.ts`): the REST driver (`ctx.rest.api` is the node-tak SDK, `ctx.rest.raw` is for exact status codes), `ctx.connectCot(name)` for a CoT client on 8089, `ctx.cleanup.add(...)`, and `ctx.missionName(label)` / `ctx.uid(label)` for names. Call `ctx.close()` in `after`.
- Everything a scenario creates starts with `test-scenario-` (missions) or `zz-scenario-` (CoT uids and users), so `npm run sweep` can find leftovers.
- Never assert right after a call. TAK Server applies Data Sync changes and delivers CoT asynchronously (an add by uid appears in the mission a few seconds after the 200 response). Use `eventually(...)` with a description. A negative check ("must not arrive") uses `staysFalse(...)` with a window and the reason for its length.
- Check a mission's content by parsing `uids[].data` of the mission, with a uid that is not the mission creator's. The creator's uid is in the mission JSON anyway and gives a false pass.
- `GET /Marti/api/missions` hides missions whose default role is not `MISSION_SUBSCRIBER` unless `?defaultRole=true` is given. A user who is not an admin cannot set `group=` when creating a mission.

## Known limits

- Dev (AKL) is a cluster and Test (PDX) is not, and their settings differ (for example `x509useGroupCache`). The report records them so that results are compared only with a baseline from the same setup.
- The suite runs from a machine with AWS access and reaches the TAK Server through its public name. Dev uses a Let's Encrypt staging certificate, so the server certificate is not verified (`serverCertificate: skip-verify`).
- Not covered yet: the OIDC bearer-token enrolment, video, injectors, repeaters, certificate administration and the rest of the file API (#150), and runs against a stack built from nothing (#270). `npm run coverage` shows the current gap. `npm run coverage` shows the current gap.
