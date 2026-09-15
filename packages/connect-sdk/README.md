# @enclavis/connect-sdk

Portable contracts for controlling a local Enclavis Connect daemon and authoring a prebuilt executable integration.

The package root exposes `createConnectClient({ socketPath })`. The returned object has one
`control()` accessor and does no work until that accessor sends a request. Before any command,
the client discovers the daemon and verifies the exact Product Control contract, release and
capability set. It never starts a daemon, reads Connect state or exposes a domain-owner facet.

`@enclavis/connect-sdk/contracts`, `@enclavis/connect-sdk/testing`,
`@enclavis/connect-sdk/admission` and `@enclavis/connect-sdk/conductor` remain additive portable
subpaths for executable integrations and composition hosts.
