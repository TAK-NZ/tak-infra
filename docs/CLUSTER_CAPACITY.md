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

To be added after the measurement.
