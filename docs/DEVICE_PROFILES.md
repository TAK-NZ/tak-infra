# Device profiles: the standard ATAK settings

TAK Server delivers settings to ATAK devices in *device profiles*. This repository keeps the standard TAK.NZ settings in two files in `scripts/deviceprofiles/standard-settings/`, one for each profile, and the scripts that push them: `enrollment_config.pref` for the Enrollment profile and `connection_config.pref` for the Connection profile. [Why two files](#why-two-files) explains the split. The plugin update server settings are explained in [UPDATE_CONTENT.md](UPDATE_CONTENT.md).

## Scripts

| Script | What it does |
|---|---|
| `push-device-profiles.sh --env demo\|test` | Pushes `enrollment_config.pref` to the Enrollment profile and `connection_config.pref` to the Connection profile of an environment, and the role file `cims-roles.json` to both. Reads the addresses and the admin certificate from the stack. `--dry-run` changes nothing |
| `generate-config-pref.sh --env demo` | Writes both files, `enrollment_config.pref` and `connection_config.pref`, with the update server address filled in, and touches no server. `--profile enrollment\|connection` writes one of them, `--out-dir` picks the folder |
| `upload-device-profile.sh` | Uploads raw files to one profile (certificate, address and profile name given by hand) |

A device gets the Enrollment profile once, when it enrols. A device that is enrolled already only gets the Connection profile, and only if the setting *Apply TAK Server profile updates* (`deviceProfileEnableOnConnect`) is on in ATAK (Settings, Network Preferences, Network Connection Preferences; it is off by default, and both files turn it on). ATAK asks for the Connection profile once per start of ATAK, on the first successful connect: it does not ask again while the same ATAK keeps running, not even after a reconnect. A change reaches an enrolled device the next time ATAK is started (closed and opened again), and the server then sends the profiles that changed since that device's last sync.

A device that was enrolled before `deviceProfileEnableOnConnect` was on never asks for the Connection profile, so a Connection profile cannot switch that setting on for it: turn it on once by hand, or import a file made with `generate-config-pref.sh` (either one switches it on), or enrol the device again. `push-device-profiles.sh` therefore updates both.

## Why two files

**An import overwrites what the user changed.** ATAK writes every setting of an imported pref file, without asking and without comparing it with the current value. TAK Server sends all files of a profile again whenever any file of that profile is added, replaced or removed (the profile's `updated` time changes). The Connection profile also carries the map sources, the icon sets and the elevation manifest, so a map update would send a complete settings file again and reset each enrolled user's own choices (units, coordinate format, North reference, starting map layer) at the next ATAK start. The locked settings are not affected, because users cannot change those.

So the settings are split by what they are:

- `enrollment_config.pref` has everything. It is applied once, at enrollment, so the defaults (units, coordinate display, starting map layer, role, widget, transfer size, Auto Sync) are a starting point that a user may change afterwards.
- `connection_config.pref` has only the **enforced** settings: `deviceProfileEnableOnConnect`, the lock flags, the update server (`appMgmtEnableUpdateServer`, `atakUpdateServerUrl`) and `eud_api_disable_option`. They are applied again whenever the Connection profile changes, so they stay as they are and a changed address reaches enrolled devices.

A shell test checks that every setting of the connection file is in the enrollment file with the same value, and that no default is in the connection file. To enforce a default for everyone, move it to the connection file. The price: a new default that you set later does not reach devices that are enrolled already, unless it is in the connection file.

The names are free: ATAK imports any file that ends in `.pref` and has `<preferences` and `<entry key` in it (only `enterprise.pref` is treated differently, ATAK asks before it loads it). Two names also keep the two files apart in ATAK's `config/prefs` folder, where ATAK keeps a copy of every imported pref file under its own name.

## What the files set

| Setting | Key | Value | Also in `connection_config.pref` |
|---|---|---|---|
| Apply TAK Server profile updates | `deviceProfileEnableOnConnect` | on, and locked on (see below) | yes |
| Server connection widget on the map | `displayServerConnectionWidget` | on | no |
| Role | `atakRoleType` | Team Member | no |
| Largest file transfer | `maxTransferSize` | 500 MB | no |
| Update server, its address, Auto Sync | `appMgmtEnableUpdateServer`, `atakUpdateServerUrl`, `repoStartupSync` | on, the stack's address, on | the first two, not Auto Sync |
| EUD Link | `eud_api_disable_option` | disabled | yes |
| Altitude, speed, range units | `alt_unit_pref`, `speed_unit_pref`, `rab_rng_units_pref` | metric | no |
| North reference | `rab_north_ref_pref` | True North | no |
| Coordinate display | `coord_display_pref` | Decimal Degrees | no |
| Starting map layer | `MobileLayerSelectionAdapter.selected` | LINZ Topographic | no |
| Callsign, team color and *Apply TAK Server profile updates* | `disablePreferenceItem_*` | locked, see below | yes |
| Role picker | `disablePreferenceItem_atakRoleTypeAction` | unlocked | yes |

## The role

Users set their own role in ATAK (Settings, Callsign and Device Preferences, Device Preferences, *My Role*). A role in an incident changes with the assignment, and it is a label that grants no permissions.

- **`cims-roles.json`** adds a `CIMS` set with 12 roles to ATAK's role picker. Each has a two-letter abbreviation for the map dot and the fallback `HQ`, which is what a device without the file shows. ATAK imports a `.json` file with `"roles"` in it as a role file; a pref file cannot define roles. `push-device-profiles.sh` uploads it to both profiles.
- **TAK Server does not send the role.** It would overwrite the user's choice at each start of ATAK, so `roleAttribute` points at an attribute that no user has ([TAKSERVER_CORECONFIG.md](TAKSERVER_CORECONFIG.md)). The role in TAK Team Manager therefore does not reach ATAK.
- **A new device starts as Team Member** (`enrollment_config.pref`). A device that is enrolled already keeps the role it has.
- **Order of a rollout:** deploy TAK Server first, then run `push-device-profiles.sh`. With the picker unlocked and TAK Server still sending the role, a choice is lost at the next start of ATAK.
- **Not tested on a device:** that the role file arrives through the profile, that the roles are still there after a restart, and that a changed role file replaces the old one.

## Locking the callsign, the team color and the profile update setting

Both settings files set these flags in ATAK's main preferences:

```
disablePreferenceItem_locationCallsign   true   (My Callsign)
disablePreferenceItem_locationTeam       true   (Team Color)
disablePreferenceItem_atakRoleTypeAction false  (Role: unlocked)
disablePreferenceItem_deviceProfileEnableOnConnect true   (Apply TAK Server profile updates)
```

Every ATAK Settings screen checks `disablePreferenceItem_<key>` for each item and greys the item out when it is true (`AtakPreferenceFragment`, ATAK-CIV source). The items stay visible and show their current value. `hidePreferenceItem_<key>` would remove them instead; we do not use it.

What to know:

- **The lock of the profile update setting keeps the Connection profile working.** An enrolled device only asks for the Connection profile while *Apply TAK Server profile updates* is on (see above). The profile sets it to true and the flag greys the checkbox out, so a user cannot switch it off by mistake and cut the device off from later changes. The checkbox is in Settings, Network Preferences, Network Connection Preferences, and keeps showing *on*. Like the others it is a guard on the Settings screens, not a security control.
- **The profile cannot set a callsign.** One profile goes to every device, so each user keeps the callsign and team color that the device has when the profile arrives. After that, only a pref file changes them. Enrol the device after the user has chosen a callsign.
- **It is a guard on the Settings screens.** The first-run identity dialog does not check the flags. A user can still import a pref file of their own or clear ATAK's data, so this is not a security control. I did not check whether the self marker's radial menu or contact card has another way to change the team. Not tested on a device.
- **ATAK has no setting that undoes it.** The flags are in no Settings screen. Preference Management offers Save Preferences, Load Preferences, the *Import Preferences Action* setting and Prepare for clone (which removes the device UID, the callsign and the databases, but not the flags). Only importing a pref file that sets the flags to false, or clearing the app data, removes the lock.
- **While a device is enrolled, the lock comes back.** The Connection profile is applied again whenever it changes, and it sets the flags to true.

## For a person who leaves TAK.NZ: `unenrollment_config.pref`

`scripts/deviceprofiles/unenrollment/unenrollment_config.pref` sets the four flags to false and nothing else (the role flag only matters on a device that never took the unlock). A person who no longer uses TAK.NZ can:

1. Delete the TAK.NZ server connection in ATAK (Settings, Network Preferences, Server Connections).
2. Download `unenrollment_config.pref` to the device and import it. ATAK recognises a `.pref` file by its ending and its content (`<preferences` and `<entry key`), so ATAK's Import Manager takes it. The other way is to put the file in ATAK's `config/prefs` folder and use *Load Preferences* in Settings, Device Preferences, Preference Management. ATAK's setting *Import Preferences Action* on that screen is Allow by default; with Deny the import is refused. I did not test either way on a device.

They can then change their callsign and team color again, and switch *Apply TAK Server profile updates* off. The file does not change that setting's value: it stays on until the user switches it off, which does no harm once the TAK.NZ server connection is deleted. Everything else in the settings files is an ordinary ATAK setting that the user can change in ATAK:

- The units, the coordinate display and the starting map layer.
- EUD Link (Settings, Control Preferences, Other General Control Preferences).
- The update server. After the connection is deleted, ATAK still tries to reach the TAK.NZ update server at each start while Auto Sync is on, and fails. This is harmless. It stops when the user switches off *Update Server* and *Auto Sync* in TAK Package MGMT Preferences.

The file does not delete the server connection or the certificates: ATAK's preference import can only write values, not remove them.

**Never put this file in a device profile.** Every device that received it would be unlocked. It is in its own folder, away from `standard-settings/`, and `push-device-profiles.sh` only pushes the files of `standard-settings/`, plus files you name. A shell test checks that the file unlocks every flag that the settings files set and that `standard-settings/` holds nothing else.

**Hosting.** A person who has left has no client certificate, so the file cannot come from TAK Server. It has to be published at a public address (for example the TAK.NZ documentation site) with the instructions above. That publication is not done yet.

## Tests

`test/DeviceProfiles/test-upload-device-profile.sh` and `test/DeviceProfiles/test-push-device-profiles.sh` run in CI, with a stub `curl` and `aws`.
