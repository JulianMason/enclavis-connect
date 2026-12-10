# Installing Enclavis Connect

Enclavis Connect runs on a Mac with macOS 14 or later, with Apple silicon or an Intel chip. You download it from the Enclavis website as a disk image (a DMG file), or install it with Homebrew. On a Linux desktop, see Linux desktop app, below. To run it with no window, on a Linux server or a Mac, see Other ways to install, below.

Enclavis signs Connect with its own certificate. Apple does not sign or notarize it. So the first time you open Connect, your Mac stops it and you must allow it once in System Settings. After that it opens normally.

## The easiest way

Paste this line in Terminal. It checks that the release's `SHA256SUMS` is signed with the Enclavis release key, downloads the DMG for your chip, checks it against `SHA256SUMS`, installs Connect and opens it. Your Mac does not stop it, so you skip step 4. It also works on Linux.

```sh
curl -fsSL https://raw.githubusercontent.com/JulianMason/enclavis-connect/main/scripts/install.sh | sh
```

The download page is `docs/site/download/`. To install by hand, follow the steps below.

## 1. Download

Find out which chip your Mac has: open the Apple menu and choose **About This Mac**. If it says **Chip** and names an Apple chip, such as Apple M2, download `Enclavis-Connect-<version>-macos-arm64.dmg`. If it says **Processor** and names an Intel chip, download `Enclavis-Connect-<version>-macos-x64.dmg`.

The download page also shows each file's SHA-256 checksum, a 64 character code.

Connect works the same on both chips. The browser tool, Herdr and the coding tools Connect installs each come from their vendor's own build for your chip, checked against a pinned SHA-256.

## 2. Check the file

This step proves the file is the one Enclavis published.

1. Open Terminal. It is in Applications, in the Utilities folder.
2. Type `shasum -a 256` and a space. Do not press Return yet.
3. Drag the DMG from your Downloads folder onto the Terminal window. Its path appears.
4. Press Return. Terminal prints a long code and the file name.
5. Compare that code with the checksum on the download page. Every character must match.

If the codes do not match, delete the file. Do not open it.

## 3. Install

1. Double-click the DMG. A window opens with Enclavis Connect and an Applications folder.
2. Drag Enclavis Connect onto the Applications folder.
3. Eject the disk image. Click the eject button next to Enclavis Connect in the Finder sidebar.

Always open Connect from your Applications folder. If you open it from the disk image or from Downloads, macOS runs it from a temporary read only copy, and Connect cannot update itself.

## 4. Open it the first time

1. Double-click Enclavis Connect in Applications. When your Mac warns you, click **Done**.
2. Choose Apple menu > **System Settings**, then click **Privacy & Security**.
3. Scroll down to **Security** and click **Open Anyway**.
4. Enter your login password, then click **OK**.
5. When the warning comes back, click **Open**.

Connect opens. Your Mac remembers your choice, so you do this only once.

**Open Anyway** shows for about an hour after step 1. If you do not see it, do step 1 again.

On macOS 14 you can also Control-click the app in Applications, choose **Open**, then click **Open** again. macOS 15 and later removed this shortcut, so use System Settings.

## 5. The background service

Connect runs a small background service that starts when you log in. Your Mac may show a notice that Enclavis Connect added a background item. This is expected. You can see it in System Settings, under General, then Login Items & Extensions.

## Install with Homebrew

Homebrew can do steps 1 to 3 for you. Add the Enclavis tap named on the download page, then run `brew install --cask enclavis-connect`. Homebrew picks the DMG for your chip, and refuses it unless its SHA-256 matches the one in the cask. Homebrew marks the app as downloaded from the web, so the first time you open it, do step 4. After that Connect updates itself as below. Homebrew leaves updates to Connect.

## Updates

A Mac with an Intel chip does not update itself yet. To update it, install the newer DMG the same way.

On a Mac with Apple silicon, use **Check for updates** in Connect. Connect downloads the update itself. Before it replaces anything, it checks that:

- the file matches the update list;
- the file is signed with the Enclavis update key that is built into your copy of Connect;
- the new app is signed by the same certificate as the app you have;
- the version is newer than the one you have.

If any check fails, Connect refuses the update and changes nothing. Connect keeps the previous version and a copy of your data, and puts them back if the new version does not start. Your Mac does not ask you to allow an update, because Connect downloads it itself and macOS does not mark it as a download from the web.

Herdr updates use Herdr's own verified release. Agents that their vendor installed open the vendor's update journey. Agents that Connect installed use Connect's verified staging, activation and rollback path. Connect never silently replaces an agent that is running.

## Settings from the environment

Connect reads a few settings from the environment of the process that starts it. All of them are read in one place, `packages/connect/src/internal/lifecycle/connect-environment.ts`.

| Variable | What it sets |
| --- | --- |
| `ENCLAVIS_CONNECT_HARNESS_PORT` | The port agents reach Connect at, from 1024 to 65535. Connect uses it only when it has no port yet. A port saved in Settings, or the port Connect last served on, wins. |
| `ENCLAVIS_CONNECT_API_PORT` | The port the control API listens on when you turn it on in Settings, from 1024 to 65535. Connect uses it only when the API has no port yet, and tries 4791 when neither is set. It never carries the key. |
| `ENCLAVIS_CONNECT_DATA_DIR` | The folder that holds Connect's data. |
| `ENCLAVIS_CONNECT_SOURCE_ROOT` | The folder Connect loads its built parts from. For a copy built from source. |
| `ENCLAVIS_CONNECT_UPDATE_MANIFEST_URL` | Where Connect looks for updates. A release build ignores it and uses the address built into it. |
| `ENCLAVIS_CONNECT_UPDATE_PUBLIC_KEY` | The key that update files must be signed with. A release build ignores it and uses the key built into it. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Where Connect sends telemetry. A telemetry address saved in Settings wins. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Headers sent with telemetry. This is the only variable that may carry a secret. Connect never shows its value. |
| `ENCLAVIS_CONNECT_HEADLESS` | Set to `on` to run Connect with no window. Off by default. See Headless Connect below. |
| `ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE` | A file that holds the key for sealed secrets, kept outside the data folder. See Headless Connect and Docker below. |

No variable turns off an approval rule or the check that refuses public addresses. Only `ENCLAVIS_CONNECT_HEADLESS` changes the check on the window, as below.

The background service that starts when you log in does not read your shell's environment. It keeps the data folder it was installed with and nothing else from this list. The other variables take effect when the Connect service is started with them in its environment, as in a copy started from a terminal.

`enclavis-connect doctor` lists each variable that is set, by name only. It says when a setting saved in Connect wins over one. `enclavis-connect doctor --json` gives the same list as `setByEnvironment`.

## Headless Connect

Connect can run with no window: on a Linux server, on Windows, or on a Mac the owner runs headless. On Linux and Windows it is always headless. `docs/platforms/linux.md` lists what each Mac only part does on Linux. Windows has its own steps under Windows, below.

- **Folders on Linux.** Data lives in `$XDG_DATA_HOME/enclavis-connect`, else `~/.local/share/enclavis-connect`. The owner socket is `$XDG_RUNTIME_DIR/enclavis-connect.sock`. The service logs, `connectd.log` and `connectd.error.log`, are in `$XDG_STATE_HOME/enclavis-connect`, else `~/.local/state/enclavis-connect`. `ENCLAVIS_CONNECT_DATA_DIR` and `ENCLAVIS_CONNECT_SOCKET` override them. With a named data folder, the socket and the logs stay in it.

- **Secrets.** With no Mac keychain, Connect seals each secret with AES-256-GCM. The key is in `credential-key` and the sealed values are in `credentials.sealed`, both in the data folder with mode 0600. Connect refuses either file when anyone but its owner can read it. Anyone who can act as the owner's system account can read both, so on a server that account is the boundary. To keep the key out of the data folder and its backups, set `ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE` to a file that holds exactly 32 random bytes, owned by the user Connect runs as, with mode 0400 or 0600. Connect then reads the key from that file and never writes a key into the data folder. Make the file with `openssl rand 32 > credential-key`. If Connect already holds secrets, use its existing `credential-key` file instead, or they no longer open.
- **Window only actions.** With `ENCLAVIS_CONNECT_HEADLESS=on`, which the Linux and Windows service commands and the Docker image set, the owner does them from their own command line on that box with an explicit confirm: `enclavis-connect control <action> <operation> [input] --confirm`. The confirm counts only on the owner's socket, never on the API port, and never while Touch ID is turned on. Without the setting, these actions are refused as before.
- **Setup from a browser tab.** A tab opened from `enclavis-connect link` can add connections, models and Packages and attach harnesses for 15 minutes. After that it can only look; run `link` again for more time. The right belongs to that one tab, ends when Connect restarts, and never covers approvals, Trust, Touch ID, updates or a device on the local network. Activity shows each such change as From the browser, by link. On a Mac with the window, a tab instead asks, and the change goes through once you press Approve in the window.
- **Approvals.** A tool call that waits for the owner is approved the same way: `enclavis-connect control invocations.resume resume '{"invocationId":"<id>","continuationId":"<id>","decision":"approve"}' --confirm`. Use `"decision":"deny"` to refuse it. Touch ID and press for yes need the Connect window on a Mac, so a headless Connect refuses to turn them on.
- **Sign in.** A provider with device sign in shows a code and an address to open on any computer. For any other provider, open the address Connect prints on another computer. When the page then tries to open a `localhost` address, copy that address and run `enclavis-connect sign-in finish '<address>'` on the Connect box.
- **Service.** `enclavis-connect service install` writes a systemd user service at `~/.config/systemd/user/enclavis-connect.service` with the settings of the shell that ran it, then starts it. `service start`, `stop`, `restart`, `status` and `uninstall` do what they say. `service unit` prints the service without writing it. To keep Connect running after you log out, run `loginctl enable-linger`. On Linux, `enclavis-connect install`, `start` and `stop` drive the Mac launch agent and refuse. Use the `service` commands.
- **Executable packages** run only inside the Mac sandbox. On Linux Connect does not start them.

Connect with no window installs from a tarball, npm, Homebrew or Docker. See Other ways to install, below.

## The dashboard on your local network

You can open the Connect dashboard on a phone or another computer on the same network. It is off until you turn it on.

1. In the Connect window, open Settings and turn on Local network. Connect shows its address and the fingerprint of its certificate.
2. Choose Pair a device. Connect shows a code that works once, for five minutes, and a link that holds it.
3. On the other device, open the link. Your browser warns that it does not know the certificate. Open the certificate details and compare its fingerprint with the one in the Connect window. Do this before you type the code. If they differ, stop: someone else may be answering.
4. The device is now paired. Settings lists it with the time Connect last saw it. Choose Remove to shut it out at once.

A paired device can look, answer approvals and take power away: pause, hold, revoke, remove, or stop a running call. It cannot stop or uninstall Connect, read a token or any other secret, or change settings that add power. Those stay on this machine. The device gets `connect_local_only` if it asks. It never gets the window's own powers, such as approvals that need the window. Connect listens only on private addresses, such as `192.168.x.x` or `10.x.x.x`, never on a public one. It always uses TLS with its own certificate. Each wrong code makes that address wait longer before the next try. Turning the switch off closes the port at once.

On a headless Connect, run `enclavis-connect lan on --confirm` and `enclavis-connect lan pair --confirm`. `enclavis-connect lan` shows the address, the fingerprint and the paired devices. `enclavis-connect lan off` and `enclavis-connect lan remove <device>` need no confirm. The design note is `docs/design/lan-dashboard.md`.

## Linux desktop app

The desktop app runs on Linux on x64 and arm64. It needs a desktop with WebKitGTK, as on Ubuntu 24.04. There are two files for each chip: `Enclavis-Connect-<version>-linux-x64.deb` or `-linux-arm64.deb`, and `Enclavis-Connect-<version>-linux-x64.AppImage` or `-linux-arm64.AppImage`. A `SHA256SUMS` file lists their checksums.

1. Download your file and `SHA256SUMS` into one folder.
2. Check it: `sha256sum --ignore-missing -c SHA256SUMS`. It must print `OK` beside your file. If it prints `FAILED`, delete the file.
3. Install the deb with `sudo apt install ./<file>.deb`. Or make the AppImage runnable with `chmod +x <file>.AppImage`.
4. Open Enclavis Connect from your app menu, or run `enclavis-connect-desktop`. For the AppImage, run the file.

When it opens, Connect starts its service as a systemd user service, `enclavis-connect.service`. It keeps data in `~/.local/share/enclavis-connect` and logs in `~/.local/state/enclavis-connect`, as in Headless Connect above. To keep it running after you log out, run `loginctl enable-linger`.

You approve in the Connect window. Touch ID needs a Mac, so Linux has no Touch ID switch. The app does not update itself on Linux: install the newer file the same way. The deb puts the `enclavis-connect` command on your path at `/usr/bin/enclavis-connect`. It keeps the `connect` command in `/usr/lib/Enclavis Connect/bin`. Link it onto your path to use it. `docs/platforms/linux.md` lists every difference from a Mac.

## Other ways to install

These install Connect with no window, for a Linux server, a Windows computer or a Mac you run headless. Each carries the same daemon, built on a pinned official Node runtime. The build refuses that runtime unless its SHA-256 matches the one Node publishes. None of these updates itself: install the new version the same way, then restart Connect. Your data folder stays as it is.

### Tarball

There is one tarball for each system: `enclavis-connect-<version>-<system>.tar.gz`, where the system is `linux-x64`, `linux-arm64`, `darwin-arm64` or `darwin-x64`. Windows has a zip instead, under Windows, below. A file named `SHA256SUMS` beside them lists the SHA-256 of each one.

1. Download your tarball and `SHA256SUMS` into one folder.
2. Check it. On Linux run `sha256sum --ignore-missing -c SHA256SUMS`. On a Mac run `shasum -a 256 --ignore-missing -c SHA256SUMS`. It must print `OK` beside your file. If it prints `FAILED`, delete the file.
3. Compare the code for your file in `SHA256SUMS` with the one on the download page.
4. Unpack it, for example into `/opt`: `sudo tar -xzf enclavis-connect-<version>-linux-x64.tar.gz -C /opt`.
5. Link the commands onto your path: `sudo ln -s /opt/enclavis-connect-<version>-linux-x64/bin/enclavis-connect /usr/local/bin/enclavis-connect`, and the same for `bin/connect`.
6. Start it with `ENCLAVIS_CONNECT_HEADLESS=on enclavis-connect service install`, as in Headless Connect above.

On a Mac, download with `curl -fLO <address>` in Terminal. A browser marks the file as downloaded from the web, and then macOS blocks the first run. If that happens, open System Settings, click **Privacy & Security**, and click **Open Anyway** beside the blocked `connectd`, as in step 4 above.

### Windows

Connect runs on Windows 11 x64 with no window: the daemon and the command line. There is no Windows desktop app yet. See `docs/platforms/windows.md` for what works and what does not.

1. Download `enclavis-connect-<version>-win32-x64.zip` and `SHA256SUMS` into one folder.
2. Check it in PowerShell: `(Get-FileHash .\enclavis-connect-<version>-win32-x64.zip -Algorithm SHA256).Hash.ToLower()`. The code it prints must match the line for that file in `SHA256SUMS` and the one on the download page. If it does not, delete the file.
3. Unpack it, for example with `Expand-Archive .\enclavis-connect-<version>-win32-x64.zip "$env:LOCALAPPDATA\Programs"`.
4. Add its `bin` folder to your user path, or run the commands from there: `bin\enclavis-connect.cmd` and `bin\connect.cmd`.
5. Run `enclavis-connect service install`. It makes Connect start when you sign in to Windows, through your own Run key, and starts it now. It needs no administrator.

The program is not signed yet. The first time you run it, Windows may show a blue box that says "Windows protected your PC" and "Microsoft Defender SmartScreen prevented an unrecognized app from starting". Check the file against `SHA256SUMS` first. Then click **More info**, check that the app is `connectd.exe`, and click **Run anyway**. A file downloaded in a browser may also carry a mark from the web. To clear it after you have checked the code, run `Unblock-File` on the zip before you unpack it.

- **Data.** Connect keeps its data in `%LOCALAPPDATA%\Enclavis Connect`. Only your Windows user can open that folder.
- **Secrets.** Connect seals its key with Windows DPAPI for your user. Only you, signed in on this computer, can open it.
- **Approvals.** With no window, approve from your own command line: `enclavis-connect control <action> <operation> [input] --confirm`. Touch ID and press for yes need the Connect window, so Connect on Windows refuses to turn them on.
- **Stop and remove.** `enclavis-connect service stop` stops Connect. `enclavis-connect service uninstall` stops it and removes the start at sign in, and keeps your data.
- **Agents.** Connect starts an agent's `.exe`. An agent that installs only a `.cmd` file is not found. Browser and the Herdr pane are not on Windows yet.

### npm

`npm install -g enclavis-connect-headless` installs the `enclavis-connect`, `connect` and `enclavis-connectd` commands. It needs Node 18 or later to start the command. Connect itself runs on its own pinned Node. It covers Linux and Mac, and Windows on x64.

npm fetches the one package for your system and checks every package against the integrity hash the registry holds for it. No package runs an install script. To check the daemon against the Enclavis checksums, use the tarball.

This package and the Mac package `enclavis-connect` (CLI tarball, below) both install an `enclavis-connect` command. Install one of them.

### Homebrew

Add the Enclavis tap named on the download page, then run `brew install enclavis-connect-headless`. Homebrew picks the tarball for your system and refuses it unless its SHA-256 matches the formula. The formula holds the same codes as `SHA256SUMS`. It installs `enclavis-connect`, `connect` and `enclavis-connectd`.

### Docker

`packaging/docker` has a Dockerfile and a compose file for a team server and your own relay. You build the image from the Linux tarballs: the build checks the tarball against `SHA256SUMS` and stops if it does not match.

```sh
VERSION=<version> docker compose -f packaging/docker/compose.yaml up -d --build
docker compose -f packaging/docker/compose.yaml exec connect enclavis-connect devices relay wss://relay.example.com:8443
```

- Connect runs as user 10001, not root, with a read only root file system and no Linux capabilities. Its data is in `/data/connect`, inside the volume at `/data`. Connect refuses to own its home folder itself, so the data sits one folder down.
- The image is built on `debian:bookworm-slim`, pinned by digest in the Dockerfile.
- The team server opens no port. Members reach it through a relay.
- The relay listens on port 8443 inside the container, so it needs a certificate, as below. Put `fullchain.pem` and `privkey.pem` in `packaging/docker/secrets`, readable by user 10001. The compose file publishes the port on 127.0.0.1 only. Publish it on other addresses only when the relay should face other machines.
- Docker checks health with `enclavis-connect status` for the server and `GET /health` for the relay.
- By default the key for sealed secrets is in the volume, beside the secrets. To keep it out, give it to Connect as a compose secret. Make it with `openssl rand 32 > packaging/docker/secrets/credential-key`, then `sudo chown 10001 packaging/docker/secrets/credential-key` and `chmod 400 packaging/docker/secrets/credential-key`. Compose mounts a file secret with the owner and mode of the file, and Connect refuses a key that another user can read. Then add to `compose.yaml`:

  ```yaml
  services:
    connect:
      environment:
        ENCLAVIS_CONNECT_CREDENTIAL_KEY_FILE: /run/secrets/credential_key
      secrets: [credential_key]

  secrets:
    credential_key:
      file: ./secrets/credential-key
  ```

  Keep a copy of the key somewhere safe. Without it, the sealed secrets in the volume do not open.

### systemd

`enclavis-connect service install` writes a systemd user service, as in Headless Connect above. The service keeps new files private to you, cannot gain privileges, and has the system calls it may make narrowed. Run `enclavis-connect service unit` to read it first.

## Your own relay

A relay lets paired devices and team members reach a Connect that opens no port. It passes sealed frames along. It holds no key that opens them and it stores nothing.

- **Start it.** `enclavis-connect relay --port 8443` listens on 127.0.0.1 only.
- **TLS.** Devices reach a relay only at a `wss://` address. Put a TLS proxy on the same host in front of the loopback port, for example Caddy with `relay.example.com { reverse_proxy 127.0.0.1:8443 }`. Or give the relay your own certificate: `enclavis-connect relay --host 0.0.0.0 --port 8443 --cert fullchain.pem --key privkey.pem`. The relay refuses an address other machines can reach without a certificate, before it binds.
- **Health.** `GET /health` answers 200 with `{"status":"ok"}` once the relay listens. Any other plain request answers 404.
- **Routes.** A route is the fingerprint of a key. A Connect claims its route by signing a fresh challenge from the relay, so no one else can listen on it, even after the relay restarts. A pairing code claims its own short lived route the same way.
- **Bounds.** Each route has at most 64 links and 16 calls waiting for an answer. Its links share one rate of 4 MiB a second, with bursts to 8 MiB. Each frame is at most 66 KiB, and the relay holds at most 2048 sockets.

A systemd unit for a relay behind a TLS proxy, at `/etc/systemd/system/enclavis-relay.service`:

```ini
[Unit]
Description=Enclavis Connect relay
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/enclavis-connect relay --port 8443
Restart=on-failure
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=yes
LockPersonality=yes
RestrictRealtime=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
```

For TLS in the relay itself, hand the certificate to the service and point the relay at it:

```ini
LoadCredential=cert:/etc/letsencrypt/live/relay.example.com/fullchain.pem
LoadCredential=key:/etc/letsencrypt/live/relay.example.com/privkey.pem
ExecStart=/usr/local/bin/enclavis-connect relay --host 0.0.0.0 --port 8443 --cert ${CREDENTIALS_DIRECTORY}/cert --key ${CREDENTIALS_DIRECTORY}/key
```

Then run `systemctl daemon-reload` and `systemctl enable --now enclavis-relay`. Check it with `curl -fsS https://relay.example.com/health`, or `curl -fsS http://127.0.0.1:8443/health` on the host when a proxy is in front.

## CLI tarball

The npm package is not published yet. The release build produces a local tarball. On a Mac with Apple silicon and Node 24.24.x, install it from a repo checkout after `pnpm run release:preview`:

```sh
npm install -g ./artifacts/enclavis-connect-<version>.tgz
enclavis-connect
```

The package has no postinstall action. It installs the Connect daemon into Connect's own application data when the CLI is first used.
