# Installing Enclavis Connect

Enclavis Connect runs on a Mac with Apple silicon and macOS 14 or later. You download it from the Enclavis website as a disk image (a DMG file).

Enclavis signs Connect with its own certificate. Apple does not sign or notarize it. So the first time you open Connect, your Mac stops it and you must allow it once in System Settings. After that it opens normally.

## 1. Download

Download `Enclavis-Connect-<version>-macos-arm64.dmg` from the Enclavis website. The download page also shows the file's SHA-256 checksum, a 64 character code.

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

1. Open your Applications folder and double-click Enclavis Connect.
2. Your Mac says it cannot check the app for malicious software. Click **Done**. Do not move it to the Bin.
3. Open System Settings and click **Privacy & Security**.
4. Scroll down to **Security**. You see a line that says Enclavis Connect was blocked. Click **Open Anyway**.
5. Your Mac asks again. Click **Open Anyway**, then enter your login password or use Touch ID.

Connect opens. Your Mac remembers your choice, so you do this only once.

If you do not see **Open Anyway**, double-click Enclavis Connect in Applications again, then go back to Privacy & Security.

On macOS 14 you can also Control-click the app in Applications, choose **Open**, then click **Open** again. macOS 15 and later removed this shortcut, so use System Settings.

## 5. The background service

Connect runs a small background service that starts when you log in. Your Mac may show a notice that Enclavis Connect added a background item. This is expected. You can see it in System Settings, under General, then Login Items & Extensions.

## Updates

Use **Check for updates** in Connect. Connect downloads the update itself. Before it replaces anything, it checks that:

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

No variable turns off an approval rule or the check that refuses public addresses. Only `ENCLAVIS_CONNECT_HEADLESS` changes the check on the window, as below.

The background service that starts when you log in does not read your shell's environment. It keeps the data folder it was installed with and nothing else from this list. The other variables take effect when the Connect service is started with them in its environment, as in a copy started from a terminal.

`enclavis-connect doctor` lists each variable that is set, by name only. It says when a setting saved in Connect wins over one. `enclavis-connect doctor --json` gives the same list as `setByEnvironment`.

## Headless Connect

Connect can run with no window: on a Linux server, or on a Mac the owner runs headless.

- **Secrets.** With no Mac keychain, Connect seals each secret with AES-256-GCM. The key is in `credential-key` and the sealed values are in `credentials.sealed`, both in the data folder with mode 0600. Connect refuses either file when anyone but its owner can read it. Anyone who can act as the owner's system account can read both, so on a server that account is the boundary.
- **Window only actions.** With `ENCLAVIS_CONNECT_HEADLESS=on`, the owner does them from their own command line on that box with an explicit confirm: `enclavis-connect control <action> <operation> [input] --confirm`. The confirm counts only on the owner's socket, never on the API port, and never while Touch ID is turned on. Without the setting, these actions are refused as before.
- **Sign in.** A provider with device sign in shows a code and an address to open on any computer. For any other provider, open the address Connect prints on another computer. When the page then tries to open a `localhost` address, copy that address and run `enclavis-connect sign-in finish '<address>'` on the Connect box.
- **Service.** `enclavis-connect service install` writes a systemd user service at `~/.config/systemd/user/enclavis-connect.service` with the settings of the shell that ran it, then starts it. `service start`, `stop`, `restart`, `status` and `uninstall` do what they say. `service unit` prints the service without writing it. To keep Connect running after you log out, run `loginctl enable-linger`.
- **Executable packages** run only inside the Mac sandbox. On Linux Connect does not start them.

The npm package installs on a Mac only, because it carries the Mac build of Connect.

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

The npm package is not published yet. The release build produces a local tarball. On a Mac with Apple silicon and Node 24.19.x, install it from a repo checkout after `pnpm run release:preview`:

```sh
npm install -g ./artifacts/enclavis-connect-<version>.tgz
enclavis-connect
```

The package has no postinstall action. It installs the Connect daemon into Connect's own application data when the CLI is first used.
