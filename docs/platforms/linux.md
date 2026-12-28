# Connect on Linux

Connect runs on Linux on x64 and arm64, with its window or with none. The desktop app comes as an AppImage and a deb. The headless tarball holds the daemon, built on the pinned official Node runtime, and the `enclavis-connect` and `connect` commands. The Linux workflow (`.github/workflows/linux.yml`) proves it on the GitHub hosted runners `ubuntu-24.04` and `ubuntu-24.04-arm`, named on https://docs.github.com/en/actions/reference/runners/github-hosted-runners.

This page maps every part of Connect that assumed a Mac, and says what each part does on Linux.

## Folders and the socket

| Part | On a Mac | On Linux |
|------|----------|----------|
| Data folder | `~/Library/Application Support/Enclavis Connect` | `$XDG_DATA_HOME/enclavis-connect`, else `~/.local/share/enclavis-connect`. `ENCLAVIS_CONNECT_DATA_DIR` wins on both. |
| Owner socket | `connectd.sock` in the data folder | `$XDG_RUNTIME_DIR/enclavis-connect.sock`. A shell without that variable, such as cron, finds the same folder at `/run/user/<uid>`. With a named data folder, or with no runtime folder at all, it is `connectd.sock` in the data folder. `ENCLAVIS_CONNECT_SOCKET` wins. |
| Service logs | `connectd.log` and `connectd.error.log` in the data folder, written by launchd | The same two files, written by systemd, in `$XDG_STATE_HOME/enclavis-connect` (else `~/.local/state/enclavis-connect`). With a named data folder they stay in the data folder. Recent errors and the 4 MiB log trim read them there. |
| Filesystem check | `df --libxo=json` | GNU `df --output=fstype`. Connect refuses a data folder on NFS, SMB, CIFS, 9p, sshfs or any FUSE mount. |
| Enclavis runner | The installed runner, found from the default data folder | The same. With a named data folder, as in a microVM guest, Connect reaches only the runner `ENCLAVIS_CONNECT_RUNNER` names, as JSON `{"command","baseDir"}`, and none without it. |

Shared code: `defaultDataDirectory`, `defaultSocketPath` and `serviceLogDirectory` in `packages/connect/src/internal/lifecycle/connect-environment.ts`. The CLI, the daemon and the control client all ask these.

## Starting and stopping

| Part | On a Mac | On Linux |
|------|----------|----------|
| Start at login | Launch agent, `enclavis-connect install`, `start`, `stop` | systemd user service: `enclavis-connect service install`, `start`, `stop`, `restart`, `status`, `uninstall`. `service unit` prints it. Run `loginctl enable-linger` to keep it running after you log out. With no systemd user manager, as in a container or a microVM guest, `service start` first copies connectd and its files to `runtime/<version>` in the data folder and points `runtime/connectd` at that copy, as the desktop app does. A harness runs that program for its pass, so a harness can turn on. Then it runs that copy detached in its own session with its output in the service logs, waits up to 60 s for it to answer status and exits 0, or ends it, prints the end of both logs and exits 1. A second start finds the running connectd and starts no copy. `service stop` asks it to stop on its owner socket, and sends SIGTERM only when that ask fails; `restart` and `status` work the same way. `install` and `uninstall` still need systemd. |
| `connectd lifecycle ...` | Drives the launch agent | `install`, `start`, `restart`, `stop`, `uninstall`, `diagnose` and `paths` drive the same systemd user service. The desktop app uses them. The rest refuse plainly and name the `service` commands. |
| Stop and remove from the control API | Drives the launch agent | Answers 503 `lifecycle_unavailable`. The product view still lists the action, so the refusal comes from the daemon. |
| Hints in `reset`, `credentials` and `docs` | `enclavis-connect stop` or `start` | `enclavis-connect service stop` or `start`. |
| `doctor` start at login line | Reads the launch agent | Says to run `enclavis-connect service status`. |
| SIGTERM | Stops cleanly | Stops cleanly and prints `connectd stopped signal=SIGTERM`. |

The service unit carries the data folder, the socket, `XDG_DATA_HOME` and `XDG_STATE_HOME` from the shell that installed it, so the service and that shell always use the same folders.

## Activity

`enclavis-connect control activity` is a read. It needs no `--confirm`, prints one JSON object and exits 0. A host that suspends an idle machine can ask it before it suspends.

| Field | Meaning |
|-------|---------|
| `busy` | `true` while a model or tool call, a scheduled run or an agent turn is live. |
| `open` | How many runner WebSockets devices hold open through Connect: one for each open tab. An open tab with nothing live is not busy and does not move `lastActivityAt`, so the machine can idle with a tab open. |
| `lastActivityAt` | The newest start or end of any of the work `busy` counts, as an ISO time. `null` when there is none. |
| `nextDueAt` | The earliest next time of a live schedule in this data folder, as an ISO time. `null` when there is none. |

## Secrets and approvals

| Part | On a Mac | On Linux |
|------|----------|----------|
| Secrets | macOS keychain | Sealed in the data folder with AES-256-GCM (`credential-key` and `credentials.sealed`, mode 0600). Connect refuses either file when anyone but its owner can read it. The keychain probe answers ready. |
| Headless | Off unless `ENCLAVIS_CONNECT_HEADLESS=on` | On when `enclavis-connect service install` made the service, which sets `ENCLAVIS_CONNECT_HEADLESS=on`. Off for the desktop app, unless that variable is set. |
| Window only actions | The Connect window | The Connect window. connectd gives it the seat only when the program on the socket runs as the same account from the same executable bytes as the desktop app the service names. That stops a script that only sends a header, not a program of the same account that runs the app itself or traces it, so the owner's system account stays the boundary. On a headless Connect, the owner's own command line with `--confirm`: `enclavis-connect control <action> <operation> [input] --confirm`. The confirm counts only on the owner's socket. This covers approvals: `enclavis-connect control invocations.resume resume '{"invocationId":"...","continuationId":"...","decision":"approve"}' --confirm`. |
| Touch ID | Window setting | The window shows "Touch ID needs a Mac. Here you approve in this window." with no switch. The command line refuses: "Touch ID needs a Mac. On Linux, approve in the Connect window, or with --confirm on a headless Connect." |
| Press for yes | Window setting | The window shows no switch. Turning it on from the command line is refused with the same advice. |
| 1Password app check | Checks the app's code signature with `/usr/bin/codesign` | Not offered. Linux has no `codesign`, so Connect never trusts a 1Password program there. |

## Mac only features

Each refuses plainly on Linux. None of them is lost data: the rest of Connect works.

| Feature | Why | On Linux |
|---------|-----|----------|
| iMessage channel | Reads and sends through the Messages app | Prepare refuses with `imessage_needs_mac`. |
| Browser (OpenCode Browse) | The Chrome extension route needs root owned folders on Linux | Shows "Browser needs a Mac for now". The Linux Browse builds are pinned, so the gap is only the extension route. |
| Terminal window for panes | Opens a Terminal.app window | Refuses and says to open your own terminal and run `enclavis-connect run "<name>"`. The panes still run. |
| Workbench (herdr) start | The workbench server drives a Mac terminal | Refuses. The herdr Linux downloads are pinned, so updates resolve. Process lookups that use `lsof` and `ps` give less detail. |
| Executable packages | Run only inside the Mac sandbox | Connect does not start them. |
| Window snapshot | A test hook that reads the Mac web view | Not offered. The Linux launch smoke takes a screen capture instead. |

## Reach the member's Mac from a cloud guest

A cloud computer can use the member's real Mac browser. The guest pairs a second data folder as a
device of the Mac and runs a loopback proxy to it. The `mac-reach-guest` journey proves this path.

On the Mac, in the Connect window, or headless with `--confirm`:

```sh
enclavis-connect devices relay wss://relay.enclavis.io/relay
enclavis-connect devices pair --name "Cloud computer"     # prints the pairing code
enclavis-connect devices reach <device> full               # after the guest pairs
```

In the guest:

```sh
export ENCLAVIS_CONNECT_DATA_DIR=/workspace/.enclavis-connect-mac
mkdir -p -m 700 "$ENCLAVIS_CONNECT_DATA_DIR"
enclavis-connect remote pair --relay wss://relay.enclavis.io/relay --code <code> --name "Cloud computer"
(umask 077; enclavis-connect remote token > "$ENCLAVIS_CONNECT_DATA_DIR/mac-token")
exec enclavis-connect remote run --port 8751
```

The guest can also pair with no code. No pairing secret then crosses the web, the team cloud or the
backend:

1. The guest runs `enclavis-connect remote key`. It makes its own X25519 key once and keeps it in
   `paired-mac.json` with mode 0600. It prints `{"publicKey":"<43 characters>"}`. A second run prints
   the same key.
2. A paired phone link sends `devices.pair_computer` as a commit with `{"publicKey":"...","name":"..."}`.
   The name has 1 to 64 characters. A cloud link gets HTTP 403 `connect_local_only`, and a device link,
   the guest included, gets HTTP 403 at the link.
3. Connect asks the owner "Pair your cloud computer" and answers `{"state":"waiting","askId":"..."}`.
   Nothing is paired yet. The owner approves in the window or on the phone. Over the Enclavis web link
   there is no ask: the answer is at once `{"state":"approved","result":<ComputerPairingV1>}`.
4. The phone reads `remote_change.read` with that askId. Once approved, the answer is
   `{"state":"approved","result":<ComputerPairingV1>}`. Only the phone that asked can read it, until the
   ask expires.
5. The guest runs `enclavis-connect remote adopt '<ComputerPairingV1 as JSON>'`. Then the same
   `remote token` and `remote run` steps work.

ComputerPairingV1 is `{"schema":"ComputerPairingV1","deviceId","relay","route","macKey"}`. An approved
cloud computer starts at full reach with no asks, as below. It replaces the cloud computer paired
before, never a device the owner paired with a code. The same key sent again answers ComputerPairingV1
at once with no ask, and keeps the reach the owner set. A key that is paired as another device is
refused.

`remote run` stays in the foreground and listens on 127.0.0.1:8751 only. Keep it as the retained
process. Port 8751 is fixed so the Codex entry does not change. It does not clash with the guest's
own Connect. The token file has mode 0600.

Codex entry, with `export ENCLAVIS_MAC_TOKEN=$(cat /workspace/.enclavis-connect-mac/mac-token)`:

```toml
[mcp_servers.mac]
url = "http://127.0.0.1:8751/mcp"
bearer_token_env_var = "ENCLAVIS_MAC_TOKEN"
```

The browser tools show as `browser.*`. Call one with `invoke`, for example
`{"path":"browser.navigate","input":{"url":"https://example.com"}}`. A new device reaches read
tools only, so a browser call fails with `permission_denied` until the owner sets reach full.

Reach full also turns off every ask for that device alone, so its calls run without the owner's
yes. Activity says each one was allowed by the owner's setting. Home settings stay as they are, and
a Toolkit rule that asks still asks. The owner can turn an ask back on for the device in Trust, for
example:

```sh
enclavis-connect control trust.change commit '{"scope":"harness:<device>","key":"ask_changes","value":true}' --confirm
```

That choice stays until the owner sets reach full again. Reach reads needs no ask, since the device
then reaches read tools only. When the Mac is off or Connect is not running, a call fails at once
with HTTP 503 and code `mac_unreachable`.

### Sign-ins on the cloud computer

The owner's one Approve that pairs a cloud computer also gives it what the Mac's Connect has: the
harness sign-ins, the Toolkits and their rules, the data connections and the memory. The member does
not sign in or set anything up again in the cloud. The Mac copies each sign-in as it is, so the Mac
and the cloud computer share one sign-in. When one of them renews it, the other can be signed out.

- What goes, in one HandoverV1 under one digest:
  - `harnesses`: Claude Code, Codex and OpenCode, whether Connect has each on, and its Toolkit.
  - `files`: the sign-in file of each harness that is on. Codex is `auth.json` in `CODEX_HOME` or
    `~/.codex`. Claude Code is `~/.claude/.credentials.json`, or the login keychain item when there
    is no file. OpenCode is `opencode/auth.json` in `XDG_DATA_HOME` or `~/.local/share`.
  - `parts.toolkits`: every Toolkit with its default action and rules, `require_approval` included.
  - `parts.settings`: the Trust settings for Home, each connection and each harness, the tool
    scopes, the tool input rules and the approval rules.
  - `parts.connections`: each tool and model connection with its tools or models and its secret.
    A connection the team cloud lends, a source Connect runs itself and an executable package are
    not sent.
  - `parts.memory`: the active memory items, newest first, up to 512 KiB of text.
- How: `remote run` asks the Mac at start, and again when the Mac says its copy changed. A change
  to any part changes the digest. The copy goes only inside the sealed link. Connect never logs it.
  Activity on the Mac shows one line, for example "Sent your sign-ins for Codex, the connections
  Google, 2 Toolkits, 14 memory items to Cloud computer".
- Who gets it: only a live device paired as a cloud computer. A phone, the team cloud and every
  other device are refused, and the Mac reads nothing for them.
- Where: each sign-in file goes under the guest's `HOME`, at the same paths as above with mode 0600,
  in folders with mode 0700. Each file is written to a temporary file first and then renamed.
  `remote run` gives the rest to the guest's own Connect with `devices.handover_take`, over the
  socket in `ENCLAVIS_CONNECT_SOCKET`. Set it to that Connect's socket, for example
  `/workspace/.enclavis-connect/connectd.sock`, as `remote run` keeps its own data folder. Connection
  secrets go to its sealed credential store, `credentials.sealed` with mode 0600. Toolkits, rules,
  connections and memory go to its own store. The guest then turns on each harness the Mac has on,
  through the same attach as the Connect window.
- Memory: the guest's agents see the Mac's memory as a copy. The Mac is the one source. Memory the
  guest learns itself stays on the guest. Team Brain sync does not reach the guest, as it carries
  only team items.
- A harness not installed yet: the guest says so in plain words and leaves it off. The guest looks
  again at each Pong, so once the program is on the `PATH` it turns on with no restart. On the cloud
  computer, Claude Code and Codex install to `/workspace/.local/bin` and OpenCode to
  `/workspace/.opencode/bin`.
- What stays: a sign-in file or connection secret the guest renewed after the last handover is
  kept, and `remote run` says so.
- Turning it off: when the owner turns a harness off or removes a connection or Toolkit on the Mac,
  the guest removes it on its next pull.
- Removing the cloud computer: its link is refused with `device_removed`. The guest then deletes each
  sign-in file, connection and secret, Toolkit change, rule and memory item the Mac handed over that
  is still as handed. It keeps what it renewed itself, turns the harnesses it turned on off, and
  logs one line.
- `enclavis-connect remote handover` asks once and says what was taken. `handover.json` and
  `handed-over.json` in the guest data folder keep what was taken and a digest of each sign-in and
  secret. They hold no sign-in or secret.

## Runtime fetched tools

Connect fetches these only at setup, and runs a file only when its digest matches the pin.

| Tool | Linux x64 | Linux arm64 |
|------|-----------|-------------|
| Node for the daemon (24.19.0) | `node-v24.19.0-linux-x64.tar.gz` from SHASUMS256.txt | `node-v24.19.0-linux-arm64.tar.gz` from SHASUMS256.txt |
| Codex CLI 0.177.3 (npm) | `@openai/codex@0.177.3-linux-x64`, registry integrity | `@openai/codex@0.177.3-linux-arm64`, registry integrity |
| Kimi Code 0.43.1 (GitHub release zip) | sha256 `757dd5b9…1756` | sha256 `ec138213…93a7` |
| OpenCode Browse 0.1.1 | archive and program digests pinned | archive and program digests pinned |
| herdr | resolved from the herdr manifest for `linux-x86_64` | resolved for `linux-aarch64` |

The full digests are in `packages/connect/src/agent-access/acquisition-registry.ts`, `sources/upstream-pins.json` and `sources/runtime-pins.json`. Each was read from the vendor's own release, never guessed.

- Kimi Code installs from a zip, so Linux needs `unzip` at `/usr/bin/unzip`. Without it Connect says to install the `unzip` package.
- Codex runs from the official npm platform package, from its `x86_64-unknown-linux-musl` or `aarch64-unknown-linux-musl` folder.

Harnesses Connect does not fetch: Claude Code, Cursor CLI, OpenCode, Pi, Hermes, Grok Build, Kilo Code and Droid. On a Mac Connect points to each vendor's own install. On Linux it offers no install for them: install the vendor's own Linux build, then Connect finds it on the path. Connect looks in the daemon's own `PATH`, so a harness that lives only in a shell profile folder, such as an nvm or Linuxbrew folder, needs that folder on the service's path.

## Small differences

- Some subscription sign ins (GitHub Copilot, Muse Code, Antigravity) send the vendor's own client user agent, which names a Mac. Connect sends the same one on Linux. No test with a real account has checked whether a provider treats it differently.
- Desktop updates check the app with `codesign`. The Linux app does not update itself: Check for updates says so. Install the newer deb or AppImage.
- `doctor` and `docs` say "this computer" rather than "this Mac". A few reach texts still say "on your Mac".

## Code runner containment

Each code mode program runs in its own process. On Linux the guard `connectd-runner`, beside `connectd`, holds that process at the strongest level the system allows. `enclavis-connect status` and `doctor` name the level. Before the first program they name the level a runner would start at, found once with a quick check, and start no runner.

| Level | What holds the runner |
|-------|-----------------------|
| `namespaces` | Its own network, process and mount namespaces, the system call filter, and it ends with Connect. |
| `seccomp` | The system call filter: no network, no signal to Connect, and it ends with Connect. It still sees other processes. |
| `pdeathsig` | The system refused the filter. It ends with Connect, and Node's permission model is all that limits it. |
| `none` | The guard is missing. Connect ends its runners when it stops, and a runner ends when its link to Connect closes. A runner busy in one long step when Connect is killed lives until that step ends. |

Ubuntu 24.04 refuses user namespaces to programs AppArmor does not name. So the package decides the level there:

| Package | Level on Ubuntu 24.04 |
|---------|-----------------------|
| deb | `namespaces`. The deb places an AppArmor profile at `/etc/apparmor.d/enclavis-connect-runner` and loads it. The profile lets only `/usr/lib/Enclavis Connect/resources/connectd-runner` make a user namespace. Removing the deb unloads and deletes it. |
| Tarball | `seccomp`. It ships no profile, because a profile for a folder you can write would let any program there make namespaces. |
| AppImage | `seccomp`, for the same reason. |
| Docker | `seccomp`. The compose file's flags refuse user namespaces. |

Where AppArmor does not restrict user namespaces and the system allows them, every package can reach `namespaces`.

## Docker

`packaging/docker` builds from the Linux tarball, on `debian:bookworm-slim` pinned by digest. Connect keeps its data in `/data/connect`, one folder below the volume, because it refuses to own the home folder itself. The workflow builds the image on both runners, starts the team server and the relay with compose, checks both health checks and `enclavis-connect status`, then stops them with SIGTERM.

## Desktop

The desktop app is the same Tauri app as on a Mac, built for Linux with `tauri.linux.conf.json`. The workflow builds an AppImage and a deb on each runner.

| Part | On a Mac | On Linux |
|------|----------|----------|
| Data folder and socket | Fixed Mac folder | The app asks the bundled `connectd lifecycle paths`, so it uses the same XDG folders as the daemon. |
| Resources | `Contents/Resources` | The deb puts the app at `/usr/bin/enclavis-connect-desktop`, the service at `/usr/bin/connectd` and the rest in `/usr/lib/Enclavis Connect`. |
| Start, stop and the service view | Launch agent | The systemd user service `enclavis-connect.service`, placed and started by the app. |
| Folder pickers | Mac panel | The Tauri folder dialog. |
| Approvals | Touch ID or a click in the signed app | A click in the window. If a Touch ID mark is in the data folder, the window cannot approve. |
| Open log, reveal a folder, open a link | `open` | `xdg-open`. The deb depends on `xdg-utils`. |
| Copy the usage card | Mac clipboard | The GTK clipboard. |

The `enclavis-connect` and `connect` commands are in `/usr/lib/Enclavis Connect/bin`. The deb also puts a copy of `enclavis-connect` at `/usr/bin/enclavis-connect`, so it is on the path. Link `connect` as in the tarball steps, or install the tarball for the command line.

Tauri downloads the AppImage tools it needs, unpinned, unless they are already in its tools folder. The desktop job puts them there first. `packaging/linux/appimage-tools.txt` names each one at a fixed release with its SHA-256: AppRun, linuxdeploy, its gtk, gstreamer and appimage plugins, and the AppImage runtime. The job refuses a file whose SHA-256 does not match. It hands the runtime to appimagetool in `LDAI_RUNTIME_FILE`, so appimagetool does not download its own. The build fails if Tauri still downloads a tool, or if the AppImage does not carry the pinned runtime.

The desktop job in the Linux workflow builds both bundles, names them `Enclavis-Connect-<version>-linux-<arch>.deb` and `.AppImage`, writes `SHA256SUMS`, installs the deb and checks where its files land and that `enclavis-connect` is on the path. Then it starts the app under `xvfb` with a small window manager. It waits until the app has started its service and `enclavis-connect status` answers, reads the window with OCR until the main view shows, saves one screen capture, closes the window and checks that the app quits with code 0.

Then it proves the AppImage alone. It removes the service, the deb and the service's placed `connectd`, and starts the AppImage. The runner has no FUSE, so it uses `--appimage-extract-and-run`, the documented form that unpacks the AppImage to a temporary folder and runs it from there. The same checks follow: the service is placed again and answers, OCR reads the main view, a second screen capture is saved, and the window closes with code 0. The bundles and both captures are uploaded as artifacts.

## How the Linux workflow proves it

Each runner job installs, runs `pnpm run ci` (typecheck, cargo test, the full vitest suite, the guard and the generated file check), checks the Node archive against the pin and SHASUMS256.txt, builds its own tarball, then runs `scripts/linux-smoke.mjs`. The smoke uses loopback only, with a stand in model provider, a stand in MCP server and a stand in Cursor CLI. No real account or key is used. It:

1. unpacks the tarball and starts `connectd` with only XDG folders set;
2. checks `status`, the socket in the runtime folder and the data in the XDG data folder, and that status named the code runner's level without starting a runner;
3. adds the stand in provider and tool server, makes a toolkit where `echo` needs approval, and attaches the stand in Cursor CLI, which makes its own check call through Connect;
4. calls `ping` from an `execute` program, as a harness does by default, then turns code mode off;
5. calls `echo` as a plain tool, which waits; approving without `--confirm` is refused, approving with it runs the call once;
6. makes one model call; the provider gets the owner's key from Connect, and the harness never holds it;
7. starts a relay with a throwaway loopback certificate, pairs a device, and calls `ping` from the device through the relay;
8. invites one team member, who joins through the relay and lists the team;
9. stops the daemon, the relay and the device with SIGTERM;
10. checks the systemd unit with `systemd-analyze verify`, then installs it as a user service, checks status, the runtime socket and the state folder log, stops it and removes it;
11. searches every log and data folder log for the stand in key, which must appear 0 times. A positive control first finds it where it is known to be.

A second step runs the tarball in the Dockerfile's pinned base image, which has no systemd, with `scripts/no-systemd-smoke.mjs`. One `service start` must exit 0 and leave connectd running in its own session, logging to the data folder and holding its harness port on 127.0.0.1, where `/v1/models` refuses no pass and answers a delegation. It must reach a loopback stand in runner that `ENCLAVIS_CONNECT_RUNNER` names. A second start must find it and start no copy, and `service stop` must end it. A start with only the old name, `ENCLAVIS_CONNECT_SCRATCH_RUNNER`, must reach no runner.

## Tests skipped on Linux

Linux runs the whole suite except these tests. Each title says why it is skipped:

- 15 tests in `tests/conformance/lifecycle-ownership.test.ts`. They drive `connectd lifecycle`, which runs the macOS launch agent and refuses on Linux. The smoke proves the systemd user service in their place.
- "stores, reads back and removes credential material" in `tests/conformance/composition.test.ts`. It drives the macOS keychain through `/usr/bin/security`. Linux keeps secrets in the sealed file, which other tests cover.

The test of the real Claude Code binary in `tests/conformance/claude-adapter.test.ts` skips on any machine without that binary, as it did before.

The runners install `zsh`, for the macOS version gate test from the Mac installer, and Bun, for the test that runs the OpenCode plugin as OpenCode does.
