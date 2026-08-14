import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const validator = join(root, "scripts/validate-live-proof.mjs");
const sourceManifest = JSON.parse(readFileSync(join(root, "docs/live-proof/C0/6f79ad9ba4fffbaeba3cd677d4400729ee5cc6e26f8d6be961587c259be7dd50/manifest.json"), "utf8"));

const runFails = (proofRoot: string) => {
  expect(() => execFileSync(process.execPath, [validator, proofRoot], { stdio: "pipe" })).toThrow();
};

const makeBundle = (mutate: (manifest: Record<string, unknown>) => void, artifactText = "safe artifact\n") => {
  const directory = join(tmpdir(), `enclavis-connect-proof-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const bundle = join(directory, "C0", "artifact");
  mkdirSync(bundle, { recursive: true });
  const artifact = join(bundle, "artifact.txt");
  writeFileSync(artifact, artifactText);
  const manifest = structuredClone(sourceManifest) as Record<string, unknown>;
  manifest.artifact_sha256 = [createHash("sha256").update(artifactText).digest("hex")];
  mutate(manifest);
  writeFileSync(join(bundle, "manifest.json"), `${JSON.stringify(manifest)}\n`);
  return directory;
};

describe("LiveProofV1 fail-closed validation", () => {
  it("rejects secret-bearing evidence", () => {
    const directory = makeBundle((manifest) => { manifest.redacted_cli_transcript = "api_key=sk-12345678901234567890"; });
    try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("rejects an artifact-mismatched bundle", () => {
    const directory = makeBundle((manifest) => { manifest.artifact_sha256 = ["0".repeat(64)]; });
    try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("rejects fixture-backed evidence even when the bytes match", () => {
    const directory = makeBundle((manifest) => {
      manifest.redacted_cli_transcript = "source tree fixture demo";
      manifest.verdict = "pass";
      manifest.signature_status = "signed";
      manifest.signature_identity = "test-only";
    });
    try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("rejects a pass verdict without a production signature", () => {
    const directory = makeBundle((manifest) => { manifest.verdict = "pass"; });
    try { runFails(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
