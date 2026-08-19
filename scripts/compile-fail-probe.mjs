import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Fix 1 (prior slice 2c-1n): ask cargo whether the backstop fires, instead of
// asking a regex a question only the compiler can answer.  The text rules this
// replaces were each defeated by whitespace before the bang, #[cfg(any())] mod,
// extern crate self as core with a sibling #[macro_export] macro, or
// core = { package = ... }.
//
// The probe runs `cargo check --bin enclavis-connect-desktop --release
// --features wdio --offline --locked --target aarch64-apple-darwin
// --message-format=json` from apps/desktop/src-tauri.  --bin enclavis-connect-
// desktop (defect 4 of slice 2c-1o) probes the binary that actually ships in
// place of --lib: the shipped binary links the guarded library, so selecting
// the binary turns that link into part of the probe -- if the binary ever
// stops linking the library, no record appears and the guard fails closed.
// Measured: the crate has exactly three targets, the library
// (enclavis_connect_desktop_lib, src/lib.rs), the binary
// (enclavis-connect-desktop, src/main.rs) and the build script; checking the
// binary produces an identical record, still attributed to the library target,
// span src/lib.rs, is_primary true, expansion null, at the same cost (cold 29s
// for the binary against 31s for the library, 457 units either way).  The
// record is still required to come from the LIBRARY target (target.name ===
// "enclavis_connect_desktop_lib", target.kind includes "rlib"): the binary's
// own diagnostics are not accepted.  A decoy [[bin]] with a different name is
// not selected by --bin enclavis-connect-desktop and cannot substitute for the
// real backstop (prior slice defect 2).  --target pins to the shipping target,
// not the host, so a backstop gated on target_arch = "x86_64" cannot be real on
// the probe and absent in the release.  This repository ships arm64 only: the
// workflow asserts an arm64 host, tauri.conf.json builds `app` and `dmg` there,
// and x86_64-apple-darwin is not installed.  The probe answers for the pinned
// target only; it does not build a multi-target loop for a target that is not
// shipped.  --locked stops the resolver from rewriting Cargo.lock (prior slice
// defect 5); the separate lock digest check below detects a build script
// writing the file itself.  --message-format=json puts diagnostics on stdout as
// structured records so the guard asks WHERE each error came from.  The old
// probe authenticated the MESSAGE, not its ORIGIN: five prior-slice defects --
// (1) build script forges with cargo::error=, (2) decoy [[bin]] carries the
// message, (3) flooding stderr past maxBuffer kills the child (status null,
// SIGTERM, ENOBUFS) and `probeExit !== 0` read null !== 0 as true, (4) optional
// crates not in CI's offline cargo home, (5) stale lock rewritten.
//
// Defect 0 (slice 2c-1o, security): a proc-macro crate behind the wdio feature
// can emit the identical compile_error! via an attribute macro, applied in
// lib.rs gated on the same condition the real backstop used
// (#[cfg_attr(all(feature = "wdio", not(debug_assertions)),
// wdio_backstop_macros::fake_backstop)] struct __Anchor;).  With the feature
// off (the release build) nothing fires and the shipped application has no
// backstop; with the feature on (the probe) the macro emits the message.  The
// forged record satisfies every field identity check (crate name, target name,
// target kind, manifest_path, src_path, span file_name, span is_primary), so
// adding more identity fields does not close this.  One structural field
// separates the two cases: span.expansion is null on the real backstop (source
// written in that file) and non-null on the forgery (code produced by a macro
// expansion).  Require span.expansion == null on the accepted span.  A span
// with a null expansion is source written in that file, not code produced by a
// macro.  proc_macro::Diagnostic is unstable on Rust 1.97, so compile_error! is
// the only stable way for a proc macro to raise an error, and it always carries
// an expansion.  If that changes, this check changes with it.  This is the only
// security hole closed by this slice; everything else is a false failure or a
// hardening step.
//
// Defect 3 (slice 2c-1o): the source path suffix test
// target.src_path.endsWith("apps/desktop/src-tauri/src/lib.rs") is fooled by a
// path dependency at vendorish/apps/desktop/src-tauri whose src/lib.rs ends
// with the same components (measured: src_path
// .../apps/desktop/src-tauri/vendorish/apps/desktop/src-tauri/src/lib.rs ends
// with the suffix the guard tests).  Identify the crate by fields cargo already
// supplies, not by path text: require target.name ===
// "enclavis_connect_desktop_lib", target.kind includes "rlib", and equality
// (via node:path resolve, not endsWith) on both manifest_path (a top-level
// field on the record, not inside target) and target.src_path against the repo
// root.  Cargo gives both as absolute paths, so equality is available and a
// suffix test is not needed.  This does NOT close defect 0 (the forgery passes
// every field here); it closes the lookalike crate only.  Keep the existing
// span file_name equality; do not replace one check with another.  Add these.
// The lookalike forgery is blocked twice today (span equality and the RUSTFLAGS
// presence refusal defeat --remap-path-prefix); neither barrier should be the
// only one.
//
// Defect 1 (slice 2c-1o, false failure): the code classified a missing
// prerequisite BEFORE looking for the authenticated record.  Any stderr line
// matching `doesn't exist`, `failed to run custom build command` or
// `attempting to make an HTTP request` won, even when the genuine backstop
// record was present and correct -- an honest build-script warning about an
// unrelated optional file (`cargo::warning=optional theme pack doesn't exist`)
// failed the guard.  Authenticate first, classify second: (1) process health,
// (2) look for the authenticated record; if one is found, the probe passes,
// (3) only if no record was found, inspect stderr and classify a likely
// prerequisite failure, (4) otherwise report the generic probe failure.  This
// keeps the three-outcome diagnosis, keeps it fail closed, and stops a phrase
// in an unrelated stream from overriding a true result.  Known limitation: the
// prerequisite phrases can be injected (a second compile_error!("... doesn't
// exist") makes a genuine backstop failure read as a missing prerequisite);
// this cannot turn a failure into a pass, so it is a diagnosis problem, not a
// safety problem.  The reordering keeps that true.
//
// Defect 2 (slice 2c-1o, liveness): spawnSync sends SIGTERM by default, and
// node keeps waiting if the child does not exit on it.  Measured on node
// v24.19.0 with a child that ignores SIGTERM and runs 1500 ms against a 100 ms
// configured timeout: default SIGTERM returned after 1527 ms with status 7 and
// error ETIMEDOUT; killSignal KILL returned after 104 ms with signal SIGKILL
// and error ETIMEDOUT.  The default returns only after the child chooses to
// exit, and returns an ordinary non-zero integer status.  The guard still
// fails, because `error != null` is checked, so this is a liveness defect and
// not a safety hole.  killSignal: "SIGKILL" makes the bound real.  The bound
// itself is widened: the cold probe measures 457 crates, 30 s at 16-way
// parallelism and 50 s at -j 3 from a fully cold target directory on this
// laptop; a CI runner (macos-14, three cores, slower per core, no reuse from
// the earlier release build because --target writes to a different directory)
// is colder.  600 s is roughly twelve times the measured cold cost on a fast
// machine -- a timeout is a backstop against a hang, not a performance budget,
// so a wide bound costs nothing on a healthy run and removes the false failure.
//
// Trust boundary: the probe authenticates the cargo compilation unit GIVEN a
// trusted compiler.  RUSTC, CARGO_BUILD_RUSTC, RUSTC_WRAPPER,
// CARGO_BUILD_RUSTC_WRAPPER, RUSTC_WORKSPACE_WRAPPER and
// CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER are refused by presence in the guard's
// environment rules, and cargo config files are refused by existence at four
// directories.  Those rules are what make the compiler trusted.  The probe does
// not claim more than that, and does not add machinery for a lying compiler
// wrapper or proc macro -- the environment rules already refuse the wrapper.
//
// Lock digest check: --locked stops cargo's resolver from rewriting
// Cargo.lock, but it is not a filesystem sandbox -- a build script runs with
// the developer's permissions and can write the file itself.  Hash
// apps/desktop/src-tauri/Cargo.lock immediately before and immediately after
// the probe and fail if the digest changed, naming both digests.  This detects
// the mutation; it cannot prevent it.
//
// Acceptance: process health (error == null, signal == null, integer status,
// status !== 0 -- closes prior slice defect 3), then authenticate the record
// from stdout JSON (defect 1 order: authenticate first, classify second): at
// least one compiler-message with message.level === "error", message.message
// === BACKSTOP_MESSAGE (equality, not includes), target.name ===
// "enclavis_connect_desktop_lib", target.kind includes "rlib", record.
// manifest_path resolves to <repo>/apps/desktop/src-tauri/Cargo.toml,
// target.src_path resolves to <repo>/apps/desktop/src-tauri/src/lib.rs (resolve,
// not endsWith -- defect 3), and a span with file_name === "src/lib.rs",
// is_primary === true and expansion == null (defect 0).  Not exactly one: a
// duplicated backstop is not a bypass.  The message no longer reaches stderr
// under JSON, so the old stderr substring test was removed.  spawnSync has a
// bounded timeout with killSignal SIGKILL; a timeout is an explicit probe
// failure.
//
// Three outcomes: prerequisite missing (stderr has `doesn't exist`, `failed to
// run custom build command`, or `attempting to make an HTTP request` -- prior
// slice defect 4; match the offline sentence, not the crate name, because the
// crate name is the thing under test; the message says to run
// `cargo fetch --locked`); probe ran and did not see the backstop; backstop
// fired (pass).  The probe proves the backstop fires for a release build with
// the feature on; the shipping build and registrations are carried by other
// rules in the guard.

const BACKSTOP_MESSAGE = "the wdio test feature must never be enabled in a non-debug build";
const PROBE_TIMEOUT_MS = 600_000;
const PROBE_TARGET = "aarch64-apple-darwin";
const PROBE_BIN = "enclavis-connect-desktop";
const LIB_TARGET_NAME = "enclavis_connect_desktop_lib";

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

// runCompileFailProbe returns null on success or a string of one or more
// failure messages joined by newlines.  The guard pushes the result to its
// failures list unchanged.
export function runCompileFailProbe(root) {
  const failures = [];
  const lockPath = join(root, "apps/desktop/src-tauri/Cargo.lock");
  let lockBefore;
  try { lockBefore = sha256(lockPath); } catch { lockBefore = null; }

  const probeResult = spawnSync(
    "cargo",
    ["check", "--bin", PROBE_BIN, "--release", "--features", "wdio", "--offline", "--locked", "--target", PROBE_TARGET, "--message-format=json"],
    { cwd: join(root, "apps/desktop/src-tauri"), encoding: "utf8", maxBuffer: 20 * 1024 * 1024, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL" },
  );

  // Process health (prior slice defect 3; defect 2 of this slice makes the
  // timeout bound real with killSignal SIGKILL).  A killed or timed-out child
  // (null status) is refused so flooding stderr past maxBuffer or an external
  // kill cannot turn a forged message into a pass.  status === 0 means the
  // compile succeeded, i.e. the backstop did not fire -- that is a failure.
  if (probeResult.error?.code === "ETIMEDOUT") {
    failures.push(`apps/desktop/src-tauri: the compile-fail probe timed out after ${PROBE_TIMEOUT_MS / 1000}s; a hanging build script or target directory lock can hold the guard open, so the probe has a bounded timeout (killSignal SIGKILL so the bound is real, not when the child chooses to exit) and a timeout is an explicit failure (liveness, not safety: error is non-null so the guard already fails)`);
  } else if (probeResult.error != null || probeResult.signal != null || !Number.isInteger(probeResult.status) || probeResult.status === 0) {
    failures.push(`apps/desktop/src-tauri: the compile-fail probe did not exit cleanly (status ${probeResult.status}, signal ${probeResult.signal}, error ${probeResult.error?.code ?? "<none>"}); a killed or timed-out child (null status) is refused so flooding stderr past maxBuffer or an external kill cannot turn a forged message into a pass; status 0 means the compile succeeded and the backstop did not fire`);
  } else {
    // Defect 1: authenticate first, classify second.  Look for the
    // authenticated record before inspecting stderr, so an honest build-script
    // warning containing "doesn't exist" cannot override a true backstop.
    const probeStdout = probeResult.stdout ?? "";
    const probeStderr = probeResult.stderr ?? "";
    let backstopSeen = false;
    for (const line of probeStdout.split("\n")) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record.reason !== "compiler-message") continue;
      const { message, target, manifest_path } = record;
      if (!message || !target) continue;
      if (message.level !== "error") continue;
      if (message.message !== BACKSTOP_MESSAGE) continue;
      // Defect 3: identify the crate by fields cargo already supplies, not by
      // path text.  target.src_path.endsWith(...) is fooled by a lookalike
      // path dependency.  manifest_path is a top-level field on the record,
      // not inside target.  Resolve both paths with node:path resolve against
      // the repo root and compare for equality.  This does NOT close defect 0
      // (the forgery passes every field here); it closes the lookalike crate
      // only.  The span expansion check below closes defect 0.
      if (target.name !== LIB_TARGET_NAME) continue;
      if (!Array.isArray(target.kind) || !target.kind.includes("rlib")) continue;
      if (resolve(manifest_path ?? "") !== resolve(root, "apps/desktop/src-tauri/Cargo.toml")) continue;
      if (resolve(target.src_path ?? "") !== resolve(root, "apps/desktop/src-tauri/src/lib.rs")) continue;
      // Defect 0 + defect 3 span checks.  span.expansion == null is the single
      // most important line in this slice: a span with a null expansion is
      // source written in that file, not code produced by a macro.  A proc
      // macro that emits compile_error! (the only stable way on Rust 1.97,
      // because proc_macro::Diagnostic is unstable) always carries a non-null
      // expansion, so the forgery is rejected.  If proc_macro::Diagnostic
      // stabilises and a macro can raise an error without an expansion, this
      // check changes with it.  is_primary costs nothing beside it.  Keep the
      // existing span file_name equality; do not replace one check with
      // another.
      if (!message.spans?.some((s) => s?.file_name === "src/lib.rs" && s?.is_primary === true && s?.expansion == null)) continue;
      backstopSeen = true;
      break;
    }
    if (backstopSeen) {
      // The authenticated backstop record is present; the probe passes.
      // Defect 1: stderr is not inspected when a record is found.
    } else {
      // Defect 1: only if no record was found, inspect stderr and classify a
      // likely prerequisite failure.  Known limitation: the prerequisite
      // phrases can be injected (a second compile_error!("... doesn't exist")
      // makes a genuine backstop failure read as a missing prerequisite); this
      // cannot turn a failure into a pass, so it is a diagnosis problem, not a
      // safety problem.
      const prereqLine = probeStderr.split("\n").find((l) => /doesn't exist|failed to run custom build command|attempting to make an HTTP request/.test(l));
      if (prereqLine) {
        failures.push(`apps/desktop/src-tauri: the compile-fail probe could not run; a build prerequisite is missing ("${prereqLine.trim()}"); build the prerequisites first, or for a missing crates.io download run \`cargo fetch --locked --manifest-path apps/desktop/src-tauri/Cargo.toml\`. Known limitation: the prerequisite phrases can be injected (e.g. a second compile_error!("... doesn't exist") makes a genuine backstop failure read as a missing prerequisite); this cannot turn a failure into a pass, so it is a diagnosis problem, not a safety problem`);
      } else {
        const firstErr = (probeStderr.split("\n").find((l) => l.startsWith("error")) || "<none>").trim();
        failures.push(`apps/desktop/src-tauri: the compile-fail probe failed; no compiler-message record from the library target with the backstop message, a primary span in src/lib.rs and a null expansion (exit ${probeResult.status}). The probe authenticates the message's ORIGIN, not just the message: a build script forge, a decoy binary, a proc-macro forgery or a lookalike path dependency cannot produce such a record. First stderr error: ${firstErr}`);
      }
    }
  }

  // Lock digest check: --locked stops cargo's resolver from rewriting
  // Cargo.lock, but it is not a filesystem sandbox -- a build script runs with
  // the developer's permissions and can write the file itself.  Hash the lock
  // immediately before and after the probe and fail if the digest changed,
  // naming both digests.  This detects the mutation; it cannot prevent it.
  let lockAfter;
  try { lockAfter = sha256(lockPath); } catch { lockAfter = null; }
  if (lockBefore != null && lockAfter != null && lockBefore !== lockAfter) {
    failures.push(`apps/desktop/src-tauri/Cargo.lock: digest changed during the compile-fail probe (before ${lockBefore}, after ${lockAfter}); --locked stops cargo's resolver from rewriting the lock but is not a filesystem sandbox, so a build script can write the file itself -- this check detects the mutation, it cannot prevent it`);
  }

  return failures.length ? failures.join("\n") : null;
}
