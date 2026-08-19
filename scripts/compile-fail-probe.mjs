import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

// The probe asks cargo whether the backstop fires for a release build with the
// wdio feature on, instead of asking a regex a question only the compiler can
// answer.  The text rules this replaces were each defeated by whitespace before
// the bang, #[cfg(any())] mod, extern crate self as core with a sibling
// #[macro_export] macro, or core = { package = ... }.
//
// The probe runs `cargo check --bin enclavis-connect-desktop --release
// --features wdio --offline --locked --target aarch64-apple-darwin
// --message-format=json` from apps/desktop/src-tauri.  --bin enclavis-connect-
// desktop selects the target that ships and produces an identical record, still
// attributed to the library target, at the same cost as --lib; the library is
// compiled either way because it belongs to the same package, so selecting the
// binary changes neither the record nor the cost.  Keep --bin: it probes what
// ships.  The record is still required to come from the LIBRARY target
// (target.name === "enclavis_connect_desktop_lib", target.kind includes
// "rlib"): the binary's own diagnostics are not accepted, and a decoy [[bin]]
// with a different name is not selected by --bin enclavis-connect-desktop and
// cannot substitute for the real backstop (prior slice defect 2).  --target
// pins to the shipping target, not the host, so a backstop gated on
// target_arch = "x86_64" cannot be real on the probe and absent in the release.
// This repository ships arm64 only: the workflow asserts an arm64 host,
// tauri.conf.json builds `app` and `dmg` there, and x86_64-apple-darwin is not
// installed.  --locked stops the resolver from rewriting Cargo.lock (prior
// slice defect 5); the separate lock digest check below detects a build script
// writing the file itself.  --message-format=json puts diagnostics on stdout as
// structured records so the guard asks WHERE each error came from.
//
// The probe is a LIVENESS check, not an authentication control.  A proc macro
// can re-span its output onto real source, and cargo does not control what a
// proc macro prints, so a macro can write a whole record onto the JSON stdout
// this probe reads.  The backstop's presence is asserted from the source by the
// wdio source rules (scripts/wdio-source-rules.mjs), which check the text
// independently of the compilation.  A proc-macro allowlist was considered and rejected: with
// the source rule in place the injection no longer converts into a bypass on its
// own, because the attacker must still delete or disarm the backstop and the
// source rule catches that, and an allowlist would buy defence against a
// compromised allowlisted crate only.
//
// The field checks below are kept anyway: they are free, and they refuse the
// naive cases (a decoy [[bin]], a lookalike path dependency, a message from the
// wrong target) as long as nobody calls them authentication.  Identify the crate
// by fields cargo supplies, not by path text: target.src_path.endsWith(...) is
// fooled by a path dependency at vendorish/apps/desktop/src-tauri whose
// src/lib.rs ends with the same components.  Require target.name ===
// "enclavis_connect_desktop_lib", target.kind includes "rlib", and equality on
// both manifest_path (a top-level field on the record, not inside target) and
// target.src_path against the repo root.  Compare with realpathSync on both
// sides where the file exists, because node:path resolve is lexical, not
// canonical, and a symlinked checkout would give a false failure on the equality
// checks; the repository root is not a symlink today (measured), so this is
// latent, not live.  This does NOT authenticate against a proc macro in the same
// unit, which passes every field here; it closes the lookalike crate only.  The
// span check requires file_name === "src/lib.rs", is_primary === true,
// line_start === 2, and span text containing the backstop const name.
//
// Defect 1 (prior slice, false failure): the code classified a missing
// prerequisite BEFORE looking for the record.  Any stderr line matching
// `doesn't exist`, `failed to run custom build command` or `attempting to make
// an HTTP request` won, even when the genuine backstop record was present and
// correct.  Look for the record first, classify stderr second: (1) process
// health, (2) look for the record; if one is found, the probe passes, (3) only
// if no record was found, inspect stderr and classify a likely prerequisite
// failure, (4) otherwise report the generic probe failure.  Known limitation:
// the prerequisite phrases can be injected (a second compile_error!("... doesn't
// exist") makes a genuine backstop failure read as a missing prerequisite); this
// cannot turn a failure into a pass, so it is a diagnosis problem, not a safety
// problem.
//
// Defect 2 (prior slice, liveness): spawnSync sends SIGTERM by default, and node
// keeps waiting if the child does not exit on it.  killSignal: "SIGKILL" makes
// the timeout bound real.  The bound is widened to 600 s: the cold probe
// measures 30 s at 16-way parallelism on this laptop and a CI runner is colder;
// a timeout is a backstop against a hang, not a performance budget, so a wide
// bound costs nothing on a healthy run and removes the false failure.
//
// Trust boundary: the environment rules in scripts/lightweight-guard.mjs refuse
// RUSTC, CARGO_BUILD_RUSTC, RUSTC_WRAPPER, CARGO_BUILD_RUSTC_WRAPPER,
// RUSTC_WORKSPACE_WRAPPER, CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER by presence, and
// refuse cargo config files at four directories.  Those rules make the compiler
// trusted.  The probe does not authenticate the record beyond that: a proc macro
// in the trusted compilation unit can still write records onto the JSON stdout.
// It is a liveness check given a trusted compiler.
//
// Lock digest check: --locked stops cargo's resolver from rewriting Cargo.lock,
// but it is not a filesystem sandbox -- a build script runs with the developer's
// permissions and can write the file itself.  Hash
// apps/desktop/src-tauri/Cargo.lock immediately before and immediately after
// the probe and fail if the digest changed, naming both digests.  This detects
// mutation; it cannot prevent it, and a mutate-then-restore is invisible to a
// before/after digest.  Fail also when either hash cannot be obtained (the lock
// deleted or chmod-ed unreadable during the probe): the prior code compared only
// when both hashes were non-null, so removing the lock during the probe passed
// silently.
//
// Acceptance: process health (error == null, signal == null, integer status,
// status !== 0 -- closes prior slice defect 3), then look for the record from
// stdout JSON (defect 1 order: record first, classify second): at least one
// compiler-message with message.level === "error", message.code.code ===
// "E0308", target.name === "enclavis_connect_desktop_lib", target.kind
// includes "rlib", record.manifest_path and target.src_path realpath-resolve
// to the repo paths above (each required non-null), and a primary span with
// file_name === "src/lib.rs", line_start === 2, and span text containing the
// backstop const name.  Not exactly one: a duplicated backstop is not a bypass.
// The line_start === 2 term pins the position a second time, from a different
// source.  Keep the probe's demotion honest: it is still a liveness check and
// none of these fields authenticates anything, because the stream carries
// whatever a proc macro prints.  spawnSync has a bounded timeout with
// killSignal SIGKILL; a timeout is an explicit probe failure.
//
// Three outcomes: prerequisite missing (stderr has `doesn't exist`, `failed to
// run custom build command`, or `attempting to make an HTTP request`; match the
// offline sentence, not the crate name, because the crate name is the thing
// under test; the message says to run `cargo fetch --locked`); probe ran and did
// not see the backstop; backstop fired (pass).  The probe proves the backstop
// fires for a release build with the feature on; the backstop's presence in the
// source is carried by the wdio source rules.
//
// Second arm (Step 2 of the shipping marker slice): a DEBUG check with
// --features wdio,shipping must also produce E0308 at src/lib.rs:2 with the
// const name in the span.  The widened backstop is
// all(feature = "wdio", any(feature = "shipping", not(debug_assertions))), so
// in a debug build debug_assertions is on and not(debug_assertions) is false,
// but feature = "shipping" makes the any(...) predicate true and the backstop
// fires.  This proves the shipping marker is live rather than merely present:
// a typo in the cfg (for example a misspelled shipping feature name) would let
// the debug arm compile to exit 0 and the guard would fail here.  Two arms,
// two E0308 records, both required.  The release arm is unchanged: it still
// runs --release --features wdio, and not(debug_assertions) is true in a
// release build so the backstop fires through the second predicate of the any.

const BACKSTOP_CONST_NAME = "WDIO_TEST_FEATURE_MUST_NEVER_REACH_A_RELEASE_BUILD";
const BACKSTOP_ERROR_CODE = "E0308";
const PROBE_TIMEOUT_MS = 600_000;
const PROBE_TARGET = "aarch64-apple-darwin";
const PROBE_BIN = "enclavis-connect-desktop";
const LIB_TARGET_NAME = "enclavis_connect_desktop_lib";

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
// realpathSync is canonical (it resolves symlinks); node:path resolve is lexical
// and would false-fail on a symlinked checkout.  Return null when the path is
// absent so a record with a missing path is refused rather than crashing.
const realpathIfExists = (p) => { try { return realpathSync(p); } catch { return null; } };

// runProbeArm runs one cargo check invocation and returns an array of failure
// messages.  label names the arm in failure messages so a maintainer sees which
// arm failed.  featuresDescription is a short prose phrase used in the "did not
// fail" message.  args is the cargo argument array.  realManifest and realSrc
// are the canonical paths the record must come from, resolved once by the caller
// so both arms share them.
const runProbeArm = (root, cwd, realManifest, realSrc, args, label, featuresDescription) => {
  const armFailures = [];
  const probeResult = spawnSync("cargo", args, { cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL" });

  // Process health (prior slice defect 3; defect 2 of that slice makes the
  // timeout bound real with killSignal SIGKILL).  A killed or timed-out child
  // (null status) is refused so flooding stderr past maxBuffer or an external
  // kill cannot turn a forged message into a pass.  status === 0 means the
  // compile succeeded, i.e. the backstop did not fire -- that is a failure.
  if (probeResult.error?.code === "ETIMEDOUT") {
    armFailures.push(`apps/desktop/src-tauri: the ${label} arm of the compile-fail probe timed out after ${PROBE_TIMEOUT_MS / 1000}s; a hanging build script or target directory lock can hold the guard open, so the probe has a bounded timeout (killSignal SIGKILL so the bound is real, not when the child chooses to exit) and a timeout is an explicit failure (liveness, not safety: error is non-null so the guard already fails)`);
  } else if (probeResult.error != null || probeResult.signal != null || !Number.isInteger(probeResult.status) || probeResult.status === 0) {
    armFailures.push(`apps/desktop/src-tauri: the ${label} arm of the compile-fail probe did not exit cleanly (status ${probeResult.status}, signal ${probeResult.signal}, error ${probeResult.error?.code ?? "<none>"}); a killed or timed-out child (null status) is refused so flooding stderr past maxBuffer or an external kill cannot turn a forged message into a pass; status 0 means the compile succeeded and the backstop did not fire`);
  } else {
    // Defect 1: look for the record first, classify stderr second, so an honest
    // build-script warning containing "doesn't exist" cannot override a true
    // backstop.
    const probeStdout = probeResult.stdout ?? "";
    const probeStderr = probeResult.stderr ?? "";
    let backstopSeen = false;
    if (realManifest == null || realSrc == null) {
      const side = realManifest == null && realSrc == null ? "both" : realManifest == null ? "Cargo.toml" : "src/lib.rs";
      armFailures.push(`apps/desktop/src-tauri: the ${label} arm of the compile-fail probe could not resolve the ${side} path; realManifest and realSrc are required non-null before the record loop, because when both sides fail to resolve null !== null is false and the old code accepted the record rather than skipping it -- this is a fail-open that was latent rather than live (a missing lib.rs fails cargo and the source rule first), but the comment claiming a missing path is refused was wrong`);
    } else {
      for (const line of probeStdout.split("\n")) {
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (record.reason !== "compiler-message") continue;
        const { message, target, manifest_path } = record;
        if (!message || !target) continue;
        if (message.level !== "error") continue;
        if (message.code?.code !== BACKSTOP_ERROR_CODE) continue;
        // Identify the crate by fields cargo supplies, not by path text.  Compare
        // with realpathSync on both sides where the file exists: node:path resolve
        // is lexical, not canonical, and a symlinked checkout would give a false
        // failure on the equality checks (latent, not live: the repo root is not
        // a symlink today).  This refuses the lookalike path dependency; it does
        // NOT authenticate against a proc macro in the same unit, which passes
        // every field here.  Require each candidate resolution to be non-null as
        // well, so a record with a missing path is refused rather than accepted
        // by null !== null.
        if (target.name !== LIB_TARGET_NAME) continue;
        if (!Array.isArray(target.kind) || !target.kind.includes("rlib")) continue;
        const candidateManifest = realpathIfExists(manifest_path);
        if (candidateManifest == null || candidateManifest !== realManifest) continue;
        const candidateSrc = realpathIfExists(target.src_path);
        if (candidateSrc == null || candidateSrc !== realSrc) continue;
        // Span check: file_name, is_primary, line_start === 2, and span text
        // containing the backstop const name.  The line_start === 2 term pins
        // the position a second time, from a different source.  The const name
        // in the span text ties the diagnostic to the backstop declaration.  The
        // probe is a liveness check; the backstop's presence is asserted from
        // the source by the wdio source rules.
        if (!message.spans?.some((s) => s?.file_name === "src/lib.rs" && s?.is_primary === true && s?.line_start === 2 && Array.isArray(s?.text) && s.text.some((fragment) => typeof fragment?.text === "string" && fragment.text.includes(BACKSTOP_CONST_NAME)))) continue;
        backstopSeen = true;
        break;
      }
    }
    if (backstopSeen) {
      // The backstop record is present; the arm passes.  Defect 1: stderr is
      // not inspected when a record is found.
    } else if (realManifest != null && realSrc != null) {
      // Defect 1: only if no record was found, inspect stderr and classify a
      // likely prerequisite failure.  Known limitation: the prerequisite phrases
      // can be injected (a second compile_error!("... doesn't exist") makes a
      // genuine backstop failure read as a missing prerequisite); this cannot
      // turn a failure into a pass, so it is a diagnosis problem, not a safety
      // problem.
      const prereqLine = probeStderr.split("\n").find((l) => /doesn't exist|failed to run custom build command|attempting to make an HTTP request/.test(l));
      if (prereqLine) {
        armFailures.push(`apps/desktop/src-tauri: the ${label} arm of the compile-fail probe could not run; a build prerequisite is missing ("${prereqLine.trim()}"); build the prerequisites first, or for a missing crates.io download run \`cargo fetch --locked --manifest-path apps/desktop/src-tauri/Cargo.toml\`. Known limitation: the prerequisite phrases can be injected (e.g. a second compile_error!("... doesn't exist") makes a genuine backstop failure read as a missing prerequisite); this cannot turn a failure into a pass, so it is a diagnosis problem, not a safety problem`);
      } else {
        const firstErr = (probeStderr.split("\n").find((l) => l.startsWith("error")) || "<none>").trim();
        armFailures.push(`apps/desktop/src-tauri: the ${label} arm of the compile-fail probe failed; ${featuresDescription} did not fail as expected (exit ${probeResult.status}, no compiler-message record from the library target with error code ${BACKSTOP_ERROR_CODE} and a primary span at src/lib.rs:2 carrying the backstop const name). The probe is a liveness check; it does not authenticate the record's origin. The backstop's presence in the source is asserted by the wdio source rules in scripts/wdio-source-rules.mjs. First stderr error: ${firstErr}`);
      }
    }
  }
  return armFailures;
};

// runCompileFailProbe returns null on success or a string of one or more
// failure messages joined by newlines.  The guard pushes the result to its
// failures list unchanged.
export function runCompileFailProbe(root) {
  const failures = [];
  const lockPath = join(root, "apps/desktop/src-tauri/Cargo.lock");
  let lockBefore;
  try { lockBefore = sha256(lockPath); } catch { lockBefore = null; }

  const cwd = join(root, "apps/desktop/src-tauri");
  const realManifest = realpathIfExists(join(root, "apps/desktop/src-tauri/Cargo.toml"));
  const realSrc = realpathIfExists(join(root, "apps/desktop/src-tauri/src/lib.rs"));

  // Release arm (unchanged): --release --features wdio.  not(debug_assertions)
  // is true in a release build, so the backstop fires through the second
  // predicate of the any(...).
  failures.push(...runProbeArm(root, cwd, realManifest, realSrc,
    ["check", "--bin", PROBE_BIN, "--release", "--features", "wdio", "--offline", "--locked", "--target", PROBE_TARGET, "--message-format=json"],
    "release",
    "the release build with the wdio feature on"));

  // Debug arm (new): --features wdio,shipping, no --release.  debug_assertions
  // is on so not(debug_assertions) is false, but feature = "shipping" makes
  // any(feature = "shipping", not(debug_assertions)) true, so the backstop
  // fires.  This proves the shipping marker is live: a typo in the cfg would
  // let the debug arm compile to exit 0 and the guard would fail here.
  failures.push(...runProbeArm(root, cwd, realManifest, realSrc,
    ["check", "--bin", PROBE_BIN, "--features", "wdio,shipping", "--offline", "--locked", "--target", PROBE_TARGET, "--message-format=json"],
    "debug",
    "the debug build with the wdio and shipping features on"));

  // Lock digest check: --locked stops cargo's resolver from rewriting
  // Cargo.lock, but it is not a filesystem sandbox -- a build script runs with
  // the developer's permissions and can write the file itself.  Hash the lock
  // immediately before the first arm and after the last arm and fail if the
  // digest changed, naming both digests.  This detects the mutation; it cannot
  // prevent it, and a mutate-then-restore is invisible to a before/after
  // digest.  Fail also when either hash cannot be obtained (the lock deleted or
  // chmod-ed unreadable during the probe): the prior code compared only when
  // both hashes were non-null, so removing the lock during the probe passed
  // silently.
  let lockAfter;
  try { lockAfter = sha256(lockPath); } catch { lockAfter = null; }
  if (lockBefore == null || lockAfter == null) {
    const side = lockBefore == null && lockAfter == null ? "before and after" : lockBefore == null ? "before" : "after";
    failures.push(`apps/desktop/src-tauri/Cargo.lock: could not obtain the lock digest ${side} the compile-fail probe; --locked stops cargo's resolver from rewriting the lock but is not a filesystem sandbox, so a build script can delete or chmod the file itself -- the prior code compared only when both hashes were non-null, so removing the lock during the probe passed silently, and this check now fails when either side is missing`);
  } else if (lockBefore !== lockAfter) {
    failures.push(`apps/desktop/src-tauri/Cargo.lock: digest changed during the compile-fail probe (before ${lockBefore}, after ${lockAfter}); --locked stops cargo's resolver from rewriting the lock but is not a filesystem sandbox, so a build script can write the file itself -- this check detects the mutation, it cannot prevent it, and a mutate-then-restore is invisible to a before/after digest`);
  }

  return failures.length ? failures.join("\n") : null;
}
