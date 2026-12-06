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
NATS is not encrypted and not authenticated. The security group of the NATS tasks accepts port 4222 from the TAK tasks only, port 6222 from the NATS tasks only, and has no other inbound rule. Anything that runs in the TAK task security group, or that can join it, can publish and subscribe to cluster messages. Keep other workloads out of that security group. TAK Server 5.9 has no setting for NATS TLS or a token, so this cannot be changed from here.
## Turning `<cluster>` on is a clean cutover
`<cluster enabled="true">` adds the Spring profile `cluster` to the TAK JVMs. While a TAK task that still runs without cluster mode is in the Ignite cluster, its config service answers the new JVMs with `cluster.enabled=false`; they then start without the profile and the messaging JVM fails (`coordinator is null`, `No qualifying bean ClusterManager`), so the deployment rolls back. **Scale the TAK service to 0 first, deploy, and let it start fresh.** This applies to the first switch from a single node to cluster mode only (found on Dev).
## What was checked on Dev (AKL, TAK Server 5.9-RELEASE-24, one TAK task, 2 Ignite servers, 3 NATS servers)
- Three servers in a local docker network form a full mesh, a message published on one reaches a subscriber on another, and INFO `connect_urls` lists the three task addresses.
- On Dev the TAK task starts after the clean cutover with the profile `cluster`; the messaging and API JVMs have an open connection each (`NATS connection messaging: connection opened`), and the admin API (`version`, `groups/all`, `subscriptions/all`) and the LDAP test answer 200.
- Graceful stop of the NATS server that TAK is connected to: the API connection disconnected and reconnected to another server within 5 ms; the API stayed at 200.
- All NATS servers gone at once (scaled to 0 for about 60 s): the API stayed at 200 throughout. After the servers returned (new addresses), both JVMs were connected again on their own (checked on the servers, `connz`, and the TAK logs show no new error); no restart.
## Not checked
More than one TAK task (#125), so that **no message has been passed between two TAK nodes over NATS yet**; the load on NATS; Test (PDX) and Demo (SYD).
## Known limit: work that TAK leases through Kubernetes
TAK 5.9 coordinates "leased" cluster work (which node runs it) through the Kubernetes Lease API (`PodLeases`, `KubernetesLeaseStore`: `/apis/coordination.k8s.io/v1/namespaces/<ns>/leases` with the service account token and `KUBERNETES_SERVICE_HOST`). It is used only when `TAKIgniteConfig.xml` has `clusterKubernetes="true"`, which also switches Ignite discovery to the Kubernetes finder, so it is off here. Without a lease store TAK logs "no lease store, the cluster is not running on Kubernetes", the coordinator starts and TAK runs, but **work that needs a lease is not started on any node**: outgoing federation connections (`ClusterOutgoingFederation`), multicast inputs, static subscriptions, and the cleanup of departed nodes (`messaging/subscription-cache-departed`, `messaging/federation-departed`). This is from the bytecode and is not yet observed on a running cluster. Tracked in #254.
## Files
`lib/constructs/nats.ts` (service, security group, health check, `natsUrl`), `docker/nats/{Dockerfile,nats-server.conf,entrypoint.sh}`, `docker-container/scripts/createCoreConfig.sh` (`TAK_NATS_URL`), `test/CoreConfig/test-createCoreConfig.sh` (`test_cluster_nats`) and `test/unit/tak-infra-stack.test.ts`.
