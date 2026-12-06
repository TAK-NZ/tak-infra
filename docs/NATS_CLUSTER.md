# NATS servers for the TAK Server cluster
`cluster.enabled` (#9, part of the clustering work #6) also adds the NATS servers that TAK Server uses to pass cluster messages between its nodes. They come with the Ignite tier (`docs/IGNITE_CLUSTER.md`) and are off by default: without `cluster.enabled` the stack is the single-node stack and TAK Server does not use NATS.
## What TAK Server does with NATS
In the 5.9 bytecode (`tak.server.cluster.NatsConnector`) the messaging JVM and the API JVM each open one plain NATS connection with `Nats.connect` (jnats `Connection` only: publish and subscribe, no JetStream, no key-value store). The connection has `maxReconnects(-1)` and a reconnect wait of 5 s, so TAK never gives up on NATS. Nothing is stored, so the NATS servers need no disk and a restarted server is empty and complete. TAK sets only the server URL and a connection name: **no TLS and no credentials**.
## Design
- An ECS service `<stack>-Nats` of 3 tasks (`cluster.nats.desiredCount`), from the official `nats:2.15.3-alpine` image pinned by digest (`docker/nats/Dockerfile`, Dependabot watches it), built as a CDK image asset.
- A Cloud Map A record `nats.tak-<stack>.local` (TTL 10 s) in the namespace of the Ignite tier, with one address per healthy task. It is the `natsURL` of CoreConfig (`nats://nats.tak-<stack>.local:4222`).
- Every server solicits a route to that name (`nats-route://nats.tak-<stack>.local:6222`), ignores its own address, and the three form a full mesh. A client that connects to one learns the other two from the server (`connect_urls` in the INFO message), so it can move to another server without DNS. Each server advertises its own task address for clients and routes, because the task has a link-local address too.
- `max_payload` is 8 MB (default 1 MB); monitoring is on `127.0.0.1:8222` and is used by the container health check (`/healthz`). ECS registers the DNS record only for a healthy container.
- A rolling deployment replaces one server at a time (`minHealthyPercent` 100, `maxHealthyPercent` 200).
- `TAK_NATS_URL` on the TAK task makes `createCoreConfig.sh` write `<cluster enabled="true" natsURL="..."/>` (the URL is checked against a pattern first).
## Switching it on
`--context clusterEnabled=true` on every deploy of the stack (a deploy without it removes the Ignite and NATS tiers).
| Context | `cluster.nats` key | Default | Meaning |
|---|---|---|---|
| `natsDesiredCount` | `desiredCount` | 3 | Number of NATS servers (one is enough for a test, three survive the loss of one) |
| `natsCpu`, `natsMemoryMiB` | `cpu`, `memoryMiB` | 512, 1024 | Fargate size of a server |
## Security
NATS is not encrypted and not authenticated, and this is accepted for now. The security group of the NATS tasks accepts port 4222 from the TAK tasks only, port 6222 from the NATS tasks only, and has no other inbound rule. Anything that runs in the TAK task security group, or that can join it, can publish and subscribe to cluster messages. Keep other workloads out of that security group. TAK Server 5.9 has no setting for NATS TLS or a token.
What was looked at (jnats 2.16.13 from the 5.9 bundle, against nats-server 2.15.3):
- A token or user and password in `natsURL` (`nats://token@host:4222`) is accepted by `Options.Builder.server`, which TAK calls, and a wrong one is refused.
- jnats sends those credentials only to the URL it was given, not to the servers it learns from `connect_urls`. With two servers, stopping the connected one made the client fail over to its peer, get "Authorization Violation", and **close the connection for good**. A token therefore needs `no_advertise` on the servers so that clients only use the DNS name; failover then depends on DNS (record TTL 10 s plus the JVM address cache). Not tested, and the token would sit in `CoreConfig.xml` and probably in a TAK log line that prints the URL.
- `tls://` makes jnats use the JVM default `SSLContext`, so the NATS certificate would have to chain to a CA in the TAK JVM trust store. Not tested.

## Switching an existing stack to cluster mode
A stack that runs standalone switches with a normal deploy of `--context clusterEnabled=true`: the Ignite and NATS services start first, the TAK service then starts a new task in cluster mode next to the old one (`minHealthyPercent` 100) and stops the old one. Tested on Dev (about 7 minutes, no rollback, the new task healthy).
One state needs a manual step. A TAK task that is an Ignite client of the tier but has no `<cluster>` (the Ignite tier of #8 without NATS, which only existed on Dev) answers the new JVMs with `cluster.enabled=false` through the shared config service. They then start without the `cluster` profile, the messaging JVM fails (`coordinator is null`, `No qualifying bean ClusterManager`) and the deployment rolls back. Scale the TAK service to 0 first in that case.

## What was checked on Dev (AKL, TAK Server 5.9-RELEASE-24, one and two TAK tasks, 2 Ignite servers, 3 NATS servers)
- Three servers in a local docker network form a full mesh, a message published on one reaches a subscriber on another, and INFO `connect_urls` lists the three task addresses.
- Dev, standalone to cluster in one deploy with the old task still running: no rollback; the new task has `<cluster enabled="true" natsURL=...>`, the messaging and API JVMs have an open NATS connection, and the admin API (`version`, `groups/all`, `subscriptions/all`) and the LDAP test answer 200.
- Graceful stop of the NATS server that TAK is connected to: the API connection disconnected and reconnected to another server within 5 ms; the API stayed at 200.
- All NATS servers gone at once (scaled to 0 for about 60 s): the API stayed at 200. After the servers returned (new addresses), both JVMs were connected again on their own (checked on the servers with `connz`; the TAK log has no "reconnected" line in this case); no restart.
- **Two TAK tasks** (`desiredCount` 2, scaled up with `ecs update-service`): both are healthy, both have 8089, 8443, 8446 and 9001 open and both JVM connections to NATS open; the Ignite servers show 2 servers and 8 clients. A client connected to port 8089 of task 2 sent three events and a client connected to port 8089 of task 1 received each of them exactly once. Both clients enrolled through port 8446 of their own task with the same LDAP user.
- On both tasks the cluster work coordinator starts (holder name = the task's host name, lease 15 s) and logs "could not read the work leases: no lease store, the cluster is not running on Kubernetes".
## Not checked
Leased work itself (an outgoing federation, a multicast input, a static subscription) on two nodes; the loss of one TAK node; admin changes made on one node (`CoreConfig.xml` is shared on EFS); load on NATS; Test (PDX) and Demo (SYD).
## Known limit: work that TAK leases through Kubernetes
TAK 5.9 coordinates "leased" cluster work (which node runs it) through the Kubernetes Lease API (`PodLeases`, `KubernetesLeaseStore`: `/apis/coordination.k8s.io/v1/namespaces/<ns>/leases` with the service account token and `KUBERNETES_SERVICE_HOST`). It is used only when `TAKIgniteConfig.xml` has `clusterKubernetes="true"`, which also switches Ignite discovery to the Kubernetes finder, so it is off here. Without a lease store TAK logs "no lease store, the cluster is not running on Kubernetes", the coordinator starts and TAK runs, but **work that needs a lease is not started on any node**: outgoing federation connections (`ClusterOutgoingFederation`), multicast inputs, static subscriptions, and the cleanup of departed nodes (`messaging/subscription-cache-departed`, `messaging/federation-departed`). The missing lease store is confirmed in the logs of a 2-node cluster on Dev; that the work then does not run is from the bytecode and is not yet observed. Tracked in #254.
## Files
`lib/constructs/nats.ts` (service, security group, health check, `natsUrl`), `docker/nats/{Dockerfile,nats-server.conf,entrypoint.sh}`, `docker-container/scripts/createCoreConfig.sh` (`TAK_NATS_URL`), `test/CoreConfig/test-createCoreConfig.sh` (`test_cluster_nats`) and `test/unit/tak-infra-stack.test.ts`.
