# Enclavis Connect

Enclavis Connect links the AI agents and tools on your Mac to Enclavis. One local daemon, `connectd`, owns all state. The desktop app, the browser UI and the CLI are clients of that daemon.

New to the repo? Read `docs/PLAN.md` first.

## The easiest install

On a Mac or on Linux, paste this line in Terminal. It downloads Connect, checks it against the release checksums, installs it and opens it. On a Mac it needs no Privacy & Security step.

```sh
curl -fsSL https://raw.githubusercontent.com/JulianMason/enclavis-connect/main/scripts/install.sh | sh
```

To use a browser instead, use the download page in `docs/site/download/`. See `docs/platforms/macos.md`.

### For agents

Paste this to your own agent with a shell, such as Codex, Claude Code or OpenCode. It follows [docs/for-agents.md](docs/for-agents.md).

> Install Enclavis Connect and set it up: follow docs/for-agents.md at https://raw.githubusercontent.com/JulianMason/enclavis-connect/main/docs/for-agents.md

Your agent asks Connect for the whole set up at once. Connect shows you one prompt that names each change. Press Approve in Connect.

## Install

Connect runs on Apple Silicon Macs with macOS 14 or later. You download it from the Enclavis website as a DMG. Enclavis signs it with its own certificate. Apple does not notarize it, so you allow it once in System Settings the first time. The npm package is not published yet.

1. Download the DMG. Check its SHA-256 with `shasum -a 256` against the checksum on the download page.
2. Open the DMG and drag Enclavis Connect to Applications.
3. Double-click it in Applications. When your Mac warns you, click **Done**.
4. Choose Apple menu > **System Settings**, then click **Privacy & Security**.
5. Scroll down to **Security**, click **Open Anyway**, enter your login password and click **OK**.
6. When the warning comes back, click **Open**.

See `docs/release/install.md` for the full steps.

## Build

Use an Apple Silicon Mac with official Node 24.19.0, pnpm 10.33.0 and Rust from rustup first on `PATH`. An nvm shell `node` function shadows `PATH`, so run `unset -f node npm npx` first.

```sh
cargo fetch --manifest-path apps/desktop/src-tauri/Cargo.toml --locked
pnpm install --frozen-lockfile
pnpm run sources:fetch
pnpm run ci                # build, typecheck, tests and guards
pnpm run release:preview   # needs a clean tracked tree; commit first
```

`release:preview` writes the DMG, the CLI tarball, checksums and provenance to `artifacts/`. It is ad hoc signed.

`release:c5` builds the public release. It signs the app with one stable self signed identity and signs the DMG with the updater key. It needs `ENCLAVIS_SIGNING_KEYCHAIN` (the path of the keychain that holds the identity; it unlocks it just before it signs, with `ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD` when that is set (empty for a keychain with no password), or else it asks for the keychain password, and `ENCLAVIS_SIGNING_IDENTITY` names the identity when the keychain holds more than one), `ENCLAVIS_UPDATER_PRIVATE_KEY` (the path of the updater key file; tauri asks for its password, or reads it from `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`), `ENCLAVIS_UPDATER_PUBLIC_KEY`, `ENCLAVIS_UPDATER_ENDPOINT` and `ENCLAVIS_UPDATER_MANIFEST_URL`. Keep the identity and the updater key outside this repo, and use the same ones for every release: an update signed by any other certificate is refused. `pnpm run validate:c5` checks the result.

To install the build:

```sh
hdiutil attach -nobrowse -mountpoint /tmp/enclavis-connect-dmg artifacts/Enclavis-Connect-0.1.0-c4.4-macos-arm64.dmg
cp -R "/tmp/enclavis-connect-dmg/Enclavis Connect.app" /Applications/
hdiutil detach /tmp/enclavis-connect-dmg
open "/Applications/Enclavis Connect.app"
```

Or install the CLI tarball and open Connect in the browser:

```sh
npm install -g ./artifacts/enclavis-connect-0.1.0-c4.4.tgz && enclavis-connect
```

## Use

`enclavis-connect` with no subcommand starts the one local `connectd` and opens the UI with a one-use capability URL. `status`, `install`, `start`, `stop` and `uninstall --preserve|--remove` manage the daemon.

The `connect` command calls Connect's tools from a shell. To act as a harness, give it that harness's token in `ENCLAVIS_CONNECT_TOKEN`, or pass `--token-stdin` and send the token as the first line of standard input. It takes no token on the command line, where other programs on the computer can read it. Run `connect` with no command for the full list.

Connect signs in to `https://api.enclavis.io` by default. To use another Enclavis deployment, set `ENCLAVIS_CONNECT_DEPLOYMENT` and `ENCLAVIS_CONNECT_SIGN_IN_ORIGIN` (the origin of that deployment's sign-in page).

The browser UI is served by `connectd` on `127.0.0.1`. It is capability gated. There is no unauthenticated localhost admin API. The desktop app and the browser load the same built UI from `apps/web/dist`.

The desktop shell stays light: one menu bar item to pause or resume Connect, and no updater, telemetry or background window. Use the in-product **Update** action for Herdr and agents.

## Schedules

A harness can ask Connect to run one of its built tools on a timetable, or when a webhook or event arrives. It proposes this with the `propose_schedule` tool. Nothing runs until you turn it on in **Built tools**.

A schedule can also run a short script with no model. The script checks something and wakes the harness only when there is something to do. Each run reads `input`, which holds `state` from the last run, `now`, `runs` and the fixed `input`. Its only call is `catalogue.invoke({ path, input })`, and each path must be written out. Connect lists every tool the script calls. You confirm that list when you turn it on, and a run may call only those tools.

A run returns nothing to stay quiet, or `{ state, done, wake }`. `state` is kept for the next run. `done: true` pauses the schedule. `wake` starts the harness once with that message. A quiet run starts no model.

This script checks the latest CI run on `main` every 10 minutes. It wakes the harness only when a new run fails:

```js
const result = await catalogue.invoke({ path: "github.list_workflow_runs", input: { owner: "acme", repo: "shop", branch: "main", per_page: 1 } });
const run = JSON.parse(result.output.canonicalJson).workflow_runs?.[0];
if (!run || run.status !== "completed" || run.id === input.state) return;
if (run.conclusion === "success") return { state: run.id };
return { state: run.id, wake: `CI failed on main: ${run.html_url}. Find the cause and propose a fix.` };
```

The harness proposes it with `name`, `script` and `when: { kind: "every", minutes: 10 }`. The path is the one `search` gives for the tool. The harness may also send `folder`, the absolute path of the folder it works in. A wake then starts there. When you turn the schedule on, you choose whether a wake may change files in that folder. It is off by default, so a wake only reads. Without a folder, a wake starts in the home folder and only reads. If the folder is gone when a run starts, Connect skips that run and says why.

Connect holds Claude Code and Codex to reading when a wake may not change files. Other harnesses follow their own permission settings, so Connect wakes them only when you allow file changes. A run that finds a listed tool missing is skipped. A new run never starts while a wake is still working. A changed script is a new proposal.
