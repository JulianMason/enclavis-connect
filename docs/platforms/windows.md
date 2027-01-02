# Connect on Windows

Connect's daemon and command line run on Windows x64. The proof is the `Windows` workflow in `.github/workflows/windows.yml`. It runs on the GitHub hosted `windows-2025` image, which is Windows Server 2025. GitHub names that label on https://docs.github.com/en/actions/reference/runners/github-hosted-runners and offers no hosted Windows 11 image. Windows 11 and Server 2025 share the same pipe, DPAPI, ACL and Run key behaviour that Connect uses, but Windows 11 itself is not proved here.

The desktop app does not build on Windows yet. See The desktop app, below.

## What Connect does on Windows

Each item names what macOS or Linux does, what breaks on Windows, and what Connect does instead. The Windows calls live in `packages/connect/src/internal/lifecycle/windows-host.ts`. Every other module keeps one small `process.platform === "win32"` branch.

### Owner and agent sockets

macOS uses a unix socket file at `<data>/connectd.sock`, and Linux one at `$XDG_RUNTIME_DIR/enclavis-connect.sock`, each with mode 0600. Windows has unix sockets but no mode bits on them, so Connect uses a named pipe.

- The path `<data>/connectd.sock` stays. On Windows it is a small file that holds the pipe name. Agent settings carry the file's path as they carry the socket path on macOS, so no setting changes shape.
- The pipe name is `\\.\pipe\enclavis-connect-<32 random hex>`, made fresh each time the daemon starts. Anyone can list pipe names on a machine, so the name is not a secret. It only stops other programs from guessing the name before the daemon starts.
- The file is written with the `wx` flag, so it is never overwritten in place. A stale file from a crashed daemon is removed after the single owner lock is taken, as the stale socket is on macOS.
- Clients read the file and connect to the pipe it names. A file that names anything other than an `enclavis-connect-` pipe is refused. See `controlEndpoint` in `control-client.ts`.

What protects the pipe. Connect relies on libuv's default and sets nothing itself:

- Node's `net.Server.listen(pipeName)` creates the pipe through libuv. In libuv v1.52.1 (`src/win/pipe.c`, `pipe_alloc_accept`) the call is `CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | WRITE_DAC | FILE_FLAG_FIRST_PIPE_INSTANCE (first instance), PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, NULL)`. The security attributes are `NULL`, so Windows gives the pipe the default access list of the process token.
- That default gives full control to SYSTEM, the Administrators group and the user who started the daemon, and read access to Everyone and Anonymous. Read access does not let a client send a request, so another user cannot ask the daemon anything.
- `FILE_FLAG_FIRST_PIPE_INSTANCE` makes the listen fail if a pipe of that name already exists, so another program cannot sit on the name first.
- Node's `readableAll` and `writableAll` listen options call `uv_pipe_chmod`, which adds Everyone with read or write. Connect does not set either.
- The pipe name sits in the data folder, which only the current user can read (see Data folder, below).

What is left:

- Another local user can open the pipe for reading if they learn its name. They cannot send a request, but an open handle holds one pipe instance, so a hostile local user could tie up instances. That is a denial of service risk, not a data risk.
- libuv does not set `PIPE_REJECT_REMOTE_CLIENTS`. Remote pipe access needs SMB and a remote account that the default access list admits, which is the same user or an administrator. Connect does not open its own pipe to the network.
- Administrators and SYSTEM can open the pipe. On Windows they can read the user's memory anyway.

The runner evidence is under Evidence from the runner, below.

### Data folder

- macOS: `~/Library/Application Support/Enclavis Connect`. Linux: the XDG data folder. Windows: `%LOCALAPPDATA%\Enclavis Connect`, or `%USERPROFILE%\AppData\Local\Enclavis Connect` when `LOCALAPPDATA` is not set. `ENCLAVIS_CONNECT_DATA_DIR` still wins.
- Local, not Roaming, because the folder holds sealed secrets and a database tied to this machine.
- Windows ignores the 0700 mode. Each time the daemon starts, Connect writes the folder's whole access list as one entry, `D:PAI(A;OICI;FA;;;<user SID>)`, through Windows PowerShell 5.1 (`DirectorySecurity.SetSecurityDescriptorSddlForm` and `Directory.SetAccessControl`). The folder stops inheriting from its parent and only the current user has access, passed down to every file in it. The SID is the process's own, from `WindowsIdentity.GetCurrent()`.
- The list is written whole on purpose. A process started as administrator creates folders with an extra entry for the Administrators group, and granting the user alone would leave that entry in place. The first runner pass showed exactly that.
- The checks that refuse a data folder inside a shared or system folder also refuse `AppData`, `AppData\Local` and `AppData\Roaming` themselves.

### Secrets

macOS uses the login keychain. Headless Linux seals each secret with AES-256-GCM under a random key in `credential-key`, mode 0600.

Windows uses the same AES-256-GCM file store, but the key is sealed with DPAPI for the current user:

- The key file is `credential-key.dpapi`. It holds 32 random bytes sealed with `ProtectedData.Protect` in `CurrentUser` scope, with the extra entropy `Enclavis Connect credential key v1`.
- Only the same Windows user, signed in on the same machine, can unseal it. Another user, or a copy of the file on another machine, gets an error and Connect refuses to start its store.
- Connect calls DPAPI through the Windows PowerShell 5.1 that ships in System32, started without any `PSModulePath` it inherited, since one from PowerShell 7 points 5.1 at modules it cannot load. The script is fixed and the bytes go in on standard input, so no data is ever part of a command line. No new dependency is added. The key is unsealed once per process and kept in memory.
- The mode bit check that refuses a key file others can read is skipped on Windows. Connect checks only that the path is a file. The folder's access list is the boundary.

### File permission checks

Every check that reads POSIX mode bits is skipped on Windows, where `stat` reports made up modes. The data folder's access list does that job instead.

### Local drive check

The owner database refuses network file systems. macOS asks `statfs`. Windows asks Windows PowerShell for `[IO.DriveInfo]::new('<letter>:\').DriveType`:

- `Fixed`, `Removable` and `Ram` pass. `Network` and any `\\server\share` path are refused as a network folder. Any other answer is refused as unverifiable.
- The answer is kept per drive letter. The first ask can take over five seconds on a cold runner.

### Signals and clean stop

Windows has no signal one program can send another to end cleanly. `process.kill(pid, "SIGTERM")` on Windows ends the process at once.

- `enclavis-connect service stop` posts `/v1/control/stop` on the owner pipe. The daemon answers 202 and then ends exactly as it does on SIGTERM: it closes listeners, flushes the database and removes the socket file.
- Ctrl+C in a console still reaches the daemon as SIGINT.

### Start at sign in

macOS uses a LaunchAgent. Linux uses a systemd user service. On Windows:

- `enclavis-connect service install` requires a stopped service. It starts the selected build, checks the responding PID and version, writes `Enclavis Connect` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, and reads it back. The packaged command is `"<connectd.exe>" "owner" "service" "start" "--registered" "<data>" "<socket>" "<database>" "<key-file>"`. Empty arguments select defaults. These are paths, never key bytes. Keep the entire line below 260 characters. No administrator is needed.
- `service start` starts the daemon detached with no window, with `ENCLAVIS_CONNECT_HEADLESS=on`, and waits up to 60 seconds for the owner pipe to answer. Output goes to `connectd.log` and `connectd.error.log` in the data folder. The packaged build starts it through `connectd-runner.exe detach`, which passes the daemon only its three standard handles (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`). libuv starts every child with all inheritable handles (`CreateProcessW(..., bInheritHandles = 1, ...)` in `src/win/process.c`), so a daemon started directly from a shell that captures the command's output kept the shell's pipe open and the shell waited for ever.
- `service stop`, `restart`, `status` and `uninstall` do what they say. `uninstall` keeps the data. `service unit` prints the Run key value without writing it.
- A Scheduled Task would also work but needs more moving parts. A Windows Service runs as a service account, not as the user, so DPAPI CurrentUser would not apply. Neither is used.

`connectd lifecycle` drives the macOS LaunchAgent and Linux desktop service. Windows supports only `lifecycle version`; use `enclavis-connect service` for the Windows service.

Use a separate release folder for upgrades. Stop the running service with the old CLI and install from the new one with identical settings. Before launching a different build, Connect removes the old Run command so it cannot reopen migrated data at sign-in. An interruption may leave sign-in disabled. Check status and compare the actual Run value with `service unit` before signing out. Stop the service and rerun `service install` from the compatible release to repair it. The starter may briefly show a console. A successful direct registered start does not prove the next Windows login will start it. See [recovery limits](../release/install.md#recovery-and-rollback).

### Approvals

There is no Connect window on Windows yet. The daemon runs headless, so window only actions take the owner's own `enclavis-connect control <action> <operation> [input] --confirm` on the owner pipe, as on a headless Linux box.

- Touch ID settings are refused with: "Touch ID is a Mac feature, and Connect on Windows has no Windows Hello step yet. Approvals take your own --confirm on this computer."
- Press for yes is refused, as on a headless Linux box: it needs the Connect window to catch the owner's own click or key. Connect on Windows is always headless, so the owner's own `--confirm` on their own pipe is how they approve.

### Starting agents

- Connect never starts a shell and never builds a command string. Arguments go to the program as a list.
- On Windows Connect looks only for `<name>.exe` on the path. An npm `.cmd` shim needs `cmd.exe` to run, and Node 24 refuses to spawn `.cmd` and `.bat` files without a shell (EINVAL, from the CVE-2024-27980 fix). Agents that install only a `.cmd` shim are not found. Point Connect at the agent's `.exe` instead.
- Agent processes get `SystemRoot` and `USERPROFILE` in their environment, which Windows programs need to start.

### Paths

- Absolute path checks use `path.isAbsolute`, so `C:\` paths and `\\server\share` paths are accepted where `/` paths were.
- "Inside this folder" checks join with the platform separator.
- The acquisition installer walks folders from the drive root (`C:\`), not from `/`.
- The OpenCode plugin runtime's file names use `/` on every system, so its pinned digest is the same on Windows.

### Line endings

Connect reads and writes LF. The repo's `.gitattributes` sets `* text=auto eol=lf`, so Git on Windows checks text out with LF too and pinned source digests match. The `.cmd` shims the packager writes use CRLF, which `cmd.exe` needs.

### Links in place of Connect's own files

On macOS and Linux Connect opens the file that records its agent address with `O_NOFOLLOW`. Windows has no such flag, so Connect checks for a link first and treats a linked record as lost. The data folder admits only the current user, so nobody else can swap the file in between.

### Folder flush

On macOS and Linux Connect fsyncs a folder after it renames a file into it. Windows cannot open a folder to flush it (EPERM). NTFS journals the rename itself, so Connect skips that step on Windows.

### The SQLite module

Connect uses Node's built in `node:sqlite`. No native module is built, so nothing changes on Windows.

### Browser and the Herdr pane

- Browser setup finds browsers, their profile folders and the extension file the macOS way. On Windows it refuses with "Browser is not on Windows yet". The Browse Windows build is pinned (below) for when it is wired.
- The Herdr pane installs and drives the macOS build only. On Windows it reports `herdr_platform_asset_unavailable`. Herdr ships a Windows zip (pinned below), not yet wired.

### Tool pins

Each pin below was fetched from the vendor's own release files and hashed here.

| Tool | Version | Windows file | SHA-256 | State |
| --- | --- | --- | --- | --- |
| Browse | 0.5.5 | https://anoma.ly/release/browse/files/65d6a9c6860689d06b8d23826f39ba7c710a1b4c899de36bee7862841b498a6e/opencode-browse-windows-x64-0.5.5.tgz | `65d6a9c6860689d06b8d23826f39ba7c710a1b4c899de36bee7862841b498a6e` (browse.exe `c8788dc1d6a4ad54c7e5f874c9cec542126ec5bb28c058a09efd7569e352baaa`) | In `sources/upstream-pins.json` under `release_artifacts` as `win32-x64`. Not used until Browser is wired on Windows. |
| Herdr | 0.9.5 | https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-windows-x86_64.zip | `d2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf` | Recorded here. Connect reads Herdr's live `latest.json` and parses only `macos-aarch64`. |
| Codex | 0.152.1 | https://registry.npmjs.org/@openai/codex/-/codex-0.152.1-win32-x64.tgz | `12d0f736c498891a88ed410dce5305759dc4e780c19362060ea8b0f0dffdce88` (npm integrity `sha512-B8h0/2Kt+rKQv2+vqBhlhWkMEdhf4dsn46FNKMEBTXj3YC5hwSioOcTX2hMgJxMEMtKIMH6Ire1eNrQPvaL9og==`), program `package/vendor/x86_64-pc-windows-msvc/bin/codex.exe` | Recorded here. |
| Kimi Code | 0.43.0 | https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%400.43.0/kimi-code-win32-x64.zip | `a9cdc000d9a3036e3856dedca8cff9204129760b9d41cafebf188097706d0566` | Recorded here. |
| Node (headless zip) | 24.19.0 | `node-v24.19.0-win-x64.zip` from nodejs.org | `57f71ab3652e797d84acddc79c81cc9ff1c6ddb2a1974cdb83f00fee9bff4c73` | In `sources/runtime-pins.json` as `headless_node.win32-x64`. The workflow also checks it against the official `SHASUMS256.txt`. |

Connect's agent installer (`agent-access/acquisition-registry.ts`) is pinned for `darwin-arm64` only. Of its agents, only Codex (npm) and Kimi Code (archive) are installed by Connect; the rest are links to the vendor's own install page. On Windows the registry has no entry, so Connect says it cannot install the agent here. The Codex and Kimi Windows pins are recorded above but not wired: the installer assumes `aarch64-apple-darwin` and `unzip`.

## The headless zip

`node scripts/package-headless.mjs --target win32-x64 --node-archive <node-v24.19.0-win-x64.zip>` builds `enclavis-connect-<version>-win32-x64.zip` and adds its SHA-256 to `SHA256SUMS`. It runs on macOS or Windows after `pnpm run package:daemon`. The zip holds `connectd.exe` (a Node single executable built on the pinned Node), `bin\enclavis-connect.cmd`, `bin\connect.cmd`, `Setup Enclavis Connect.cmd`, `bin\setup.ps1` and the notices. The exe is not signed.

## Setup

A tester unpacks the zip and double clicks `Setup Enclavis Connect.cmd`. The sources are `packaging/windows/Setup Enclavis Connect.cmd` and `packaging/windows/setup.ps1`. The packager writes both with CRLF line ends.

The `.cmd` file checks that `connectd.exe` and `bin\setup.ps1` sit beside it. Opened from inside the zip, Windows copies only that one file to a temporary folder, so the check fails and the window says to choose Extract All first. Then it runs `bin\setup.ps1` with Windows PowerShell and `-NoProfile -ExecutionPolicy Bypass`. Bypass applies to that one process; no machine or user policy changes. A policy set by Group Policy still wins over it. The script does five steps and names each one:

1. It runs `Unblock-File` on every unpacked file, so they no longer carry the mark of the web.
2. It runs `enclavis-connect service status`, and `service stop` when Connect runs. A running Connect holds its files, and `service install` needs it stopped. `service stop` alone fails on a computer that never ran Connect, because it needs the data folder.
3. It copies the unpacked folder to `%LOCALAPPDATA%\Programs\Enclavis Connect` with `robocopy`. The Run key holds the path of the `connectd.exe` that installed it, so it must not point into Downloads. Run from that folder itself, it copies nothing.
4. It runs `enclavis-connect service install` from the copy: the current user's Run key and a start now. No administrator is needed.
5. It runs `enclavis-connect link`, checks that a `http://127.0.0.1:<port>/#ticket=` link came out and opens it in the default browser. With `ENCLAVIS_CONNECT_SETUP_NO_BROWSER` set, it prints the link and opens nothing.

When a step fails, the window says which step and why, and stays open until a key is pressed. When all five pass, it says to press Link Enclavis in the browser, and closes after 30 seconds. The link works once, within 5 minutes. A second run of the setup stops Connect, copies the files again, installs and gives a new link, so a tester can also use it to update. Setup from an older release over a newer database fails at step 4, and the copy then holds the older files: run the newer setup again.

### What Windows shows

A zip downloaded in a browser carries the mark of the web, and Extract All gives it to every file it unpacks. Microsoft Defender SmartScreen returns no verdict for `.cmd` files, so Windows falls back to the older Attachment Execution Services prompt (Eric Lawrence, SmartScreen Application Reputation, https://textslashplain.com/2023/08/23/smartscreen-application-reputation-in-pictures). That prompt is titled "Open File - Security Warning" and asks "The publisher could not be verified. Are you sure you want to run this software?", with the file name, "Unknown Publisher" and "Windows Batch File" (Microsoft Learn archive, https://learn.microsoft.com/en-us/archive/blogs/ajaykumarks/an-issue-that-occured-when-a-ssis-execute-process-task-was-calling-a-remote-batch-file). The tester clicks **Run**. Some reports show the blue SmartScreen box instead, "Windows protected your PC", with **More info** and then **Run anyway** (https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation and the SmartScreen article above). The setup then starts `connectd.exe` from PowerShell, not by a double click, so no further prompt shows: a file started without `ShellExecute` gets no mark of the web check (same SmartScreen article). No UAC prompt shows, as nothing needs an administrator.

Unblocking the zip in its Properties before Extract All removes the prompt. Smart App Control on Windows 11, where it is on, blocks unsigned programs however they start (same Microsoft Learn page); `connectd.exe` is not signed, so there Connect does not run until it is signed.

## Tests skipped on Windows

Each skip is `it.skipIf(process.platform === "win32")`, or `!== "darwin"` for a macOS only test, with the reason in the test title. No assertion was removed or weakened.

| Tests | Reason |
| --- | --- |
| OpenCode "awaits the helper" | Runs the plugin under Bun, which the Windows runner does not have. |
| Agent endpoint FIFO test | No FIFOs on Windows. |
| Daemon LaunchAgent plist render | A macOS LaunchAgent plist. |
| Lifecycle ownership: `/usr/bin/open` with no ticket redemption | macOS `/usr/bin/open`. |
| Lifecycle ownership: the 15 tests that run `connectd lifecycle` (install, start, stop, remove, preserve) | `connectd lifecycle` drives the macOS LaunchAgent and refuses on Windows and Linux. Skipped on every system but macOS. |
| Composition: the macOS credential adapter | It drives the macOS keychain through `/usr/bin/security`. Windows and Linux keep secrets in the sealed file. Skipped on every system but macOS. |
| Process: the install script's zsh gate | macOS install script. |
| Process: "allows one owner" | POSIX mode bits and SIGTERM. `scripts/headless-smoke.mjs` proves one owner on Windows. |
| Bounded IO: real signal handlers and "settles a real signal" | A child signals the test process, and on Windows that ends it. |
| Bounded IO: SIGKILL escalation, scope cancellation into a child, separately grouped descendants, the Chrome observer shutdown | A child that catches SIGTERM, and on Windows SIGTERM ends a process at once. |
| Bounded IO: scope deadline wrapper, TERM resistant descendant, the owned group ended once | POSIX process groups. |
| Codex "does not attach merely because Codex listed the MCP tool" | The stand in sidecar asks a Unix socket with `curl`, and the headers helper runs under `/bin/sh`. |
| Agent endpoint "gives the address back when it cannot write down where it is serving" | Makes the folder read only with POSIX mode bits. |

The adapter stand in tests run on Windows. Their stand in agents are shell scripts, and Connect on Windows starts only `name.exe`. So the workflow builds `tests/support/stand-in.rs` with the runner's `rustc` and names it in `ENCLAVIS_CONNECT_TEST_STAND_IN`. `tests/support/fake-binary.ts` copies it to `name.exe`, and it runs `name.script` with the Git for Windows shell. The shell's runtime reads its command line with its own quoting rules, so the stand in hands the arguments over in one environment variable, each in single quotes, and the shell sets them back as `"$@"`. It holds that shell in a Job Object, so when Connect ends the stand in, the script and its children end too, as a real agent would. On macOS and Linux nothing changed: the stand in is still a link to one shell launcher.

These helpers end child processes only in the Mac package sandbox, which Connect does not start on Windows. On Windows Connect ends the child it started, not that child's own children. A Job Object would close that gap when Windows needs it.

Windows also gets `testTimeout` and `hookTimeout` of 30 seconds in `vitest.config.ts`, because the first owner database and the first sealed key in each test file start Windows PowerShell, which takes seconds on a cold runner. No other platform changes.

Every platform runs `tests/support/event-loop-turn.ts` after each test. Vitest moves from test to test on promises alone, so a file of synchronous tests never read the main process's replies, and Vitest 3 gives each reply 60 seconds. `packages.test.ts` ran 66 seconds on one Windows runner and failed with `Timeout calling "onTaskUpdate"` although every test passed. One turn of the event loop after each test reads the replies.

## The workflow

`.github/workflows/windows.yml` has two jobs on `windows-2025`. Every action is pinned by full commit SHA.

- `checks`: install, type build, daemon build and typecheck, then every vitest file in turn.
- `headless`: build the daemon, download the official Node zip and check it against `SHASUMS256.txt`, build the win32-x64 zip, unpack it and run `scripts/headless-smoke.mjs` against the unpacked `connectd.exe`, run `Setup Enclavis Connect.cmd` as a tester does (below), then upload the zip and `SHA256SUMS` as artifacts.

The smoke uses loopback, except for the dashboard on the local network. On a scratch data folder it runs `service install` (the Run key and a detached start), checks `status`, proves a second daemon on the same folder refuses to start, checks that the socket file names a random pipe, runs `scripts/windows-pipe-check.ps1`, adds a loopback stand in tool source and model, attaches a stand in harness that makes one tool call, starts a TLS relay on loopback and pairs a member that makes one tool call and one model call through it, proves the dashboard on the runner's private address with `scripts/lan-smoke.mjs` (the same proof the Linux smoke runs: on with `--confirm`, pairing over TLS pinned to the shown fingerprint, a wrong code and a wrong Host refused, a paired device refused actions outside its allow list, and off closing the port), runs `service uninstall` (stop over the pipe and Run key removed), and greps the logs and data folder for the stand in keys (it must find none). The relay certificate comes from the `openssl` on the runner's path.

The setup step marks every unpacked file with the mark of the web and runs `Setup Enclavis Connect.cmd` twice with `ENCLAVIS_CONNECT_SETUP_NO_BROWSER` set: a first setup, then again over the running Connect. Each run must end with code 0, print a link, leave the Run key pointing at `%LOCALAPPDATA%\Programs\Enclavis Connect\connectd.exe` and leave Connect running. The installed files must carry no mark. The `.cmd` file alone in a `Temp1_` folder, as Windows runs it from inside the zip, must fail and ask for Extract All. Then `service uninstall` removes it.

## Evidence from the runner

From the `headless` job of run https://github.com/JulianMason/enclavis-connect/actions/runs/47561849927 (commit `b8fe6d00`). The runner account runs as an administrator, so the pipe's owner is the Administrators group. For a normal user the owner is the user and the user's own entry has full control.

The owner pipe, read with `PipeStream.GetAccessControl`:

```
Owner pipe \\.\pipe\enclavis-connect-34d08a25b24057133a6312262b32052d
  owner: BUILTIN\Administrators
  SDDL: O:BAD:(A;;FR;;;WD)(A;;FR;;;AN)(A;;FA;;;SY)(A;;FA;;;BA)
  Allow Everyone: Read, Synchronize
  Allow NT AUTHORITY\ANONYMOUS LOGON: Read, Synchronize
  Allow NT AUTHORITY\SYSTEM: 2032127
  Allow BUILTIN\Administrators: 2032127
```

The data folder, read with `Get-Acl`:

```
Data folder D:\a\_temp\smoke\server
  inheritance from the parent blocked: True
  Allow runnervmadfh8\runneradmin: FullControl
```

A second local user, made for the run and removed after, tried the socket file and the pipe:

```
Second user connectprobe
  as: runnervmadfh8\connectprobe
  socket file: denied (UnauthorizedAccessException)
  pipe InOut: denied (UnauthorizedAccessException)
  pipe Out: denied (UnauthorizedAccessException)
  pipe In: OPENED
```

So another user cannot read the pipe name and cannot open the pipe to send a request. They can open it for reading if they guess the name, as What is left, above, says. The smoke fails if the socket file can be read, if the pipe opens for writing, or if the data folder lists anyone but the current user.

Run https://github.com/JulianMason/enclavis-connect/actions/runs/47561225372 (commit `208d7e09`) showed the data folder before it was written whole: it also listed `BUILTIN\Administrators: FullControl`, which is why Connect now writes the list whole. The second user probe in that run never ran, because `net user` stops to ask a yes or no question for passwords over 14 characters and the script gave no answer.

Run https://github.com/JulianMason/enclavis-connect/actions/runs/47576705783 (commit `6125a140`) is the last full pass. Its `checks` job ran 61 test files on Windows: 452 tests passed, 39 skipped, 0 failed. Before the stand in, run 47569395319 skipped 91.

## The desktop app

The Tauri app does not build on Windows with small changes. Its Rust code uses unix sockets, POSIX process groups, launchd and macOS code signing checks directly. It needs design work, so this lane stops at the list below. Sizes are for one engineer who knows the app.

| Item | What it needs | Size |
| --- | --- | --- |
| Owner pipe client | `control_client.rs` and `health_watch.rs` use `UnixStream`. Read the socket file and open the named pipe. | About half a day |
| Sidecar lifecycle | `sidecar_process.rs` uses `killpg` and `fcntl`. Use a Job Object so the daemon ends with the app, and the stop route for a clean stop. | 1 to 2 days |
| Start at sign in | `service_state.rs` drives `launchctl`. Use the same Run key as the command line. | About 1 day |
| Peer check | `peer_check.rs` asks macOS for the peer's audit token and code signing requirement. Use `GetNamedPipeClientProcessId` and an Authenticode check of the client exe. Needs a code signing certificate to mean anything. | 3 to 5 days |
| Approvals window | Rides on the peer check, so the daemon can trust that a click came from the real app. | Medium, after the peer check |
| Presence | `presence.rs` is Touch ID. Use Windows Hello (`UserConsentVerifier`). | 3 to 5 days |
| Press gate | `input_gate.rs` is the macOS physical key press gate. Windows needs a secure desktop prompt or a different design. | About 1 week, or drop it on Windows |
| Notifications | `notify.rs` has a macOS branch. Use Windows toast notifications. | About 2 days |
| Folder picker | `room_folder.rs` uses `NSOpenPanel`. Use the Tauri dialog plugin. | About half a day |
| Bundle | `tauri.conf.json` targets `app` and `dmg` with `icns` icons and `binaries/connectd`. Add `nsis`, an `.ico`, the `x86_64-pc-windows-msvc` sidecar name and the WebView2 bootstrapper. | Half a day to 1 day |
| Deep links | Register the URL scheme in the installer. | Small |
| Code signing | An Authenticode certificate. Without it SmartScreen warns on every install. | Owner action |

## What is not proved

- Windows 11 itself. The runner is Windows Server 2025.
- The setup's double click on a real Windows 11 computer: the security prompt, the browser open and the Link Enclavis press. The workflow runs the same file with no browser and no prompt.
- Start at sign in after a real sign in. The workflow cannot sign out and in; the smoke starts the daemon through the same `service start` path the Run key calls.
- Agents other than the stand in. No real agent runs on the runner.
- ARM64 Windows. Only x64 is built.
