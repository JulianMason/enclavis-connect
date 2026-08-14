# Source provenance inputs

These files are metadata-only records derived from the pinned upstream source review and trace. No upstream source code, database schema, credential store, or private Clavis module is copied into this repository.

`executor-inventory.json` freezes the 86-record baseline named by the canonical plan. C0 ships none of those capabilities; the generated manifest therefore classifies each record as a blocking gap with `shipped_reachable: false`. A later source reconciliation must replace this inventory with a new pinned manifest version before any parity claim.
