# ATAK Update Server content on TAK Server
TAK Server serves the plugin APKs that ATAK installs and updates from its App Management screen, on `https://<TAK Server host>:8443/update`. That is the URL ATAK's "quick configure" setting for the update server sets. A daily Lambda keeps them current from tak.gov. Off unless `takserver.updateServerContent.enabled`.
## Why TAK Server serves it
ATAK checks the certificate of an update server against its own trust list: the private CA that enrolment gives the device (here the TAK.NZ CA) and a global update-server truststore. It trusts no public CA and does not check host names. A public host (CloudFront with an ACM certificate) was rejected on a device with a trust-anchor error. A public root added to the update-server truststore would be trusted for every TAK Server connection, and with no host name check anyone with a free ACM certificate could then impersonate the TAK Server. TAK Server on 8443 presents the TAK.NZ chain that ATAK already trusts, so nothing is added to the devices.
TAK Server has no `/update` route and cannot redirect, but it serves static files from `/opt/tak/webcontent` (`extWebContentDir`) at the root of its web ports, with the same client certificate login as the rest of 8443. Files in `/opt/tak/webcontent/update/<ATAK version>/` are therefore served at `/update/<ATAK version>/`.
## How it works
```
EventBridge (daily) -> Lambda in the VPC --writes--> EFS access point /opt/tak/webcontent/update <--mounted-- every TAK Server task --> ATAK
                          |  Secrets Manager: the tak.gov refresh token      (the Lambda mounts it at /mnt/update-content)
                          |  tak.gov: catalog and APK downloads, over the NAT gateway
```
- **One shared directory.** An EFS access point (path `/opt/tak/webcontent/update`) is mounted at that path in every TAK Server task that serves a web port, and by the Lambda at `/mnt/update-content`. What the Lambda writes is served at once by every node, and a new node finds it already there. Only that folder is on the EFS: the rest of `/opt/tak/webcontent` (the WebTAK plugin manifest) stays in the image. The control task of a cluster serves no web port and does not mount it.
- **One writer.** Only the Lambda writes. It takes a lock file (`.sync.lock` in the directory, so it is also served at `/update/.sync.lock`; it holds a time) and does nothing, successfully, when another run holds it. A lock older than 10 minutes belongs to a run that died (a run lasts 5 minutes at most) and is taken over. Every file is written under a temporary name and renamed, so TAK Server never serves half a file.
- **A run.**
  1. Exchanges the stored refresh token for an access token and saves the new refresh token that tak.gov returns (it rotates the token on every exchange).
  2. For each configured ATAK version, reads the tak.gov catalog and looks for each configured plugin.
  3. Downloads an APK only when tak.gov's revision code is higher than the one in that folder's `product.inf`. It never goes back to an older build.
  4. Refuses the APK unless its package, version code, size, SHA-256 and target ATAK version all match the catalog and the folder.
  5. Writes the APK, then `product.inf` and `product.infz`, so an index never names a file that is not there yet.
  6. Removes an APK that no index lists any more once it is older than `keepDays` (7): a client that read the old index a moment before can still download it.
  7. Writes an empty root index when there is none. ATAK reads it when no folder matches its version, so that client sees no updates, not a build made for another ATAK release.
  With nothing newer, a run writes nothing. If a plugin fails, the function still syncs the others, then fails, so the CloudWatch `Errors` metric counts it.
- **Folders.** `5.9.0` in the list of versions gives `/update/5.9/`, the folder ATAK asks for (the plugin API without its last component). Each folder holds `product.infz` (a ZIP holding `product.inf`, what ATAK requests), `product.inf` and the APKs.
## Settings
`takserver.updateServerContent` in `cdk.json`. Only `enabled` is needed; the rest has defaults.
| Setting | Meaning | Default |
|---|---|---|
| `enabled` | Create the access point, mount it in the TAK Server tasks, and add the sync Lambda. Context override `updateServerContentEnabled` | unset (off) |
| `secretId` | Secrets Manager secret with the tak.gov refresh token, in the same account and region | `atak-update-server/tak-gov-link` |
| `hourUtc` | Hour of day (UTC) of the daily run | `15` |
| `product` | tak.gov product | `ATAK-CIV` |
| `atakVersions` | ATAK releases to serve | `5.7.0`, `5.8.0`, `5.9.0` |
| `plugins` | Plugins to keep current (`packageName`, optional `displayName`, `description`). Nothing else is downloaded | DataSync, `com.atakmap.android.datasync.plugin` |
| `keepDays` | Days an unlisted APK stays | `7` |
The description of a plugin comes from tak.gov unless `description` is set. It is off by default because the sync fails every day in an account with no linked tak.gov account.
## Linking a tak.gov account (once per account)
tak.gov has no static API key that we found. Access is a login by a person, through the OAuth 2.0 Device Authorization Grant (Keycloak realm `TPC`, client `tak-gov-eud`). `scripts/update-content/link.ts` does that login once and stores the refresh token in Secrets Manager. It never sees a password or a 2FA code: both are entered in your browser.
```bash
export AWS_PROFILE=<profile> AWS_REGION=<region>       # the account of the stack
npx ts-node scripts/update-content/link.ts --secret-id atak-update-server/tak-gov-link
```
1. Open `https://auth.tak.gov/auth/realms/TPC/device` first and sign in (including 2FA), so the code screen is waiting.
2. Run the command. It prints a code, valid for 3 minutes, and waits.
3. Enter the code in the browser and approve. The script stores the refresh token (JSON with `refresh_token`, `linked_at`, `linked_as`).
To see what the linked account can fetch, without printing a token: `... link.ts --secret-id <name> --check --filter datasync`.
- **A link has one user.** tak.gov rotates the refresh token on every exchange, so two things using the same secret at once (the Lambda and a `--check`) can invalidate each other. Link again if that happens. A `--check` or `sync.ts` run against a stack's secret rotates its token too.
- **A dead link needs a new login.** If tak.gov answers `invalid_grant` or "Session doesn't have required client", run the link command again. The Lambda says so in its error.
## Switching it on
```bash
cdk deploy ... --context updateServerContentEnabled=true
```
or set `takserver.updateServerContent.enabled` to `true` in `cdk.json`. The deployment replaces the TAK Server task (new volume and mount). Then link the account (above) if it is not linked, and run the Lambda once instead of waiting for 15:00 UTC (the stack output `UpdateContentSyncFunctionName`):
```bash
aws lambda invoke --function-name <UpdateContentSyncFunctionName> --payload '{}' --cli-binary-format raw-in-base64-out /tmp/sync-result.json && cat /tmp/sync-result.json
```
Then, from the TAK Server task (ECS Exec), with the admin certificate of the stack:
```bash
cd /opt/tak/certs/files
curl -sI --cacert root-ca.pem --cert admin.pem --key admin.key --resolve <host>:8443:127.0.0.1 https://<host>:8443/update/5.9/product.infz   # 200
curl -sI --cacert root-ca.pem --cert admin.pem --key admin.key --resolve <host>:8443:127.0.0.1 https://<host>:8443/update/6.0/product.infz   # 404, not 403
```
and on a device: ATAK, Settings, TAK Package MGMT, Update Server, quick configure. Pushing the same URL through a device profile is a separate step.
## Trying the sync without deploying
`scripts/update-content/sync.ts` runs the same code against a local folder, with the real link in Secrets Manager (and rotates the token):
```bash
npx ts-node scripts/update-content/sync.ts --secret-id atak-update-server/tak-gov-link --dir /tmp/update-content
```
## Limits
- The EFS directory is the only copy. If it is lost, the next run fetches everything again from tak.gov. A plugin that is not on tak.gov would need another source.
- The Lambda has no alarm yet; a failing run shows in the `Errors` metric and the log group of the function.
- The code is TypeScript in `lambda/update-content-sync/`, compiled with `tsc` while the stack synthesizes (no bundler, no Docker). The Lambda runtime provides the AWS SDK. `npm run clean` removes compiled files beside the sources.
- Tests: `test/unit/update-content/` (library, file store and lock, against a fake tak.gov) and `test/unit/update-server-content.test.ts` (the stack). Checked against live tak.gov with `sync.ts`. Not checked: the Lambda inside AWS (the EFS mount, the VPC route to tak.gov, the AWS SDK calls) and two runs at once on a real EFS.
