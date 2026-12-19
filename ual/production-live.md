# Production installation and recovery journeys

**Pending live evidence.** `production-live.mjs` is standalone, outside `ual/journeys`. It makes real changes to an OS account. A scratch `HOME`, a developer's computer, a shared runner or the ordinary `pnpm ual` harness is unsuitable. This document grants no permission to install, sign, serve, approve or interrupt anything. Each run needs a separately released live slot, an authorized operator, a reviewed manifest and a new offline disposable VM. Discard the VM after evidence collection, including after failure.

## Provision before the run

* Use the native architecture, Node **v24.24.0**, a clean environment and a non-administrator named `m9ual`. The OS home must be `/Users/m9ual`, `/home/m9ual` or `C:\Users\m9ual`. No existing Connect data, registrations, loaded jobs, personal software, sign-ins, model endpoints, shared mounts, proxy, injected Node options, launch settings or real secrets. No private signing keys on the VM. Keep the VM disconnected for the whole run: require `127.0.0.1` and only internal loopback addresses (`127.*`, `::1`, and on Darwin only `fe80::1` on `lo0`). The guard samples interfaces; enforce isolation outside the process as well. A nonce and directory checks cannot establish that a machine is disposable.
* Use a writable local filesystem with room for both releases, retained apps, extraction and a database snapshot. Provide real native utilities: macOS 14+ logged-in GUI session with launchd, `codesign`, `plutil`, `lsof`, `hdiutil`, `ditto` and `tar`; Linux systemd user manager and session bus, `/proc`, GNU utilities and `tar`; Windows x64 standard account with system `tar.exe`, Windows PowerShell 5.1 and `reg.exe`. Shell journeys also need `curl`, OpenSSH `ssh-keygen -Y verify` and a SHA-256 tool.
* Place the reviewed journey and `../scripts/install.sh` in their repository layout. Create private physical `~/m9/input` and parent directories; on POSIX the account must own them and its home, with no group/other write. Keep `~/m9/run` **absent**. Do not reuse a failed run or clean it for another attempt. Inputs must come from authenticated release inventories, with native executable modes and the expected package versions. Pins from the same unverified download do not establish trust.
* Prepare `~/m9/input/run.json` as UTF-8 JSON, at most 16 KiB. Independently supply its exact byte SHA-256 as the final argument. Use lowercase hex SHA-256 throughout. Scope `UAL_M9_DISPOSABLE` to this single invocation, set to the same fresh 32-lowercase-hex nonce as the second argument and manifest. No other arguments or Node flags.

```text
node ual/production-live.mjs <service|desktop|observe-update> <nonce> <run.json-sha256>
```

### Manifest contract

All modes require `disposable: true`, `nonce`, `mode`, `target` (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64` or `win32-x64`), `expires` (epoch milliseconds in the future, at most one hour out), `journey` (SHA-256 of this runner), `before`, `after` (distinct release versions in upgrade order, without build metadata) and `schemaCompatible` (boolean). Provide enough time for the whole journey, including the real ten-minute expiry where relevant. Every pair below is an array in `[before, after]` order. Digest pairs must be distinct.

| Mode | Additional fields | Input files or infrastructure |
| --- | --- | --- |
| `service` | `archives` (archive SHA-256 pair), `daemons` (extracted connectd SHA-256 pair), `schemas` (positive integer schema pair) | Each `enclavis-connect-<version>-<target>.tar.gz` under `input`, or `.zip` on Windows, containing the matching top-level folder. Use a pair with equal schemas for `true`; use a genuinely migrating pair with increasing schemas for `false`. |
| `desktop` | `installer` (script SHA-256), `outputs` (bundled `Contents/MacOS/connectd` SHA-256 on Mac, AppImage SHA-256 on Linux), `codeHashes` (Mac only, full `CandidateCDHashFull sha256` of each app), `port` (integer 1024–65535) | Mac or Linux only. `schemaCompatible: true`. Pre-provision the signed release mirror below. Both Mac releases must support native app placement and exchange. |
| `observe-update` | Same as Mac desktop, plus `scenario`, `outcome`, `feedManifestUrl` (exact HTTPS manifest URL baked into `before`), `feedManifest` and `feedArtifact` (SHA-256 of `input/latest.json` and `input/update.dmg`) | Apple silicon Mac only, compatible pair, `/0` mirror and production HTTPS feed. `outputs[1]` and `codeHashes[1]` refer to the actual incoming bundle, including for deliberately rejected releases. |

## Service journey

Run the compatible and incompatible pairs separately on each packaging target. The runner checks archive layout and both version commands, then uses the archives' real `connectd owner` commands. It uses `~/m9/run/data`, a custom socket, headless mode with `com.enclavis.connect.test.m9-<nonce>` on Mac, the account's user systemd unit on Linux or its actual HKCU Run value on Windows. It verifies fresh installation, restart, stop, refusal to overwrite an ordinary file at the socket path, start, and upgrade. Each activation must supply a new PID and start time, the expected health and status versions, schema and the same physical database. Native registration and process checks are platform-specific.

* All systems: while stopped, require refusal of a hard-linked error log, a second name for the database and separately redirected owner and lifecycle lease journals. The runner uses the socket sentinel as the log and journal target, checks its bytes and the registration, and restores the log. While the database has a second name it also calls real `reset --apply`, requiring refusal with no backup or data movement. A broken build could reset the disposable data. It removes only its own links after checking identities. Use filesystems that support hard links. Both releases must include the lifecycle protections under review.
* All systems: with the database back under one name, first point the reset command's database setting at the unrelated sentinel file. Require refusal before backup creation and verify the sentinel bytes. Then redirect `backups` to another fresh disposable directory (a directory link or Windows junction). Require a real `reset --apply` refusal with an empty target, no reset marker, and the same database and registration.
* Mac: verify the LaunchAgent job and executable, reject a stale expected version and an incomplete retained conductor, switch back, restart the selected helper, switch both ways while stopped and start again. The journey temporarily moves a retained conductor aside and restores it.
* Linux: check enabled user registration, `MainPID`, `/proc/<pid>/exe` digest and no outstanding `.previous`. Roll back by stopping and installing the retained release.
* Windows: check the exact Run command and process path, refuse a stale registered invocation and a running upgrade, exercise the registered startup arguments, stop before switching, require sign-in suspension and new registration, then reinstall the earlier release for compatible rollback. Use short paths; the entire registered command must be under 260 characters.
* Incompatible pair: the earlier build must be refused without changing the current registration or answering PID. On Windows also require refusal while stopped and a successful compatible start. Restart the compatible newer build. Both paths end with stop, preserving uninstall, reinstall and preserving uninstall while running. Verify disappearance of the socket and registration and the same nonempty database after each removal.

Optional **service only**: include `resetAfterRemoval: true` in the independently reviewed and pinned manifest only for a separately authorized reset of this run's disposable data. After both preserving removals, require a nonmoving preview and then a real `owner reset --apply`. Check that a single fresh backup holds the original database identity, application ID, schema and `quick_check`, with no reset marker or live data left at the moved names. Do not restart on the empty directory. Omit this field for ordinary installation journeys.

This does not prove an actual logout/login, credential use, destructive removal, journal recovery after a kill, the rendered reset flow or service startup from every desktop package. Those require separate native observations.

## Shell installer journey

Use a separately provisioned read-only loopback distribution at `http://127.0.0.1:<port>/<index>/`. The runner never starts a mirror. Each route supplies `SHA256SUMS`, `SHA256SUMS.sig` and the exact selected release filename. Use authentic signed sums for the embedded installer key and namespace. No redirects. Routes `/0` and `/1` serve the earlier and later signed releases. For the negative routes use **the later release**, so Linux cannot take its already-installed shortcut:

* `/2`: valid signed sums, complete artifact whose bytes disagree with the checksum.
* `/3`: sums with a nonmatching release signature.
* `/4`: valid signed sums, artifact transfer cut short of its declared length on every attempt. A 404 or a connection timeout is a different failure.

The installer runs with opening disabled under `~/m9/run/Applications`. Verify the first app remains identical after each rejection. Upgrade, verify retained bytes and identities, repeat without replacing the app (Linux also removes and requires repair of the menu entry), reinstall the older release, and verify both retained installations. This exercises file placement, not a running-service downgrade. The compatibility matrix determines which targets are certified.

## Signed window observer

Obtain `feedManifestUrl` from authenticated release settings independently of `latest.json` and its download URL. Include it in `run.json` before pinning the run. If the baked address cannot be verified, stop. Preflight checks the pinned manifest bytes and requires both URLs to use HTTPS without user information or fragments and to match by URL `host` (including any nondefault port). It does not read or override the app's baked settings.

Use a real production-mode `before` app with the native runner and the `connect_update` diagnostics. The installed app's **baked HTTPS URL** must work in the isolated environment with ordinary TLS validation. Serve the exact pinned `ConnectUpdaterManifestV1` bytes there and the updater-signed DMG at its same-host HTTPS `platforms["darwin-aarch64"].url`. The manifest must name `after`, its artifact SHA-256 and updater signature. Pin the original feed bytes even for `altered`. The installer mirror is not the updater. If the production feed cannot be made available offline under normal trust, record a blocker. Do not change the key, override trust, point a scratch build at a substitute server or reconnect the VM.

1. After `waiting-for-window`, open the installed app from `~/m9/run/Applications` normally in the disposable GUI account. Use the default account data folder and production LaunchAgent. Wait for `ready-for-check` before one real update check. The observer never takes a seat, sends a decision, alters a plan, interrupts a process or manipulates recovery files. Any human decision or controlled fault needs separate authorization and independent evidence. If the real path cannot produce the event, leave the scenario blocked.
2. Follow one row below. The runner binds the exact ordered event sequence to the original daemon PID, time, hashed attempt, feed and artifact, and any retained work directory. It checks signed identities, live database identity and, when present, snapshot identity, application ID, schema and SQLite `quick_check` read-only. It never queries business rows or restores a snapshot.

| `scenario` | `outcome` | Required observation |
| --- | --- | --- |
| `applied` | `applied` | One exchange; the original and snapshot are retained with a settled receipt. |
| `settings-switch` | `applied` | Same, followed by the Settings round trip below. |
| `replay` | `applied` | Completed confirmation answered again before Restart, one exchange and identical installed and saved directories. |
| `wrong-version` | `rolled_back` | Signed app names `after` but its signed sidecar reports a different version. Original returns, rejected incoming remains as `refused.app`. |
| `occupied` | `occupied` | Nonempty `previous-Enclavis Connect.app` already present before exchange; original and occupant remain. |
| `exchange-refused` | `exchange-refused` | Native exchange refused after reservation. Original stays installed, snapshot and staging marker remain. |
| `interrupted` | `quarantined` | Updater exits after exchange, before a terminal result. Preserve both apps and pending marker. Confirm the original PID exited. Require either a fresh, verified activation of the original helper or `confirmed-absence`: connect returned `ENOENT`, the socket is absent before and after an exact production LaunchAgent listing with `-` for PID and a numeric exit status. A missing job, stale socket, timeout, refused connection or invalid health reply fails the run. |
| `substitute` | `quarantined` | During the wrong-version probe a different directory containing the same signed original is substituted; it must not be promoted. |
| `damaged` | `quarantined` | Original directory remains but a sealed resource fails signature verification during recovery. |
| `unrelated` | `quarantined` | An unrelated installation appears during the failed probe and is left untouched. |
| `denied` | `unchanged` | Real Not now decision; capture the return to the window. |
| `expired` | `unchanged` | Wait through ten-minute expiry, then a late approval must receive the expired answer. |
| `wrong-digest` | `unchanged` | A well-formed but different confirmation digest reaches the real updater. Capture before expiry; the original plan is still open. |
| `altered` | `unchanged` | Download changes after preparation; the second verification rejects it. |
| `wrong-signer` | `unchanged` | Valid updater signature and intact bundle with a different app signer; unavailable during preparation. |

3. Capture the actual window as `~/m9/run/window.png` after the applicable terminal event, or after exchange and interruption for `interrupted`. Publish `window.json` **last**, by atomic rename. It must contain `nonce`, `scenario`, `outcome`, `feedManifest`, `feedArtifact`, `at` (epoch milliseconds after capture, never in the future), and `captureSha256`. For `occupied` add `expectedSavedIdentity`; for quarantines add that and `expectedInstalledIdentity`, independently recorded `dev:ino` strings for the expected directories. For `replay` take the first capture after application but before replay, then a distinct `replay.png` after replay. Include `firstInstalledIdentity`, `firstSavedIdentity` from the first result and `replaySha256`. Do not put plan digests or seat material in evidence.
4. Only for applied outcomes, wait for `waiting-for-restart` before choosing Restart. At `waiting-for-window-relaunched`, capture the newly opened installed window. For `settings-switch`, then wait for `waiting-for-settings-rollback`, use Settings to confirm the exact `before` version and capture the result. Repeat at `waiting-for-settings-forward` for `after`. At each prompt publish `<step>.png` followed by `<step>.json` with `nonce`, `version`, `at`, `captureSha256`, using the step name without `waiting-for-`. The relaunch must retire the original window PID without another daemon restart. Both Settings changes must update `chosen.json` and establish new live service identities while keeping the app and database in place.

Every capture must be a fresh physical PNG over 1 KiB and at most 32 MiB, with its original modification time between the required event and receipt. Use different captures for distinct steps. Receipts must be physical JSON files at most 16 KiB. A digest does not prove rendered content: independently review the captures and fault timing against the recorded results.

## Evidence and stop rules

Keep the reviewed manifest and pins, package provenance, OS/architecture, runner hash, exit status, `~/m9/run/evidence.jsonl`, required captures and receipts, and an independent review of the observed behavior. The script flushes JSONL after each step; require exit 0 and a final `completed` for the scoped mode. Exit 2, incomplete evidence, a missed branch, a changed manifest, network or time guard failure, or an unverifiable witness is not a pass. Never export an entire home, service log, database, key or credential store. A failure may leave registration or a daemon active. Isolate and discard the VM; do not retry against it. No result here establishes release clearance by itself.
