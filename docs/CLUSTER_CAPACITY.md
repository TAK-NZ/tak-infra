# Cluster capacity and sizing for 50,000 users

Issue: [#127](https://github.com/TAK-NZ/tak-infra/issues/127), part of the clustering epic [#6](https://github.com/TAK-NZ/tak-infra/issues/6).

This page fixes the question, the workload and the pass/fail criteria **before** any measurement. Results are added further down in a later commit and do not change the criteria.

## Question

How many node tasks, of what size, plus what Ignite, NATS and Aurora sizing, hold 50,000 concurrently connected TAK clients? Is `desiredCount` 2 to 3 enough?

The vendor documentation gives no capacity numbers (it only says larger instance types are supported for scalability), so the numbers have to be measured.

## Why fan-out is a variable

TAK Server delivers each CoT message to every connected client that shares a group with the sender. With a group of G clients, one message in produces G messages out. At 50,000 clients in one group, each position update would produce 50,000 deliveries, and no sizing makes that work. The delivery rate, not the connection count, is what costs CPU, so the study reports capacity as a function of both.

## Workload (synthetic, agreed with the owner)

| Item | Value |
| --- | --- |
| Reference traffic per client | 1 position update (PLI, about 500 bytes) every 30 s |
| Chat traffic per client | 1 GeoChat message every 10 min, sent to the client's group |
| Reference group size G | 50 clients |
| Sensitivity group sizes | 10 and 200 clients |
| Client transport | mTLS on port 8089, streaming CoT, through the NLB |
| Client identities | One service-account user and one certificate per group (LDAP group `tak_ldNNNN`), G connections per certificate, unique `clientUid` per connection. The load generator and a Dev-only provisioning script live in `scripts/loadtest/` |
| Probes | In every group, one connection sends a tagged event every 5 s. The other connections of the group measure latency (receive time minus the send timestamp) and count the events they get. A group lives in one load-generator task, so sender and receivers share one clock. Receivers are spread across node tasks by the NLB, so same-node and cross-node deliveries are both measured |

Reference delivered rate at 50,000 clients: 50,000 / 30 s x 50 = about 83,000 messages per second across the cluster.

## Load steps

Each step runs for 15 minutes after all connections are established. A step is only started if the previous one passed.

1. Single node task (`desiredCount` 1): 1,000, 2,500, 5,000, 10,000 connections, then further steps until a criterion fails.
2. Three node tasks: the highest passing single-node count times three, in steps.
3. Sensitivity: the highest passing single-node step repeated with G = 10 and G = 200.

## Pass/fail criteria (all must hold for a step to pass)

| # | Criterion | Limit |
| --- | --- | --- |
| P1 | Unexpected client disconnects during the step | 0 |
| P2 | Node task CPU, 5-minute average | at most 70% |
| P3 | JVM heap after garbage collection, messaging and API JVMs | at most 80% of max heap |
| P4 | End-to-end probe latency, p99 over the step | at most 2 s |
| P5 | Probe events received divided by probe events expected (live receivers at send time), shortfall | at most 0.1% |
| P6 | Aurora connections in use | at most 70% of `max_connections` |
| P7 | Ignite server heap and data region occupancy | at most 70% |
| P8 | NATS server CPU | at most 70% |
| P9 | NLB new-flow and active-flow limits | no rejected flows and no `TCP_Target_Reset` increase attributable to the load |

## Derived results

- **Per-node capacity** is the largest single-node step that passes all criteria, at the reference workload.
- **Scaling factor**: aggregate capacity at 3 nodes divided by 3 x per-node capacity. At least 0.8 means nodes scale close to linearly. Below 0.8, the bottleneck (NATS, Ignite, Aurora or NLB) is named and quantified.
- **Recommended node count for 50,000** = 50,000 / (per-node capacity x 0.8), rounded up, plus one node for rolling deployment and node loss. The 0.8 factor is headroom for bursts and reconnect storms.
- If the recommended count is above what the other tiers support (see P6 to P9), the report states what has to change instead of a node count.

## Open questions this study must answer

- Does the cluster keep admin configuration when every Ignite server is replaced at once? (`config-cache` is in memory.) Are cache backups configured, and are they needed?
- What Ignite failure detection timeout fits a production cluster? The 600 s default blocks joins while a server is frozen.
- How many JDBC connections does each node open, and does that number grow with the connected-client count?

## Environment

Dev (AKL) only. Test (PDX) and Demo (SYD) are read-only, used only for a baseline of real connection counts and CPU from CloudWatch. Dev is scaled up for the test (larger Aurora, `desiredCount` 3, more client tasks) and returned to its previous sizing afterwards.

## Results

Measured on Dev (AKL) on 2026-12-07 with TAK Server 5.9-RELEASE-24 and the tooling in `scripts/loadtest/`. Node, control and load numbers are from CloudWatch and from the load generator's own log. "Steady" means after the connection ramp of the step; the ramp itself (each step adds 10 to 40% more connections within about a minute) produces latencies of seconds to a minute and is reported separately below.

### Setup of the runs

| Item | Value |
| --- | --- |
| Node task | 8 vCPU, 16 GiB (`taskCpu` 8192, `taskMemory` 16384). TAK sizes the messaging JVM heap from the task memory (`-Xmx2663m` on 16 GiB) |
| Workload | As fixed above: G = 50, one PLI per 30 s, one chat message per 10 min per client, probes every 5 s per group |
| Load generator | 1 vCPU Fargate tasks, 500 to 2,500 connections each. CPU of the busiest generator task: 74% at most in the single-node 10,000 run, 67% at most in the 50,000 runs |
| Not done | The sensitivity runs with G = 10 and G = 200 |

### Single node task, no cluster (reference)

Aurora `db.t4g.large`. This is the stack that runs on Test and Demo today, with a larger task.

| Connections | Delivered msg/s | Loss (P5) | p99 latency (P4) | Node CPU (P2) | Note |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 1,900 | 0 | 15 ms | not read | |
| 2,500 | 4,700 | 0 | 66 ms | 8% | |
| 5,000 | 9,500 | 0.008% | 70 ms | 15% | |
| 10,000 | 18,600 | 0 | 0.32 s | 31 to 40% | Messaging JVM 2.8 cores, heap used 1.0 GB, DB CPU 73% |

All criteria pass. The first resource to run out is Aurora: DB CPU 29% at 2,500 connections, 51% at 5,000, 73% at 10,000, with DBLoad 2.7 on the 2 vCPUs of a `db.t4g.large`. That instance class is the limit of this stack at about 13,000 connections.

### Cluster mode

The same node task, Ignite servers and NATS servers as in `CLUSTER_ROLES.md`.

| Nodes | Connections | Delivered msg/s | Loss (P5) | p99 (P4) | Node CPU avg / busiest task (P2) | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 5,000 | 9,500 | 0 | 48 ms | 9% | pass |
| 1 | 9,950 | 18,700 | 1.5% | 0.19 s | 25 to 29% | **fails P5** (Aurora `db.t4g.large` at 73% CPU) |
| 3 | 12,400 | 23,600 | 0 | 76 ms | n/a | pass |
| 3 | 24,800 | 47,300 | 0 | 0.21 s | 46 / 53% | pass |
| 3 | 37,300 | 66,000 | 6% | 7 to 12 s | 97 / 99% | **fails P1 to P5**, the node tasks are saturated |
| 6 | 24,800 | 47,400 | 0 | 0.20 s | 23 / 27% | pass |
| 6 | 37,300 | 71,200 | 0 | 0.31 s | 50 / 58% | pass |
| 6 | 49,750 | 95,000 | 0 | 0.11 s in the last 4 minutes | 85 / 99% | **fails P2**; works, with no headroom |

At 49,750 connections the ramp left a backlog that took about 10 minutes to drain (p99 4.4 s in the window before the last one), so the 15-minute hold of that step was not clean. 49,750 is 99.5% of 50,000: the users that could not be enrolled (7 of 1,000) are missing from the groups.

Other criteria at 49,750 connections on 6 nodes: P1 41 and 67 unexpected disconnects in the two ramp windows, none afterwards. P3: the messaging JVM heap stayed below its 2.6 GiB maximum in every run I sampled (up to 12,400 connections per node). P6: 19 Aurora connections on `db.r7g.2xlarge`, DB CPU 52%. P7: Ignite servers hold about 90 KB per connected client in the off-heap data region (4.4 GB used at 49,750); heap free 75 to 83%. P8: NATS CPU 14% to 17% of 0.5 vCPU. P9: 49,756 active flows on the NLB, no resets attributable to the load.

### What limits the cluster

1. **Node CPU, and it grows faster than the connection count.** Per 1,000 connections on a node, CPU was 5.6% (3 nodes, 24.8k clients in total), 5.5% (6 nodes, 24.8k), 8.0% (6 nodes, 37.3k) and 10.2% (6 nodes, 49.75k). A line through the four points is `CPU % per 1,000 connections of a node = 0.8 + 0.19 x (total clients in thousands)`. The reason is that group members sit on every node (the NLB spreads connections), so every message is delivered through NATS to nearly every node. Adding nodes divides the number of local connections but not the message stream that each node has to read. This fit is my reading of four measurements, not a tested model.
2. **The Ignite data region.** Every TAK JVM client puts entries into caches that both Ignite servers hold in full. With the default region (20% of the task memory, 1.6 GiB on 8 GiB) both servers stopped within a second of each other (`IgniteOutOfMemoryException`, `StopNodeOrHaltFailureHandler`) at about 28,000 clients, and every client was disconnected. With `dataRegionMiB` set the same load ran. Replacing both servers at once is the case behind the question about cache backups: the data is gone and the TAK JVMs have to rebuild it. I did not check what admin configuration survives it.
3. **Aurora.** `db.t4g.large` (the size in `cdk.json` for Dev and Prod) is full at about 13,000 clients. `db.r7g.2xlarge` ran at 52% CPU with 50,000.

### Sizing for 50,000 users (reference workload)

| Tier | Recommendation | Basis |
| --- | --- | --- |
| Node tasks (8 vCPU, 16 GiB) | 8 to carry the load at 70% CPU, 9 with one spare for a rolling deployment or a lost node | 6 nodes ran 49,750 at 85% CPU. The formula under "What limits the cluster" gives 64% for 8 nodes and 74% for 7. These counts are extrapolated, I did not run 8 or 9 nodes. `desiredCount` 2 to 3 holds about 25,000 clients (3 nodes passed 24,800 and failed 37,300) |
| Ignite servers | 2, `dataRegionMiB` at least 6144, task memory at least 16 GiB (heap is half of it) | 4.4 GB of data region used at 49,750; CPU 17% of 4 vCPU. The 16 GiB, 6,144 MiB combination is inside what I measured but I ran 24 GiB with 8,192 MiB |
| NATS | 3 servers, the default 0.5 vCPU and 1 GiB | 14% to 17% CPU at 49,750 on 6 nodes. It sees every message, so watch it when nodes are added |
| Aurora | At least `db.r7g.2xlarge`, 2 instances in Prod | 52% CPU at 49,750, 73% at 10,000 on `db.t4g.large` |
| NLB | No change | 49,756 active flows, no rejected flows |
| Control and emulator tasks | No change | Control task CPU stayed below 1% in the 50,000 runs |
| CoreConfig | `TAKSERVER_CoreConfig_Filter_Injectionfilter_Enable=false` in cluster mode | See the next section |

### Findings that change the configuration

- **The injection filter creates an Ignite cache for every CoT uid in cluster mode.** TAK Server runs every CoT message through `ClusterUidCotTagInjector`, which creates one Ignite set (a cache, so a cluster-wide partition map exchange) for each uid it has not seen and never removes it. The Ignite log showed 2,016 and 1,478 such sets within minutes for 1,000 clients that each had a PLI uid and a chat uid. A GeoChat message has a new uid every time. I read the code of 5.7 and saw the cache names in the logs of 5.9. With `injectionfilter enable="false"` no cache was created in later runs. This turns off the admin API that injects tags into the messages of one uid and also `trackLatestSA` for the messages of the sender itself, which only the federation uses. The new env variable `TAKSERVER_CoreConfig_Filter_Injectionfilter_Enable` sets it (unset keeps the template, `true`). All runs after the first used `false`; I did not measure the cluster with `true` at scale.
- **The delivery rate limiter.** The template turns it on. From 500 clients on a node, TAK Server delivers the messages of one sender to one receiver at most once per 200 s (300 s from 1,000, 1,200 s from 10,000). In the runs the delivered rate matched sent rate x 49, so it did not limit delivery. In one stack the API reported `enabled: true` while the CoreConfig file said `false`, and `PUT /Marti/api/qos/delivery/enable` with `false` changed it; I did not check the API in the final runs. Variable: `TAKSERVER_CoreConfig_Filter_Qos_DeliveryRateLimiter_Enabled`.
- **Unexplained stalls.** In one deployment of the cluster, an update of a running cluster, message delivery stalled above 350 to 1,000 connections (queue latency grew one second per second, TAK and Ignite CPU low, the control task failed its container health check and was replaced, `SubscriptionCacheReconciler` logged "Topology was changed"). The same load on a freshly created cluster did not stall. I do not know the cause; a rolling update of the Ignite tier is my first suspect, and I did not test that.
- **The first connections of a step.** Without a certificate cache the first 12,400-client ramp (250 per second) produced 21,000 failed connection attempts in two minutes and 8 to 100 s latencies before it settled. With the same ramp and certificates in hand it did not. Enrolment is slow: the Dev Authentik server (one task) enrols about one user per second, and scaling it to 3 tasks took it down (503) until it was set back to 1.

### What is not covered

Sensitivity to the group size (G = 10 and 200), a node lost under load, a rolling deployment under load, the cache backup question, the failure detection timeout under load (the study `ignite-cloudmap-discovery` measured 36 s at 30 s and 541 s at 600 s, with a frozen server), and a run with 8 or 9 nodes. TAK clients other than the synthetic ones were not used.

## Node loss and rolling deployment (#125)

Checked on Dev (AKL) with 2 node tasks (4 vCPU, 8 GiB) and 4,000 synthetic clients, 2026-12-07 and 12-08.

| Check | Result |
| --- | --- |
| Stop one node task under load | Only the clients of that node were disconnected (1,541 of 4,000 in the first run, 1,950 in the second); none of the surviving node. The disconnects came 3.4 minutes after `stop-task`, because ECS waits for the NLB to deregister the target (about 92 s) before it sends SIGTERM. All clients were back within a minute; p99 delivery latency 1.7 s for one minute, probe loss 2.8% in that minute, 0 afterwards |
| Rolling deployment (`force-new-deployment`, `minHealthyPercent` 100, `maxPercent` 200) | New tasks register before the old ones drain. Every client was disconnected once (4,000 disconnects over 2 minutes), all were reconnected within 2 to 3 minutes, p99 up to 1.1 s, probe loss 5% in the worst minute. In one earlier run, 39% of the probes were lost permanently after a rolling deployment and I could not reproduce it or find an error for it; a fresh reconnect of the clients cleared it |

**The Ignite data region is the first thing that breaks.** With the default sizing of the Ignite servers (1 vCPU, 2 GiB, so a data region of 410 MiB) the 4,000 clients fill the region (about 90 KB per client). Ignite then stops both servers (`IgniteOutOfMemoryException`), the TAK JVMs lose their Ignite connection (`Client node disconnected` in the log) and the clients that connect in that moment get no groups (`exception searching for ldap groups`): they stay connected but receive nothing. 13 to 26% of the clients were in this state. It looked like an LDAP or Authentik problem and was not. With the servers at 2 vCPU, 8 GiB and a 3,072 MiB region the same load, node stop and rolling deployment showed no LDAP errors.


## Schema migration on a fresh multi-node start (#125)

Checked on Dev: the TAK database (106 tables) was dropped and the control task and both node tasks were started at the same moment. The schema migration ran once: one task installed PostGIS and applied the 104 updates, and the two others validated, waited on Flyway's own lock and found nothing to do. One node task failed in the PostGIS step (`CREATE EXTENSION` while another task was creating it) and ECS restarted it, which then started normally. `start-tak.sh` now looks again whether the extension exists and retries, so that start no longer needs a restart. I tested the retry logic with a stubbed `psql`, not on Dev.

## Aurora writer failover (#126)

Checked on Dev (AKL) on 2026-12-08: two `db.t4g.large` instances (writer in `ap-southeast-6b`, reader in `6a`), a cluster with 2 node tasks and the control task, and 2,000 synthetic clients sending 67 position updates per second. I ran `aws rds failover-db-cluster` and, from a separate task, wrote one row through the cluster endpoint twice a second (`scripts/loadtest/db-prober.sh`, a new connection for every try).

| Measure | Result |
| --- | --- |
| Writes through the cluster endpoint failed | 10.3 seconds (last good write 03:04:07, first good write after it 03:04:17), 3 failed tries of 899 |
| Writer after the failover | the other instance (the address of the prober's connection changed) |
| Clients | no disconnects, no deaf connections, 0% probe loss; p99 delivery latency 0.26 s in one 30-second window |
| TAK tasks | no restart, no health check failure. The connection pool of each node logged `Failed to validate connection` and `marked as broken` (SQLSTATE 08006) for a few connections and replaced them |

So the failover window of this configuration is about 10 seconds and TAK Server rides through it. It is acceptable at the 2,000-client load I ran. What I did not test: a failover at 50,000 clients (about 1,700 writes per second would meet a 10-second outage; I do not know what the messaging JVM does with that backlog), a failover of `db.r7g.2xlarge` instances, and a loss of a whole AZ.

Failover and failure events of the cluster are published to the alert topic of the certificate alarms (an RDS event subscription, categories `failover` and `failure`). That topic exists when `pki.kmsCa.enabled` is on, so prod has the alarm and Demo and Test do not. Set `pki.kmsCa.alertEmail` to receive it by email.
