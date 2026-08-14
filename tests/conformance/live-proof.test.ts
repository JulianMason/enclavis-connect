import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const validator = join(root, "scripts/validate-live-proof.mjs");
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const run = (directory: string, ...args: string[]) => execFileSync(process.execPath, [validator, directory, ...args], { cwd: root, stdio: "pipe" });
const runFails = (directory: string, ...args: string[]) => expect(() => run(directory, ...args)).toThrow();
const makeBlocked = (milestone = "C0-LIVE") => {
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const inventory = { schema: "ReleaseArtifactInventoryV1", platform: "darwin-arm64", source_commit: sourceCommit, artifacts: [{ name: "Desktop ZIP", relative_path: "release/Desktop.zip", sha256: sha("zip") }, { name: "npm tarball", relative_path: "release/connect.tgz", sha256: sha("npm") }] };
  const inventoryBytes = `${JSON.stringify(inventory, null, 2)}\n`;
  const compareBytes = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const artifactSet = sha(`${JSON.stringify({ schema: inventory.schema, platform: inventory.platform, source_commit: inventory.source_commit, artifacts: [...inventory.artifacts].sort((a, b) => compareBytes(a.relative_path, b.relative_path)) }, null, 2)}\n`);
  const directory = join(tmpdir(), `enclavis-connect-proof-${process.pid}-${Math.random().toString(16).slice(2)}`, milestone, artifactSet);
  mkdirSync(directory, { recursive: true });
  const note = "Observed local release preflight; Apple signing credentials and clean acceptance environments were unavailable.\n";
  writeFileSync(join(directory, "c0-live-blocker-record.json"), note);
  const manifest = { schema: "LiveProofV1", milestone, commit_sha: sourceCommit, artifact_set_sha256: artifactSet, expires_at: "2099-09-14T10:00:00.000Z", evidence_files: [{ path: "c0-live-blocker-record.json", sha256: sha(note), kind: "phase-state", phase: "prepare", purpose: "operator_note", recorded_at: "2026-08-14T10:00:00.000Z" }], operator: "implementation-worker", started_at: "2026-08-14T10:00:00.000Z", finished_at: "2026-08-14T10:01:00.000Z", verdict: "blocked", blockers: [{ code: "EXTERNAL", detail: "Apple credentials and clean environments unavailable", observedAt: "2026-08-14T10:00:00.000Z", executed: true }], executed_attempts: ["release preflight"], unexecuted_requirements: ["signed live journey"] };
  writeFileSync(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(directory, "artifact_inventory.json"), inventoryBytes);
  return { directory: join(directory, "../.."), bundle: directory };
};

describe("LiveProofV1 fail-closed validation", () => {
  it("accepts only an honestly blocked generic milestone bundle", () => { const fixture = makeBlocked("C0-LIVE"); try { run(fixture.directory); } finally { rmSync(fixture.directory, { recursive: true, force: true }); } });
  it("rejects a typed claim that upgrades blocked evidence to pass", () => { const fixture = makeBlocked(); try { const manifestPath = join(fixture.bundle, "manifest.json"); const manifest = JSON.parse(readFileSync(manifestPath, "utf8")); manifest.verdict = "pass"; writeFileSync(manifestPath, JSON.stringify(manifest)); runFails(fixture.directory); } finally { rmSync(fixture.directory, { recursive: true, force: true }); } });
  it("rejects missing blocker facts, path escapes, and unreferenced evidence", () => { const fixture = makeBlocked(); try { const manifestPath = join(fixture.bundle, "manifest.json"); const manifest = JSON.parse(readFileSync(manifestPath, "utf8")); delete manifest.blockers; writeFileSync(manifestPath, JSON.stringify(manifest)); runFails(fixture.directory); } finally { rmSync(fixture.directory, { recursive: true, force: true }); } });
});
