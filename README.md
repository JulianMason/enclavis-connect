# Enclavis Connect

Enclavis Connect is a local connection point for AI agents. C0 establishes the standalone contract, one daemon composition path, and honest empty status surfaces.

## Development

```sh
pnpm install
pnpm run build
pnpm test
pnpm run guard
```

The daemon is started with `node apps/daemon/dist/main.js`. The bundled CLI is available as `node packages/connect/dist/public/cli.js status` after a package build. Both use the same Unix-domain control socket and the same daemon-owned snapshots.

The supported build/runtime baseline is official Node 24.19.0 LTS. The packaged CLI contains the same self-contained SEA sidecar bytes as Desktop; `connect install`, `connect start`, `connect stop`, and `connect uninstall --preserve|--remove` manage one per-user LaunchAgent without a postinstall action.

The C0 developer preview supports Apple Silicon (`arm64`) on macOS 14+. Intel, Windows and Linux artifacts are deliberately not implied or shipped.

The C0 production-live journey is not accepted by this checkout: signing identity, a clean disposable macOS environment, and reboot/uninstall evidence must be provisioned externally. See `docs/live-proof/README.md`.
