#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactSetDigest, canonicalInventoryBytes, compareBytes } from "./c0-live-canonical.mjs";

// This command records only observed local attempts and external blockers. It
// deliberately does not manufacture environments, owner snapshots, process
// identities, reboot facts, or release-verification outcomes.
const root = new URL("..", import.meta.url).pathname;
const sha = (value) => createHash("sha256").update(value).digest("hex");
const fileSha = (path) => sha(readFileSync(path));
const artifactsRoot = join(root, "artifacts");
const proofRoot = join(root, "docs/live-proof/C0");
const commit = process.env.C0_RELEASE_COMMIT ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const inventoryPath = join(artifactsRoot, "release-inventory.json");
if (!existsSync(inventoryPath)) throw new Error("record:c0-blocker requires an actual release inventory");
const release = JSON.parse(readFileSync(inventoryPath, "utf8"));
const entries = (release.artifacts ?? []).map((artifact) => {
  const path = join(root, artifact.relative_path);
  if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`missing release artifact ${artifact.relative_path}`);
  return { ...artifact, sha256: fileSha(path) };
});
if (entries.length !== 2 || entries.filter((entry) => entry.relative_path.endsWith(".zip")).length !== 1 || entries.filter((entry) => entry.relative_path.endsWith(".tgz")).length !== 1) throw new Error("C0 blocker requires exactly one Desktop ZIP and one npm tarball");
const inventory = { schema: "ReleaseArtifactInventoryV1", platform: "darwin-arm64", source_commit: release.source_commit ?? commit, artifacts: entries.sort((a, b) => compareBytes(a.relative_path, b.relative_path)) };
const inventoryBytes = canonicalInventoryBytes(inventory);
const artifactSet = artifactSetDigest(inventory);
const target = join(proofRoot, artifactSet);
mkdirSync(proofRoot, { recursive: true });
if (existsSync(target)) {
  const existing = join(target, "manifest.json");
  if (!existsSync(existing) || JSON.parse(readFileSync(existing, "utf8")).verdict !== "blocked") throw new Error(`refusing to replace accepted/non-blocked proof ${target}`);
  rmSync(target, { recursive: true, force: true });
}
const now = new Date().toISOString();
const blockers = [
  { code: "APPLE_CREDENTIALS_UNAVAILABLE", detail: "No valid Developer ID Application identity and NOTARYTOOL_PROFILE are available on this host.", observedAt: now, executed: true },
  { code: "CLEAN_ENVIRONMENTS_UNAVAILABLE", detail: "No separate clean Apple-Silicon macOS 14+ Desktop and CLI environments are available for the two live journeys.", observedAt: now, executed: true },
];
const note = {
  schema: "C0LiveBlockerRecordV6",
  bound_commit: commit,
  source_commit: inventory.source_commit,
  artifact_set_sha256: artifactSet,
  production_artifacts: entries,
  blockers,
  executed: [
    "Verified public source pins and generated the semantic Executor manifest.",
    "Built preview SEA/npm/Desktop artifacts and ran local merge-safety, installed-package, lifecycle, singleton, database-owner and LiveProof negative checks.",
    "Probed the production release command and observed its fail-closed credential check before release mutation."
  ],
  not_executed: [
    "Developer ID signing, notarization, stapling and Gatekeeper acceptance.",
    "Native Node-free Desktop collector, Finder installation, reboot recovery and visible UI evidence.",
    "Separate clean CLI npm-install/Desktop-ZIP journey, concurrent live access, process termination/recovery and production cleanup."
  ],
  non_acceptance: "Blocked evidence only. No live claim or release acceptance is made."
};
const noteBytes = `${JSON.stringify(note, null, 2)}\n`;
const manifest = {
  schema: "LiveProofV1", milestone: "C0-LIVE", commit_sha: inventory.source_commit,
  artifact_set_sha256: artifactSet, expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
  evidence_files: [{ path: "c0-live-blocker-record.json", sha256: sha(noteBytes), kind: "phase-state", phase: "prepare", purpose: "operator_note", recorded_at: now }],
  operator: "implementation-worker", started_at: now, finished_at: now, verdict: "blocked",
  blockers, executed_attempts: note.executed, unexecuted_requirements: note.not_executed
};
mkdirSync(target, { recursive: true });
writeFileSync(join(target, "c0-live-blocker-record.json"), noteBytes, { flag: "wx" });
writeFileSync(join(target, "artifact_inventory.json"), inventoryBytes, { flag: "wx" });
writeFileSync(join(target, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
console.log(`recorded blocked C0-LIVE evidence at docs/live-proof/C0/${artifactSet}`);
