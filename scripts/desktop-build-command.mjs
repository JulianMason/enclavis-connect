// This module is the single source of truth for the desktop shipping build
// command.  It is DATA, not text.  The guard imports this same module and
// asserts the real values the build uses, so formatting, quoting and line
// wrapping are irrelevant: an honest reformat cannot fail the gate, because the
// guard never compares the ship line as a string.  Comparing the ship line as a
// string would be brittle (a reformat breaks it) and could be undermined by
// surrounding code anyway.  Asserting the values the build actually spreads
// into its single execFileSync is neither.
//
// The Tauri CLI merges platform specific configuration automatically, so a
// shipping build that points tauri.conf.json at the canonical file is safe only
// if every Tauri configuration file is accounted for.  That is a separate rule
// in scripts/desktop-shipping-rules.mjs.  This module owns the command only.

import { join } from "node:path";

const EXECUTABLE = "pnpm";
const ENV_ALLOWLIST = Object.freeze(["CARGO_ENCODED_RUSTFLAGS"]);

// buildArgs returns the argument array passed to the Tauri CLI.  The --config
// path is resolved against root so the build works from any checkout path.  The
// guard checks structure on the array this returns (the position of --features,
// forbidden substrings), so the one dynamic element does not weaken the rule.
// The argument array contains "--features" immediately followed by "shipping"
// because the shipping feature keys the backstop at
// apps/desktop/src-tauri/src/lib.rs:1: a shipping build that does not enable it
// leaves the backstop inert.  No element contains the wdio token, because the
// shipping build must not enable the wdio feature.
export const buildArgs = (root) => Object.freeze([
  "--filter", "@enclavis/desktop", "exec", "tauri", "build",
  "--features", "shipping",
  "--config", process.env.ENCLAVIS_TAURI_CONFIG ?? join(root, "apps/desktop/src-tauri/tauri.conf.json"),
]);

// buildEnv returns the environment variables the shipping build is allowed to
// set on the spawned child, on top of the inherited process environment.  The
// allowlist is exactly CARGO_ENCODED_RUSTFLAGS, and its value is exactly one
// --remap-path-prefix= unit with no further units: no U+001F separators (the
// CARGO_ENCODED_RUSTFLAGS unit separator), no -A, no --cap-lints.  A second
// unit could carry -C debug-assertions=on and disarm the backstop, so the guard
// asserts the value's structure by calling this function with a sample
// cargoHome.  cargoHome is the only dynamic input and it is a path, so the
// structure is deterministic for any realistic value.
export const buildEnv = (cargoHome) => Object.freeze({
  CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}/registry=/cargo/registry`,
});

// desktopBuildCommand is the frozen handle the build and the guard import.  The
// executable is pnpm (the workspace runner), the envAllowlist names the single
// variable the build may set, and buildArgs and buildEnv produce the arrays the
// build spreads into execFileSync.  Freeze every layer so a stray mutation in
// another module cannot quietly change the shipping command after the guard has
// read it.
export const desktopBuildCommand = Object.freeze({
  executable: EXECUTABLE,
  envAllowlist: ENV_ALLOWLIST,
  buildArgs,
  buildEnv,
});
