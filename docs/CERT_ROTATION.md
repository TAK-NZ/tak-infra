# Certificate management

How the certificates of a TAK Server stack are issued and renewed, and what an operator does when. Details of each script are in [KMS_CA_KEYS.md](KMS_CA_KEYS.md). Settings are in [PARAMETERS.md](PARAMETERS.md#kms-ca-keys).

## Two kinds of stack

| | Stack with `pki.kmsCa.enabled` (the default for new stacks) | Stack without it (existing stacks, or `--context pkiKmsCaEnabled=false`) |
|---|---|---|
| PKI | Built at the first start: Root CA (R) and Intermediate CA (S) keys in AWS KMS, Enrollment CA (Cl) key in Secrets Manager and tmpfs, never on the EFS | Made by the TAK Server scripts (`makeCert.sh`), CA keys on the EFS |
| Renewal and rotation | Automatic, see below | **Manual.** Nothing renews the TAK certificates |
| Let's Encrypt (port 8446) | Automatic | Automatic and cluster-safe (the failure alarm needs `pki.kmsCa`) |

A stack that has the old PKI keeps it, even if `pki.kmsCa` is turned on later: there is no migration of the certificates. To get the new PKI, build a new stack, or reset the PKI of the stack in place (below). Either way every phone enrols again.

## The hierarchy and what rotates when (defaults)

```
Root CA (R, KMS)  ->  Intermediate CA (S, KMS)  ->  Enrollment CA (Cl, secret)  ->  client certificates (phones, admin)
                                  \-> server certificate (TAK Server, ports 8089 and 8443)
```

| Certificate | Valid | Rotated | By |
|---|---|---|---|
| Server certificate, admin certificate | 1 year | 60 days before expiry | `pki-rotate.sh run`, daily |
| Client certificates (phones) | 1 year | when the user enrols again | the user (QR code) |
| Enrollment CA | 3 years | when it is 1 year old | scenario `enrollment` |
| Intermediate CA | 10 years | 1275 days before expiry | scenario `intermediate` |
| Root CA | 20 years | 820 days before expiry | scenario `root` |

`W` = client certificate validity + buffer = 365 + 90 = **455 days**. A phone gets its new trust by enrolling, so each rotation waits W before it removes the old CA: every phone that is used once a year has enrolled again by then.

All of it runs in the TAK Server container, once a day (first run 15 minutes after the start), under a lock on the EFS so that only one node acts. State is in `/opt/tak/certs/files/rotation-state.json` and `pki-state.json`. A step that fails is retried the next day and raises an alarm.

## What the operator does

Run commands in the container: `aws ecs execute-command --cluster TAK-<n>-BaseInfra --task <task> --container TakServer --interactive --command "bash"`, then `/opt/tak/scripts/pki-rotate.sh ...`.

**Routine: nothing.** Look at `pki-rotate.sh plan` now and then: it lists every layer, its expiry, when its rotation starts, and the active rotation.

| When | What to do |
|---|---|
| A CA rotation waits for an approval (`pki-rotate.sh status`, alarm `RotationWaiting`) | Check `pki-rotate.sh status` (and the list of users in the alert mail, if there is one), then `pki-rotate.sh approve <scenario> <step>`. By default the steps `cut` (Intermediate CA) and `retire` (all scenarios) need it: they cannot be undone. TAK.NZ enrols by QR code only, so `cdk.json` sets `pki.kmsCa.rotation.requireApproval` to `["cut"]` in the `prod` profile (the only approval left is the Intermediate CA `cut`) and to `[]` in `dev-test` (no approvals: the rotations run without an admin). The default of the setting itself is `["cut", "retire"]` |
| Alarm `RotationCoverageStragglers`, or the mail "N user(s) must enroll again" | **Not expected in normal operation:** client certificates last 365 days and every step waits W = 455 days, so no active user still holds a valid certificate of the old chain. It happens after an emergency rotation with shortened windows, when the hard deadline opens a window early, or with certificates that last longer than `clientCertDays` (made by hand or by the API). Ask the listed users to enrol again (QR code); the rotation goes on by itself when all have. Users listed as *unknown* use a hand-made data package: the check cannot see them, tell them yourself |
| Alarm `RotationSpareKeyMissing` | Add the next number to `pki.kmsCa.rootCaNumbers` or `intermediateCaNumbers` and deploy (creates the KMS key). There is years of time; do it before the next rotation |
| A rotation has finished (log: "is retired") | Schedule the old KMS key for deletion with a 30-day window, by alias (`aws kms schedule-key-deletion --key-id alias/... --pending-window-in-days 30`; the container cannot), **then** remove the old generation from `rootCaNumbers` / `intermediateCaNumbers` and deploy: the alias goes with the number. Old Enrollment CA secrets are deleted by the rotation, with a recovery window of 30 days |
| Info alarm `AdminCertRotated` (new admin certificate) | Nothing: TAKTeamManager (daily) and CloudTAK (hourly) read it, see [CloudTAK and TAKTeamManager](#cloudtak-and-takteammanager) |
| A deploy fails with "built with the environment label 'X', but this deployment says 'Y'" (log group `TakServer-takserver`) | The label is part of the CA names. Deploy again with `--context pkiEnvironmentLabel=X`. The label of a stack is its stack output `PkiEnvironmentLabel` |
| Alarm `RotationStepFailed` | Read the log group `TakServer-takserver` (`PKI:` lines). The step is retried daily; fix the cause |
| `TakServerCertRotationFailed`, `AdminCertRotationFailed` | Same; run `server-cert-rotate.sh rotate` or `admin-cert-rotate.sh rotate` by hand after the fix |
| `CertbotRenewalFailure` | The public delegation of the zone must work, and the task role must be allowed to change `_acme-challenge.ops.<zone>` in it (DNS-01, `docs/LETSENCRYPT.md`). Run `certbot-renew.sh` |
| `RootCAExpiryWarning`, `IntermediateCAExpiryWarning` | The rotation starts by itself; check that the spare key exists (`plan` says) |
| `CAExpired` (critical) | A CA has expired: rotate by hand now (`pki-rotate.sh start <scenario>`) and tell the users to enrol again |
| Federation peers | When the log or mail says a new Root CA is in use, give the peers the fingerprints and the new CA certificate (secret `<stack>/TAK-Server/FederateCA`) before you approve the root `retire` step |
| Data packages | Made-by-hand packages carry the truststore of the day. Make new ones from `truststore-phone.p12` after each CA rotation; old ones stop working at the `cut` of an Intermediate CA rotation |
| Other info alarms (`...Rotated`, `...RotationPhase`) | Nothing: a step happened |

### What an admin does over 25 years
A model for a stack installed on day 0 (dates: 1 January 2027) with the defaults and the `prod` approvals (`["cut"]`), every approval given on the day a step is ready. It follows the trigger rules of the scripts; it is not a measurement. Each day of delay moves the later rows by a day, and `pki-rotate.sh plan` shows the real next dates of a stack.

| When (years after install) | What happens | Admin does |
|---|---|---|
| Day 0 | Installation | Confirm the SNS subscription mails (alert, critical, info). Enrol a phone, look at `pki-rotate.sh plan`. If you federate, give the peers the `FederateCA` |
| Every year | Server and admin certificates rotate by themselves (about every 305 days, from year 0.8). Let's Encrypt renews. Users enrol again when their certificate expires | Nothing. Check once a year that the certificates of the CloudTAK ETL connections were renewed (they renew only in their last 7 days: CloudTAK#258) |
| Years 1, 2.25, 3.5, 4.75, 9, 10.25, 11.5, 12.75, 18, 19.25, 20.5, 21.75 | Twelve Enrollment CA rotations, each about 15 months (W = 455 days) from start to retire | Nothing |
| 6.5 (2033-07) | Intermediate CA rotation 1 starts | Nothing |
| 7.75 (2034-10) | `cut` is ready (`RotationWaiting`) | `pki-rotate.sh approve intermediate cut` |
| 9 (2035-12) | Intermediate CA rotation 1 retires | Housekeeping (below) |
| 14.25 (2041-04) | Intermediate CA rotation 2 starts | Nothing |
| 15.5 (2042-07) | `cut` is ready | `pki-rotate.sh approve intermediate cut` |
| 16.75 (2043-09) | Intermediate CA rotation 2 retires, and the Root CA rotation starts at once (the Root CA has less than `3 x W + 455` days left) | Housekeeping. When the mail "new root in use" arrives: give federation peers the new `FederateCA` |
| 18 (2044-12) | Root CA rotation retires | Housekeeping for the Root CA keys |
| 23.25 (2050-04) | Intermediate CA rotation 3 starts | Nothing |
| 24.5 (2051-06) | `cut` is ready | `pki-rotate.sh approve intermediate cut` |
| 25.75 (2052-09) | Intermediate CA rotation 3 retires | Housekeeping (after the 25 years) |

Housekeeping after a retire: schedule the old KMS key for deletion by alias (30-day window), remove its number from `rootCaNumbers` or `intermediateCaNumbers`, add the next number (the next spare), deploy with the same settings as always. The alarm `RotationSpareKeyMissing` reminds you.

Admin actions in 25 years: 3 approvals and 3 housekeeping deploys (years 9, 16.75 and 18), plus the federation hand-over of year 16.75 if you have peers. With the library default `["cut", "retire"]` the approvals would be 18 (12 Enrollment CA retires, 3 Intermediate CA cuts, 2 Intermediate CA retires, 1 Root CA retire), and with `[]` none.

### Moving a stack with the old PKI to the new one

A **flag day**: the new hierarchy has other CAs, so every phone enrols again (QR code), data packages made before are dead, and federation peers need the new `FederateCA`. The database, users and the Let's Encrypt certificate stay. Do it before the old Intermediate CA expires (`ca.pem`, see `openssl x509 -enddate`); do it first on a stack without users.

1. Deploy with the PKI turned on and the label of the stack (`--context pkiKmsCaEnabled=true --context pkiEnvironmentLabel=<Env>`; the new PKI has all three CAs in KMS, the Enrollment CA included ([KMS_CA_KEYS.md](KMS_CA_KEYS.md#enrollment-ca-key-in-kms)); keep these flags in **every** deploy of the stack, including the revert step of `demo-deploy.yml`; a stack whose deploy command has `pkiKmsCaEnabled=false` must drop that flag). If CloudTAK or TAKTeamManager run with `takLegacyKeystorePass=true`, remove it only after step 2: before that they would try the new passphrase on the old `admin.p12`. The stack keeps its old PKI and logs "already has a PKI from the old flow".
2. In the container: `pki-legacy-reset.sh reset --dry-run` (checks everything, lists the files), then `pki-legacy-reset.sh reset --restart`. It moves the old PKI, with its CA keys, to `legacy-pki-<time>/` on the EFS and starts a rolling deployment (6 to 10 minutes). The new node builds the PKI at its start and uploads the new `Admin-Cert` and `FederateCA`.
3. Check `pki-rotate.sh plan` and enrol a phone. Tell the users and the federation peers.
4. If CloudTAK runs in the account: regenerate the certificates of its ETL connections ([CloudTAK and TAKTeamManager](#cloudtak-and-takteammanager)).
5. If AI Infra runs in the account: make its chat bots enrol again ([AI Infra chat bots](#ai-infra-chat-bots)).
6. When it works: `pki-legacy-reset.sh purge legacy-pki-<time>` deletes the old CA keys. If the new node did not start the new PKI and nothing was built, `pki-legacy-reset.sh restore legacy-pki-<time>` puts the old files back.

A stack that has the first-boot PKI already (Test, Dev) and must build it again, for example to get an Enrollment CA 01 with its key in KMS: the same flag day, with `pki-legacy-reset.sh reset --rebuild --dry-run`, then `reset --rebuild --restart`. It moves the first-boot PKI (state file, CRLs, certificates and truststores) into `legacy-pki-<time>/` and the next start builds a new one with generation 01 of every CA. KMS keys stay. The secrets `<stack>/TAK-Server/Enrollment-CA-NN` of generation 02 and later belong to the old PKI: delete them by hand (30-day recovery window) before a rotation makes a generation with that number. `restore <dir>` puts everything back as long as no new PKI was built; `purge <dir>` deletes the old files when the new PKI works.

### Keystore passphrase
The JKS and PKCS#12 files of the first-boot PKI have a passphrase of their own per stack: the secret `<stack>/TAK-Server/Keystore-Pass`, 32 random letters and digits, created with the first-boot PKI (`pki.kmsCa.enabled`) and exported as `<stack>-TakKeystorePassSecretArn`. ECS injects it as `TAK_KEYSTORE_PASS`; `keystore-pass.sh` checks it (24 to 128 letters and digits, because the value is substituted by `sed` into `CoreConfig.xml`, written into XML attributes and passed to `openssl` and `keytool`), and every script gets it from the environment (`openssl -passin env:KS_PASS`, `keytool -storepass:env KS_PASS`, `curl -K -`), never on a command line. The health check is a script (`health-check.sh`), so the task definition holds no passphrase.
| What | Passphrase |
|---|---|
| `takserver.jks/.p12`, `admin.p12`, `admin.key`, `letsencrypt.jks`, the signing keystore of a software Enrollment CA, `truststore-intermediate-ca.jks/.p12`, `fed-truststore.jks`, the enrollment signer's keystores | the secret of the stack |
| `truststore-phone.jks/.p12` (public CA certificates in data packages that a person imports by hand) | a documented constant (`PHONE_TRUSTSTORE_PASS` in `keystore-pass.sh`), the value that TAK's documentation tells a person to type |
| `aws-acm-root.jks` (the LDAPS trust, public certificates) | `INTENTIONALLY_NOT_SENSITIVE` (`createCoreConfig.sh`) |
**Fails closed.** On a stack set up for the first-boot PKI an empty or malformed `TAK_KEYSTORE_PASS` stops the start (`createCoreConfig.sh`, `pki-bootstrap.sh`, `health-check.sh`): the task does not start and ECS keeps the previous deployment.
**The default `atakatak` is only used where the files were made with it:** a stack that does not use the first-boot PKI (`PKI_KMS_CA_KEYS` empty, the PKI of the TAK Server scripts), and a stack that is set up for it but still has the old PKI (`ca.pem` and no `pki-state.json`) until `pki-legacy-reset.sh reset` moves the old files aside. The next start then builds the new PKI with the secret. The same holds for a stack with a first-boot PKI that was built before the secret existed (`pki-state.json`, and `takserver.jks` opens with the default and not with the secret): it keeps the default, with a warning in the log, until `reset --rebuild`. This lets a deploy with the PKI flags reach such a stack before the flag day without stopping it. Delete this branch (`keystore-pass.sh`, the old-flow case) when no stack has the old PKI any more.
**Never replace or rotate the secret.** The files on the EFS are protected with it. A new value (a replaced secret, a recreated stack with a retained secret of the same name, Secrets Manager rotation) makes the next start fail at the restore of the keystores until the PKI is rebuilt (`pki-legacy-reset.sh reset --rebuild`, a flag day). The secret is `RETAIN`. A deliberate change of the passphrase needs a re-key of every file above and of every Enrollment CA generation, and is not built.
**Consumers.** CloudTAK (`CLOUDTAK_Server_auth_password`) and TAKTeamManager (`TAK_ADMIN_CERT_PASSPHRASE`) read `admin.p12` with the passphrase from an ECS secret that imports the export above; neither has a default. Deploy tak-infra first, then both, in one go: until they have the secret they cannot open a new `admin.p12`.
**Reading it** (a person with access to the secret, for `admin.p12` in a browser or for `upload-device-profile.sh --key-pass-env`): `aws secretsmanager get-secret-value --secret-id <stack>/TAK-Server/Keystore-Pass --query SecretString --output text`. Keep this role apart from the roles that can read `<stack>/TAK-Server/Admin-Cert`, or the passphrase protects nothing against a person who has both.
**Moving a stack that already has the first-boot PKI** (Test, Dev) to the new passphrase: deploy tak-infra (the task keeps running on the default passphrase, `keystore-pass.sh` logs why), then `pki-legacy-reset.sh reset --rebuild --dry-run` and `reset --rebuild --restart` (a flag day: phones enrol again). The new node builds the PKI with the secret and uploads the new `Admin-Cert` (protected with the secret). **Then** deploy CloudTAK and TAKTeamManager: before, they would try to open the old `Admin-Cert` with the new passphrase.
### CloudTAK and TAKTeamManager
Both read the admin certificate from the secret `<stack>/TAK-Server/Admin-Cert`. CloudTAK also keeps a client certificate for every user and every ETL connection.

| | Admin certificate | Certificates of users | Certificates of ETL connections |
|---|---|---|---|
| TAKTeamManager | Reads the secret every 24 hours | none | none |
| CloudTAK (with the fixes of CloudTAK #256) | Reads the secret every hour (`CLOUDTAK_Server_auth_p12_refresh_interval`, seconds, `0` turns it off) and at once when TAK Server rejects it. **No restart** | A rejected certificate is replaced at the next login (SSO or password) | **Not renewed when rejected, only in their last 7 days.** By hand, see below |

After a reset, or when an Enrollment CA is retired, every ETL connection whose certificate TAK Server no longer accepts is dead (`secure:false` in the log of `TAK-<n>-CloudTAK-stateful`; its data is dropped without an error). For each one: *Connections*, *Edit*, *Certificate*, *Regenerate Certificate*, *Save* (or `POST /api/connection/<id>/cert/renew?force=true`). Restarting does not help. Users need nothing but a new login.

A CloudTAK without the fixes needs a new deployment of `TAK-<n>-CloudTAK` and `TAK-<n>-CloudTAK-stateful` after the secret has changed, and, after a reset, the stored user certificates blanked and the sessions ended in its database (`UPDATE profile SET auth = '{"ca":[],"key":"","cert":""}'::jsonb; DELETE FROM profile_sessions;`).

### AI Infra chat bots

A chat bot of [ai-infra](https://github.com/TAK-NZ/ai-infra) keeps its certificate, key and CA chain in the secret `TAK-<n>-AiInfra/bots/cert/<account>`, and uses them until the certificate is close to its expiry. It trusts only that chain, so after a reset it cannot connect: its log says `self-signed certificate in certificate chain` and the alarm `TAK-<n>-AiInfra-BotsNotReady` is raised. For each bot, empty the secret (the old value stays as its previous version), then restart the service, and the bot enrols with its account password:

```bash
aws secretsmanager put-secret-value --secret-id TAK-<n>-AiInfra/bots/cert/<account> --secret-string '{}'
aws ecs update-service --cluster TAK-<n>-BaseInfra --service TAK-<n>-AiInfra-Bot --force-new-deployment
```

The alarm returns to OK a few minutes later.

### Emergencies

| Event | Do |
|---|---|
| An admin or user key leaked | `revoke-cert.sh <cert.pem> --reason keyCompromise` (a CRL entry, in force after a rolling deployment of a few minutes). The admin certificate is also replaced by `admin-cert-rotate.sh rotate` |
| The server key leaked | `server-cert-rotate.sh rotate --key-compromised`, which does not keep the old key for mission tokens ([KMS_CA_KEYS.md](KMS_CA_KEYS.md#server-certificate-rotation-server-cert-rotatesh)). Users with a password protected mission subscribe again |
| Enrollment CA or Intermediate CA key compromised | `pki-rotate.sh start enrollment` or `start intermediate`; approve each step as soon as the list of users on the old side is acceptable; then run `pki-rotate.sh run` by hand instead of waiting for the daily run, with `PKI_CLIENT_CERT_DAYS=1 PKI_ROTATION_BUFFER_DAYS=1` in the environment to shorten the waits. Revoke what was issued with `revoke-cert.sh` |
| Root CA key compromised | A flag day: runbook in [KMS_CA_KEYS.md](KMS_CA_KEYS.md#root-ca-rotation-rotationrootsh) |

## Where things are

| What | Where |
|---|---|
| Certificates, truststores, CRLs | `/opt/tak/certs/files` on the EFS (no CA keys) |
| Enrollment CA key | secret `<stack>/TAK-Server/Enrollment-CA-NN` (generation 1: the secret of the stack), copy in tmpfs |
| Root and Intermediate CA keys | KMS, aliases `alias/tak-nz-<env>-root-ca-NN`, `...-intermediate-ca-NN`; only the task role can sign; every Root CA signature raises an alert |
| Admin certificate for other services | secret `<stack>/TAK-Server/Admin-Cert` |
| Alerts | the SNS topics of the stack (`pki.kmsCa.alertEmail`, `infoEmail`) |

Related: [Let's Encrypt](LETSENCRYPT.md), [cluster lock](CLUSTER_LOCK.md), [admin.p12](ADMIN_P12.md).
