# Node and control tasks of the TAK Server cluster
In cluster mode (`cluster.enabled`, #6) the TAK Server tasks have two roles (#256). Off by default: without `cluster.enabled` there is one kind of task that runs all five JVMs, as before (`TAK_ROLE` unset or `all`).
| Service | Tasks | `TAK_ROLE` | JVMs | Load balancer |
|---|---|---|---|---|
| `<stack>-TakServer` | `ecs.desiredCount` (scalable) | `node` | messaging, api | yes (8089, 8443, 8446, 9001) |
| `<stack>-TakControl` | 1 | `control` | config, retention, plugin manager | no |
## Why a control task
TAK Server 5.9 keeps the CoreConfig in a config service (`DistributedConfiguration`), deployed as an Ignite node singleton: one instance per config JVM. With all five JVMs in every task, a cluster had one config service per task. Each instance keeps its own copy of the CoreConfig in memory and in its own file (`/opt/tak/conf/CoreConfig.xml`, "Using alternate CoreConfig storage location due to clustering"). A change goes to whichever instance the Ignite proxy picks, and an instance reads the shared Ignite cache `config-cache` only when it starts. Seen on Dev with two all-in-one tasks: an entry added through the admin API (an outgoing federation) was listed on one node and not on the other, sat in the file of the other task, and was lost when that task was replaced. Nodes also only start the leased work (`federation-outgoing/<name>`) that their own copy lists. See issue #256.
With one config JVM there is one copy, and a task that starts later takes it from the Ignite cache.
## What each role does
`start-tak.sh` runs the same steps in both roles (certificates, CoreConfig, schema, Ignite configuration), then calls `start-jvms.sh`. For `all` that is `configureInDocker.sh` of the release, unchanged. For `node` and `control` it takes the `java` lines of the role from that script, so the GC, heap dump and OCSP flags that the image build patches in (`patch-jvm-flags.py`) are kept. The control task does not run the certificate expiry check and the rotation orchestrator (the node tasks do). `health-check.sh` of a control task has no web port to ask: it is healthy while the config JVM runs and has logged `Started TAK Server config Microservice`.
The control service is replaced stop-first (`minHealthyPercent` 0, `maxHealthyPercent` 100), so there are never two config JVMs. The node service waits for it at deployment time, and the control service waits for the Ignite and NATS services.
## Checked on Dev (AKL, TAK Server 5.9-RELEASE-24, 2 node tasks, 1 control task)
- The node tasks run messaging and api, the control task runs config, retention and the plugin manager, all healthy.
- Outgoing federations added through the admin API on either node (6 entries, 3 of them through each node): all listed on both nodes.
- The control task was stopped and replaced (2 min 20 s until healthy): the entries were still listed on both nodes, and one added afterwards appeared on both.
- A node task was stopped and replaced (2 min until healthy): the new task listed all entries.
- With the Kubernetes API emulator of tak-infra#254 (not in this change): the outgoing federation was claimed by one node 4 s after the request, and moved to the other node 22.6 s after `kill -9` of the holder's messaging JVM.
## Not checked, and limits
- The admin API while the control task is replaced: the node tasks keep the config they have, only changes are expected to fail for the 2 to 3 minutes of the replacement. I did not test it.
- **Loss of the Ignite cache.** The config of record is the Ignite cache `config-cache` (in the memory of the Ignite servers). If every Ignite server is replaced at once, the control task falls back to the CoreConfig that `createCoreConfig.sh` generates, and admin changes made through the API (federation, inputs, static subscriptions) are lost. `/opt/tak/conf/CoreConfig.xml` of the control task is not on shared storage. Not addressed here.
- **One control task** is a single point for admin changes and for retention and the plugin manager, restarted by ECS.
- **Size.** Both services use the task size of `ecs.taskCpu` and `ecs.taskMemory`. `setenv.sh` of the release splits the memory between five JVMs, so a node task uses less of its memory than before and the control task much less. Sizing (#127) is open.
- Stopping a TAK task (`ecs stop-task`) takes about 3 minutes until the task is stopped and its JVMs keep running and holding their leases for most of that time. Not caused by this change; not investigated.
## Files
`docker-container/scripts/start-jvms.sh`, `health-check.sh`, `start-tak.sh`, `lib/constructs/tak-server.ts` (control task definition and service), `lib/tak-infra-stack.ts`; tests `test/Roles/test-start-jvms.sh` (CI) and `test/unit/tak-infra-stack.test.ts`.
