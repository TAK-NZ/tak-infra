# Kubernetes API emulator for the TAK Server cluster
`cluster.k8sApi.enabled` (tak-infra#254, part of the clustering work #6) adds a small service that stands in for the Kubernetes API. Off by default, and it needs `cluster.enabled`. Switch it on with `--context clusterEnabled=true --context clusterK8sApi=true`.
## Why
TAK Server 5.9 decides which node of a cluster runs "leased" work through the Kubernetes Lease API: outgoing federation connections, multicast inputs, static subscriptions and the cleanup of departed nodes. ECS has no Kubernetes API. Without it TAK logs "no lease store, the cluster is not running on Kubernetes" and starts anyway, so a cluster looks healthy, but that work never runs on any node. On Dev an outgoing federation that connects on a standalone stack was accepted by the API of a two-node cluster (HTTP 200) and never connected.
The same TAK setting (`clusterKubernetes="true"` in `TAKIgniteConfig.xml`) also moves Ignite discovery to the Kubernetes finder, which asks for the Endpoints of the service `takserver-ignite` at `https://kubernetes.default.svc.cluster.local:443` (fixed in the 5.9 code). So the emulator also answers that.
## What it is
- An ECS service `<stack>-K8sApi`, exactly one task (`minHealthyPercent` 0, `maxHealthyPercent` 100: a replacement starts after the old task has stopped). It is a Python program of the standard library plus `boto3` and `cryptography` (`docker/k8s-api-emulator`, packages pinned with hashes, Dependabot watches the base image and the packages).
- A private DNS namespace `default.svc.cluster.local` with the service `kubernetes`, an A record with the address of the task (TTL 10 s): that is `kubernetes.default.svc.cluster.local`.
- It answers, over HTTPS on port 443 and with a bearer token: list, get, create, replace and delete of `coordination.k8s.io/v1` Leases (conflicts on `resourceVersion`, the only rule TAK relies on), and `GET /api/v1/namespaces/<ns>/endpoints/takserver-ignite`, built from the DNS name of the Ignite servers. Everything else is 404. There is no watch, no other resource.
- State is a dict in memory. Losing it is harmless: the TAK nodes claim their work again (tested: the holder stops after about 13 s without the emulator, and starts again 3 s after it is back, with empty state). **Two tasks would each hand out their own leases**, so there is one.
## Certificates and secrets
TAK's lease store checks the certificate and host name against `/var/run/secrets/kubernetes.io/serviceaccount/ca.crt` (Java `HttpClient`). Nothing secret is in the image or the template.
| Secret | Content | Written by | Read by |
|---|---|---|---|
| `K8sApiPki` | JSON: CA key pair and server key pair (EC P-256) | the emulator | the emulator only |
| `K8sApiCaCertificate` | PEM of the CA certificate | the emulator | the TAK tasks (ECS secret `TAK_K8S_API_CA_CERT`) |
| `K8sApiToken` | 48-character bearer token | CDK (generated) | the emulator and the TAK tasks (ECS secrets `EMU_TOKEN`, `TAK_K8S_API_TOKEN`) |
All three are encrypted with the stack key. On its first start the emulator finds the PKI secret empty and makes a CA (10 years) and a server certificate for `kubernetes.default.svc.cluster.local` (825 days). Later starts reuse them. The server certificate is issued again from the stored CA when it has fewer than 60 days left (checked at start and once a day), so the CA certificate in the TAK tasks never changes. The TAK tasks write the token and the CA certificate to `/var/run/secrets/kubernetes.io/serviceaccount/` when they start (`write-ignite-config.sh`) and get `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT` from the task definition.
The CDK dependencies make the TAK services wait for the emulator, so the CA certificate secret is written before a TAK task reads it.
**Rotating the CA:** empty the value of `K8sApiPki` (put `{}`), replace the emulator task (stop it), then replace the TAK tasks (they read the CA certificate when they start). The token is rotated by changing the secret and replacing the emulator and the TAK tasks.
## Security
- Only the TAK tasks reach port 443 (security group). The token is required on every request except `/livez`, compared in constant time.
- The task runs as a non-root user (`setcap` lets the interpreter bind 443), with a read-only root file system (the certificate files are written to `/dev/shm`, memory, only). Its task role can read and write its two secrets and use the stack key, nothing else.
- Requests are limited: 64 KiB per body, 1000 leases, 10 s per socket operation, names checked against the Kubernetes name rules.
- The emulator holds no TAK data. A forged lease could make a node run or drop a piece of leased work (a federation connection), so the token is as sensitive as the TAK task's access to the cluster.
## Checked on Dev (AKL, TAK Server 5.9-RELEASE-24, 2 node tasks, 1 control task, 1 emulator task)
- First start: the emulator made the CA (valid to 2036) and the server certificate, wrote both secrets, and the CA certificate secret holds the certificate and no key. All three TAK tasks (node and control) have the same CA certificate in `ca.crt`, verify the emulator's certificate including the host name, and refuse it without the CA. The Ignite servers were found through the Endpoints answer, and no "no lease store" line appears.
- An outgoing federation added through the admin API was claimed by one node 4 s later, and only that node had TCP connections to port 9001.
- The emulator task was stopped and replaced (2 min until healthy): the CA was unchanged (the stored PKI was reused), the TAK tasks did not restart, the holder lost its lease 23 s after the emulator went away (by design, it stops the federation), and the federation ran on the other node from 20:15:50, 30 s after the new emulator listened, about 96 s after it stopped. Expect leased work to pause for about as long as an emulator replacement takes.
- A hard failure of a holder (`kill -9` of its messaging JVM) moved a federation in 22.6 s; the same figure as in the feasibility study (22.8 s locally).
- Not tested: a `CONNECTED` outgoing federation to a real peer (the test peer was the cluster itself), multicast inputs, static subscriptions, the renewal of the server certificate (unit-tested only), the rotation of the CA, and Test (PDX) and Demo (SYD).

## Tests
- Unit tests (`docker/k8s-api-emulator/test_emulator.py`, CI): the certificates (create, reuse, reissue from the same CA, replace garbage, the CA secret never holds a key), the API (token on everything, the life cycle with every conflict, label selectors, bad input, size and count limits, Endpoints from DNS) and TLS with host name verification. Jest tests of the service, the secrets and roles, the TAK task settings and the dependencies, and that no key is kept in the folder.
- Local, with TAK 5.9's own `KubernetesLeaseStore`, `ClusterWorkCoordinator` and Ignite finder (feasibility study tak-k8s-lease-emulation in TAK-NZ/feasibility-studies).
