# Enclavis Connect

Enclavis Connect is a local connection point for AI agents. C0 establishes the standalone contract, one daemon composition path, and honest empty status surfaces.

## Development

```sh
pnpm install
pnpm run build
pnpm test
pnpm run guard
```

The daemon is started with `node apps/daemon/dist/main.js`. The CLI is available as `node packages/connect/dist/cli.js status` after a package build. Both use the same Unix-domain control socket and the same daemon-owned snapshots.

The C0 production-live journey is not accepted by this checkout: signing identity, a clean disposable macOS environment, and reboot/uninstall evidence must be provisioned externally. See `docs/live-proof/README.md`.
