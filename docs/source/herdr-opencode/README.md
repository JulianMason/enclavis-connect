# Herdr OpenCode compatibility

This directory records the immutable provenance for the P6.2 OpenCode leaf.
The certified source is Herdr 0.8.2 at revision
`7b675f42af35508eab66ac42fe1598628597a893`, licensed Apache-2.0. Exact source,
protocol, integration, and artifact hashes are in `provenance.json`; the
Connect baseline and plan digest are recorded there as well.

The committed Herdr behavior is limited to detection as `opencode`, the
`herdr:opencode` session identity, initial argv `opencode`, and native resume
argv `opencode --session <session-id>`. This record does not add a wrapper,
dispatcher, profile owner, credential path, or persisted Connect session state.

The artifact was content-verified from a clean archive of the pinned revision
built with `cargo build --release --locked`. The earlier dirty Codex-only Herdr
patch is excluded from this lineage. This provenance record is not a C3H-LIVE
acceptance claim.
