# ATAK plugin update server
TAK Server serves the plugin APKs that ATAK installs and updates from its App Management screen, on `https://<TAK Server host>:8443/update`. That is the URL ATAK's "quick configure" setting for the update server sets, so a device that is enrolled with the TAK Server needs nothing else. A daily Lambda keeps the plugins current from tak.gov. It is on in both profiles of `cdk.json`.
**One manual step is needed in every account and region: link a tak.gov account once** (see [Linking a tak.gov account](#linking-a-takgov-account)). Until then the Lambda only logs a warning and `/update` has no plugins.
## Set up a stack
| # | Step | Where |
|---|---|---|
| 1 | Deploy `tak-infra`. The feature is on in both profiles of `cdk.json` (`takserver.updateServerContent.enabled`). The deployment adds an EFS access point mounted into the TAK Server tasks, and the sync Lambda | `cdk deploy`, or the deploy workflow |
| 2 | **Link a tak.gov account** in the account and region of the stack | your computer, [below](#linking-a-takgov-account) |
| 3 | Run the Lambda once, instead of waiting for 15:00 UTC | [below](#first-sync-and-checks) |
| 4 | Check that `/update` serves the plugins | [below](#first-sync-and-checks) |
| 5 | Point the devices at it: push the settings to the device profiles with `scripts/deviceprofiles/push-device-profiles.sh --env <name>` ([below](#pushing-the-settings-to-devices)), or on one device in ATAK: Settings, TAK Package MGMT, Update Server, quick configure, pick the TAK Server | your computer, or ATAK |
| 6 | Optional: set `alerting.topicArn`, so the two [alarms](#alarms) notify someone | `cdk.json` |
To switch the feature off for one deployment: `--context updateServerContentEnabled=false`.
## Linking a tak.gov account
### What this is and why it is manual
The plugins come from tak.gov, which has no static API key that we found. Access is a login by a person, through the OAuth 2.0 Device Authorization Grant (the "enter this code on a web page" login that TVs and command line tools use; Keycloak realm `TPC`, client `tak-gov-eud`). You do it once. The result is a *refresh token* that the Lambda keeps in AWS Secrets Manager and uses every day without anyone present.
- **You enter your password and 2FA code on tak.gov, in your browser. The script never sees them.** It only receives the token after you approve.
- Every account and region needs its own link, because the secret lives in the account of the stack. The same tak.gov user can be linked in several accounts (Demo and Test are).
- The link is not for a person's own use: it is a session of that tak.gov user that the Lambda keeps alive. Use an account that will stay (not a leaver's account), and see [A link has one user](#a-link-has-one-user).
### What you need
- A **tak.gov account that can download ATAK-CIV plugins** (register at tak.gov, with your own 2FA set up in an authenticator app). Check it first: sign in to tak.gov and open the plugins page for your ATAK version.
- A checkout of this repository with the dependencies installed (`npm ci`), Node.js 22 or later.
- The **AWS CLI** and credentials for the account and region of the stack, allowed to create and write secrets (`secretsmanager:CreateSecret`, `PutSecretValue`, `GetSecretValue`). Check which account you are in before you link:
  ```bash
  export AWS_PROFILE=<profile> AWS_REGION=<region>        # the account and region of the stack
  aws sts get-caller-identity --query Account --output text
  ```
- The name of the secret is `takserver.updateServerContent.secretId` in `cdk.json` (`atak-update-server/tak-gov-link`). The scripts read it from there, so you do not type it; `--secret-id` overrides it.
### Step by step
1. **Open the login page first.** In a browser, go to `https://auth.tak.gov/auth/realms/TPC/device` and sign in, including the 2FA prompt, until it asks for a code. The code you get in step 2 is valid for only **3 minutes**, so have the page waiting.
2. **Start the link** in a terminal, in the root of this repository:
   ```bash
   npx ts-node scripts/update-content/link.ts
   ```
   It prints something like this, and then waits:
   ```
   Link a tak.gov account
     1. Open    https://auth.tak.gov/auth/realms/TPC/device
     2. Sign in (including the 2FA prompt) and enter the code:

             ABCD-EFGH

     Or open this link, which includes the code:
        https://auth.tak.gov/auth/realms/TPC/device?user_code=ABCD-EFGH

     The code expires in 3 minutes. Waiting for approval...
   ```
3. **Enter the code** on the page from step 1 (or open the second link, which has it filled in), and **approve** the request.
4. **Wait for the script.** It checks every few seconds and, once you approve, finishes with:
   ```
   Linked as you@example.com. Refresh token stored in secret atak-update-server/tak-gov-link.
   ```
   The secret is created on the first link and replaced on every later one. It holds JSON with the `refresh_token`, `linked_at` and `linked_as` (the email of the tak.gov user, for your information only).
5. **Check what the link can fetch.** This refreshes the token and lists DataSync for the ATAK versions of the stack. It prints no token:
   ```bash
   npx ts-node scripts/update-content/link.ts --check --filter datasync
   ```
   You should see lines like `com.atakmap.android.datasync.plugin | Data Sync | 6.2.3 ... [5.9.0] | revision ...` under `ATAK-CIV 5.9.0`. If a version shows an error or no match, the tak.gov account has no access to that plugin or ATAK version.
### A link has one user
tak.gov **replaces the refresh token every time it is used**, and the old one stops working. The Lambda and `--check` both use it and both save the new token first, so using them one after the other is fine. Two at the same moment, or two copies of the same link in two places, can invalidate each other. Therefore:
- Do not copy the secret between accounts or use one link from two places. Link each account separately.
- Run `--check` and `scripts/update-content/sync.ts` only when the Lambda is not running (it runs once a day at 15:00 UTC for a minute or two).
- Linking again replaces the old token completely, which is the fix for every problem below.
### Linking again
Run the same command again. Do it when:
- the Lambda log says `The tak.gov link is no longer valid`, or `invalid_grant`, or `Session doesn't have required client`. tak.gov ended the session (a password change, a revoked session, or a long time without use);
- the tak.gov user changes (someone leaves): link with a different user;
- the rotated token could not be saved (`Could not save the rotated tak.gov refresh token`).
### Problems when linking
| What you see | Cause and fix |
|---|---|
| `The code expired before it was approved` | More than 3 minutes passed. Run the command again and approve quicker (have the login page waiting). |
| `The login was denied on tak.gov` | You pressed deny, or the wrong user signed in. Run it again. |
| `tak.gov refused the device code request` | tak.gov or the network refused. Check that the computer can reach `auth.tak.gov` (HTTPS) and try again. |
| `AccessDeniedException` or `ExpiredToken` from `aws` | The AWS credentials are missing, expired, or not allowed to write secrets. Fix the profile, and check the account with `aws sts get-caller-identity`. |
| `--check` shows `0 matches` for DataSync | The tak.gov account cannot see that plugin. Use an account that can download it on tak.gov. |
| `Linked`, but the secret is in the wrong account | `AWS_PROFILE` and `AWS_REGION` were not the ones of the stack. Link again in the right one; the wrong secret can be deleted. |
### What is stored, and who can read it
The refresh token is in one Secrets Manager secret in the account of the stack, encrypted with the account's default Secrets Manager key. The sync Lambda's role may read and write it, and nothing else in this stack can. Whoever can read the secret can use the link, so do not give it out. To stop the sync for good, delete the secret (the Lambda then logs a warning and does nothing) and, if tak.gov lets you, end the session in your tak.gov account settings.
## First sync and checks
Run the Lambda once, using the stack output `UpdateContentSyncFunctionName`:
```bash
aws lambda invoke --function-name <UpdateContentSyncFunctionName> --payload '{}' --cli-binary-format raw-in-base64-out /tmp/sync-result.json && cat /tmp/sync-result.json
```
- `updated` lists what it downloaded. A second run shows `upToDate` and changes nothing.
- `{"skipped":"no tak.gov account linked"}` means step 2 is not done in this account and region. The log group of the function (stack output `UpdateContentSyncLogGroup`; it is not `/aws/lambda/<function name>`) has the warning.
- ATAK says *Sync* worked but offers no plugin: check that the folder is named like the ATAK version of the device (three numbers, `5.9.0`) and has a `product.infz` (the `curl` below). ATAK falls back to the empty root index when its own folder is missing. A plugin that is already installed in the same version shows as current, with nothing to install.
- An error lists each plugin that failed and why (a catalog without the plugin, a download whose SHA-256 does not match, and so on). The function still syncs the plugins that work.
Then, from a TAK Server task (ECS Exec), with the admin certificate of the stack:
```bash
cd /opt/tak/certs/files
curl -sI --cacert root-ca.pem --cert admin.pem --key admin.key --resolve <host>:8443:127.0.0.1 https://<host>:8443/update/5.9.0/product.infz   # 200
curl -sI --cacert root-ca.pem --cert admin.pem --key admin.key --resolve <host>:8443:127.0.0.1 https://<host>:8443/update/6.0.0/product.infz   # 404, not 403
```
On a device: ATAK, Settings, TAK Package MGMT, Update Server, quick configure (or push the settings, below), then Sync Now in App Management.
## Pushing the settings to devices
Instead of every user turning the update server on and picking the TAK Server, the settings go out in the device profile. `scripts/deviceprofiles/standard-settings/enrollment_config.pref` and `connection_config.pref` (one for each profile, [DEVICE_PROFILES.md](DEVICE_PROFILES.md)) set the update server preferences below (the screen *Settings, TAK Package MGMT, TAK Package MGMT Preferences*), and the EUD Link preference:
| ATAK setting | Preference key | Value |
|---|---|---|
| Update Server (Remote Repository Configuration) | `appMgmtEnableUpdateServer` | `true` |
| Update Server URL | `atakUpdateServerUrl` | `https://<TAK Server host>:8443/update` |
| Auto Sync (check for updates when ATAK starts) | `repoStartupSync` | `true` |
| Disable EUD Link Capability (*Settings, Control Preferences, Other General Control Preferences*) | `eud_api_disable_option` | `true` |
Plugin Loading (`atakPluginScanningOnStartup`) is on by default and is not set. Auto Sync only *checks*: the user still chooses what to install, and Android's installer always asks for a confirmation. The profile cannot install a plugin by itself, so a device gets a plugin the first time through App Management (Sync Now, then Install); after that Auto Sync offers the updates. The same file also carries the other standard ATAK settings of TAK.NZ (units, North reference, coordinate display as Decimal Degrees, and so on); the comments in the settings files say what each one does, and [DEVICE_PROFILES.md](DEVICE_PROFILES.md) lists them (including the lock on the callsign, team color and role).
**EUD Link** is ATAK's own cloud link to a tak.gov account, which syncs plugins and map sources into the app. It is a separate route from this update server, and from the device profile. With `eud_api_disable_option` set, ATAK hides its button and settings, and acts on the change at once (it listens to the preference): a device that is already linked is unlinked, which removes the tak.gov plugin list that the link added to App Management and the map sources it synced. Plugins that are already installed stay installed. Users then get plugins from the update server only. Set it in the same profile as the update server settings so the two change together. A user who needs a plugin that tak.gov offers but the update server does not has no way to get it through ATAK; add that plugin to `takserver.updateServerContent.plugins`. The truststore settings are not needed, because the server certificate is already trusted through enrolment.
The address differs per stack, so both files carry the placeholder `@UPDATE_SERVER_URL@`. Two scripts in `scripts/deviceprofiles/` fill it in.

**Push it to an environment.** Log in to the AWS account of the environment (`demo` is the Sydney account, `test` the Portland one; both are in `scripts/deviceprofiles/environments.json`), then:

```bash
cd scripts/deviceprofiles
./push-device-profiles.sh --env demo --dry-run   # shows the account, the server, the address and the profiles, changes nothing
./push-device-profiles.sh --env demo             # asks once, then pushes
```

The script finds the rest itself. From the stack `TAK-Demo-TakInfra` it reads the outputs `TakServerUrl` (the admin API) and `TakServiceUrl` (the host of the update server address: `https://<host>:8443/update`), and from Secrets Manager the admin certificate (`<stack>/TAK-Server/Admin-Cert`, opened with `<stack>/TAK-Server/Keystore-Pass`, or with TAK's default passphrase on a stack that still has the old PKI). The certificate, key and CA chain are unpacked into a private temporary directory that is removed on exit, and the server certificate is verified with that CA chain. It stops when the AWS account is not the one of the environment: the stacks of Demo and Test have the same name.

It pushes `enrollment_config.pref` to `TAK-NZ-Enrollment` (type Enrollment) and `connection_config.pref` to `TAK-NZ-Connection` (type Connection). The Connection file has only the settings that must stay as they are (the update server among them), because ATAK writes every setting of a file again at each import. A device gets the Enrollment profile once, when it enrols. A device that is enrolled already only gets the Connection profile, and only if the setting *Apply TAK Server profile updates* (`deviceProfileEnableOnConnect`) is on in ATAK (Settings, Network Preferences, Network Connection Preferences; it is off by default, and both files turn it on). ATAK asks for the Connection profile once per start of ATAK, on the first successful connect: it does not ask again while the same ATAK keeps running, not even after a reconnect. A change reaches an enrolled device the next time ATAK is started (closed and opened again), and the server then sends the profiles that changed since that device's last sync. See [DEVICE_PROFILES.md](DEVICE_PROFILES.md). A profile that does not exist is created for all groups; one that exists keeps its groups. A profile of that name with the other type stops the script. `--enrollment-profile` and `--connection-profile` choose other profile names. Files or directories after the options are pushed to both profiles as well, besides the standard file of each. `--stack <name> --region <region> [--aws-profile <p>]` replaces `--env` for a stack that is not in `environments.json`.

**Only generate the files.** `generate-config-pref.sh` writes both settings files, `enrollment_config.pref` and `connection_config.pref`, with the address filled in, and does not touch any server or profile:

```bash
./generate-config-pref.sh --env demo                                   # both files in the current folder, the address from the stack
./generate-config-pref.sh --env demo --out-dir /tmp/demo               # both files in another folder
./generate-config-pref.sh --env demo --profile connection              # only ./connection_config.pref
./generate-config-pref.sh --update-server-url https://ops.demo.tak.nz:8443/update --profile enrollment --out /tmp/e.pref   # one file, no AWS needed
./generate-config-pref.sh --env demo --profile enrollment --out -      # one file to standard output
```

**By hand.** `upload-device-profile.sh` does the work of the push script for one profile and takes the certificate and the address from you (`--cert/--key` or `--p12`, `--cacert`, `--update-server-url`); see its header.

- The scripts refuse an address that is not `https://` or has special characters, and `upload-device-profile.sh` refuses a file that contains the placeholder without `--update-server-url`, so a profile never gets the literal placeholder or a plain `http://` address (ATAK rejects it).
- Push the settings files only to stacks that have the update server (this feature on, and a tak.gov account linked). On a stack without it, devices would get an update server that answers 404.
- Re-running the push replaces the file in the profiles. An enrolled device takes it the next time ATAK is started, if *Apply TAK Server profile updates* is on in that ATAK (see above), and imports the profile. The import writes every setting of the file again, which sets a value that the user changed back to the value in the file. This is why the Connection profile only carries the enforced settings: the defaults (units, coordinate format, starting map layer, and so on) are in the Enrollment file and are applied once. See [DEVICE_PROFILES.md](DEVICE_PROFILES.md).
- A stack with the old PKI has a server certificate that only names `takserver`. The push script notices (curl fails with a name mismatch) and verifies the certificate under that name, still against the CA chain.
- If your devices connect to a different host name than the one in the URL, the update server is checked against the trust that was set up for the URL's host, and falls back to the default enrolled trust. Use the host of the TAK Server connection to avoid that.
- The tests are `test/DeviceProfiles/test-upload-device-profile.sh` and `test/DeviceProfiles/test-push-device-profiles.sh` (both run in CI, with a stub `curl` and `aws`).
## When ATAK or tak.gov changes
The list of ATAK versions is a setting, not something the Lambda discovers. tak.gov has no endpoint that lists versions: it answers 404 for a `product_version` it does not know (probed for 4.0.0 to 6.14.0: only 4.4 to 4.10 and 5.0 to 5.9 answered). The Lambda therefore syncs the versions in `takserver.updateServerContent.atakVersions` and nothing else, so a build for a version that nobody tested is never served on its own.

- **A new ATAK release (for example 5.10).**
  1. Check that tak.gov has it for the linked account (and that no Lambda run is going, see [A link has one user](#a-link-has-one-user)):
     ```bash
     npx ts-node scripts/update-content/link.ts --check --filter datasync --versions 5.10.0
     ```
     A `404` means tak.gov has no plugins for it yet.
  2. Add `"5.10.0"` (three numbers) to `atakVersions` of `takserver.updateServerContent` in `cdk.json`, in each profile that should serve it (`dev-test` is Demo and Test, `prod` is production), and deploy. Keep the older versions in the list for as long as you serve them: the list is exactly what gets synced.
     ```json
     "atakVersions": ["5.7.0", "5.8.0", "5.9.0", "5.10.0"],
     ```
  3. Run the Lambda ([First sync and checks](#first-sync-and-checks)) or wait for the daily run. It creates `/update/5.10.0/` and adds the folder to `repositories.inf`. ATAK 5.10 devices see the plugins at their next Sync Now or Auto Sync.
  Until then an ATAK 5.10 device finds no folder of its name and gets the empty root index: no plugins and no error.
- **tak.gov drops a plugin or an ATAK version.** The Lambda logs `not in the tak.gov catalog, leaving it as it is` and keeps serving the last build it downloaded. Nothing is removed.
- **You stop supporting an ATAK version.** Take it out of `atakVersions`. The Lambda then stops syncing it and no longer lists it in `repositories.inf`, but the folder stays on the EFS and is still served to a device that asks for it: nothing deletes a version folder. To remove one, delete the folder `/opt/tak/webcontent/update/<version>/` from a TAK Server task (ECS Exec). TAK Server may answer 500 for the deleted paths until the task restarts ([Limits](#limits)).
- **Another plugin.** Add it to `plugins` (its Android package name as tak.gov lists it; `--check` without `--filter` lists the names).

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
  1. Exchanges the stored refresh token for an access token and saves the new refresh token that tak.gov returns. With no linked account it logs a warning and stops, successfully.
  2. For each configured ATAK version, reads the tak.gov catalog and looks for each configured plugin.
  3. Downloads an APK only when tak.gov's revision code is higher than the one in that folder's `product.inf`. It never goes back to an older build.
  4. Refuses the APK unless its package, version code, size, SHA-256 and target ATAK version all match the catalog and the folder.
  5. Fetches the plugin's icon from tak.gov, and writes the APK, the icon, and then `product.inf` and `product.infz`, so an index never names a file that is not there yet. The icon is what ATAK shows in its App Management list. ATAK reads it from inside `product.infz` (a file next to `product.inf`, named in its icon column; a URL does not work), so the sync puts a copy in the ZIP. A plugin whose index has no icon yet gets one on the next run, without a new build. If tak.gov has no icon (or sends something that is not a PNG or JPEG) the plugin is listed with ATAK's default icon.
  6. Removes an APK that no index lists any more once it is older than `keepDays`: a client that read the old index a moment before can still download it.
  7. Writes `repositories.inf` (the folders that have an index) and an empty root index when there is none. ATAK reads it when no folder matches its version, so that client sees no updates, not a build made for another ATAK release.
  With nothing newer, a run writes nothing. If a plugin fails, the function still syncs the others, then fails, so the CloudWatch `Errors` metric counts it.
- **Folders.** `5.9.0` in the list of versions gives `/update/5.9.0/`. That is the name ATAK asks for: its own plugin API (`com.atakmap.app@5.9.0.CIV`) without the package prefix and the flavor, three numbers. A name like `5.9` is never requested, so such a folder would be ignored and ATAK would fall back to the (empty) root index. Each folder holds `product.infz` (a ZIP holding `product.inf` and the icons, what ATAK requests), `product.inf` and the APKs and icons. `/update/repositories.inf` lists the folders, one per line, oldest first by version number (`5.9.0` before `5.10.0`): ATAK's *Check Versions* button reads it, and says "Version 2.0 update server format not found" without it.
## Settings
`takserver.updateServerContent` in `cdk.json`, in each profile (`context.dev-test` and `context.prod`). All of it is configuration in that file: the code has no defaults, and a setting that is missing or wrong stops `cdk synth` with the name of the key.

| Setting | Meaning | Value in both profiles |
|---|---|---|
| `enabled` | Create the access point, mount it in the TAK Server tasks, and add the sync Lambda. Off with `--context updateServerContentEnabled=false` | `true` |
| `secretId` | Secrets Manager secret with the tak.gov refresh token, in the same account and region | `atak-update-server/tak-gov-link` |
| `hourUtc` | Hour of day (UTC) of the daily run, 0 to 23 | `15` |
| `product` | tak.gov product | `ATAK-CIV` |
| `atakVersions` | ATAK releases to serve, written as three numbers (`5.9.0`). Add one when a new ATAK comes out ([When ATAK or tak.gov changes](#when-atak-or-takgov-changes)) | `5.7.0`, `5.8.0`, `5.9.0` |
| `plugins` | Plugins to keep current (`packageName`, optional `displayName`, `description`). Nothing else is downloaded | DataSync, `com.atakmap.android.datasync.plugin` |
| `keepDays` | Days an unlisted APK stays | `7` |

The scripts in `scripts/update-content/` read the same block (`--cdk-profile` picks the profile, default `dev-test`), so `link.ts` and `sync.ts` need no `--secret-id` or `--versions` unless you want another value.
The description of a plugin comes from tak.gov unless `description` is set.
## Alarms
The stack adds two CloudWatch alarms for the function. They exist whether or not a destination is configured; with one, they notify it.

| Alarm | Fires when | What to do |
|---|---|---|
| `<stack>-UpdateContentSync-Errors` | The function reported at least one error within an hour: a plugin could not be synced, or the tak.gov link is no longer valid | Read the log group (`UpdateContentSyncLogGroup`). A dead link: [Linking again](#linking-again) |
| `<stack>-UpdateContentSync-NoRun` | The function was not invoked in either of the last two days (it runs once a day): the schedule is disabled or deleted, or the function is gone | Check the EventBridge rule and the function. In a **new stack** this alarm shows until the Lambda has run once: that is step 3 of [Set up a stack](#set-up-a-stack) |

Where the notifications go: `alerting.topicArn` in `cdk.json` (or `-c alertingTopicArn=<arn>`), the ARN of an SNS topic that the landing zone or base-infra owns. The stack does not create the topic. The topic must be in the region of the stack, and its resource policy must let CloudWatch publish from this account (the statement is in `docs/PARAMETERS.md`). Without it the alarms still change state and keep their history in the CloudWatch console, and nobody is told; a prod synth prints a warning. Notification is on ALARM only: an hour after a failed run the Errors alarm is back to OK with nothing fixed, which would read as a recovery. An account that was never linked is a successful skip and fires neither alarm.

## Trying the sync without deploying
`scripts/update-content/sync.ts` runs the same code against a local folder, with the real link in Secrets Manager (and so rotates the token; see [A link has one user](#a-link-has-one-user)):
```bash
npx ts-node scripts/update-content/sync.ts --dir /tmp/update-content
```
## Limits
- TAK Server remembers a file it has served. After that file is deleted (a pruned APK, or a folder removed by hand), a request for that exact path answers 500 instead of 404 until the TAK Server task restarts (seen on Test (PDX) after the old two-number folders were removed). A file that is replaced, as an index is, is served fresh. ATAK only asks for paths that the current index lists, so this has no effect on it.
- The EFS directory is the only copy. If it is lost, the next run fetches everything again from tak.gov. A plugin that is not on tak.gov would need another source.
- A failing run shows in the `Errors` metric, in the alarms below and in the log group of the function (stack output `UpdateContentSyncLogGroup`). An account that was never linked only shows a warning in the log, and no alarm: that is a successful skip.
- The code is TypeScript in `lambda/update-content-sync/`, compiled with `tsc` while the stack synthesizes (no bundler, no Docker). The Lambda runtime provides the AWS SDK. `npm run clean` removes compiled files beside the sources.
- Tests: `test/unit/update-content/` (library, file store and lock, the stored login, against a fake tak.gov), `test/unit/update-server-content.test.ts` (the stack), and `test/DeviceProfiles/` (the profile scripts). Checked against live tak.gov with `sync.ts`, and on Test (PDX) with the deployed stack: the Lambda mounted the EFS, reached tak.gov and wrote the folders (three plugins updated, a second run changed nothing), TAK Server served them, and ATAK listed DataSync with its icon. Not checked: two runs at once on a real EFS, a run after the token has been rotated by a failed save, and the import of the settings in `config.pref` from the device profile on a device.
