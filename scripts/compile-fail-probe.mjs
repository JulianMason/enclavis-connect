import { spawnSync } from "node:child_process";
import { join } from "node:path";

// Fix 1: ask cargo whether the backstop fires, instead of asking a regex a
// question only the compiler can answer.  The text rules this replaces were
// each defeated by whitespace before the bang, #[cfg(any())] mod, extern crate
// self as core with a sibling #[macro_export] macro, or core = { package = ... }.
//
// The probe runs `cargo check --lib --release --features wdio --offline
// --locked --target aarch64-apple-darwin --message-format=json` from
// apps/desktop/src-tauri.  --lib skips decoy [[bin]] targets (defect 2).
// --target pins to the shipping target, not the host, so a backstop gated on
// target_arch = "x86_64" cannot be real on the probe and absent in the release.
// --locked stops the lock rewrite (defect 5).  --message-format=json puts
// diagnostics on stdout as structured records so the guard asks WHERE each error
// came from.  The old probe authenticated the MESSAGE, not its ORIGIN: five
// defects -- (1) build script forges with cargo::error=, (2) decoy [[bin]]
// carries the message, (3) flooding stderr past maxBuffer kills the child
// (status null, SIGTERM, ENOBUFS) and `probeExit !== 0` read null !== 0 as true,
// (4) optional crates not in CI's offline cargo home, (5) stale lock rewritten.
//
// Acceptance: process health (error == null, signal == null, integer status,
// status !== 0 -- closes defect 3), then origin from stdout JSON: at least one
// compiler-message with level "error", message === BACKSTOP_MESSAGE (equality,
// not includes), target.src_path ending "apps/desktop/src-tauri/src/lib.rs",
// and a span whose file_name is "src/lib.rs".  Not exactly one: a duplicated
// backstop is not a bypass.  The message no longer reaches stderr under JSON,
// so the old stderr substring test was removed.  spawnSync has a bounded
// timeout; a timeout is an explicit probe failure.
//
// Three outcomes: prerequisite missing (stderr has `doesn't exist`, `failed to
// run custom build command`, or `attempting to make an HTTP request` -- defect
// 4; match the offline sentence, not the crate name, because the crate name is
// the thing under test; the message says to run `cargo fetch --locked`); probe
// ran and did not see the backstop; backstop fired (pass).  Known limitation:
// the prerequisite phrases can be injected (a second compile_error!("...
// doesn't exist") makes a genuine backstop failure read as a missing
// prerequisite); this cannot turn a failure into a pass, so it is a diagnosis
// problem, not a safety problem.  The probe proves the backstop fires for a
// release build with the feature on; the shipping build and registrations are
// carried by other rules below.

const BACKSTOP_MESSAGE = "the wdio test feature must never be enabled in a non-debug build";
const PROBE_TIMEOUT_MS = 120_000;

// runCompileFailProbe returns null on success or a failure message string.
// Extracted verbatim from lightweight-guard.mjs; the guard pushes the result
// to its failures list unchanged.
export function runCompileFailProbe(root) {
  const probeResult = spawnSync(
    "cargo",
    ["check", "--lib", "--release", "--features", "wdio", "--offline", "--locked", "--target", "aarch64-apple-darwin", "--message-format=json"],
    { cwd: join(root, "apps/desktop/src-tauri"), encoding: "utf8", maxBuffer: 20 * 1024 * 1024, timeout: PROBE_TIMEOUT_MS },
  );
  const probeStdout = probeResult.stdout ?? "";
  const probeStderr = probeResult.stderr ?? "";
  if (probeResult.error?.code === "ETIMEDOUT") {
    return `apps/desktop/src-tauri: the compile-fail probe timed out after ${PROBE_TIMEOUT_MS / 1000}s; a hanging build script or target directory lock can hold the guard open, so the probe has a bounded timeout and a timeout is an explicit failure`;
  }
  if (probeResult.error != null || probeResult.signal != null || !Number.isInteger(probeResult.status) || probeResult.status === 0) {
    return `apps/desktop/src-tauri: the compile-fail probe did not exit cleanly (status ${probeResult.status}, signal ${probeResult.signal}, error ${probeResult.error?.code ?? "<none>"}); a killed or timed-out child (null status) is refused so flooding stderr past maxBuffer or an external kill cannot turn a forged message into a pass`;
  }
  const prereqLine = probeStderr.split("\n").find((l) => /doesn't exist|failed to run custom build command|attempting to make an HTTP request/.test(l));
  if (prereqLine) {
    return `apps/desktop/src-tauri: the compile-fail probe could not run; a build prerequisite is missing ("${prereqLine.trim()}"); build the prerequisites first, or for a missing crates.io download run \`cargo fetch --locked --manifest-path apps/desktop/src-tauri/Cargo.toml\`. Known limitation: the prerequisite phrases can be injected (e.g. a second compile_error!("... doesn't exist") makes a genuine backstop failure read as a missing prerequisite); this cannot turn a failure into a pass, so it is a diagnosis problem, not a safety problem`;
  }
  let backstopSeen = false;
  for (const line of probeStdout.split("\n")) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.reason !== "compiler-message") continue;
    const { message, target } = record;
    if (!message || !target || message.level !== "error" || message.message !== BACKSTOP_MESSAGE) continue;
    if (!String(target.src_path ?? "").endsWith("apps/desktop/src-tauri/src/lib.rs") || !message.spans?.some((s) => s?.file_name === "src/lib.rs")) continue;
    backstopSeen = true;
    break;
  }
  if (!backstopSeen) {
    const firstErr = (probeStderr.split("\n").find((l) => l.startsWith("error")) || "<none>").trim();
    return `apps/desktop/src-tauri: the compile-fail probe failed; no compiler-message record from the library target with the backstop message and a span in src/lib.rs (exit ${probeResult.status}). The probe authenticates the message's ORIGIN, not just the message: a build script forge or decoy binary cannot produce such a record. First stderr error: ${firstErr}`;
  }
  return null;
}
