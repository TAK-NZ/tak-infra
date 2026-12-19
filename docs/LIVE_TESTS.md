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
- Enrolment, a wrong password and an unknown user are covered, and so is the OIDC bearer-token enrolment that CloudTAK tries after a web login (`api-certificates`, known failing on Dev: the token of the TAK-CloudTAK provider gets a 302 from port 8446, see `baseline/known-failing.json`).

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

## Findings on 5.9-RELEASE-39 from the API area scenarios (files, certificates, ExCheck, admin APIs)

- **The file configuration moved, and node-tak did not follow.** 5.9-RELEASE-24 served the upload size limit at `/files/api/config`. 5.9-RELEASE-39 serves it at `/Marti/api/files/config` (`FileConfigurationApi` and `security-context.xml` differ between the two bundles; the -39 file lists the path as admin only, but a user certificate without the admin role also gets 200 on the REST port, checked on Dev). node-tak 12.43.0 `Files.config()` still asks `/files/api/config` and gets 404. CloudTAK calls it when it checks a TAK Server connection (`stateless/routes/server.ts`), so adding or patching a server in CloudTAK is expected to fail against -39. Known failing in `baseline/known-failing.json`.
- **`DELETE /Marti/sync/delete` answers 403 and the file stays**, for the admin certificate and for a user, with no log line. The cause is TAK Server's own security rule, in the -24 and the -39 bundle alike: `security-context.xml` has `<intercept-url pattern="/Marti/**" method="DELETE" access="ROLE_NONEXISTENT"/>` (comment: "disallow OPTIONS and DELETE for all URLs"), and only a path with its own DELETE rule is let through (`/Marti/api/files/**`, `/Marti/api/missions/**` and others). `/Marti/sync/delete` has a rule without a method, which lets `GET` and `POST` in, and no DELETE rule. `DELETE` and `OPTIONS` on `/Marti/sync/delete` and `/Marti/sync/upload` get 403 before the servlet is reached (no `Allow` header), while `DELETE` on `/Marti/sync/content` reaches its servlet and gets a normal 405. `DeleteServlet` itself handles GET, POST and DELETE. node-tak `Files.delete()` sends the DELETE and CloudTAK's file delete route calls it, so it has probably never worked against this server; `POST /Marti/sync/delete` or `DELETE /Marti/api/files/{hash}` do the job, also for a user without the admin role. Known failing.
- **A revoked certificate stops working.** After `Certificate.revoke`, `Certificate.validate` reports it as revoked, it is in the revoked list, the REST port answers it with a 500 and the CoT port refuses the connection.
- **The password route of node-tak enrols a user** (`TAKAPI.init` with `APIAuthPassword`, then `Credentials.generate()`): the certificate, a chain of two and an RSA key, and the login token has the user name in `sub`. node-tak checks the server certificate, so on Dev (a staging certificate) it needs `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- **ExCheck needs `clientUid` on every call** and answers 400 without it. A template is created with `POST /excheck/template` (`application/xml`), a checklist is started with `POST /excheck/{template}/start` and becomes a Data Sync mission named with its uid (read it by name with a direct call: node-tak takes a UUID-like name for a GUID). A task is created with 201 and changed with 200. A template that was removed is read as a 500.
- **A template stored as a file** goes to `/Marti/sync/upload` with the capitalised parameters CloudTAK sends, is attached to the `exchecktemplates` mission with `PUT .../contents?creatorUid=` and `{"hashes":[...]}`, and is listed by `GET /Marti/api/files/metadata?mission=exchecktemplates`.
- **A request body needs a `Content-Length`.** Node sends a body without one as chunked, and `/Marti/sync/upload` answers a chunked body with a bare 400 and no log line. The harness always sends the length.
- A video connection, an injector (TAK stores the text as `<text/>`), the group list and an update that changes nothing, the KML and KMZ export, the subscription list of connected clients, and the cluster reads (a file, a mission, a contact seen through both nodes) all behave as expected.

## The config JVM of the Control task runs out of heap under mission churn (found by these scenarios)

TAK Server's config JVM (`spring.profiles.active=config`) runs in the Control task of a cluster, and in the single node stack with the others. TAK's `setenv.sh` sizes it at `RAM / 35000` MB, which is **239 MB for the 8 GiB task** (`CONFIG_MAX_HEAP`; this repository patches the messaging and API heaps, not this one). Measured on Dev (AKL), TAK Server 5.9-RELEASE-39, after a forced full GC:

| after | live data in the config JVM |
|---|---|
| a fresh JVM | 80 MB |
| 25 missions created and deleted | 207 MB |
| 25 more missions kept | 239 MB (the whole heap) |

A mission costs about 6 MB, about half when it is created and half when it is deleted, and the memory is not given back. Measured with a class histogram after a full GC, on a fresh Control task each time:

| step | live data |
|---|---|
| fresh JVM | 88 MB |
| 10 missions created | 115 MB |
| the same 10 deleted | 144 MB |
| idle 5, 15 and 30 minutes | 144.3 MB each time |
| 10 more created and deleted | 204 MB |
| a user in one group, 10 created and deleted (twice) | +66 MB and +62 MB |
| 60 plain API calls, 10 missions read, the list read 5 times | no change |

So the growth comes from creating and from deleting missions (not from reading), it is not warm-up (later batches add the same again), it does not depend on the number of groups (Dev has 97, the user had one), and nothing is released in 30 minutes. A cache of soft references would have been cleared before the OutOfMemoryError. A longer run with `CONFIG_MAX_HEAP=1024` (Dev task definition revision with that variable, then reverted) shows no plateau: every batch of 10 missions created and deleted added 64 to 69 MB, from 96 MB to 967 MB over 130 missions, and the 967 MB were still live after 10 idle minutes. A Java Flight Recorder old-object sample (path to GC roots) puts it in Ignite's topology history: `GridDiscoveryManager.discoCacheHist` (each `DiscoCache` holds a map of every cache descriptor) and the partition exchange history. Each mission created and each mission deleted adds 3 `DynamicCacheDescriptor`, 3 `DiscoCache` and 3 `GridDhtPartitionsExchangeFuture` instances, so memory grows with the number of caches times the number of history entries. Why: TAK Server's mission cache resolvers (`MissionCacheResolver`, `MissionLayerCacheResolver`, `MissionChangeCacheResolver`, `MissionCacheResolverGuid`, source 5.7, same behaviour measured on -39) ask the Ignite cache manager for caches named `<mission>`, `<mission>-layers`, `<mission>-changes`, `mg-<guid>` and `mg-<guid>-layers`; the manager creates them on first use, deleting a mission only empties them (`@CacheEvict(allEntries=true)`), and nothing in `takserver-core` destroys a cache. A heap dump of the config JVM shows mission names as cache names. Dev holds about 5,250 caches.

Every Ignite member has the same growth. Class histograms after a full GC, before and after 15 missions created and deleted:

| JVM | before | after | topology history entries |
|---|---|---|---|
| node 1 messaging | 350 MB | 458 MB | 198 to 288 |
| node 1 api | 381 MB | 493 MB | 197 to 287 |
| node 2 messaging | 887 MB | 995 MB | 685 to 775 |
| node 2 api | 931 MB | 1,044 MB | 686 to 776 |
| config (Control) | 99 MB | 207 MB | 3 to 93 |
| Ignite server 1 | 971 MB | 994 MB | 1,002 (does not grow) |
| Ignite server 2 | 1,459 MB | 1,476 MB | 1,002 (does not grow) |

Each entry holds a map of every cache descriptor, about 1.2 MB at 4,700 caches, so the cost per entry grows with the number of caches, which only grows. The node JVMs have a 1,331 MB heap and node 2 was at about 1 GB, so a node JVM can run out of heap the same way as the config JVM. The Ignite servers keep a cache context per cache (+1.5 MB per mission created and deleted). Tried on the Control task, fresh each time: `IGNITE_DISCOVERY_HISTORY_SIZE=20` (environment variable and `-D` through `JAVA_TOOL_OPTIONS`) changed nothing; `IGNITE_EXCHANGE_HISTORY_SIZE=20` capped the exchange futures at 20, but the discovery history kept growing (81 entries after 12 missions, 153 after 24) and the heap ran out after about 36. `IGNITE_AFFINITY_HISTORY_SIZE` was not tried. So a larger heap or a flag does not remove the problem; TAK Server has to destroy a mission's caches when the mission is deleted. A single-node TAK Server does not show the problem: on a fresh single-node stack (same image, same 239 MB config heap) 45 missions created and deleted in a loop left the config JVM at 55 MB (58 MB before) with 7 cache descriptors (6 before), and after a full run of the live suite it had 14 descriptors, where a fresh cluster had 320. On the fresh cluster the same loop adds 6 descriptors and 90 history entries per 15 missions, though only 9 MB on the config JVM at that small cache count. At the cap the JVM does full GCs without end (13,679 of them, 1,773 s of a 36 minute life, old generation 99.97%), cannot answer `jcmd`, and answers configuration calls such as `Injectors.delete` with a 500 after 60 seconds. Then it throws `java.lang.OutOfMemoryError: Java heap space` and Ignite's failure handler logs `JVM will be halted immediately`. The config process is gone, the container health check (`health-check.sh`, which looks for that process and for its start line in the log) fails three times at 30 second intervals, and ECS replaces the Control task about 100 seconds after the halt. On the day this was found it happened six times between 04:07 and 07:33 UTC, while the suite ran or just after it; each replaced task's own log has the OutOfMemoryError burst about two minutes before the ECS event, and the Control task had been stable for the four hours before. A healthy idle Control task sits at 2% CPU and 17% memory, and then the config JVM still uses 80 to 85% of its heap.

- **The suite shares missions** (one per file where a scenario does not need its own), and the sweep removes injectors and video connections as well.
- **A real deployment creates missions far less often than the suite**, so the size of this problem on Test, Demo and production is not known. It is worth setting `CONFIG_MAX_HEAP` for the Control task (and for the single node stack) when the cluster goes to production, and checking the heap of the config JVM with a forced GC after a day of real use: `jcmd <pid> GC.run` and `jstat -gc <pid>`.
- The task definition has no way to set it today. TAK's `setenv.sh` keeps a `CONFIG_MAX_HEAP` that is already in the environment, so it can be added as an environment variable of the Control container.
- `Injectors.delete` needs the text the injector was created with (`inject-me`); the list shows it as an element (`<inject-me/>`) and a delete with that form answers 500.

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
- Not covered yet: federation between two TAK Servers, the WebTAK/OIDC login round trip, the TAK-GPT bot (it is in TAK-NZ/ai-infra, so those scenarios wait for TAK-NZ/ai-infra#9), the web login of CloudTAK itself, user management, iconsets, the SDK methods that CloudTAK never calls, an upgrade-path run (deploy the previous version, seed data, upgrade, check the data survived; #270) and Test (PDX) as a target (it is not on the allow-list). `npm run coverage` shows the current gap in CloudTAK's calls.
- The design document that preceded the suite (`docs/roadmap/SCENARIO_TEST_SUITE_PROPOSAL.md`, with its CI stage and static test identities) is gone: what it proposed is built, differently where this page says so (a manual suite with per-run Authentik users, not a CI stage with static identities).

## Fresh stacks (tak-infra#270)

`test/live/fresh/` builds a one-off stack in the Dev account, runs the suite against it, and tears it down. It uses [tak-deploy](https://github.com/TAK-NZ/tak-deploy) (`deployAllLayers`) for the layer order and needs its environment overrides (`TAK_DEPLOY_*`, tak-deploy#33, merged).

```bash
cd test/live
export AWS_PROFILE=syd TAK_FRESH_DIR=~/tak-fresh     # a directory with the TAK Server zip; tak-deploy clones the layers into it
npm run fresh -- plan --stack Fresh1 --mode cluster --tak-infra-ref pull/123/head    # prints names, environment and clean-up commands
npm run fresh -- run  --stack Fresh1 --mode single                                 # up, test, down
```

- **Stack name**: a capital letter and up to 9 letters or digits; it is part of the S3 bucket and DNS names. `Demo`, `Akl`, `Test` and `Prod` are refused. The stack gets the sub-zone `<stack>.dev.tak.nz`, delegated from the Dev zone, and its own PKI label, so nothing collides with the stack in `Demo`.
- **`up`**: creates and delegates the zone, writes `takserver-config.env` (the Test-aligned TAK settings, `TAKSERVER_ENV` in `fresh/plan.ts`) into the deploy directory, runs `deployAllLayers` (BaseInfra, AuthInfra, TakInfra; no CloudTAK; Let's Encrypt staging), and writes `targets/fresh-<stack>.json`. The allow-list accepts only `fresh-<name>` targets in the Dev account under `.dev.tak.nz`.
- **`test`**: runs the suite against the stack and compares it with the Dev baseline, so differences in outcome and in the captured configuration show what a fresh build does differently from the long-lived stack.
- **`down`**: `deployAllLayers --destroy` with the same environment, and after a successful destroy a generated clean-up script (`results/fresh-<stack>-cleanup.sh`, run by `down` itself) for what a destroy leaves behind: the secrets that the stack retains (the Keystore-Pass and the Enrollment CA secret), the seven CA signing keys (scheduled for deletion, 7 days is the minimum), the CloudTrail logs bucket of BaseInfra, and the Lambda log groups. Everything is found by the stack name and the script refuses to run while a stack of that name still exists. The delegated zone is kept for the next run with the same name; `--delete-zone` removes it with its NS record in `dev.tak.nz`, `--no-cleanup` writes the script without running it. `run` always calls `down` unless `--keep` is given. Some agent shells refuse `cdk destroy` and the delete commands; run `down` from your own shell.
- **Region**: `ap-southeast-2` (Sydney) by default, `--region` to change it. Not the region of the Dev stack: the CloudWatch log group names of tak-infra and auth-infra are built from the construct id (`TakServer-takserver`, `AuthentikServer-server`, ...), not from the stack name, so a second stack set in the same account and region fails with "already exists in stack TAK-Demo-AuthInfra" (seen on the first attempt in `ap-southeast-6`). The region needs a CDK bootstrap and enough Elastic IPs (a stack needs about 5; the default quota is 5 per region).
- **Stack names are unique per account, not per region**: IAM role and instance profile names (`TAK-<stack>-BaseInfra-MapBuildInstance`, `-MapBuildScheduler`) are global, so a stack with the name of one that exists in another region fails the change set with an "early validation, resource existence check" error.
- **Time and cost** (first complete run, single node, `ap-southeast-2`, 2026-12-18): BaseInfra 237 s, AuthInfra 967 s, TakInfra 1,032 s including the image build (38 minutes in all, with the zone and the npm installs), then the suite 16 minutes. The stack costs about as much as the Dev stack while it runs (one NAT gateway, two Aurora clusters, Fargate tasks); no figure from billing yet.
- **Result of that run**: 72 of 74 scenarios passed and the two failures are the two known failures; no outcome differed from the Dev baseline. The configuration differences were the expected ones (single node instead of cluster, the stack's own PKI label and domain names, the Test-aligned TAK settings that the baseline did not yet have).
- **`upgrade`** (the upgrade-path run): `npm run fresh -- upgrade --stack Upg1 --mode single --from-ref <ref of the previous version> --to-ref main --to-version 5.9-RELEASE-39`. It builds the stack from the old tak-infra ref (for 5.9-RELEASE-24 that is `55a3763`, the commit before the 5.9-RELEASE-39 change), seeds recognisable data, redeploys all layers with the new ref (the real upgrade change), checks that the data survived, and runs the suite. The stack stays up for you to run `down`. Both zips (`takserver-docker-hardened-<version>.zip`) must be in the deploy directory. `seed` and `verify` can also be run alone.
  - **Seed** (`fresh/upgrade-checks.ts`): a user in a group with an enrolled certificate, a second user whose certificate is revoked, two files of 4 KB and 256 KB with known content, two missions (description, keywords, three CoT uids added through `<marti><dest>`, one attached file, a log entry) and a stored position report. The manifest (`results/upgrade-<stack>-manifest.json`, not committed, holds the test user's password and key) lists all of it. The seed does not clean up: the stack is destroyed afterwards.
  - **Verify**: the server reports the new version; each mission still holds its uids, file, description, keywords and log entry; each file downloads with the same bytes; the certificate issued before the upgrade opens the API and the CoT port and sees the same groups; the revoked certificate is still refused by both; the stored position report is readable. Every check runs and the report lists what did not survive.
  - It tests an upgrade of TakInfra only: BaseInfra and AuthInfra are at `main` in both phases.
  - **First result** (5.9-RELEASE-24 to 5.9-RELEASE-39, single node, Sydney): old stack 35 minutes, seed 5, in-place redeploy 8, all 9 checks passed, suite matched the Dev baseline. The cluster-only scenarios skip on a single node. Not tried: a cluster upgrade, and 5.8-RELEASE-103 to 5.9 (the path with the Java 25 and schema changes).
