# Let's Encrypt certificates for TAK Server

The TLS certificate of the public name (`takserver.servicename`, port 8446 and the web endpoints) comes from Let's Encrypt when `letsEncryptMode` is `staging` or `production` (`docs/PARAMETERS.md`). With any other value TAK Server uses its own certificate.

## Flow

| When | What | Script |
|---|---|---|
| Every start | Check `/etc/letsencrypt/live/<domain>`. Certificate of the requested type: keep, and make sure it renews with DNS-01 (see "Validation by DNS-01"). Other type (staging against production): delete and request again. None: run `certbot certonly --dns-route53`, up to 10 attempts 30 s apart. A new certificate triggers an ECS deployment so TAK Server loads it. | `letsencrypt-request-cert.sh`, started by `start-tak.sh` under the cluster lock `letsencrypt` |
| Twice a day (cron, random delay up to 12 h) | `certbot -q renew`. Certbot renews 30 days before expiry (about every 60 days). The deploy hook triggers an ECS deployment so TAK Server loads the new certificate. | `certbot-renew.sh`, under the cluster lock `certbot-renew` |

The certificate and the account live on the EFS (`/etc/letsencrypt`), so a new task finds them. The cron file is copied to `/etc/letsencrypt/certbot.cron` and restored at start; `start-tak.sh` rewrites its line to call `certbot-renew.sh`.

## Validation by DNS-01
Let's Encrypt checks control of the name with a TXT record `_acme-challenge.<domain>` in the Route 53 hosted zone of the stack (`certbot` with the `dns-route53` plugin, package `python3-certbot-dns-route53`). The load balancer has no listener on TCP/80 (the listener, the `certbot` target group, the container port mapping and the security group rules of port 80 are gone), so it does not matter which node of a cluster asks, and the validation does not depend on the load balancer. Certbot creates the record, waits until Route 53 has it, lets Let's Encrypt check it and deletes the record. A request or a renewal takes about 1 minute (a renewal by cron waits up to 8 more minutes, the random delay that certbot adds to a non-interactive renewal).
- **Permissions.** The task role may call `route53:ChangeResourceRecordSets` on the hosted zone of the stack only for a TXT record named `_acme-challenge.<takserver.servicename>.<zone>` with the actions `UPSERT` and `DELETE` (condition keys `route53:ChangeResourceRecordSetsNormalizedRecordNames`, `...RecordTypes` and `...Actions`), plus `route53:ListHostedZones` (certbot finds the zone with it) and `route53:GetChange`. It cannot change any other record. Checked on Dev (AKL) with the task role: a delete of an `_acme-challenge.ops` TXT record passes authorization (and fails because the record does not exist), a delete of `_acme-challenge.other`, of the `ops` A record and of a CNAME at the challenge name is `AccessDenied`.
- **The zone must be public and in the account of the stack.** Let's Encrypt looks the record up through the public DNS, so the delegation of the zone must work (`dig NS <zone>`). Certbot ignores private zones.
- **A certificate from before DNS-01.** The renewal configuration of a certificate that was requested with the standalone server (`authenticator = standalone` in `/etc/letsencrypt/renewal/<domain>.conf`) would keep using HTTP-01. At every start `letsencrypt-request-cert.sh` runs `certbot reconfigure --cert-name <domain> --dns-route53`, which changes the configuration after a successful dry run of DNS-01. No new certificate is issued and TAK Server is not restarted. If the dry run fails (permissions, delegation), the script reports `CertbotRenewalFailure`, leaves the configuration alone, and tries again at the next start. Dev (AKL): done on the first start after the change, 30 s.
## Why cron calls `certbot-renew.sh`

Cron jobs do not get the container's environment: only `HOME`, `LOGNAME`, `PATH`, `PWD` and `SHELL` (checked on a running task). Without `ECS_Cluster_Name` and `ECS_Service_Name` the deploy hook exits at once, so a renewed certificate was never loaded, and without `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` no AWS call has the task role. `start-tak.sh` saves the needed variables (`ECS_Cluster_Name`, `ECS_Service_Name`, `StackName`, `AWS_*`) to `/run/tak-cron.env` (mode 600, inside the container, not on the EFS) with `certbot-renew.sh write-env`, and `certbot-renew.sh` loads them.

## Failure alert

- `CertbotRenewalFailure` (namespace `TAK/Certificates`, dimension `Stack`) is emitted when `certbot renew` exits non-zero, and when a request at start fails all attempts. The alarm of `docs/KMS_CA_KEYS.md` (metrics and alarms) sends it to the alert SNS topic; set `pki.kmsCa.alertEmail` to receive it by e-mail.
- A renewal that is skipped because another node holds the lock is not a failure.
- The alarm exists when `pki.kmsCa` is enabled, because the alarms are part of that setting.

## Switching from staging to production

When `letsEncryptMode` changes from `staging` to `production`, the next start finds a certificate of the wrong type, deletes it and requests a new one. Until the new certificate is issued and the ECS deployment finishes (several minutes), TAK Server uses its self-signed certificate, and clients that rely on the public certificate (browsers, WebTAK, QR enrolment) see a certificate error. This is expected and acceptable for dev-test; do the switch outside of operations.

## More than one node
- The cluster lock makes sure only one node requests or renews at a time. With DNS-01 it does not matter which node that is: the validation goes through Route 53, and the certificate and the account are on the shared EFS.
- On a failure of the renewal the metric is the only signal; there is no automatic retry before the next cron round (12 hours). Certbot starts renewing 30 days before expiry, so a failing renewal has about 60 attempts before the certificate expires.
## Tests
`test/KmsCa/test-certbot-renew.sh` (runs in CI, needs only bash): saved environment (what is copied, quoting, mode 600), renewal with a cron-like empty environment, the exit status and the metric on failure, a lock held by another node, a missing environment file, the cron line rewrite (plain Debian line, the line of the first version of #7, repeated run), the metric after the failed attempts of a request, and DNS-01 (#247): the request uses `--dns-route53` with no ECS or load balancer call, a standalone renewal is switched without a new certificate, one that already uses Route 53 is left alone, a failed switch is reported. Jest (`test/unit/tak-infra-stack.test.ts`, `elb.test.ts`, `security-groups.test.ts`): the Route 53 statements of the task role and their conditions, and no listener, container port, security group rule or load balancer permission for port 80.
Not covered by automated tests: a real validation. Checked on Dev (AKL) with `letsEncryptMode=staging` (#247): the switch of an existing certificate at start (30 s), a renewal forced through `certbot-renew.sh` with the cron environment (new certificate, the deploy hook started a deployment), a request for a new certificate through `letsencrypt-request-cert.sh` under the lock (7 s), `certbot renew --dry-run`, the task role refused for other records, and port 80 closed on the NLB. Not checked: a cluster with more than one node, and `production` mode.
